import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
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
import type { ExternalBankAccountSnapshot } from '../security/open-finance-provider';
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
  parseSafeBigIntCents,
  type AccountSubtype,
  type AccountType,
  type Visibility,
  type WorkspaceRole,
} from './types';

interface PgErrorLike {
  readonly code?: string;
  readonly constraint?: string;
  readonly message?: string;
}

function asPgError(err: unknown): PgErrorLike | null {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return err as PgErrorLike;
  }
  return null;
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoTimestamp(value: Date | string | null): string | null {
  return value === null ? null : toIsoTimestamp(value);
}

interface RawConnectionRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly provider: OpenFinanceProvider;
  readonly institution_code: string;
  readonly institution_name: string;
  readonly external_item_id: string | null;
  readonly external_consent_id: string | null;
  readonly consent_scopes: string[];
  readonly status: OpenFinanceConnectionStatus;
  readonly credentials_encrypted: string | null;
  readonly consent_granted_at: Date | string | null;
  readonly consent_expires_at: Date | string | null;
  readonly last_synced_at: Date | string | null;
  readonly last_sync_error: string | null;
  readonly revoked_at: Date | string | null;
  readonly revoke_reason: OpenFinanceRevokeReason | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawLinkedAccountRow {
  readonly id: string;
  readonly connection_id: string;
  readonly workspace_id: string;
  readonly external_account_id: string;
  readonly external_type: OpenFinanceExternalAccountType;
  readonly external_subtype: string;
  readonly product_name: string;
  readonly mask: string | null;
  readonly currency: string;
  readonly external_balance_cents: string | number;
  readonly credit_limit_cents: string | number | null;
  readonly statement_due_date: string | null;
  readonly yield_rate_bps: number | null;
  readonly liquidity_type: OpenFinanceLiquidityType;
  readonly qg_account_id: string | null;
  readonly qg_card_id: string | null;
  readonly mapped_bucket_id: string | null;
  readonly mapped_plan_note_id: string | null;
  readonly mapped_plan_horizon: OpenFinancePlanHorizon | null;
  readonly auto_sync_enabled: boolean;
  readonly last_balance_synced_at: Date | string | null;
  readonly revoked_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawSyncEventRow {
  readonly id: string;
  readonly connection_id: string;
  readonly workspace_id: string;
  readonly provider: OpenFinanceProvider;
  readonly external_event_id: string;
  readonly event_type: OpenFinanceEventType;
  readonly payload_hash: string;
  readonly status: OpenFinanceSyncEventStatus;
  readonly transactions_ingested: number;
  readonly transactions_deduplicated: number;
  readonly accounts_updated: number;
  readonly reserves_updated: number;
  readonly error_code: string | null;
  readonly received_at: Date | string;
  readonly processed_at: Date | string | null;
}

function mapLinkedAccountRow(row: RawLinkedAccountRow): OpenFinanceLinkedAccountRecord {
  return {
    id: row.id,
    connectionId: row.connection_id,
    workspaceId: row.workspace_id,
    externalAccountId: row.external_account_id,
    externalType: row.external_type,
    externalSubtype: row.external_subtype,
    productName: row.product_name,
    mask: row.mask,
    currency: row.currency.trim(),
    externalBalanceCents: parseSafeBigIntCents(
      row.external_balance_cents,
      'external_balance_cents',
    ),
    creditLimitCents:
      row.credit_limit_cents !== null
        ? parseSafeBigIntCents(row.credit_limit_cents, 'credit_limit_cents')
        : null,
    statementDueDate: row.statement_due_date,
    yieldRateBps: row.yield_rate_bps !== null ? Number(row.yield_rate_bps) : null,
    liquidityType: row.liquidity_type,
    qgAccountId: row.qg_account_id,
    qgCardId: row.qg_card_id,
    mappedBucketId: row.mapped_bucket_id,
    mappedPlanNoteId: row.mapped_plan_note_id,
    mappedPlanHorizon: row.mapped_plan_horizon,
    autoSyncEnabled: row.auto_sync_enabled,
    lastBalanceSyncedAt: toNullableIsoTimestamp(row.last_balance_synced_at),
    revokedAt: toNullableIsoTimestamp(row.revoked_at),
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
  };
}

function mapConnectionRow(
  row: RawConnectionRow,
  linkedAccounts: readonly OpenFinanceLinkedAccountRecord[],
): OpenFinanceConnectionRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    provider: row.provider,
    institutionCode: row.institution_code,
    institutionName: row.institution_name,
    externalItemId: row.external_item_id,
    externalConsentId: row.external_consent_id,
    consentScopes: Array.isArray(row.consent_scopes) ? [...row.consent_scopes] : [],
    status: row.status,
    credentialsEncrypted: row.credentials_encrypted,
    consentGrantedAt: toNullableIsoTimestamp(row.consent_granted_at),
    consentExpiresAt: toNullableIsoTimestamp(row.consent_expires_at),
    lastSyncedAt: toNullableIsoTimestamp(row.last_synced_at),
    lastSyncError: row.last_sync_error,
    revokedAt: toNullableIsoTimestamp(row.revoked_at),
    revokeReason: row.revoke_reason,
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
    linkedAccounts,
  };
}

function mapSyncEventRow(row: RawSyncEventRow): OpenFinanceSyncEventRecord {
  return {
    id: row.id,
    connectionId: row.connection_id,
    workspaceId: row.workspace_id,
    provider: row.provider,
    externalEventId: row.external_event_id,
    eventType: row.event_type,
    payloadHash: row.payload_hash,
    status: row.status,
    transactionsIngested: Number(row.transactions_ingested),
    transactionsDeduplicated: Number(row.transactions_deduplicated),
    accountsUpdated: Number(row.accounts_updated),
    reservesUpdated: Number(row.reserves_updated),
    errorCode: row.error_code,
    receivedAt: toIsoTimestamp(row.received_at),
    processedAt: toNullableIsoTimestamp(row.processed_at),
  };
}

const LINKED_ACCOUNT_SELECT_COLUMNS = `
  id, connection_id, workspace_id, external_account_id, external_type,
  external_subtype, product_name, mask, currency, external_balance_cents,
  credit_limit_cents, to_char(statement_due_date, 'YYYY-MM-DD') AS statement_due_date,
  yield_rate_bps, liquidity_type, qg_account_id, qg_card_id,
  mapped_bucket_id, mapped_plan_note_id, mapped_plan_horizon,
  auto_sync_enabled, last_balance_synced_at, revoked_at, created_at, updated_at
`;

async function queryActiveMembershipRole(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceRole | null> {
  const res = await queryable.query<{ role: WorkspaceRole }>(
    `SELECT role
       FROM public.workspace_members
      WHERE workspace_id = $1
        AND user_id = $2
        AND status = 'ACTIVE'`,
    [workspaceId, userId],
  );
  return res.rows[0]?.role ?? null;
}

async function fetchLinkedAccountsByConnectionIds(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  connectionIds: readonly string[],
): Promise<Map<string, OpenFinanceLinkedAccountRecord[]>> {
  const map = new Map<string, OpenFinanceLinkedAccountRecord[]>();
  if (connectionIds.length === 0) {
    return map;
  }

  const res = await queryable.query<RawLinkedAccountRow>(
    `SELECT ${LINKED_ACCOUNT_SELECT_COLUMNS}
       FROM public.open_finance_linked_accounts
      WHERE connection_id = ANY($1::uuid[])
      ORDER BY external_type ASC, product_name ASC, id ASC`,
    [connectionIds],
  );

  for (const row of res.rows) {
    const mapped = mapLinkedAccountRow(row);
    const list = map.get(mapped.connectionId) ?? [];
    list.push(mapped);
    map.set(mapped.connectionId, list);
  }

  return map;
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

async function ensureWorkspaceAccount(
  client: PoolClient,
  input: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly visibility: Visibility;
    readonly type: AccountType;
    readonly subtype: AccountSubtype;
    readonly currency: string;
    readonly preferredName: string;
    readonly disambiguationTag?: string;
  },
): Promise<string> {
  const baseName = sanitizeOpenFinanceString(input.preferredName, 100) || 'Conta Open Finance';
  const candidates = [baseName];
  if (input.disambiguationTag) {
    const tagged = `${baseName.slice(0, 84)} (${input.disambiguationTag.slice(0, 12)})`.trim();
    candidates.push(tagged);
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate =
      candidates[attempt] ??
      `${baseName.slice(0, 88)} #${attempt + 1}`.trim();

    const existingRes =
      input.visibility === 'PRIVATE'
        ? await client.query<{ id: string; type: AccountType; currency: string }>(
            `SELECT id, type, currency
               FROM public.accounts
              WHERE workspace_id = $1
                AND owner_user_id = $2
                AND visibility = 'PRIVATE'
                AND is_archived = false
                AND lower(trim(name)) = lower(trim($3))
              LIMIT 1`,
            [input.workspaceId, input.ownerUserId, candidate],
          )
        : await client.query<{ id: string; type: AccountType; currency: string }>(
            `SELECT id, type, currency
               FROM public.accounts
              WHERE workspace_id = $1
                AND visibility = 'SHARED'
                AND is_archived = false
                AND lower(trim(name)) = lower(trim($2))
              LIMIT 1`,
            [input.workspaceId, candidate],
          );

    const existing = existingRes.rows[0];
    if (existing !== undefined) {
      if (existing.type === input.type && existing.currency.trim() === input.currency) {
        return existing.id;
      }
      continue;
    }

    const insertRes = await client.query<{ id: string }>(
      `INSERT INTO public.accounts (
         workspace_id, owner_user_id, name, type, subtype, currency, visibility
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        input.workspaceId,
        input.ownerUserId,
        candidate,
        input.type,
        input.subtype,
        input.currency,
        input.visibility,
      ],
    );
    const createdId = insertRes.rows[0]?.id;
    if (createdId !== undefined) {
      return createdId;
    }
  }

  throw new HttpError(
    500,
    'INTERNAL_SERVER_ERROR',
    'Failed to provision Open Finance QG Bank account',
  );
}

async function applySnapshotWithinTx(
  client: PoolClient,
  conn: RawConnectionRow,
  actorUserId: string,
  snapshot: SyncConnectionSnapshotInput['snapshot'],
  credentialsEncrypted: string | null | undefined,
): Promise<{
  readonly updatedConn: RawConnectionRow;
  readonly linkedAccounts: OpenFinanceLinkedAccountRecord[];
  readonly syncSummary: OpenFinanceSyncSummary;
}> {
  const now = new Date();
  const health = computeConsentHealth('CONNECTED', snapshot.consentExpiresAt, now);
  const nextStatus: OpenFinanceConnectionStatus =
    health.health === 'EXPIRED'
      ? 'EXPIRED'
      : health.health === 'EXPIRING_SOON'
        ? 'EXPIRING_SOON'
        : 'CONNECTED';

  const connUpdateRes = await client.query<RawConnectionRow>(
    `UPDATE public.open_finance_connections
        SET external_item_id = $2,
            external_consent_id = COALESCE($3, external_consent_id),
            credentials_encrypted = COALESCE($4, credentials_encrypted),
            consent_granted_at = COALESCE(consent_granted_at, now()),
            consent_expires_at = $5::timestamptz,
            status = $6,
            last_synced_at = now(),
            last_sync_error = NULL,
            updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [
      conn.id,
      snapshot.externalItemId,
      snapshot.externalConsentId,
      credentialsEncrypted ?? null,
      snapshot.consentExpiresAt,
      nextStatus,
    ],
  );
  const updatedConn = connUpdateRes.rows[0]!;

  // Fetch existing active linked accounts for this connection
  const existingLinkedRes = await client.query<RawLinkedAccountRow>(
    `SELECT ${LINKED_ACCOUNT_SELECT_COLUMNS}
       FROM public.open_finance_linked_accounts
      WHERE connection_id = $1
        AND revoked_at IS NULL`,
    [conn.id],
  );
  const linkedByExtId = new Map<string, OpenFinanceLinkedAccountRecord>();
  for (const row of existingLinkedRes.rows) {
    const mapped = mapLinkedAccountRow(row);
    linkedByExtId.set(mapped.externalAccountId, mapped);
  }

  let accountsUpdated = 0;
  let reservesUpdated = 0;

  for (const acct of snapshot.accounts) {
    const sanitizedProductName =
      sanitizeOpenFinanceString(acct.productName, 140) || 'Conta Open Finance';
    const sanitizedSubtype =
      sanitizeOpenFinanceString(acct.externalSubtype, 64) || 'OTHER';
    const mask =
      acct.mask !== null && acct.mask.trim().length > 0
        ? acct.mask.trim().slice(0, 16)
        : null;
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

    const existing = linkedByExtId.get(acct.externalAccountId);
    if (existing !== undefined) {
      const updatedRes = await client.query<RawLinkedAccountRow>(
        `UPDATE public.open_finance_linked_accounts
            SET external_type = $2,
                external_subtype = $3,
                product_name = $4,
                mask = $5,
                currency = $6,
                external_balance_cents = $7,
                credit_limit_cents = $8,
                statement_due_date = $9::date,
                yield_rate_bps = $10,
                liquidity_type = $11,
                last_balance_synced_at = now(),
                updated_at = now()
          WHERE id = $1
          RETURNING ${LINKED_ACCOUNT_SELECT_COLUMNS}`,
        [
          existing.id,
          acct.externalType,
          sanitizedSubtype,
          sanitizedProductName,
          mask,
          currency,
          acct.externalBalanceCents,
          creditLimitCents,
          acct.statementDueDate,
          yieldRateBps,
          acct.liquidityType,
        ],
      );
      if (updatedRes.rows[0] !== undefined) {
        linkedByExtId.set(acct.externalAccountId, mapLinkedAccountRow(updatedRes.rows[0]));
      }
    } else {
      let qgAccountId: string | null = null;
      if (acct.externalType !== 'CREDIT_CARD') {
        const accountName = buildAutoAccountName(conn.institution_name, sanitizedProductName);
        const assetSubtype: AccountSubtype =
          classification.recommendedAccountSubtype === 'CREDIT_CARD'
            ? 'OTHER'
            : classification.recommendedAccountSubtype;
        qgAccountId = await ensureWorkspaceAccount(client, {
          workspaceId: conn.workspace_id,
          ownerUserId: conn.owner_user_id,
          visibility: conn.visibility,
          type: 'ASSET',
          subtype: assetSubtype,
          currency,
          preferredName: accountName,
          disambiguationTag: mask ?? acct.externalAccountId.slice(-6),
        });
      }

      const insertedRes = await client.query<RawLinkedAccountRow>(
        `INSERT INTO public.open_finance_linked_accounts (
           connection_id, workspace_id, external_account_id, external_type,
           external_subtype, product_name, mask, currency, external_balance_cents,
           credit_limit_cents, statement_due_date, yield_rate_bps, liquidity_type,
           qg_account_id, last_balance_synced_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12, $13, $14, now())
         RETURNING ${LINKED_ACCOUNT_SELECT_COLUMNS}`,
        [
          conn.id,
          conn.workspace_id,
          acct.externalAccountId,
          acct.externalType,
          sanitizedSubtype,
          sanitizedProductName,
          mask,
          currency,
          acct.externalBalanceCents,
          creditLimitCents,
          acct.statementDueDate,
          yieldRateBps,
          acct.liquidityType,
          qgAccountId,
        ],
      );
      if (insertedRes.rows[0] !== undefined) {
        linkedByExtId.set(acct.externalAccountId, mapLinkedAccountRow(insertedRes.rows[0]));
      }
    }

    accountsUpdated += 1;
    if (classification.isReserveBox) {
      reservesUpdated += 1;
    }
  }

  // Lazy counter-account cache keyed by `${kind}:${currency}`
  const counterAccountCache = new Map<string, string>();
  async function getCounterAccountId(
    kind: 'INCOME' | 'EXPENSE' | 'EQUITY',
    currency: string,
  ): Promise<string> {
    const key = `${kind}:${currency}`;
    const cached = counterAccountCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const spec = buildCounterAccountName(kind, currency);
    const id = await ensureWorkspaceAccount(client, {
      workspaceId: conn.workspace_id,
      ownerUserId: conn.owner_user_id,
      visibility: conn.visibility,
      type: kind,
      subtype: spec.subtype,
      currency,
      preferredName: spec.name,
    });
    counterAccountCache.set(key, id);
    return id;
  }

  let transactionsIngested = 0;
  let transactionsDeduplicated = 0;
  const seenExtKeys = new Set<string>();
  const seenFpKeys = new Set<string>();

  for (const tx of snapshot.transactions) {
    if (!Number.isSafeInteger(tx.amountCents) || tx.amountCents === 0) {
      continue;
    }
    const linked = linkedByExtId.get(tx.externalAccountId);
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
    if (seenExtKeys.has(extKey) || seenFpKeys.has(fpKey)) {
      transactionsDeduplicated += 1;
      continue;
    }

    const dupCheck = await client.query<{ id: string }>(
      `SELECT id
         FROM public.open_finance_external_transactions
        WHERE linked_account_id = $1
          AND (external_tx_id = $2 OR fingerprint_hash = $3)
        LIMIT 1`,
      [linked.id, tx.externalTxId, fingerprintHash],
    );
    if (dupCheck.rows.length > 0) {
      transactionsDeduplicated += 1;
      seenExtKeys.add(extKey);
      seenFpKeys.add(fpKey);
      continue;
    }

    let ledgerTransactionId: string | null = null;
    let sanitizedDescription =
      sanitizeOpenFinanceString(tx.description, 200) || 'Open Finance entry';
    let sanitizedCounterparty =
      tx.counterparty !== null ? sanitizeOpenFinanceString(tx.counterparty, 120) || null : null;
    const sanitizedCategory =
      tx.category !== null ? sanitizeOpenFinanceString(tx.category, 64) || null : null;

    if (linked.qgAccountId !== null) {
      // Verify target QG account is active and matches tx currency before posting
      const acctCheck = await client.query<{
        id: string;
        currency: string;
        is_archived: boolean;
      }>(
        `SELECT id, currency, is_archived
           FROM public.accounts
          WHERE id = $1
            AND workspace_id = $2`,
        [linked.qgAccountId, conn.workspace_id],
      );
      const targetAcct = acctCheck.rows[0];
      if (
        targetAcct !== undefined &&
        !targetAcct.is_archived &&
        targetAcct.currency.trim() === currency
      ) {
        const incomeCounterId = await getCounterAccountId('INCOME', currency);
        const expenseCounterId = await getCounterAccountId('EXPENSE', currency);
        const built = buildOpenFinanceLedgerEntries({
          linkedAssetAccountId: targetAcct.id,
          incomeCounterAccountId: incomeCounterId,
          expenseCounterAccountId: expenseCounterId,
          amountCents: tx.amountCents,
          description: tx.description,
          counterparty: tx.counterparty,
        });
        sanitizedDescription = built.description;
        sanitizedCounterparty = built.counterparty;

        const idempotencyKey = `of:${linked.id.slice(0, 8)}:${fingerprintHash.slice(0, 48)}`;
        const requestHash = computeTransactionRequestHash({
          workspaceId: conn.workspace_id,
          effectiveDate: tx.postedDate,
          description: built.description,
          visibility: conn.visibility,
          reversalOfTransactionId: null,
          entries: built.entries,
        });

        const txInsertRes = await client.query<{ id: string }>(
          `INSERT INTO public.ledger_transactions (
             workspace_id, owner_user_id, idempotency_key, request_hash,
             currency, effective_date, description, visibility, reversal_of_transaction_id
           )
           VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, NULL)
           RETURNING id`,
          [
            conn.workspace_id,
            conn.owner_user_id,
            idempotencyKey,
            requestHash,
            currency,
            tx.postedDate,
            built.description,
            conn.visibility,
          ],
        );
        ledgerTransactionId = txInsertRes.rows[0]?.id ?? null;

        if (ledgerTransactionId !== null) {
          for (const entry of built.entries) {
            await client.query(
              `INSERT INTO public.ledger_entries (
                 workspace_id, transaction_id, account_id, currency, amount_cents, memo
               )
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [
                conn.workspace_id,
                ledgerTransactionId,
                entry.accountId,
                currency,
                entry.amountCents,
                entry.memo,
              ],
            );
          }

          if (sanitizedCategory !== null || sanitizedCounterparty !== null) {
            await client.query(
              `INSERT INTO public.transaction_metadata (
                 transaction_id, workspace_id, category, counterparty, updated_by_user_id
               )
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (transaction_id) DO NOTHING`,
              [
                ledgerTransactionId,
                conn.workspace_id,
                sanitizedCategory,
                sanitizedCounterparty,
                actorUserId,
              ],
            );
          }
        }
      }
    }

    await client.query(
      `INSERT INTO public.open_finance_external_transactions (
         workspace_id, linked_account_id, external_tx_id, fingerprint_hash,
         ledger_transaction_id, posted_date, amount_cents, currency,
         description_sanitized, counterparty, category, raw_status
       )
       VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10, $11, $12)`,
      [
        conn.workspace_id,
        linked.id,
        tx.externalTxId,
        fingerprintHash,
        ledgerTransactionId,
        tx.postedDate,
        tx.amountCents,
        currency,
        sanitizedDescription,
        sanitizedCounterparty,
        sanitizedCategory,
        tx.rawStatus,
      ],
    );

    seenExtKeys.add(extKey);
    seenFpKeys.add(fpKey);
    transactionsIngested += 1;
  }

  const allLinked = [...linkedByExtId.values()].sort((a, b) => {
    if (a.externalType !== b.externalType) return a.externalType.localeCompare(b.externalType);
    if (a.productName !== b.productName) return a.productName.localeCompare(b.productName);
    return a.id.localeCompare(b.id);
  });

  return {
    updatedConn,
    linkedAccounts: allLinked,
    syncSummary: {
      accountsUpdated,
      reservesUpdated,
      transactionsIngested,
      transactionsDeduplicated,
    },
  };
}

function buildAutoAccountName(institutionName: string, productName: string): string {
  const inst = sanitizeOpenFinanceString(institutionName, 40);
  const prod = sanitizeOpenFinanceString(productName, 80);
  if (inst.length > 0 && !prod.toLowerCase().includes(inst.toLowerCase())) {
    return `${inst} — ${prod}`.slice(0, 100).trim();
  }
  return (prod || inst || 'Conta Open Finance').slice(0, 100).trim();
}

export function createPgM9OpenFinanceRepository(
  resolvePool: () => Pool,
): OpenFinanceRepository {
  return {
    async assertWorkspaceWriteAccess(workspaceId: string, userId: string): Promise<void> {
      const role = await queryActiveMembershipRole(resolvePool(), workspaceId, userId);
      if (role === null) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }
      if (role === 'VIEWER') {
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
      return withTransaction(async (client) => {
        const role = await queryActiveMembershipRole(client, input.workspaceId, input.ownerUserId);
        if (role === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot connect Open Finance institutions',
          );
        }

        const sanitizedInstName =
          sanitizeOpenFinanceString(input.institutionName, 120) || input.institutionCode;

        const res = await client.query<RawConnectionRow>(
          `INSERT INTO public.open_finance_connections (
             id, workspace_id, owner_user_id, visibility, provider,
             institution_code, institution_name, external_consent_id,
             consent_scopes, status, credentials_encrypted
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], 'PENDING_CONSENT', $10)
           RETURNING *`,
          [
            input.id,
            input.workspaceId,
            input.ownerUserId,
            input.visibility,
            input.provider,
            input.institutionCode,
            sanitizedInstName,
            input.externalConsentId,
            [...input.consentScopes],
            input.credentialsEncrypted,
          ],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'OPEN_FINANCE_CONSENT_STARTED', $2)`,
          [input.ownerUserId, input.ipHash],
        );

        const row = res.rows[0];
        if (row === undefined) {
          throw new HttpError(
            500,
            'INTERNAL_SERVER_ERROR',
            'Failed to create Open Finance connection',
          );
        }
        return mapConnectionRow(row, []);
      }, resolvePool());
    },

    async getConnectionForActor(
      input: GetConnectionForActorInput,
    ): Promise<ConnectionWithActorRole> {
      const pool = resolvePool();
      const res = await pool.query<RawConnectionRow>(
        `SELECT * FROM public.open_finance_connections WHERE id = $1`,
        [input.connectionId],
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }

      const role = await queryActiveMembershipRole(pool, row.workspace_id, input.userId);
      if (
        role === null ||
        (row.visibility === 'PRIVATE' && row.owner_user_id !== input.userId)
      ) {
        throw new HttpError(
          404,
          OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
          'Open Finance connection not found',
        );
      }

      if (input.requireWriteRole && role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot modify Open Finance connections',
        );
      }

      const linkedMap = await fetchLinkedAccountsByConnectionIds(pool, [row.id]);
      return {
        connection: mapConnectionRow(row, linkedMap.get(row.id) ?? []),
        role,
      };
    },

    async listConnections(input: ListConnectionsInput): Promise<OpenFinanceConnectionRecord[]> {
      const pool = resolvePool();
      const role = await queryActiveMembershipRole(pool, input.workspaceId, input.userId);
      if (role === null) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }

      const res = await pool.query<RawConnectionRow>(
        `SELECT *
           FROM public.open_finance_connections
          WHERE workspace_id = $1
            AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))
            AND ($3::boolean = true OR status <> 'REVOKED')
          ORDER BY created_at DESC, id DESC`,
        [input.workspaceId, input.userId, input.includeRevoked],
      );

      const ids = res.rows.map((r) => r.id);
      const linkedMap = await fetchLinkedAccountsByConnectionIds(pool, ids);
      return res.rows.map((row) => mapConnectionRow(row, linkedMap.get(row.id) ?? []));
    },

    async syncConnectionSnapshot(
      input: SyncConnectionSnapshotInput,
    ): Promise<SyncConnectionResult> {
      try {
        return await withTransaction(async (client) => {
          const connRes = await client.query<RawConnectionRow>(
            `SELECT *
               FROM public.open_finance_connections
              WHERE id = $1
                FOR UPDATE`,
            [input.connectionId],
          );
          const conn = connRes.rows[0];
          if (conn === undefined) {
            throw new HttpError(
              404,
              OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
              'Open Finance connection not found',
            );
          }

          const role = await queryActiveMembershipRole(client, conn.workspace_id, input.actorUserId);
          if (
            role === null ||
            (conn.visibility === 'PRIVATE' && conn.owner_user_id !== input.actorUserId)
          ) {
            throw new HttpError(
              404,
              OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
              'Open Finance connection not found',
            );
          }

          if (role === 'VIEWER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'VIEWER members cannot sync Open Finance connections',
            );
          }

          if (conn.status === 'REVOKED' || conn.revoked_at !== null) {
            throw new HttpError(
              422,
              OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
              'Cannot sync a revoked Open Finance connection',
            );
          }

          // Guard against binding an external_item_id already held by another active connection
          const conflictRes = await client.query<{ id: string }>(
            `SELECT id
               FROM public.open_finance_connections
              WHERE provider = $1
                AND external_item_id = $2
                AND revoked_at IS NULL
                AND id <> $3
              LIMIT 1`,
            [conn.provider, input.snapshot.externalItemId, conn.id],
          );
          if (conflictRes.rows.length > 0) {
            throw new HttpError(
              409,
              OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_MAPPING_CONFLICT,
              'This Open Finance bank item is already linked to another active connection',
            );
          }

          const { updatedConn, linkedAccounts, syncSummary } = await applySnapshotWithinTx(
            client,
            conn,
            input.actorUserId,
            input.snapshot,
            input.credentialsEncrypted,
          );

          await client.query(
            `INSERT INTO public.open_finance_sync_events (
               connection_id, workspace_id, provider, external_event_id,
               event_type, payload_hash, status,
               transactions_ingested, transactions_deduplicated,
               accounts_updated, reserves_updated, processed_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, 'PROCESSED', $7, $8, $9, $10, now())`,
            [
              conn.id,
              conn.workspace_id,
              conn.provider,
              input.externalEventId,
              input.eventType,
              input.payloadHash,
              syncSummary.transactionsIngested,
              syncSummary.transactionsDeduplicated,
              syncSummary.accountsUpdated,
              syncSummary.reservesUpdated,
            ],
          );

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, $2, $3)`,
            [
              input.actorUserId,
              input.isInitialCompletion ? 'OPEN_FINANCE_CONNECTED' : 'OPEN_FINANCE_SYNCED',
              input.ipHash,
            ],
          );

          return {
            connection: mapConnectionRow(updatedConn, linkedAccounts),
            syncSummary,
          };
        }, resolvePool());
      } catch (err) {
        if (err instanceof HttpError) {
          throw err;
        }
        const pgErr = asPgError(err);
        if (
          pgErr?.code === '23505' &&
          pgErr.constraint === 'uq_open_finance_connections_provider_item_active'
        ) {
          throw new HttpError(
            409,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_MAPPING_CONFLICT,
            'This Open Finance bank item is already linked to another active connection',
          );
        }
        throw err;
      }
    },

    async updateLinkedAccountMapping(
      input: UpdateLinkedAccountMappingInput,
    ): Promise<OpenFinanceLinkedAccountRecord> {
      return withTransaction(async (client) => {
        const linkedRes = await client.query<RawLinkedAccountRow>(
          `SELECT ${LINKED_ACCOUNT_SELECT_COLUMNS}
             FROM public.open_finance_linked_accounts
            WHERE id = $1
              FOR UPDATE`,
          [input.linkedAccountId],
        );
        const linkedRow = linkedRes.rows[0];
        if (linkedRow === undefined || linkedRow.revoked_at !== null) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND,
            'Linked Open Finance account not found',
          );
        }

        const connRes = await client.query<RawConnectionRow>(
          `SELECT *
             FROM public.open_finance_connections
            WHERE id = $1
              AND workspace_id = $2`,
          [linkedRow.connection_id, linkedRow.workspace_id],
        );
        const conn = connRes.rows[0];
        if (conn === undefined) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND,
            'Linked Open Finance account not found',
          );
        }

        const role = await queryActiveMembershipRole(client, conn.workspace_id, input.userId);
        if (
          role === null ||
          (conn.visibility === 'PRIVATE' && conn.owner_user_id !== input.userId)
        ) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND,
            'Linked Open Finance account not found',
          );
        }

        if (role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot update Open Finance account mappings',
          );
        }

        if (conn.status === 'REVOKED' || conn.revoked_at !== null) {
          throw new HttpError(
            422,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
            'Cannot update mapping on a revoked Open Finance connection',
          );
        }

        if (input.qgAccountId !== undefined && input.qgAccountId !== null) {
          const acctRes = await client.query<{
            id: string;
            workspace_id: string;
            owner_user_id: string;
            visibility: Visibility;
            is_archived: boolean;
          }>(
            `SELECT id, workspace_id, owner_user_id, visibility, is_archived
               FROM public.accounts
              WHERE id = $1
                AND workspace_id = $2`,
            [input.qgAccountId, conn.workspace_id],
          );
          const acct = acctRes.rows[0];
          if (
            acct === undefined ||
            (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.userId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
          }
          if (acct.is_archived) {
            throw new HttpError(
              422,
              'ARCHIVED_ACCOUNT',
              'Cannot map Open Finance account to an archived QG Bank account',
            );
          }
          if (
            (conn.visibility === 'SHARED' && acct.visibility === 'PRIVATE') ||
            (acct.visibility === 'PRIVATE' && acct.owner_user_id !== conn.owner_user_id)
          ) {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'Open Finance connection visibility conflicts with referenced account visibility',
            );
          }
        }

        if (input.mappedBucketId !== undefined && input.mappedBucketId !== null) {
          const bucketRes = await client.query<{
            id: string;
            owner_user_id: string;
            visibility: Visibility;
            is_active: boolean;
          }>(
            `SELECT id, owner_user_id, visibility, is_active
               FROM public.allocation_buckets
              WHERE id = $1
                AND workspace_id = $2
                AND is_active = true`,
            [input.mappedBucketId, conn.workspace_id],
          );
          const bucket = bucketRes.rows[0];
          if (
            bucket === undefined ||
            (bucket.visibility === 'PRIVATE' && bucket.owner_user_id !== input.userId)
          ) {
            throw new HttpError(404, 'BUCKET_NOT_FOUND', 'Allocation bucket not found');
          }
          if (
            (conn.visibility === 'SHARED' && bucket.visibility === 'PRIVATE') ||
            (bucket.visibility === 'PRIVATE' && bucket.owner_user_id !== conn.owner_user_id)
          ) {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'Open Finance connection visibility conflicts with referenced allocation bucket visibility',
            );
          }
        }

        if (input.mappedPlanNoteId !== undefined && input.mappedPlanNoteId !== null) {
          const noteRes = await client.query<{
            id: string;
            author_user_id: string;
            scope: 'personal' | 'family';
            ws_type: 'PERSONAL' | 'FAMILY';
            share_notes: boolean | null;
          }>(
            `SELECT fn.id, fn.author_user_id, fn.scope, w.type AS ws_type,
                    fws.share_notes
               FROM public.financial_notes fn
               JOIN public.workspaces w ON w.id = fn.workspace_id
               LEFT JOIN public.family_workspace_settings fws ON fws.workspace_id = fn.workspace_id
              WHERE fn.id = $1
                AND fn.workspace_id = $2
                AND fn.is_active = true`,
            [input.mappedPlanNoteId, conn.workspace_id],
          );
          const note = noteRes.rows[0];
          const noteVisibleToCaller =
            note !== undefined &&
            ((note.scope === 'personal' && note.author_user_id === input.userId) ||
              (note.scope === 'family' &&
                note.ws_type === 'FAMILY' &&
                ((note.share_notes ?? true) || note.author_user_id === input.userId)));

          if (!noteVisibleToCaller || note === undefined) {
            throw new HttpError(404, 'NOTE_NOT_FOUND', 'Financial plan note not found');
          }
          if (
            (conn.visibility === 'SHARED' && note.scope === 'personal') ||
            (note.scope === 'personal' && note.author_user_id !== conn.owner_user_id)
          ) {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'Open Finance connection visibility conflicts with referenced plan note visibility',
            );
          }
        }

        const nextQgAccountId =
          input.qgAccountId !== undefined ? input.qgAccountId : linkedRow.qg_account_id;
        const nextMappedBucketId =
          input.mappedBucketId !== undefined ? input.mappedBucketId : linkedRow.mapped_bucket_id;
        const nextMappedPlanNoteId =
          input.mappedPlanNoteId !== undefined
            ? input.mappedPlanNoteId
            : linkedRow.mapped_plan_note_id;
        const nextMappedPlanHorizon =
          input.mappedPlanHorizon !== undefined
            ? input.mappedPlanHorizon
            : linkedRow.mapped_plan_horizon;
        const nextAutoSyncEnabled =
          input.autoSyncEnabled !== undefined
            ? input.autoSyncEnabled
            : linkedRow.auto_sync_enabled;

        const updatedRes = await client.query<RawLinkedAccountRow>(
          `UPDATE public.open_finance_linked_accounts
              SET qg_account_id = $2,
                  mapped_bucket_id = $3,
                  mapped_plan_note_id = $4,
                  mapped_plan_horizon = $5,
                  auto_sync_enabled = $6,
                  updated_at = now()
            WHERE id = $1
            RETURNING ${LINKED_ACCOUNT_SELECT_COLUMNS}`,
          [
            linkedRow.id,
            nextQgAccountId,
            nextMappedBucketId,
            nextMappedPlanNoteId,
            nextMappedPlanHorizon,
            nextAutoSyncEnabled,
          ],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'OPEN_FINANCE_MAPPING_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        return mapLinkedAccountRow(updatedRes.rows[0]!);
      }, resolvePool());
    },

    async prepareConnectionRenewal(
      input: PrepareConnectionRenewalInput,
    ): Promise<OpenFinanceConnectionRecord> {
      return withTransaction(async (client) => {
        const connRes = await client.query<RawConnectionRow>(
          `SELECT * FROM public.open_finance_connections WHERE id = $1 FOR UPDATE`,
          [input.connectionId],
        );
        const conn = connRes.rows[0];
        if (conn === undefined) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
            'Open Finance connection not found',
          );
        }

        const role = await queryActiveMembershipRole(client, conn.workspace_id, input.userId);
        if (
          role === null ||
          (conn.visibility === 'PRIVATE' && conn.owner_user_id !== input.userId)
        ) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
            'Open Finance connection not found',
          );
        }
        if (role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot renew Open Finance connections',
          );
        }
        if (conn.status === 'REVOKED' || conn.revoked_at !== null) {
          throw new HttpError(
            422,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
            'Cannot renew a revoked Open Finance connection',
          );
        }

        const updatedRes = await client.query<RawConnectionRow>(
          `UPDATE public.open_finance_connections
              SET external_consent_id = COALESCE($2, external_consent_id),
                  credentials_encrypted = COALESCE($3, credentials_encrypted),
                  updated_at = now()
            WHERE id = $1
            RETURNING *`,
          [conn.id, input.externalConsentId, input.credentialsEncrypted],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'OPEN_FINANCE_CONSENT_STARTED', $2)`,
          [input.userId, input.ipHash],
        );

        const linkedMap = await fetchLinkedAccountsByConnectionIds(client, [conn.id]);
        return mapConnectionRow(updatedRes.rows[0]!, linkedMap.get(conn.id) ?? []);
      }, resolvePool());
    },

    async revokeConnection(input: RevokeConnectionInput): Promise<RevokeConnectionResult> {
      return withTransaction(async (client) => {
        const connRes = await client.query<RawConnectionRow>(
          `SELECT * FROM public.open_finance_connections WHERE id = $1 FOR UPDATE`,
          [input.connectionId],
        );
        const conn = connRes.rows[0];
        if (conn === undefined) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
            'Open Finance connection not found',
          );
        }

        const role = await queryActiveMembershipRole(client, conn.workspace_id, input.userId);
        if (
          role === null ||
          (conn.visibility === 'PRIVATE' && conn.owner_user_id !== input.userId)
        ) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
            'Open Finance connection not found',
          );
        }
        if (role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot revoke Open Finance connections',
          );
        }

        const updatedRes = await client.query<{ revoked_at: Date | string }>(
          `UPDATE public.open_finance_connections
              SET status = 'REVOKED',
                  revoked_at = COALESCE(revoked_at, now()),
                  revoke_reason = COALESCE(revoke_reason, $2),
                  credentials_encrypted = NULL,
                  updated_at = now()
            WHERE id = $1
            RETURNING revoked_at`,
          [conn.id, input.revokeReason],
        );

        await client.query(
          `UPDATE public.open_finance_linked_accounts
              SET revoked_at = COALESCE(revoked_at, now()),
                  auto_sync_enabled = false,
                  updated_at = now()
            WHERE connection_id = $1
              AND revoked_at IS NULL`,
          [conn.id],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'OPEN_FINANCE_CONSENT_REVOKED', $2)`,
          [input.userId, input.ipHash],
        );

        return {
          connectionId: conn.id,
          provider: conn.provider,
          externalItemId: conn.external_item_id,
          revokedAt: toIsoTimestamp(updatedRes.rows[0]?.revoked_at ?? new Date()),
        };
      }, resolvePool());
    },

    async listSyncEvents(input: ListSyncEventsInput): Promise<OpenFinanceSyncEventRecord[]> {
      const pool = resolvePool();
      const role = await queryActiveMembershipRole(pool, input.workspaceId, input.userId);
      if (role === null) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }

      if (input.connectionId !== undefined) {
        const connCheck = await pool.query<{
          id: string;
          visibility: Visibility;
          owner_user_id: string;
        }>(
          `SELECT id, visibility, owner_user_id
             FROM public.open_finance_connections
            WHERE id = $1
              AND workspace_id = $2`,
          [input.connectionId, input.workspaceId],
        );
        const conn = connCheck.rows[0];
        if (
          conn === undefined ||
          (conn.visibility === 'PRIVATE' && conn.owner_user_id !== input.userId)
        ) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
            'Open Finance connection not found',
          );
        }
      }

      const params: unknown[] = [input.workspaceId, input.userId];
      let connClause = '';
      if (input.connectionId !== undefined) {
        params.push(input.connectionId);
        connClause = `AND e.connection_id = $${params.length}`;
      }
      params.push(input.limit);
      const limitPlaceholder = `$${params.length}`;

      const res = await pool.query<RawSyncEventRow>(
        `SELECT e.id, e.connection_id, e.workspace_id, e.provider, e.external_event_id,
                e.event_type, e.payload_hash, e.status,
                e.transactions_ingested, e.transactions_deduplicated,
                e.accounts_updated, e.reserves_updated, e.error_code,
                e.received_at, e.processed_at
           FROM public.open_finance_sync_events e
           JOIN public.open_finance_connections c
             ON c.id = e.connection_id
            AND c.workspace_id = e.workspace_id
          WHERE e.workspace_id = $1
            AND (c.visibility = 'SHARED' OR (c.visibility = 'PRIVATE' AND c.owner_user_id = $2))
            ${connClause}
          ORDER BY e.received_at DESC, e.id DESC
          LIMIT ${limitPlaceholder}`,
        params,
      );

      return res.rows.map(mapSyncEventRow);
    },

    async hasProcessedWebhookEvent(
      provider: OpenFinanceProvider,
      externalEventId: string,
    ): Promise<boolean> {
      const res = await resolvePool().query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1
             FROM public.open_finance_sync_events
            WHERE provider = $1
              AND external_event_id = $2
         ) AS exists`,
        [provider, externalEventId],
      );
      return res.rows[0]?.exists === true;
    },

    async findActiveConnectionByProviderItem(
      provider: OpenFinanceProvider,
      externalItemId: string,
    ): Promise<OpenFinanceConnectionRecord | null> {
      const pool = resolvePool();
      const res = await pool.query<RawConnectionRow>(
        `SELECT *
           FROM public.open_finance_connections
          WHERE provider = $1
            AND external_item_id = $2
            AND revoked_at IS NULL
          LIMIT 1`,
        [provider, externalItemId],
      );
      const row = res.rows[0];
      if (row === undefined) {
        return null;
      }
      const linkedMap = await fetchLinkedAccountsByConnectionIds(pool, [row.id]);
      return mapConnectionRow(row, linkedMap.get(row.id) ?? []);
    },

    async processWebhookEvent(
      input: ProcessWebhookEventInput,
    ): Promise<ProcessWebhookEventResult> {
      return withTransaction(async (client) => {
        // Fast idempotency check before locking connection
        const existingEvent = await client.query<{ id: string }>(
          `SELECT id
             FROM public.open_finance_sync_events
            WHERE provider = $1
              AND external_event_id = $2
            LIMIT 1`,
          [input.provider, input.externalEventId],
        );
        if (existingEvent.rows.length > 0) {
          return {
            status: 'IGNORED_DUPLICATE',
            eventId: input.externalEventId,
          };
        }

        const connRes = await client.query<RawConnectionRow>(
          `SELECT *
             FROM public.open_finance_connections
            WHERE provider = $1
              AND external_item_id = $2
              AND revoked_at IS NULL
              FOR UPDATE`,
          [input.provider, input.externalItemId],
        );
        const conn = connRes.rows[0];
        if (conn === undefined) {
          throw new HttpError(
            404,
            OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_NOT_FOUND,
            'Active Open Finance connection not found for webhook item',
          );
        }

        // Atomic deduplication claim via UNIQUE (provider, external_event_id)
        const insertEventRes = await client.query<{ id: string }>(
          `INSERT INTO public.open_finance_sync_events (
             connection_id, workspace_id, provider, external_event_id,
             event_type, payload_hash, status
           )
           VALUES ($1, $2, $3, $4, $5, $6, 'RECEIVED')
           ON CONFLICT (provider, external_event_id) DO NOTHING
           RETURNING id`,
          [
            conn.id,
            conn.workspace_id,
            input.provider,
            input.externalEventId,
            input.eventType,
            input.payloadHash,
          ],
        );
        const eventRowId = insertEventRes.rows[0]?.id;
        if (eventRowId === undefined) {
          return {
            status: 'IGNORED_DUPLICATE',
            eventId: input.externalEventId,
          };
        }

        if (input.eventType === 'CONSENT_REVOKED') {
          await client.query(
            `UPDATE public.open_finance_connections
                SET status = 'REVOKED',
                    revoked_at = COALESCE(revoked_at, now()),
                    revoke_reason = 'PROVIDER_REVOKED',
                    credentials_encrypted = NULL,
                    updated_at = now()
              WHERE id = $1`,
            [conn.id],
          );
          await client.query(
            `UPDATE public.open_finance_linked_accounts
                SET revoked_at = COALESCE(revoked_at, now()),
                    auto_sync_enabled = false,
                    updated_at = now()
              WHERE connection_id = $1
                AND revoked_at IS NULL`,
            [conn.id],
          );
          await client.query(
            `UPDATE public.open_finance_sync_events
                SET status = 'PROCESSED',
                    processed_at = now()
              WHERE id = $1`,
            [eventRowId],
          );
          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'OPEN_FINANCE_CONSENT_REVOKED', $2),
                    ($1, 'OPEN_FINANCE_WEBHOOK_PROCESSED', $2)`,
            [conn.owner_user_id, input.ipHash],
          );
          return {
            status: 'PROCESSED',
            eventId: input.externalEventId,
          };
        }

        if (input.eventType === 'CONSENT_EXPIRING') {
          await client.query(
            `UPDATE public.open_finance_connections
                SET status = 'EXPIRING_SOON',
                    updated_at = now()
              WHERE id = $1`,
            [conn.id],
          );
          await client.query(
            `UPDATE public.open_finance_sync_events
                SET status = 'PROCESSED',
                    processed_at = now()
              WHERE id = $1`,
            [eventRowId],
          );
          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'OPEN_FINANCE_WEBHOOK_PROCESSED', $2)`,
            [conn.owner_user_id, input.ipHash],
          );
          return {
            status: 'PROCESSED',
            eventId: input.externalEventId,
          };
        }

        if (input.snapshot === undefined) {
          await client.query(
            `UPDATE public.open_finance_sync_events
                SET status = 'PROCESSED',
                    processed_at = now()
              WHERE id = $1`,
            [eventRowId],
          );
          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'OPEN_FINANCE_WEBHOOK_PROCESSED', $2)`,
            [conn.owner_user_id, input.ipHash],
          );
          return {
            status: 'PROCESSED',
            eventId: input.externalEventId,
          };
        }

        const { syncSummary } = await applySnapshotWithinTx(
          client,
          conn,
          conn.owner_user_id,
          input.snapshot,
          undefined,
        );

        await client.query(
          `UPDATE public.open_finance_sync_events
              SET status = 'PROCESSED',
                  transactions_ingested = $2,
                  transactions_deduplicated = $3,
                  accounts_updated = $4,
                  reserves_updated = $5,
                  processed_at = now()
            WHERE id = $1`,
          [
            eventRowId,
            syncSummary.transactionsIngested,
            syncSummary.transactionsDeduplicated,
            syncSummary.accountsUpdated,
            syncSummary.reservesUpdated,
          ],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'OPEN_FINANCE_WEBHOOK_PROCESSED', $2)`,
          [conn.owner_user_id, input.ipHash],
        );

        return {
          status: 'PROCESSED',
          eventId: input.externalEventId,
          syncSummary,
        };
      }, resolvePool());
    },

    async recordRejectedWebhookAudit(input): Promise<void> {
      if (input.externalItemId === null) {
        return;
      }
      try {
        const pool = resolvePool();
        const connRes = await pool.query<{ owner_user_id: string }>(
          `SELECT owner_user_id
             FROM public.open_finance_connections
            WHERE provider = $1
              AND external_item_id = $2
            ORDER BY created_at DESC
            LIMIT 1`,
          [input.provider, input.externalItemId],
        );
        const ownerUserId = connRes.rows[0]?.owner_user_id;
        if (ownerUserId !== undefined) {
          await pool.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'OPEN_FINANCE_WEBHOOK_REJECTED', $2)`,
            [ownerUserId, input.ipHash],
          );
        }
      } catch {
        // Best-effort audit recording; never alter 401 webhook rejection semantics
      }
    },
  };
}

// Keep unused type import clean if needed
export type { ExternalBankAccountSnapshot };
