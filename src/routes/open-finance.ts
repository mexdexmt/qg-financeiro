import crypto from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { Env } from '../config/env';
import {
  classifyOpenFinanceProduct,
  computeConsentHealth,
  findOpenFinanceInstitution,
  OPEN_FINANCE_DEFAULT_SCOPES,
  OPEN_FINANCE_ERROR_CODES,
  OPEN_FINANCE_INSTITUTIONS,
  OPEN_FINANCE_PROVIDERS,
  type OpenFinanceProvider,
} from '../domain/open-finance';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { parseWithSchema, uuidSchema } from '../http/validation';
import { logger } from '../logging/logger';
import {
  createRateLimitMiddleware,
  extractClientIp,
  SlidingWindowRateLimiter,
  type RateLimitRule,
} from '../middleware/rate-limit';
import { hashClientIp } from '../repositories/m4-types';
import type {
  OpenFinanceConnectionRecord,
  OpenFinanceLinkedAccountRecord,
  OpenFinanceRepository,
  OpenFinanceSyncEventRecord,
  OpenFinanceSyncSummary,
} from '../repositories/m9-open-finance-types';
import { parseSafeBigIntCents } from '../repositories/types';
import type { IamCryptoService } from '../security/crypto.service';
import {
  createDefaultOpenFinanceProviders,
  type OpenFinanceAggregatorClient,
} from '../security/open-finance-provider';

export interface OpenFinanceRateLimitSettings {
  readonly syncUser: RateLimitRule;
  readonly webhookIp: RateLimitRule;
}

export interface OpenFinanceRateLimitOverrides {
  readonly syncUser?: Partial<RateLimitRule>;
  readonly webhookIp?: Partial<RateLimitRule>;
}

export const DEFAULT_OPEN_FINANCE_RATE_LIMITS: OpenFinanceRateLimitSettings = {
  syncUser: { maxRequests: 15, windowMs: 15 * 60 * 1_000 },
  webhookIp: { maxRequests: 60, windowMs: 60 * 1_000 },
};

export function resolveOpenFinanceRateLimitSettings(
  overrides?: OpenFinanceRateLimitOverrides,
): OpenFinanceRateLimitSettings {
  return {
    syncUser: { ...DEFAULT_OPEN_FINANCE_RATE_LIMITS.syncUser, ...overrides?.syncUser },
    webhookIp: { ...DEFAULT_OPEN_FINANCE_RATE_LIMITS.webhookIp, ...overrides?.webhookIp },
  };
}

const VALID_PROVIDER_SET = new Set<string>(OPEN_FINANCE_PROVIDERS);
const PROVIDER_SELECTION_ORDER: readonly OpenFinanceProvider[] = ['pluggy', 'belvo', 'sandbox'];

const startConnectBodySchema = z
  .object({
    workspace_id: uuidSchema,
    institution_code: z.string().trim().min(1, 'institution_code is required').max(64),
    provider: z.string().trim().min(1).max(32).optional(),
    visibility: z.enum(['PRIVATE', 'SHARED']).default('PRIVATE'),
    consent_days: z.number().int().min(30).max(365).optional(),
    scopes: z.array(z.enum(OPEN_FINANCE_DEFAULT_SCOPES)).min(1).max(4).optional(),
  })
  .strict();

const completeConnectionBodySchema = z
  .object({
    external_item_id: z.string().trim().min(1, 'external_item_id is required').max(160),
    consent_days: z.number().int().min(30).max(365).optional(),
  })
  .strict();

const listConnectionsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    include_revoked: z
      .enum(['true', 'false'])
      .optional()
      .transform((val) => val === 'true'),
  })
  .strict();

const syncBodySchema = z.object({}).strict();

const updateMappingBodySchema = z
  .object({
    qg_account_id: uuidSchema.nullable().optional(),
    mapped_bucket_id: uuidSchema.nullable().optional(),
    mapped_plan_note_id: uuidSchema.nullable().optional(),
    mapped_plan_horizon: z.enum(['1y', '5y', '10y']).nullable().optional(),
    auto_sync_enabled: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.qg_account_id !== undefined ||
      data.mapped_bucket_id !== undefined ||
      data.mapped_plan_note_id !== undefined ||
      data.mapped_plan_horizon !== undefined ||
      data.auto_sync_enabled !== undefined,
    'At least one mapping field must be provided',
  );

const renewBodySchema = z
  .object({
    consent_days: z.number().int().min(30).max(365).optional(),
  })
  .strict();

const listEventsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    connection_id: uuidSchema.optional(),
    limit: z
      .string()
      .optional()
      .transform((val) => (val === undefined ? 20 : Number(val)))
      .refine(
        (val) => Number.isInteger(val) && val >= 1 && val <= 50,
        'limit must be an integer between 1 and 50',
      ),
  })
  .strict();

function buildConnectionAad(workspaceId: string, connectionId: string): string {
  return `of_conn:${workspaceId}:${connectionId}`;
}

function sha256Json(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function serializeLinkedAccount(acct: OpenFinanceLinkedAccountRecord) {
  const classification = classifyOpenFinanceProduct({
    externalType: acct.externalType,
    externalSubtype: acct.externalSubtype,
    productName: acct.productName,
    liquidityType: acct.liquidityType,
    yieldRateBps: acct.yieldRateBps,
  });

  return {
    id: acct.id,
    connection_id: acct.connectionId,
    workspace_id: acct.workspaceId,
    external_account_id: acct.externalAccountId,
    external_type: acct.externalType,
    external_subtype: acct.externalSubtype,
    product_name: acct.productName,
    mask: acct.mask,
    currency: acct.currency,
    external_balance_cents: acct.externalBalanceCents,
    credit_limit_cents: acct.creditLimitCents,
    statement_due_date: acct.statementDueDate,
    yield_rate_bps: acct.yieldRateBps,
    liquidity_type: acct.liquidityType,
    is_reserve_box: classification.isReserveBox,
    recommended_bucket_category: classification.recommendedBucketCategory,
    recommended_plan_horizon: classification.recommendedPlanHorizon,
    qg_account_id: acct.qgAccountId,
    qg_card_id: acct.qgCardId,
    mapped_bucket_id: acct.mappedBucketId,
    mapped_plan_note_id: acct.mappedPlanNoteId,
    mapped_plan_horizon: acct.mappedPlanHorizon,
    auto_sync_enabled: acct.autoSyncEnabled,
    last_balance_synced_at: acct.lastBalanceSyncedAt,
  };
}

function serializeConnection(conn: OpenFinanceConnectionRecord, now: Date) {
  const health = computeConsentHealth(conn.status, conn.consentExpiresAt, now);
  return {
    id: conn.id,
    workspace_id: conn.workspaceId,
    owner_user_id: conn.ownerUserId,
    visibility: conn.visibility,
    provider: conn.provider,
    institution_code: conn.institutionCode,
    institution_name: conn.institutionName,
    external_item_id: conn.externalItemId,
    external_consent_id: conn.externalConsentId,
    consent_scopes: [...conn.consentScopes],
    status: conn.status,
    consent_health: health.health,
    days_until_expiry: health.daysUntilExpiry,
    consent_granted_at: conn.consentGrantedAt,
    consent_expires_at: conn.consentExpiresAt,
    last_synced_at: conn.lastSyncedAt,
    last_sync_error: conn.lastSyncError,
    revoked_at: conn.revokedAt,
    revoke_reason: conn.revokeReason,
    created_at: conn.createdAt,
    updated_at: conn.updatedAt,
    linked_accounts: conn.linkedAccounts.map(serializeLinkedAccount),
  };
}

function serializeSyncSummary(summary: OpenFinanceSyncSummary) {
  return {
    accounts_updated: summary.accountsUpdated,
    reserves_updated: summary.reservesUpdated,
    transactions_ingested: summary.transactionsIngested,
    transactions_deduplicated: summary.transactionsDeduplicated,
  };
}

function serializeSyncEvent(evt: OpenFinanceSyncEventRecord) {
  return {
    id: evt.id,
    connection_id: evt.connectionId,
    workspace_id: evt.workspaceId,
    provider: evt.provider,
    external_event_id: evt.externalEventId,
    event_type: evt.eventType,
    status: evt.status,
    transactions_ingested: evt.transactionsIngested,
    transactions_deduplicated: evt.transactionsDeduplicated,
    accounts_updated: evt.accountsUpdated,
    reserves_updated: evt.reservesUpdated,
    error_code: evt.errorCode,
    received_at: evt.receivedAt,
    processed_at: evt.processedAt,
  };
}

function resolveProviderClient(
  providers: Partial<Record<OpenFinanceProvider, OpenFinanceAggregatorClient>>,
  requestedProvider: string | undefined,
): OpenFinanceAggregatorClient {
  if (requestedProvider !== undefined) {
    const normalized = requestedProvider.trim().toLowerCase();
    if (!VALID_PROVIDER_SET.has(normalized)) {
      throw new HttpError(
        400,
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_PROVIDER_NOT_SUPPORTED,
        `Unsupported Open Finance provider "${requestedProvider}"`,
      );
    }
    const client = providers[normalized as OpenFinanceProvider];
    if (client === undefined || !client.isConfigured) {
      throw new HttpError(
        503,
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_PROVIDER_NOT_CONFIGURED,
        `Open Finance provider "${normalized}" is not configured`,
      );
    }
    return client;
  }

  for (const candidate of PROVIDER_SELECTION_ORDER) {
    const client = providers[candidate];
    if (client !== undefined && client.isConfigured) {
      return client;
    }
  }

  throw new HttpError(
    503,
    OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_PROVIDER_NOT_CONFIGURED,
    'No Open Finance provider is currently configured',
  );
}

function recoverStoredConsentDays(
  cryptoService: IamCryptoService,
  conn: OpenFinanceConnectionRecord,
  fallbackDays: number,
): number {
  if (conn.credentialsEncrypted === null) {
    return fallbackDays;
  }
  try {
    const plaintext = cryptoService.decrypt(
      conn.credentialsEncrypted,
      buildConnectionAad(conn.workspaceId, conn.id),
    );
    const parsed = JSON.parse(plaintext) as { consentDays?: unknown };
    if (
      typeof parsed.consentDays === 'number' &&
      Number.isInteger(parsed.consentDays) &&
      parsed.consentDays >= 30 &&
      parsed.consentDays <= 365
    ) {
      return parsed.consentDays;
    }
  } catch {
    // Fallback cleanly if credentials blob did not encode consentDays
  }
  return fallbackDays;
}

function extractRawItemIdBestEffort(rawBody: Buffer): string | null {
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const data =
      parsed['data'] !== null && typeof parsed['data'] === 'object'
        ? (parsed['data'] as Record<string, unknown>)
        : null;
    const candidate =
      parsed['item_id'] ??
      parsed['itemId'] ??
      parsed['link_id'] ??
      parsed['link'] ??
      data?.['item_id'] ??
      data?.['itemId'];
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
  } catch {
    return null;
  }
}

export interface OpenFinanceRouterOptions {
  readonly env: Env;
  readonly openFinanceRepo: OpenFinanceRepository;
  readonly cryptoService: IamCryptoService;
  readonly requireStepUp: RequestHandler;
  readonly providers?: Partial<Record<OpenFinanceProvider, OpenFinanceAggregatorClient>>;
  readonly rateLimits?: OpenFinanceRateLimitOverrides;
  readonly nowProvider?: () => Date;
}

export function createOpenFinanceRouter(options: OpenFinanceRouterOptions): Router {
  const router = Router();
  const { env, openFinanceRepo, cryptoService, requireStepUp } = options;
  const providers = options.providers ?? createDefaultOpenFinanceProviders(env);
  const limits = resolveOpenFinanceRateLimitSettings(options.rateLimits);
  const resolveNow = options.nowProvider ?? (() => new Date());

  const syncUserLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(limits.syncUser),
      keyFn: (req) => `of:sync:user:${req.auth?.userId ?? extractClientIp(req)}`,
    },
  ]);

  // 1. GET /api/v1/open-finance/institutions
  router.get(
    '/institutions',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const providerList: Array<{
        readonly provider: OpenFinanceProvider;
        readonly configured: boolean;
        readonly is_sandbox: boolean;
      }> = [];

      for (const providerName of OPEN_FINANCE_PROVIDERS) {
        const client = providers[providerName];
        if (providerName === 'sandbox' && (client === undefined || !client.isConfigured)) {
          continue;
        }
        providerList.push({
          provider: providerName,
          configured: Boolean(client?.isConfigured),
          is_sandbox: Boolean(client?.isSandbox),
        });
      }

      res.status(200).json({
        providers: providerList,
        institutions: OPEN_FINANCE_INSTITUTIONS.map((inst) => ({
          code: inst.code,
          name: inst.name,
          short_code: inst.shortCode,
          brand_accent: inst.brandAccent,
          supported_products: [...inst.supportedProducts],
          typical_reserve_product: inst.typicalReserveProduct,
        })),
      });
    }),
  );

  // 2. POST /api/v1/open-finance/connect/start (Step-Up + OWNER/PARTNER)
  router.post(
    '/connect/start',
    requireStepUp,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(startConnectBodySchema, req.body);
      const institution = findOpenFinanceInstitution(payload.institution_code);
      if (institution === null) {
        throw new HttpError(
          422,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_INSTITUTION_NOT_SUPPORTED,
          `Unsupported Open Finance institution "${payload.institution_code}"`,
        );
      }

      await openFinanceRepo.assertWorkspaceWriteAccess(payload.workspace_id, req.auth.userId);
      const client = resolveProviderClient(providers, payload.provider);
      const consentDays = payload.consent_days ?? env.OPEN_FINANCE_DEFAULT_CONSENT_DAYS;
      const scopes = payload.scopes ?? [...OPEN_FINANCE_DEFAULT_SCOPES];

      const session = await client.createConnectSession({
        workspaceId: payload.workspace_id,
        userId: req.auth.userId,
        institutionCode: institution.code,
        consentDays,
      });

      const connectionId = crypto.randomUUID();
      const credentialsEncrypted = cryptoService.encrypt(
        JSON.stringify({
          provider: client.provider,
          connectToken: session.connectToken,
          externalConsentId: session.externalConsentId,
          consentDays,
        }),
        buildConnectionAad(payload.workspace_id, connectionId),
      );

      const connection = await openFinanceRepo.createPendingConnection({
        id: connectionId,
        workspaceId: payload.workspace_id,
        ownerUserId: req.auth.userId,
        visibility: payload.visibility,
        provider: client.provider,
        institutionCode: institution.code,
        institutionName: institution.name,
        externalConsentId: session.externalConsentId,
        consentScopes: scopes,
        credentialsEncrypted,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      const now = resolveNow();
      res.status(201).json({
        connection: serializeConnection(connection, now),
        connect_token: session.connectToken,
        widget_url: session.widgetUrl,
        expires_in: session.expiresInSeconds,
        sandbox_item_id: session.sandboxItemId ?? null,
      });
    }),
  );

  // 3. POST /api/v1/open-finance/connections/:connectionId/complete
  router.post(
    '/connections/:connectionId/complete',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const connectionId = parseWithSchema(uuidSchema, req.params['connectionId']);
      const payload = parseWithSchema(completeConnectionBodySchema, req.body);

      const { connection } = await openFinanceRepo.getConnectionForActor({
        connectionId,
        userId: req.auth.userId,
        requireWriteRole: true,
      });

      if (connection.status === 'REVOKED' || connection.revokedAt !== null) {
        throw new HttpError(
          422,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
          'Cannot complete a revoked Open Finance connection',
        );
      }

      const client = resolveProviderClient(providers, connection.provider);
      const consentDays =
        payload.consent_days ??
        recoverStoredConsentDays(
          cryptoService,
          connection,
          env.OPEN_FINANCE_DEFAULT_CONSENT_DAYS,
        );

      const snapshot = await client.fetchConnectionSnapshot({
        externalItemId: payload.external_item_id,
        institutionCode: connection.institutionCode,
        consentDays,
      });

      const credentialsEncrypted = cryptoService.encrypt(
        JSON.stringify({
          provider: connection.provider,
          externalItemId: snapshot.externalItemId,
          externalConsentId: snapshot.externalConsentId,
          consentDays,
        }),
        buildConnectionAad(connection.workspaceId, connection.id),
      );

      const isInitialCompletion = connection.status === 'PENDING_CONSENT';
      const result = await openFinanceRepo.syncConnectionSnapshot({
        connectionId: connection.id,
        actorUserId: req.auth.userId,
        snapshot,
        credentialsEncrypted,
        isInitialCompletion,
        eventType: isInitialCompletion ? 'ITEM_CREATED' : 'ITEM_UPDATED',
        externalEventId: `complete:${connection.id}:${crypto.randomUUID()}`,
        payloadHash: sha256Json({
          connectionId: connection.id,
          externalItemId: payload.external_item_id,
          consentDays,
        }),
        ipHash: hashClientIp(extractClientIp(req)),
      });

      const now = resolveNow();
      res.status(200).json({
        connection: serializeConnection(result.connection, now),
        sync_summary: serializeSyncSummary(result.syncSummary),
      });
    }),
  );

  // 4. GET /api/v1/open-finance/connections
  router.get(
    '/connections',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listConnectionsQuerySchema, req.query);
      const connections = await openFinanceRepo.listConnections({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        includeRevoked: query.include_revoked,
      });

      const now = resolveNow();
      let connectedCount = 0;
      let expiringSoonCount = 0;
      let totalBankBalanceBig = 0n;
      let totalReservesBig = 0n;
      let mappedReservesCount = 0;

      const serialized = connections.map((conn) => {
        const view = serializeConnection(conn, now);
        if (conn.status !== 'REVOKED' && conn.revokedAt === null) {
          if (view.consent_health === 'HEALTHY' || view.consent_health === 'EXPIRING_SOON') {
            connectedCount += 1;
          }
          if (view.consent_health === 'EXPIRING_SOON') {
            expiringSoonCount += 1;
          }

          for (const acct of view.linked_accounts) {
            if (acct.external_type !== 'CREDIT_CARD') {
              totalBankBalanceBig += BigInt(acct.external_balance_cents);
            }
            if (acct.is_reserve_box) {
              totalReservesBig += BigInt(acct.external_balance_cents);
              if (
                acct.mapped_bucket_id !== null ||
                acct.mapped_plan_note_id !== null ||
                acct.mapped_plan_horizon !== null
              ) {
                mappedReservesCount += 1;
              }
            }
          }
        }
        return view;
      });

      res.status(200).json({
        workspace_id: query.workspace_id,
        summary: {
          connected_count: connectedCount,
          expiring_soon_count: expiringSoonCount,
          total_bank_balance_cents: parseSafeBigIntCents(
            totalBankBalanceBig,
            'total_bank_balance_cents',
          ),
          total_reserves_cents: parseSafeBigIntCents(totalReservesBig, 'total_reserves_cents'),
          mapped_reserves_count: mappedReservesCount,
        },
        connections: serialized,
      });
    }),
  );

  // 5. POST /api/v1/open-finance/connections/:connectionId/sync (15/15m per user)
  router.post(
    '/connections/:connectionId/sync',
    syncUserLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const connectionId = parseWithSchema(uuidSchema, req.params['connectionId']);
      parseWithSchema(syncBodySchema, req.body ?? {});

      const { connection } = await openFinanceRepo.getConnectionForActor({
        connectionId,
        userId: req.auth.userId,
        requireWriteRole: true,
      });

      if (connection.status === 'REVOKED' || connection.revokedAt !== null) {
        throw new HttpError(
          422,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
          'Cannot sync a revoked Open Finance connection',
        );
      }

      const now = resolveNow();
      const health = computeConsentHealth(connection.status, connection.consentExpiresAt, now);
      if (
        connection.externalItemId === null ||
        connection.status === 'PENDING_CONSENT' ||
        health.health === 'EXPIRED'
      ) {
        throw new HttpError(
          422,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONSENT_EXPIRED,
          'Open Finance consent is expired or incomplete; renew consent before syncing',
        );
      }

      const client = resolveProviderClient(providers, connection.provider);
      const rawSnapshot = await client.fetchConnectionSnapshot({
        externalItemId: connection.externalItemId,
        institutionCode: connection.institutionCode,
      });

      // Preserve existing consent expiration during routine syncs (only /renew + /complete extends consent)
      const snapshot = {
        ...rawSnapshot,
        consentExpiresAt: connection.consentExpiresAt ?? rawSnapshot.consentExpiresAt,
      };

      const result = await openFinanceRepo.syncConnectionSnapshot({
        connectionId: connection.id,
        actorUserId: req.auth.userId,
        snapshot,
        isInitialCompletion: false,
        eventType: 'MANUAL_SYNC',
        externalEventId: `manual:${connection.id}:${crypto.randomUUID()}`,
        payloadHash: sha256Json({
          connectionId: connection.id,
          externalItemId: connection.externalItemId,
          at: now.toISOString(),
        }),
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        connection: serializeConnection(result.connection, resolveNow()),
        sync_summary: serializeSyncSummary(result.syncSummary),
      });
    }),
  );

  // 6. PATCH /api/v1/open-finance/linked-accounts/:linkedAccountId/mapping
  router.patch(
    '/linked-accounts/:linkedAccountId/mapping',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const linkedAccountId = parseWithSchema(uuidSchema, req.params['linkedAccountId']);
      const payload = parseWithSchema(updateMappingBodySchema, req.body);

      const updated = await openFinanceRepo.updateLinkedAccountMapping({
        linkedAccountId,
        userId: req.auth.userId,
        qgAccountId: payload.qg_account_id,
        mappedBucketId: payload.mapped_bucket_id,
        mappedPlanNoteId: payload.mapped_plan_note_id,
        mappedPlanHorizon: payload.mapped_plan_horizon,
        autoSyncEnabled: payload.auto_sync_enabled,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        linked_account: serializeLinkedAccount(updated),
      });
    }),
  );

  // 7. POST /api/v1/open-finance/connections/:connectionId/renew (Step-Up + OWNER/PARTNER)
  router.post(
    '/connections/:connectionId/renew',
    requireStepUp,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const connectionId = parseWithSchema(uuidSchema, req.params['connectionId']);
      const payload = parseWithSchema(renewBodySchema, req.body ?? {});

      const { connection } = await openFinanceRepo.getConnectionForActor({
        connectionId,
        userId: req.auth.userId,
        requireWriteRole: true,
      });

      if (connection.status === 'REVOKED' || connection.revokedAt !== null) {
        throw new HttpError(
          422,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
          'Cannot renew a revoked Open Finance connection',
        );
      }

      const client = resolveProviderClient(providers, connection.provider);
      const consentDays = payload.consent_days ?? env.OPEN_FINANCE_DEFAULT_CONSENT_DAYS;
      const session = await client.createConnectSession({
        workspaceId: connection.workspaceId,
        userId: req.auth.userId,
        institutionCode: connection.institutionCode,
        consentDays,
      });

      const credentialsEncrypted = cryptoService.encrypt(
        JSON.stringify({
          provider: connection.provider,
          connectToken: session.connectToken,
          externalConsentId: session.externalConsentId,
          consentDays,
        }),
        buildConnectionAad(connection.workspaceId, connection.id),
      );

      const updated = await openFinanceRepo.prepareConnectionRenewal({
        connectionId: connection.id,
        userId: req.auth.userId,
        externalConsentId: session.externalConsentId,
        credentialsEncrypted,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      const sandboxItemId =
        connection.provider === 'sandbox'
          ? (connection.externalItemId ?? session.sandboxItemId ?? null)
          : null;

      res.status(200).json({
        connection: serializeConnection(updated, resolveNow()),
        connect_token: session.connectToken,
        widget_url: session.widgetUrl,
        expires_in: session.expiresInSeconds,
        sandbox_item_id: sandboxItemId,
      });
    }),
  );

  // 8. DELETE /api/v1/open-finance/connections/:connectionId (Step-Up + OWNER/PARTNER)
  router.delete(
    '/connections/:connectionId',
    requireStepUp,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const connectionId = parseWithSchema(uuidSchema, req.params['connectionId']);
      const result = await openFinanceRepo.revokeConnection({
        connectionId,
        userId: req.auth.userId,
        revokeReason: 'USER_REVOKED',
        ipHash: hashClientIp(extractClientIp(req)),
      });

      // Best-effort upstream item revocation (local revocation is immediate & authoritative)
      if (result.externalItemId !== null) {
        const client = providers[result.provider];
        if (client !== undefined && client.isConfigured) {
          try {
            await client.revokeItem({ externalItemId: result.externalItemId });
          } catch (err) {
            logger.warn('Open Finance upstream item revocation failed after local revoke', {
              provider: result.provider,
              connectionId: result.connectionId,
              errorName: err instanceof Error ? err.name : 'UnknownError',
            });
          }
        }
      }

      res.status(200).json({
        revoked: true,
        connection_id: result.connectionId,
        revoked_at: result.revokedAt,
      });
    }),
  );

  // 9. GET /api/v1/open-finance/events
  router.get(
    '/events',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listEventsQuerySchema, req.query);
      const events = await openFinanceRepo.listSyncEvents({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        connectionId: query.connection_id,
        limit: query.limit,
      });

      res.status(200).json({
        events: events.map(serializeSyncEvent),
      });
    }),
  );

  return router;
}

export interface OpenFinanceWebhookRouterOptions {
  readonly env: Env;
  readonly openFinanceRepo: OpenFinanceRepository;
  readonly providers?: Partial<Record<OpenFinanceProvider, OpenFinanceAggregatorClient>>;
  readonly rateLimits?: OpenFinanceRateLimitOverrides;
  readonly nowProvider?: () => Date;
}

/**
 * Dedicated signed webhook router mounted BEFORE global `express.json()` with `express.raw()`
 * so HMAC-SHA256 signature verification runs over exact unmodified request bytes.
 */
export function createOpenFinanceWebhookRouter(
  options: OpenFinanceWebhookRouterOptions,
): Router {
  const router = Router();
  const { env, openFinanceRepo } = options;
  const providers = options.providers ?? createDefaultOpenFinanceProviders(env);
  const limits = resolveOpenFinanceRateLimitSettings(options.rateLimits);
  const resolveNow = options.nowProvider ?? (() => new Date());

  const webhookIpLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(limits.webhookIp),
      keyFn: (req) => `of:webhook:ip:${extractClientIp(req)}`,
    },
  ]);

  // 10. POST /api/v1/open-finance/webhooks/:provider
  router.post(
    '/:provider',
    webhookIpLimiter,
    asyncHandler(async (req, res) => {
      const rawProvider = req.params['provider'];
      const client = resolveProviderClient(providers, rawProvider);
      const ipHash = hashClientIp(extractClientIp(req));

      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : typeof req.body === 'string'
          ? Buffer.from(req.body, 'utf8')
          : Buffer.alloc(0);

      const signatureHeader =
        req.header('x-openfinance-signature') ??
        req.header('x-pluggy-signature') ??
        req.header('x-belvo-signature');
      const timestampHeader =
        req.header('x-openfinance-timestamp') ??
        req.header('x-pluggy-timestamp') ??
        req.header('x-belvo-timestamp');

      const nowSeconds = Math.floor(resolveNow().getTime() / 1_000);
      const verification = client.verifyWebhookSignature({
        rawBody,
        signatureHeader,
        timestampHeader,
        nowSeconds,
      });

      if (!verification.valid) {
        logger.warn('Open Finance webhook signature verification rejected', {
          provider: client.provider,
          reason: verification.reason ?? 'invalid_signature',
          ipHash,
        });
        await openFinanceRepo.recordRejectedWebhookAudit({
          provider: client.provider,
          externalItemId: extractRawItemIdBestEffort(rawBody),
          ipHash,
        });

        const errorCode =
          verification.reason === 'expired_timestamp'
            ? OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_WEBHOOK_TIMESTAMP_EXPIRED
            : OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_INVALID_WEBHOOK_SIGNATURE;
        throw new HttpError(401, errorCode, 'Invalid or expired Open Finance webhook signature');
      }

      let parsedPayload: unknown;
      try {
        parsedPayload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new HttpError(400, 'BAD_REQUEST', 'Invalid JSON webhook payload');
      }

      const event = client.parseWebhookEvent(parsedPayload, rawBody);

      // Fast idempotency short-circuit before upstream fetch (also handles duplicate CONSENT_REVOKED)
      const alreadyProcessed = await openFinanceRepo.hasProcessedWebhookEvent(
        client.provider,
        event.externalEventId,
      );
      if (alreadyProcessed) {
        res.status(200).json({
          received: true,
          status: 'IGNORED_DUPLICATE',
          event_id: event.externalEventId,
        });
        return;
      }

      const activeConnection = await openFinanceRepo.findActiveConnectionByProviderItem(
        client.provider,
        event.externalItemId,
      );
      if (activeConnection === null) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Active Open Finance connection not found for webhook item',
        );
      }

      let snapshot = undefined;
      if (
        event.eventType !== 'CONSENT_REVOKED' &&
        event.eventType !== 'CONSENT_EXPIRING'
      ) {
        const rawSnapshot = await client.fetchConnectionSnapshot({
          externalItemId: event.externalItemId,
          institutionCode: activeConnection.institutionCode,
        });
        snapshot = {
          ...rawSnapshot,
          consentExpiresAt: activeConnection.consentExpiresAt ?? rawSnapshot.consentExpiresAt,
        };
      }

      const result = await openFinanceRepo.processWebhookEvent({
        provider: client.provider,
        externalEventId: event.externalEventId,
        externalItemId: event.externalItemId,
        eventType: event.eventType,
        payloadHash: event.payloadHash,
        snapshot,
        ipHash,
      });

      res.status(200).json({
        received: true,
        status: result.status,
        event_id: result.eventId,
        ...(result.syncSummary !== undefined
          ? { sync_summary: serializeSyncSummary(result.syncSummary) }
          : {}),
      });
    }),
  );

  return router;
}
