import crypto from 'node:crypto';
import {
  buildOpenFinanceLedgerEntries,
  classifyOpenFinanceProduct,
  computeConsentHealth,
  computeOpenFinanceTxFingerprint,
  OPEN_FINANCE_ERROR_CODES,
  sanitizeOpenFinanceString,
  type OpenFinanceConnectionStatus,
  type OpenFinanceEventType,
  type OpenFinanceExternalAccountType,
  type OpenFinanceLiquidityType,
  type OpenFinancePlanHorizon,
  type OpenFinanceProvider,
  type OpenFinanceRevokeReason,
  type OpenFinanceSyncEventStatus,
} from '../domain/open-finance';
import { HttpError } from '../http/errors';
import type { OpenFinanceConnectionSnapshot } from '../security/open-finance-provider';
import type { BucketRepository } from './m3-types';
import type { SecurityAuditAction } from './m4-types';
import type { LedgerMetadataRepository, NotesRepository } from './m6-types';
import type {
  ConnectionWithActorRole,
  CreatePendingConnectionInput,
  GetConnectionForActorInput,
  ListConnectionsInput,
  ListSyncEventsInput,
  OpenFinanceConnectionRecord,
  OpenFinanceLinkedAccountRecord,
  OpenFinanceRepository,
  OpenFinanceSyncEventRecord,
  OpenFinanceSyncSummary,
  PrepareConnectionRenewalInput,
  ProcessWebhookEventInput,
  ProcessWebhookEventResult,
  RevokeConnectionInput,
  RevokeConnectionResult,
  SyncConnectionResult,
  SyncConnectionSnapshotInput,
  UpdateLinkedAccountMappingInput,
} from './m9-open-finance-types';
import {
  computeTransactionRequestHash,
  type AccountRecord,
  type AccountSubtype,
  type AccountType,
  type LedgerEntryRecord,
  type LedgerTransactionRecord,
  type Visibility,
  type WorkspaceMembership,
  type WorkspaceType,
} from './types';

interface MutableAccountLike extends AccountRecord {
  name: string;
  subtype: AccountSubtype;
  visibility: Visibility;
  isArchived: boolean;
}

interface StoredWorkspaceLike {
  readonly id: string;
  readonly name: string;
  readonly type: WorkspaceType;
  readonly defaultCurrency: string;
}

export interface InMemoryM9SharedState {
  readonly workspacesById: Map<string, StoredWorkspaceLike>;
  readonly accountsById: Map<string, MutableAccountLike>;
  readonly transactionsById: Map<
    string,
    { readonly record: LedgerTransactionRecord; readonly requestHash: string }
  >;
  readonly transactionIdByIdempotency: Map<string, string>;
  readonly getActiveMembershipSync: (
    workspaceId: string,
    userId: string,
  ) => WorkspaceMembership | null;
  readonly buckets: BucketRepository;
  readonly notes: NotesRepository;
  readonly ledgerMetadata: LedgerMetadataRepository;
  readonly appendAuditLog: (
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ) => void;
}

interface MutableConnection {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly provider: OpenFinanceProvider;
  readonly institutionCode: string;
  readonly institutionName: string;
  externalItemId: string | null;
  externalConsentId: string | null;
  readonly consentScopes: readonly string[];
  status: OpenFinanceConnectionStatus;
  credentialsEncrypted: string | null;
  consentGrantedAt: string | null;
  consentExpiresAt: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  revokedAt: string | null;
  revokeReason: OpenFinanceRevokeReason | null;
  readonly createdAt: string;
  updatedAt: string;
}

interface MutableLinkedAccount {
  readonly id: string;
  readonly connectionId: string;
  readonly workspaceId: string;
  readonly externalAccountId: string;
  externalType: OpenFinanceExternalAccountType;
  externalSubtype: string;
  productName: string;
  mask: string | null;
  currency: string;
  externalBalanceCents: number;
  creditLimitCents: number | null;
  statementDueDate: string | null;
  yieldRateBps: number | null;
  liquidityType: OpenFinanceLiquidityType;
  qgAccountId: string | null;
  qgCardId: string | null;
  mappedBucketId: string | null;
  mappedPlanNoteId: string | null;
  mappedPlanHorizon: OpenFinancePlanHorizon | null;
  autoSyncEnabled: boolean;
  lastBalanceSyncedAt: string | null;
  revokedAt: string | null;
  readonly createdAt: string;
  updatedAt: string;
}

interface MutableSyncEvent {
  readonly id: string;
  readonly connectionId: string;
  readonly workspaceId: string;
  readonly provider: OpenFinanceProvider;
  readonly externalEventId: string;
  readonly eventType: OpenFinanceEventType;
  readonly payloadHash: string;
  status: OpenFinanceSyncEventStatus;
  transactionsIngested: number;
  transactionsDeduplicated: number;
  accountsUpdated: number;
  reservesUpdated: number;
  errorCode: string | null;
  readonly receivedAt: string;
  processedAt: string | null;
}

interface StoredExternalTx {
  readonly id: string;
  readonly workspaceId: string;
  readonly linkedAccountId: string;
  readonly externalTxId: string;
  readonly fingerprintHash: string;
  readonly ledgerTransactionId: string | null;
}

function buildAutoAccountName(institutionName: string, productName: string): string {
  const inst = sanitizeOpenFinanceString(institutionName, 40);
  const prod = sanitizeOpenFinanceString(productName, 80);
  if (inst.length > 0 && !prod.toLowerCase().includes(inst.toLowerCase())) {
    return `${inst} — ${prod}`.slice(0, 100).trim();
  }
  return (prod || inst || 'Conta Open Finance').slice(0, 100).trim();
}

function buildCounterAccountName(
  kind: 'INCOME' | 'EXPENSE' | 'EQUITY',
  currency: string,
): { readonly name: string; readonly subtype: AccountSubtype } {
  const suffix = currency === 'BRL' ? '' : ` (${currency})`;
  if (kind === 'INCOME') {
    return { name: `Open Finance — Receitas${suffix}`, subtype: 'OTHER' };
  }
  if (kind === 'EXPENSE') {
    return { name: `Open Finance — Despesas${suffix}`, subtype: 'OPERATING_EXPENSE' };
  }
  return { name: `Open Finance — Saldo Inicial${suffix}`, subtype: 'OPENING_BALANCE' };
}

export function createInMemoryM9OpenFinanceRepository(
  state: InMemoryM9SharedState,
): OpenFinanceRepository {
  const connectionsById = new Map<string, MutableConnection>();
  const linkedAccountsById = new Map<string, MutableLinkedAccount>();
  const syncEventsById = new Map<string, MutableSyncEvent>();
  const syncEventKeySet = new Set<string>();
  const externalTxByLinkedExtId = new Map<string, StoredExternalTx>();
  const externalTxByLinkedFp = new Map<string, StoredExternalTx>();

  const eventKey = (provider: OpenFinanceProvider, externalEventId: string): string =>
    `${provider}:${externalEventId}`;

  const txIdemKey = (workspaceId: string, ownerUserId: string, key: string): string =>
    `${workspaceId}:${ownerUserId}:${key}`;

  function cloneLinkedAccount(item: MutableLinkedAccount): OpenFinanceLinkedAccountRecord {
    return { ...item };
  }

  function listLinkedAccountsForConnection(connectionId: string): OpenFinanceLinkedAccountRecord[] {
    const items: OpenFinanceLinkedAccountRecord[] = [];
    for (const linked of linkedAccountsById.values()) {
      if (linked.connectionId === connectionId) {
        items.push(cloneLinkedAccount(linked));
      }
    }
    items.sort((a, b) => {
      if (a.externalType !== b.externalType) return a.externalType.localeCompare(b.externalType);
      if (a.productName !== b.productName) return a.productName.localeCompare(b.productName);
      return a.id.localeCompare(b.id);
    });
    return items;
  }

  function hydrateConnection(conn: MutableConnection): OpenFinanceConnectionRecord {
    return {
      ...conn,
      consentScopes: [...conn.consentScopes],
      linkedAccounts: listLinkedAccountsForConnection(conn.id),
    };
  }

  function findActiveConnectionByProviderItemSync(
    provider: OpenFinanceProvider,
    externalItemId: string,
  ): MutableConnection | null {
    for (const conn of connectionsById.values()) {
      if (
        conn.provider === provider &&
        conn.externalItemId === externalItemId &&
        conn.revokedAt === null
      ) {
        return conn;
      }
    }
    return null;
  }

  function ensureWorkspaceAccountSync(input: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly visibility: Visibility;
    readonly type: AccountType;
    readonly subtype: AccountSubtype;
    readonly currency: string;
    readonly preferredName: string;
    readonly disambiguationTag?: string;
  }): string {
    const baseName = sanitizeOpenFinanceString(input.preferredName, 100) || 'Conta Open Finance';
    const candidates = [baseName];
    if (input.disambiguationTag) {
      candidates.push(`${baseName.slice(0, 84)} (${input.disambiguationTag.slice(0, 12)})`.trim());
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = candidates[attempt] ?? `${baseName.slice(0, 88)} #${attempt + 1}`.trim();
      const lowerCandidate = candidate.trim().toLowerCase();

      let collision: MutableAccountLike | undefined;
      for (const acct of state.accountsById.values()) {
        if (
          acct.workspaceId !== input.workspaceId ||
          acct.isArchived ||
          acct.visibility !== input.visibility
        ) {
          continue;
        }
        if (input.visibility === 'PRIVATE' && acct.ownerUserId !== input.ownerUserId) {
          continue;
        }
        if (acct.name.trim().toLowerCase() === lowerCandidate) {
          collision = acct;
          break;
        }
      }

      if (collision !== undefined) {
        if (collision.type === input.type && collision.currency === input.currency) {
          return collision.id;
        }
        continue;
      }

      const id = crypto.randomUUID();
      const created: MutableAccountLike = {
        id,
        workspaceId: input.workspaceId,
        ownerUserId: input.ownerUserId,
        name: candidate,
        type: input.type,
        subtype: input.subtype,
        currency: input.currency,
        visibility: input.visibility,
        isArchived: false,
        createdAt: new Date().toISOString(),
        pockets: [],
      };
      state.accountsById.set(id, created);
      return id;
    }

    throw new HttpError(
      500,
      'INTERNAL_SERVER_ERROR',
      'Failed to provision Open Finance QG Bank account',
    );
  }

  async function applySnapshot(
    conn: MutableConnection,
    actorUserId: string,
    snapshot: OpenFinanceConnectionSnapshot,
    credentialsEncrypted: string | null | undefined,
  ): Promise<OpenFinanceSyncSummary> {
    const now = new Date();
    const nowIso = now.toISOString();
    const health = computeConsentHealth('CONNECTED', snapshot.consentExpiresAt, now);

    conn.externalItemId = snapshot.externalItemId;
    if (snapshot.externalConsentId !== null) {
      conn.externalConsentId = snapshot.externalConsentId;
    }
    if (credentialsEncrypted !== undefined && credentialsEncrypted !== null) {
      conn.credentialsEncrypted = credentialsEncrypted;
    }
    if (conn.consentGrantedAt === null) {
      conn.consentGrantedAt = nowIso;
    }
    conn.consentExpiresAt = snapshot.consentExpiresAt;
    conn.status =
      health.health === 'EXPIRED'
        ? 'EXPIRED'
        : health.health === 'EXPIRING_SOON'
          ? 'EXPIRING_SOON'
          : 'CONNECTED';
    conn.lastSyncedAt = nowIso;
    conn.lastSyncError = null;
    conn.updatedAt = nowIso;

    const activeByExtId = new Map<string, MutableLinkedAccount>();
    for (const linked of linkedAccountsById.values()) {
      if (linked.connectionId === conn.id && linked.revokedAt === null) {
        activeByExtId.set(linked.externalAccountId, linked);
      }
    }

    let accountsUpdated = 0;
    let reservesUpdated = 0;

    for (const acct of snapshot.accounts) {
      const sanitizedProductName =
        sanitizeOpenFinanceString(acct.productName, 140) || 'Conta Open Finance';
      const sanitizedSubtype = sanitizeOpenFinanceString(acct.externalSubtype, 64) || 'OTHER';
      const mask =
        acct.mask !== null && acct.mask.trim().length > 0 ? acct.mask.trim().slice(0, 16) : null;
      const currency = acct.currency.trim().toUpperCase();
      const yieldRateBps =
        acct.yieldRateBps !== null
          ? Math.min(100_000, Math.max(0, Math.trunc(acct.yieldRateBps)))
          : null;
      const creditLimitCents =
        acct.creditLimitCents !== null ? Math.max(0, Math.trunc(acct.creditLimitCents)) : null;

      const classification = classifyOpenFinanceProduct({
        externalType: acct.externalType,
        externalSubtype: sanitizedSubtype,
        productName: sanitizedProductName,
        liquidityType: acct.liquidityType,
        yieldRateBps,
      });

      const existing = activeByExtId.get(acct.externalAccountId);
      if (existing !== undefined) {
        existing.externalType = acct.externalType;
        existing.externalSubtype = sanitizedSubtype;
        existing.productName = sanitizedProductName;
        existing.mask = mask;
        existing.currency = currency;
        existing.externalBalanceCents = acct.externalBalanceCents;
        existing.creditLimitCents = creditLimitCents;
        existing.statementDueDate = acct.statementDueDate;
        existing.yieldRateBps = yieldRateBps;
        existing.liquidityType = acct.liquidityType;
        existing.lastBalanceSyncedAt = nowIso;
        existing.updatedAt = nowIso;
      } else {
        let qgAccountId: string | null = null;
        if (acct.externalType !== 'CREDIT_CARD') {
          const accountName = buildAutoAccountName(conn.institutionName, sanitizedProductName);
          const assetSubtype: AccountSubtype =
            classification.recommendedAccountSubtype === 'CREDIT_CARD'
              ? 'OTHER'
              : classification.recommendedAccountSubtype;
          qgAccountId = ensureWorkspaceAccountSync({
            workspaceId: conn.workspaceId,
            ownerUserId: conn.ownerUserId,
            visibility: conn.visibility,
            type: 'ASSET',
            subtype: assetSubtype,
            currency,
            preferredName: accountName,
            disambiguationTag: mask ?? acct.externalAccountId.slice(-6),
          });
        }

        const created: MutableLinkedAccount = {
          id: crypto.randomUUID(),
          connectionId: conn.id,
          workspaceId: conn.workspaceId,
          externalAccountId: acct.externalAccountId,
          externalType: acct.externalType,
          externalSubtype: sanitizedSubtype,
          productName: sanitizedProductName,
          mask,
          currency,
          externalBalanceCents: acct.externalBalanceCents,
          creditLimitCents,
          statementDueDate: acct.statementDueDate,
          yieldRateBps,
          liquidityType: acct.liquidityType,
          qgAccountId,
          qgCardId: null,
          mappedBucketId: null,
          mappedPlanNoteId: null,
          mappedPlanHorizon: null,
          autoSyncEnabled: true,
          lastBalanceSyncedAt: nowIso,
          revokedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        linkedAccountsById.set(created.id, created);
        activeByExtId.set(created.externalAccountId, created);
      }

      accountsUpdated += 1;
      if (classification.isReserveBox) {
        reservesUpdated += 1;
      }
    }

    const counterCache = new Map<string, string>();
    const getCounterAccountId = (kind: 'INCOME' | 'EXPENSE' | 'EQUITY', currency: string): string => {
      const key = `${kind}:${currency}`;
      const cached = counterCache.get(key);
      if (cached !== undefined) {
        return cached;
      }
      const spec = buildCounterAccountName(kind, currency);
      const id = ensureWorkspaceAccountSync({
        workspaceId: conn.workspaceId,
        ownerUserId: conn.ownerUserId,
        visibility: conn.visibility,
        type: kind,
        subtype: spec.subtype,
        currency,
        preferredName: spec.name,
      });
      counterCache.set(key, id);
      return id;
    };

    let transactionsIngested = 0;
    let transactionsDeduplicated = 0;

    for (const tx of snapshot.transactions) {
      if (!Number.isSafeInteger(tx.amountCents) || tx.amountCents === 0) {
        continue;
      }
      const linked = activeByExtId.get(tx.externalAccountId);
      if (linked === undefined || !linked.autoSyncEnabled) {
        continue;
      }

      const currency = tx.currency.trim().toUpperCase();
      const fingerprintHash = computeOpenFinanceTxFingerprint({
        linkedAccountId: linked.id,
        externalTxId: tx.externalTxId,
        postedDate: tx.postedDate,
        amountCents: tx.amountCents,
        currency,
      });

      const extKey = `${linked.id}:${tx.externalTxId}`;
      const fpKey = `${linked.id}:${fingerprintHash}`;
      if (externalTxByLinkedExtId.has(extKey) || externalTxByLinkedFp.has(fpKey)) {
        transactionsDeduplicated += 1;
        continue;
      }

      let ledgerTransactionId: string | null = null;
      let sanitizedCounterparty =
        tx.counterparty !== null ? sanitizeOpenFinanceString(tx.counterparty, 120) || null : null;
      const sanitizedCategory =
        tx.category !== null ? sanitizeOpenFinanceString(tx.category, 64) || null : null;

      if (linked.qgAccountId !== null) {
        const targetAcct = state.accountsById.get(linked.qgAccountId);
        if (
          targetAcct !== undefined &&
          targetAcct.workspaceId === conn.workspaceId &&
          !targetAcct.isArchived &&
          targetAcct.currency === currency
        ) {
          const incomeCounterId = getCounterAccountId('INCOME', currency);
          const expenseCounterId = getCounterAccountId('EXPENSE', currency);
          const built = buildOpenFinanceLedgerEntries({
            linkedAssetAccountId: targetAcct.id,
            incomeCounterAccountId: incomeCounterId,
            expenseCounterAccountId: expenseCounterId,
            amountCents: tx.amountCents,
            description: tx.description,
            counterparty: tx.counterparty,
          });
          sanitizedCounterparty = built.counterparty;

          const idempotencyKey = `of:${linked.id.slice(0, 8)}:${fingerprintHash.slice(0, 48)}`;
          const requestHash = computeTransactionRequestHash({
            workspaceId: conn.workspaceId,
            effectiveDate: tx.postedDate,
            description: built.description,
            visibility: conn.visibility,
            reversalOfTransactionId: null,
            entries: built.entries,
          });

          const txId = crypto.randomUUID();
          const entries: LedgerEntryRecord[] = built.entries.map((entry) => ({
            id: crypto.randomUUID(),
            accountId: entry.accountId,
            amountCents: entry.amountCents,
            memo: entry.memo,
          }));
          const ledgerRecord: LedgerTransactionRecord = {
            id: txId,
            workspaceId: conn.workspaceId,
            ownerUserId: conn.ownerUserId,
            idempotencyKey,
            currency,
            effectiveDate: tx.postedDate,
            description: built.description,
            visibility: conn.visibility,
            reversalOfTransactionId: null,
            createdAt: nowIso,
            entries,
          };

          state.transactionsById.set(txId, { record: ledgerRecord, requestHash });
          state.transactionIdByIdempotency.set(
            txIdemKey(conn.workspaceId, conn.ownerUserId, idempotencyKey),
            txId,
          );
          ledgerTransactionId = txId;

          if (sanitizedCategory !== null || sanitizedCounterparty !== null) {
            try {
              await state.ledgerMetadata.upsertMetadata({
                transactionId: txId,
                userId: actorUserId,
                category: sanitizedCategory,
                counterparty: sanitizedCounterparty,
                ipHash: null,
              });
            } catch {
              // Ignore if webhook owner role changed after connection creation
            }
          }
        }
      }

      const storedExt: StoredExternalTx = {
        id: crypto.randomUUID(),
        workspaceId: conn.workspaceId,
        linkedAccountId: linked.id,
        externalTxId: tx.externalTxId,
        fingerprintHash,
        ledgerTransactionId,
      };
      externalTxByLinkedExtId.set(extKey, storedExt);
      externalTxByLinkedFp.set(fpKey, storedExt);
      transactionsIngested += 1;
    }

    return {
      accountsUpdated,
      reservesUpdated,
      transactionsIngested,
      transactionsDeduplicated,
    };
  }

  return {
    async assertWorkspaceWriteAccess(workspaceId: string, userId: string): Promise<void> {
      const membership = state.getActiveMembershipSync(workspaceId, userId);
      if (membership === null || !state.workspacesById.has(workspaceId)) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }
      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot connect or modify Open Finance institutions',
        );
      }
    },

    async createPendingConnection(
      input: CreatePendingConnectionInput,
    ): Promise<OpenFinanceConnectionRecord> {
      const membership = state.getActiveMembershipSync(input.workspaceId, input.ownerUserId);
      if (membership === null || !state.workspacesById.has(input.workspaceId)) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }
      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot connect Open Finance institutions',
        );
      }

      const nowIso = new Date().toISOString();
      const sanitizedInstName =
        sanitizeOpenFinanceString(input.institutionName, 120) || input.institutionCode;

      const conn: MutableConnection = {
        id: input.id,
        workspaceId: input.workspaceId,
        ownerUserId: input.ownerUserId,
        visibility: input.visibility,
        provider: input.provider,
        institutionCode: input.institutionCode,
        institutionName: sanitizedInstName,
        externalItemId: null,
        externalConsentId: input.externalConsentId,
        consentScopes: [...input.consentScopes],
        status: 'PENDING_CONSENT',
        credentialsEncrypted: input.credentialsEncrypted,
        consentGrantedAt: null,
        consentExpiresAt: null,
        lastSyncedAt: null,
        lastSyncError: null,
        revokedAt: null,
        revokeReason: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      connectionsById.set(conn.id, conn);
      state.appendAuditLog(input.ownerUserId, 'OPEN_FINANCE_CONSENT_STARTED', input.ipHash);
      return hydrateConnection(conn);
    },

    async getConnectionForActor(
      input: GetConnectionForActorInput,
    ): Promise<ConnectionWithActorRole> {
      const conn = connectionsById.get(input.connectionId);
      if (conn === undefined) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }

      const membership = state.getActiveMembershipSync(conn.workspaceId, input.userId);
      if (
        membership === null ||
        (conn.visibility === 'PRIVATE' && conn.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }

      if (input.requireWriteRole && membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot modify Open Finance connections',
        );
      }

      return {
        connection: hydrateConnection(conn),
        role: membership.role,
      };
    },

    async listConnections(input: ListConnectionsInput): Promise<OpenFinanceConnectionRecord[]> {
      const membership = state.getActiveMembershipSync(input.workspaceId, input.userId);
      if (membership === null) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }

      const matched: OpenFinanceConnectionRecord[] = [];
      for (const conn of connectionsById.values()) {
        if (conn.workspaceId !== input.workspaceId) {
          continue;
        }
        if (conn.visibility === 'PRIVATE' && conn.ownerUserId !== input.userId) {
          continue;
        }
        if (!input.includeRevoked && conn.status === 'REVOKED') {
          continue;
        }
        matched.push(hydrateConnection(conn));
      }

      matched.sort((a, b) => {
        if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
        return b.id.localeCompare(a.id);
      });
      return matched;
    },

    async syncConnectionSnapshot(
      input: SyncConnectionSnapshotInput,
    ): Promise<SyncConnectionResult> {
      const conn = connectionsById.get(input.connectionId);
      if (conn === undefined) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }

      const membership = state.getActiveMembershipSync(conn.workspaceId, input.actorUserId);
      if (
        membership === null ||
        (conn.visibility === 'PRIVATE' && conn.ownerUserId !== input.actorUserId)
      ) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }

      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot sync Open Finance connections',
        );
      }

      if (conn.status === 'REVOKED' || conn.revokedAt !== null) {
        throw new HttpError(
          422,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
          'Cannot sync a revoked Open Finance connection',
        );
      }

      for (const other of connectionsById.values()) {
        if (
          other.id !== conn.id &&
          other.provider === conn.provider &&
          other.externalItemId === input.snapshot.externalItemId &&
          other.revokedAt === null
        ) {
          throw new HttpError(
            409,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_MAPPING_CONFLICT,
            'This Open Finance bank item is already linked to another active connection',
          );
        }
      }

      const syncSummary = await applySnapshot(
        conn,
        input.actorUserId,
        input.snapshot,
        input.credentialsEncrypted,
      );

      const nowIso = new Date().toISOString();
      const evt: MutableSyncEvent = {
        id: crypto.randomUUID(),
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        provider: conn.provider,
        externalEventId: input.externalEventId,
        eventType: input.eventType,
        payloadHash: input.payloadHash,
        status: 'PROCESSED',
        transactionsIngested: syncSummary.transactionsIngested,
        transactionsDeduplicated: syncSummary.transactionsDeduplicated,
        accountsUpdated: syncSummary.accountsUpdated,
        reservesUpdated: syncSummary.reservesUpdated,
        errorCode: null,
        receivedAt: nowIso,
        processedAt: nowIso,
      };
      syncEventsById.set(evt.id, evt);
      syncEventKeySet.add(eventKey(conn.provider, input.externalEventId));

      state.appendAuditLog(
        input.actorUserId,
        input.isInitialCompletion ? 'OPEN_FINANCE_CONNECTED' : 'OPEN_FINANCE_SYNCED',
        input.ipHash,
      );

      return {
        connection: hydrateConnection(conn),
        syncSummary,
      };
    },

    async updateLinkedAccountMapping(
      input: UpdateLinkedAccountMappingInput,
    ): Promise<OpenFinanceLinkedAccountRecord> {
      const linked = linkedAccountsById.get(input.linkedAccountId);
      if (linked === undefined || linked.revokedAt !== null) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND,
          'Linked Open Finance account not found',
        );
      }

      const conn = connectionsById.get(linked.connectionId);
      if (conn === undefined) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND,
          'Linked Open Finance account not found',
        );
      }

      const membership = state.getActiveMembershipSync(conn.workspaceId, input.userId);
      if (
        membership === null ||
        (conn.visibility === 'PRIVATE' && conn.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND,
          'Linked Open Finance account not found',
        );
      }
      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot update Open Finance account mappings',
        );
      }
      if (conn.status === 'REVOKED' || conn.revokedAt !== null) {
        throw new HttpError(
          422,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
          'Cannot update mapping on a revoked Open Finance connection',
        );
      }

      if (input.qgAccountId !== undefined && input.qgAccountId !== null) {
        const acct = state.accountsById.get(input.qgAccountId);
        if (
          acct === undefined ||
          acct.workspaceId !== conn.workspaceId ||
          (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.userId)
        ) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
        }
        if (acct.isArchived) {
          throw new HttpError(
            422,
            'ARCHIVED_ACCOUNT',
            'Cannot map Open Finance account to an archived QG Bank account',
          );
        }
        if (
          (conn.visibility === 'SHARED' && acct.visibility === 'PRIVATE') ||
          (acct.visibility === 'PRIVATE' && acct.ownerUserId !== conn.ownerUserId)
        ) {
          throw new HttpError(
            422,
            'VISIBILITY_MISMATCH',
            'Open Finance connection visibility conflicts with referenced account visibility',
          );
        }
      }

      if (input.mappedBucketId !== undefined && input.mappedBucketId !== null) {
        const ws = state.workspacesById.get(conn.workspaceId);
        const currenciesToCheck = new Set<string>([
          linked.currency,
          ws?.defaultCurrency ?? 'BRL',
        ]);
        let foundBucket: {
          readonly id: string;
          readonly ownerUserId: string;
          readonly visibility: Visibility;
        } | null = null;

        for (const curr of currenciesToCheck) {
          for (const vis of ['PRIVATE', 'SHARED'] as const) {
            const res = await state.buckets.getBuckets({
              workspaceId: conn.workspaceId,
              userId: input.userId,
              currency: curr,
              visibility: vis,
            });
            const match = res.buckets.find((b) => b.id === input.mappedBucketId);
            if (match !== undefined) {
              foundBucket = {
                id: match.id,
                ownerUserId: match.ownerUserId,
                visibility: match.visibility,
              };
              break;
            }
          }
          if (foundBucket !== null) {
            break;
          }
        }

        if (foundBucket === null) {
          throw new HttpError(404, 'BUCKET_NOT_FOUND', 'Allocation bucket not found');
        }
        if (
          (conn.visibility === 'SHARED' && foundBucket.visibility === 'PRIVATE') ||
          (foundBucket.visibility === 'PRIVATE' && foundBucket.ownerUserId !== conn.ownerUserId)
        ) {
          throw new HttpError(
            422,
            'VISIBILITY_MISMATCH',
            'Open Finance connection visibility conflicts with referenced allocation bucket visibility',
          );
        }
      }

      if (input.mappedPlanNoteId !== undefined && input.mappedPlanNoteId !== null) {
        const notesRes = await state.notes.listNotesWithFacets({
          userId: input.userId,
          workspaceId: conn.workspaceId,
        });
        const matchedNote = notesRes.items.find((n) => n.id === input.mappedPlanNoteId);
        if (matchedNote === undefined) {
          throw new HttpError(404, 'NOTE_NOT_FOUND', 'Financial plan note not found');
        }
        if (
          (conn.visibility === 'SHARED' && matchedNote.scope === 'personal') ||
          (matchedNote.scope === 'personal' && matchedNote.authorUserId !== conn.ownerUserId)
        ) {
          throw new HttpError(
            422,
            'VISIBILITY_MISMATCH',
            'Open Finance connection visibility conflicts with referenced plan note visibility',
          );
        }
      }

      if (input.qgAccountId !== undefined) {
        linked.qgAccountId = input.qgAccountId;
      }
      if (input.mappedBucketId !== undefined) {
        linked.mappedBucketId = input.mappedBucketId;
      }
      if (input.mappedPlanNoteId !== undefined) {
        linked.mappedPlanNoteId = input.mappedPlanNoteId;
      }
      if (input.mappedPlanHorizon !== undefined) {
        linked.mappedPlanHorizon = input.mappedPlanHorizon;
      }
      if (input.autoSyncEnabled !== undefined) {
        linked.autoSyncEnabled = input.autoSyncEnabled;
      }
      linked.updatedAt = new Date().toISOString();

      state.appendAuditLog(input.userId, 'OPEN_FINANCE_MAPPING_UPDATED', input.ipHash);
      return cloneLinkedAccount(linked);
    },

    async prepareConnectionRenewal(
      input: PrepareConnectionRenewalInput,
    ): Promise<OpenFinanceConnectionRecord> {
      const conn = connectionsById.get(input.connectionId);
      if (conn === undefined) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }
      const membership = state.getActiveMembershipSync(conn.workspaceId, input.userId);
      if (
        membership === null ||
        (conn.visibility === 'PRIVATE' && conn.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }
      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot renew Open Finance connections',
        );
      }
      if (conn.status === 'REVOKED' || conn.revokedAt !== null) {
        throw new HttpError(
          422,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
          'Cannot renew a revoked Open Finance connection',
        );
      }

      if (input.externalConsentId !== null) {
        conn.externalConsentId = input.externalConsentId;
      }
      if (input.credentialsEncrypted !== null) {
        conn.credentialsEncrypted = input.credentialsEncrypted;
      }
      conn.updatedAt = new Date().toISOString();

      state.appendAuditLog(input.userId, 'OPEN_FINANCE_CONSENT_STARTED', input.ipHash);
      return hydrateConnection(conn);
    },

    async revokeConnection(input: RevokeConnectionInput): Promise<RevokeConnectionResult> {
      const conn = connectionsById.get(input.connectionId);
      if (conn === undefined) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }
      const membership = state.getActiveMembershipSync(conn.workspaceId, input.userId);
      if (
        membership === null ||
        (conn.visibility === 'PRIVATE' && conn.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }
      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot revoke Open Finance connections',
        );
      }

      const nowIso = new Date().toISOString();
      conn.status = 'REVOKED';
      conn.revokedAt = conn.revokedAt ?? nowIso;
      conn.revokeReason = conn.revokeReason ?? input.revokeReason;
      conn.credentialsEncrypted = null;
      conn.updatedAt = nowIso;

      for (const linked of linkedAccountsById.values()) {
        if (linked.connectionId === conn.id && linked.revokedAt === null) {
          linked.revokedAt = nowIso;
          linked.autoSyncEnabled = false;
          linked.updatedAt = nowIso;
        }
      }

      state.appendAuditLog(input.userId, 'OPEN_FINANCE_CONSENT_REVOKED', input.ipHash);
      return {
        connectionId: conn.id,
        provider: conn.provider,
        externalItemId: conn.externalItemId,
        revokedAt: conn.revokedAt,
      };
    },

    async listSyncEvents(input: ListSyncEventsInput): Promise<OpenFinanceSyncEventRecord[]> {
      const membership = state.getActiveMembershipSync(input.workspaceId, input.userId);
      if (membership === null) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }

      if (input.connectionId !== undefined) {
        const conn = connectionsById.get(input.connectionId);
        if (
          conn === undefined ||
          conn.workspaceId !== input.workspaceId ||
          (conn.visibility === 'PRIVATE' && conn.ownerUserId !== input.userId)
        ) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
            'Open Finance connection not found',
          );
        }
      }

      const matched: OpenFinanceSyncEventRecord[] = [];
      for (const evt of syncEventsById.values()) {
        if (evt.workspaceId !== input.workspaceId) {
          continue;
        }
        if (input.connectionId !== undefined && evt.connectionId !== input.connectionId) {
          continue;
        }
        const conn = connectionsById.get(evt.connectionId);
        if (
          conn === undefined ||
          (conn.visibility === 'PRIVATE' && conn.ownerUserId !== input.userId)
        ) {
          continue;
        }
        matched.push({ ...evt });
      }

      matched.sort((a, b) => {
        if (a.receivedAt !== b.receivedAt) return b.receivedAt.localeCompare(a.receivedAt);
        return b.id.localeCompare(a.id);
      });
      return matched.slice(0, input.limit);
    },

    async hasProcessedWebhookEvent(
      provider: OpenFinanceProvider,
      externalEventId: string,
    ): Promise<boolean> {
      return syncEventKeySet.has(eventKey(provider, externalEventId));
    },

    async findActiveConnectionByProviderItem(
      provider: OpenFinanceProvider,
      externalItemId: string,
    ): Promise<OpenFinanceConnectionRecord | null> {
      const conn = findActiveConnectionByProviderItemSync(provider, externalItemId);
      return conn !== null ? hydrateConnection(conn) : null;
    },

    async processWebhookEvent(
      input: ProcessWebhookEventInput,
    ): Promise<ProcessWebhookEventResult> {
      const key = eventKey(input.provider, input.externalEventId);
      if (syncEventKeySet.has(key)) {
        return {
          status: 'IGNORED_DUPLICATE',
          eventId: input.externalEventId,
        };
      }

      const conn = findActiveConnectionByProviderItemSync(input.provider, input.externalItemId);
      if (conn === null) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Active Open Finance connection not found for webhook item',
        );
      }

      syncEventKeySet.add(key);
      const nowIso = new Date().toISOString();
      const evt: MutableSyncEvent = {
        id: crypto.randomUUID(),
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        provider: input.provider,
        externalEventId: input.externalEventId,
        eventType: input.eventType,
        payloadHash: input.payloadHash,
        status: 'RECEIVED',
        transactionsIngested: 0,
        transactionsDeduplicated: 0,
        accountsUpdated: 0,
        reservesUpdated: 0,
        errorCode: null,
        receivedAt: nowIso,
        processedAt: null,
      };
      syncEventsById.set(evt.id, evt);

      if (input.eventType === 'CONSENT_REVOKED') {
        conn.status = 'REVOKED';
        conn.revokedAt = conn.revokedAt ?? nowIso;
        conn.revokeReason = 'PROVIDER_REVOKED';
        conn.credentialsEncrypted = null;
        conn.updatedAt = nowIso;
        for (const linked of linkedAccountsById.values()) {
          if (linked.connectionId === conn.id && linked.revokedAt === null) {
            linked.revokedAt = nowIso;
            linked.autoSyncEnabled = false;
            linked.updatedAt = nowIso;
          }
        }
        evt.status = 'PROCESSED';
        evt.processedAt = nowIso;
        state.appendAuditLog(conn.ownerUserId, 'OPEN_FINANCE_CONSENT_REVOKED', input.ipHash);
        state.appendAuditLog(conn.ownerUserId, 'OPEN_FINANCE_WEBHOOK_PROCESSED', input.ipHash);
        return {
          status: 'PROCESSED',
          eventId: input.externalEventId,
        };
      }

      if (input.eventType === 'CONSENT_EXPIRING') {
        conn.status = 'EXPIRING_SOON';
        conn.updatedAt = nowIso;
        evt.status = 'PROCESSED';
        evt.processedAt = nowIso;
        state.appendAuditLog(conn.ownerUserId, 'OPEN_FINANCE_WEBHOOK_PROCESSED', input.ipHash);
        return {
          status: 'PROCESSED',
          eventId: input.externalEventId,
        };
      }

      if (input.snapshot === undefined) {
        evt.status = 'PROCESSED';
        evt.processedAt = nowIso;
        state.appendAuditLog(conn.ownerUserId, 'OPEN_FINANCE_WEBHOOK_PROCESSED', input.ipHash);
        return {
          status: 'PROCESSED',
          eventId: input.externalEventId,
        };
      }

      const syncSummary = await applySnapshot(conn, conn.ownerUserId, input.snapshot, undefined);
      evt.status = 'PROCESSED';
      evt.transactionsIngested = syncSummary.transactionsIngested;
      evt.transactionsDeduplicated = syncSummary.transactionsDeduplicated;
      evt.accountsUpdated = syncSummary.accountsUpdated;
      evt.reservesUpdated = syncSummary.reservesUpdated;
      evt.processedAt = new Date().toISOString();

      state.appendAuditLog(conn.ownerUserId, 'OPEN_FINANCE_WEBHOOK_PROCESSED', input.ipHash);
      return {
        status: 'PROCESSED',
        eventId: input.externalEventId,
        syncSummary,
      };
    },

    async recordRejectedWebhookAudit(input): Promise<void> {
      if (input.externalItemId === null) {
        return;
      }
      for (const conn of connectionsById.values()) {
        if (conn.provider === input.provider && conn.externalItemId === input.externalItemId) {
          state.appendAuditLog(conn.ownerUserId, 'OPEN_FINANCE_WEBHOOK_REJECTED', input.ipHash);
          return;
        }
      }
    },
  };
}
