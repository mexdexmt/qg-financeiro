import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import { assertBalancedEntries, DomainMathError } from '../domain/money';
import { HttpError } from '../http/errors';
import { createPgM2Repositories } from './pg-m2-repository';
import { createPgM3Repositories } from './pg-m3-repository';
import { createPgM4Repositories } from './pg-m4-repository';
import { createPgM5Repositories } from './pg-m5-repository';
import {
  computeNormalSideBalance,
  isExactNegationMultiset,
  parseSafeBigIntCents,
  type AccountBalanceResult,
  type AccountRecord,
  type AccountSubtype,
  type AccountType,
  type CreateAccountInput,
  type CreateLedgerTransactionInput,
  type CreateLedgerTransactionResult,
  type LedgerEntryRecord,
  type LedgerTransactionRecord,
  type ListVisibleAccountsInput,
  type ListVisibleTransactionsInput,
  type ListVisibleTransactionsResult,
  type M1Repositories,
  type RegisterUserInput,
  type RegisterUserResult,
  type UserAuthState,
  type UserRecord,
  type Visibility,
  type WorkspaceMembership,
  type WorkspaceRole,
  type WorkspaceSummary,
  type WorkspaceType,
} from './types';

// Dedicated advisory lock key serializing single-user bootstrap registration (QG-SEC-005)
const BOOTSTRAP_REGISTRATION_LOCK_KEY = 714_202_602;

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

function mapPgCheckViolation(pgErr: PgErrorLike): HttpError {
  const msg = (pgErr.message ?? '').toLowerCase();
  if (msg.includes('archived account')) {
    return new HttpError(422, 'ARCHIVED_ACCOUNT', 'Cannot post ledger entry to an archived account');
  }
  if (msg.includes('already a reversal')) {
    return new HttpError(
      422,
      'REVERSAL_OF_REVERSAL_FORBIDDEN',
      'Cannot reverse a transaction that is already a reversal',
    );
  }
  if (msg.includes('visibility') || msg.includes('private account')) {
    return new HttpError(
      422,
      'VISIBILITY_MISMATCH',
      'Transaction visibility conflicts with referenced account or target transaction',
    );
  }
  if (msg.includes('currency')) {
    return new HttpError(
      422,
      'CURRENCY_MISMATCH',
      'All accounts in a ledger transaction must share the same currency',
    );
  }
  if (msg.includes('unbalanced')) {
    return new HttpError(
      422,
      'UNBALANCED_LEDGER_ENTRIES',
      'Ledger transaction entries must sum to exactly zero cents',
    );
  }
  return new HttpError(422, 'UNPROCESSABLE_ENTITY', 'Ledger constraint validation failed');
}

interface RawAccountRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly name: string;
  readonly type: AccountType;
  readonly subtype: AccountSubtype;
  readonly currency: string;
  readonly visibility: Visibility;
  readonly is_archived: boolean;
  readonly created_at: Date | string;
}

function mapAccountRow(row: RawAccountRow): AccountRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    name: row.name,
    type: row.type,
    subtype: row.subtype,
    currency: row.currency.trim(),
    visibility: row.visibility,
    isArchived: row.is_archived,
    createdAt: toIsoTimestamp(row.created_at),
  };
}

interface RawTransactionHeaderRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly idempotency_key: string;
  readonly request_hash: string;
  readonly currency: string;
  readonly effective_date: string;
  readonly description: string;
  readonly visibility: Visibility;
  readonly reversal_of_transaction_id: string | null;
  readonly created_at: Date | string;
}

interface RawEntryRow {
  readonly id: string;
  readonly transaction_id: string;
  readonly account_id: string;
  readonly amount_cents: string | number;
  readonly memo: string | null;
}

async function fetchEntriesForTransaction(
  client: PoolClient,
  workspaceId: string,
  transactionId: string,
): Promise<LedgerEntryRecord[]> {
  const result = await client.query<RawEntryRow>(
    `SELECT id, transaction_id, account_id, amount_cents, memo
       FROM public.ledger_entries
      WHERE workspace_id = $1
        AND transaction_id = $2
      ORDER BY id ASC`,
    [workspaceId, transactionId],
  );

  return result.rows.map((row) => ({
    id: row.id,
    accountId: row.account_id,
    amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
    memo: row.memo,
  }));
}

function mapTransactionHeader(
  row: RawTransactionHeaderRow,
  entries: readonly LedgerEntryRecord[],
): LedgerTransactionRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    idempotencyKey: row.idempotency_key,
    currency: row.currency.trim(),
    effectiveDate: row.effective_date,
    description: row.description,
    visibility: row.visibility,
    reversalOfTransactionId: row.reversal_of_transaction_id,
    createdAt: toIsoTimestamp(row.created_at),
    entries,
  };
}

async function queryActiveMembership(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceMembership | null> {
  const result = await queryable.query<{
    workspace_id: string;
    user_id: string;
    role: WorkspaceRole;
  }>(
    `SELECT workspace_id, user_id, role
       FROM public.workspace_members
      WHERE workspace_id = $1
        AND user_id = $2
        AND status = 'ACTIVE'`,
    [workspaceId, userId],
  );

  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }

  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
  };
}

async function findExistingIdempotentTransaction(
  client: PoolClient,
  workspaceId: string,
  ownerUserId: string,
  idempotencyKey: string,
  expectedRequestHash: string,
): Promise<LedgerTransactionRecord | null> {
  const existing = await client.query<RawTransactionHeaderRow>(
    `SELECT id, workspace_id, owner_user_id, idempotency_key, request_hash, currency,
            to_char(effective_date, 'YYYY-MM-DD') AS effective_date,
            description, visibility, reversal_of_transaction_id, created_at
       FROM public.ledger_transactions
      WHERE workspace_id = $1
        AND owner_user_id = $2
        AND idempotency_key = $3`,
    [workspaceId, ownerUserId, idempotencyKey],
  );

  const row = existing.rows[0];
  if (row === undefined) {
    return null;
  }

  if (row.request_hash !== expectedRequestHash) {
    throw new HttpError(
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
      'Idempotency-Key was already used with a different transaction payload',
    );
  }

  const entries = await fetchEntriesForTransaction(client, workspaceId, row.id);
  return mapTransactionHeader(row, entries);
}

/**
 * Creates the production PostgreSQL 16 repository bundle backed by `Pool` and `withTransaction`.
 * Accepts either a `Pool` instance or a lazy getter so `createApp()` stays side-effect free.
 */
export function createPgM1Repositories(poolOrGetter: Pool | (() => Pool)): M1Repositories {
  const resolvePool = (): Pool =>
    typeof poolOrGetter === 'function' ? poolOrGetter() : poolOrGetter;
  const m2 = createPgM2Repositories(resolvePool);
  const m3 = createPgM3Repositories(resolvePool);
  const m4 = createPgM4Repositories(resolvePool);
  const m5 = createPgM5Repositories(resolvePool);

  return {
    cards: m2.cards,
    forecast: m2.forecast,
    buckets: m3.buckets,
    goals: m3.goals,
    profile: m4.profile,
    family: m5.family,
    imports: m5.imports,
    auth: {
      async hasAnyUser(): Promise<boolean> {
        const result = await resolvePool().query<{ has_users: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM public.users LIMIT 1) AS has_users',
        );
        return result.rows[0]?.has_users === true;
      },

      async registerUserWithPersonalWorkspace(
        input: RegisterUserInput,
      ): Promise<RegisterUserResult> {
        try {
          return await withTransaction(async (client) => {
            if (!input.allowPublicRegistration) {
              // Serialize single-user bootstrap gate before checking email existence (QG-SEC-005)
              await client.query('SELECT pg_advisory_xact_lock($1)', [
                BOOTSTRAP_REGISTRATION_LOCK_KEY,
              ]);
              const existsRes = await client.query<{ has_users: boolean }>(
                'SELECT EXISTS (SELECT 1 FROM public.users LIMIT 1) AS has_users',
              );
              if (existsRes.rows[0]?.has_users === true) {
                throw new HttpError(
                  403,
                  'REGISTRATION_DISABLED',
                  'Public registration is disabled on this instance',
                );
              }
            }

            const userRes = await client.query<{
              id: string;
              email: string;
              display_name: string;
              token_version: number;
              created_at: Date | string;
            }>(
              `INSERT INTO public.users (email, password_hash, display_name)
               VALUES ($1, $2, $3)
               RETURNING id, email, display_name, token_version, created_at`,
              [input.email, input.passwordHash, input.displayName],
            );

            const userRow = userRes.rows[0];
            if (userRow === undefined) {
              throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create user');
            }

            const wsRes = await client.query<{
              id: string;
              name: string;
              type: WorkspaceType;
              default_currency: string;
            }>(
              `INSERT INTO public.workspaces (name, type, default_currency, created_by_user_id)
               VALUES ($1, 'PERSONAL', 'BRL', $2)
               RETURNING id, name, type, default_currency`,
              ['Personal HQ', userRow.id],
            );

            const wsRow = wsRes.rows[0];
            if (wsRow === undefined) {
              throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create default workspace');
            }

            await client.query(
              `INSERT INTO public.workspace_members (workspace_id, user_id, role, status)
               VALUES ($1, $2, 'OWNER', 'ACTIVE')`,
              [wsRow.id, userRow.id],
            );

            return {
              user: {
                id: userRow.id,
                email: userRow.email,
                displayName: userRow.display_name,
                tokenVersion: userRow.token_version,
                createdAt: toIsoTimestamp(userRow.created_at),
              },
              defaultWorkspace: {
                id: wsRow.id,
                name: wsRow.name,
                type: wsRow.type,
                defaultCurrency: wsRow.default_currency.trim(),
                role: 'OWNER',
              },
            };
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (pgErr?.code === '23505' && pgErr.constraint === 'uq_users_email_lower') {
            throw new HttpError(
              409,
              'EMAIL_ALREADY_REGISTERED',
              'An account with this email already exists',
            );
          }
          throw err;
        }
      },

      async findUserByEmail(normalizedEmail: string): Promise<UserRecord | null> {
        const result = await resolvePool().query<{
          id: string;
          email: string;
          password_hash: string;
          display_name: string;
          token_version: number;
          created_at: Date | string;
        }>(
          `SELECT id, email, password_hash, display_name, token_version, created_at
             FROM public.users
            WHERE lower(email) = lower($1)
            LIMIT 1`,
          [normalizedEmail],
        );

        const row = result.rows[0];
        if (row === undefined) {
          return null;
        }

        return {
          id: row.id,
          email: row.email,
          passwordHash: row.password_hash,
          displayName: row.display_name,
          tokenVersion: row.token_version,
          createdAt: toIsoTimestamp(row.created_at),
        };
      },

      async findUserAuthStateById(userId: string): Promise<UserAuthState | null> {
        const result = await resolvePool().query<{ id: string; token_version: number }>(
          `SELECT id, token_version
             FROM public.users
            WHERE id = $1`,
          [userId],
        );

        const row = result.rows[0];
        if (row === undefined) {
          return null;
        }

        return {
          id: row.id,
          tokenVersion: row.token_version,
        };
      },
    },

    workspaces: {
      async listUserWorkspaces(userId: string): Promise<WorkspaceSummary[]> {
        const result = await resolvePool().query<{
          id: string;
          name: string;
          type: WorkspaceType;
          default_currency: string;
          role: WorkspaceRole;
          joined_at: Date | string;
        }>(
          `SELECT w.id, w.name, w.type, w.default_currency, wm.role, wm.joined_at
             FROM public.workspace_members wm
             JOIN public.workspaces w ON w.id = wm.workspace_id
            WHERE wm.user_id = $1
              AND wm.status = 'ACTIVE'
            ORDER BY CASE WHEN w.type = 'PERSONAL' THEN 0 ELSE 1 END ASC,
                     wm.joined_at ASC,
                     w.id ASC`,
          [userId],
        );

        return result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          type: row.type,
          defaultCurrency: row.default_currency.trim(),
          role: row.role,
          joinedAt: toIsoTimestamp(row.joined_at),
        }));
      },

      async getActiveMembership(
        workspaceId: string,
        userId: string,
      ): Promise<WorkspaceMembership | null> {
        return queryActiveMembership(resolvePool(), workspaceId, userId);
      },
    },

    accounts: {
      async createAccount(input: CreateAccountInput): Promise<AccountRecord> {
        try {
          return await withTransaction(async (client) => {
            const membership = await queryActiveMembership(
              client,
              input.workspaceId,
              input.ownerUserId,
            );
            if (membership === null) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }
            if (membership.role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot create accounts',
              );
            }

            const result = await client.query<RawAccountRow>(
              `INSERT INTO public.accounts (
                 workspace_id, owner_user_id, name, type, subtype, currency, visibility
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7)
               RETURNING id, workspace_id, owner_user_id, name, type, subtype,
                         currency, visibility, is_archived, created_at`,
              [
                input.workspaceId,
                input.ownerUserId,
                input.name,
                input.type,
                input.subtype,
                input.currency,
                input.visibility,
              ],
            );

            const row = result.rows[0];
            if (row === undefined) {
              throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create account');
            }
            return mapAccountRow(row);
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (
            pgErr?.code === '23505' &&
            (pgErr.constraint === 'uq_accounts_workspace_owner_name_active' ||
              pgErr.constraint === 'uq_accounts_workspace_shared_name_active')
          ) {
            throw new HttpError(
              409,
              'ACCOUNT_NAME_CONFLICT',
              'An active account with this name already exists in the selected visibility scope',
            );
          }
          throw err;
        }
      },

      async listVisibleAccounts(input: ListVisibleAccountsInput): Promise<AccountRecord[]> {
        const pool = resolvePool();
        const membership = await queryActiveMembership(pool, input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const params: unknown[] = [input.workspaceId, input.userId];
        const clauses: string[] = [
          'workspace_id = $1',
          "(visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))",
        ];

        if (!input.includeArchived) {
          clauses.push('is_archived = false');
        }
        if (input.type !== undefined) {
          params.push(input.type);
          clauses.push(`type = $${params.length}`);
        }
        if (input.visibility !== undefined) {
          params.push(input.visibility);
          clauses.push(`visibility = $${params.length}`);
        }

        const result = await pool.query<RawAccountRow>(
          `SELECT id, workspace_id, owner_user_id, name, type, subtype,
                  currency, visibility, is_archived, created_at
             FROM public.accounts
            WHERE ${clauses.join(' AND ')}
            ORDER BY type ASC, name ASC, id ASC`,
          params,
        );

        return result.rows.map(mapAccountRow);
      },

      async getAccountBalance(input: {
        readonly accountId: string;
        readonly userId: string;
        readonly asOf: string | null;
      }): Promise<AccountBalanceResult> {
        const pool = resolvePool();
        const acctRes = await pool.query<{
          id: string;
          workspace_id: string;
          name: string;
          type: AccountType;
          currency: string;
        }>(
          `SELECT a.id, a.workspace_id, a.name, a.type, a.currency
             FROM public.accounts a
             JOIN public.workspace_members wm
               ON wm.workspace_id = a.workspace_id
              AND wm.user_id = $2
              AND wm.status = 'ACTIVE'
            WHERE a.id = $1
              AND (a.visibility = 'SHARED' OR (a.visibility = 'PRIVATE' AND a.owner_user_id = $2))`,
          [input.accountId, input.userId],
        );

        const acct = acctRes.rows[0];
        if (acct === undefined) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
        }

        const balanceRes =
          input.asOf === null
            ? await pool.query<{ signed_balance_cents: string; entry_count: string }>(
                `SELECT COALESCE(SUM(le.amount_cents), 0)::bigint AS signed_balance_cents,
                        COUNT(le.id)::int AS entry_count
                   FROM public.ledger_entries le
                  WHERE le.account_id = $1
                    AND le.workspace_id = $2`,
                [acct.id, acct.workspace_id],
              )
            : await pool.query<{ signed_balance_cents: string; entry_count: string }>(
                `SELECT COALESCE(SUM(le.amount_cents), 0)::bigint AS signed_balance_cents,
                        COUNT(le.id)::int AS entry_count
                   FROM public.ledger_entries le
                   JOIN public.ledger_transactions lt
                     ON lt.id = le.transaction_id
                    AND lt.workspace_id = le.workspace_id
                  WHERE le.account_id = $1
                    AND le.workspace_id = $2
                    AND lt.effective_date <= $3::date`,
                [acct.id, acct.workspace_id, input.asOf],
              );

        const agg = balanceRes.rows[0];
        const signedBalanceCents = parseSafeBigIntCents(
          agg?.signed_balance_cents ?? '0',
          'signed_balance_cents',
        );
        const entryCount = Number(agg?.entry_count ?? 0);
        const { normalSide, balanceCents } = computeNormalSideBalance(acct.type, signedBalanceCents);

        return {
          accountId: acct.id,
          workspaceId: acct.workspace_id,
          name: acct.name,
          type: acct.type,
          currency: acct.currency.trim(),
          normalSide,
          balanceCents,
          signedBalanceCents,
          entryCount,
          asOf: input.asOf,
          computedAt: new Date().toISOString(),
        };
      },
    },

    ledger: {
      async createLedgerTransaction(
        input: CreateLedgerTransactionInput,
      ): Promise<CreateLedgerTransactionResult> {
        try {
          assertBalancedEntries(
            input.entries.map((entry) => ({
              accountId: entry.accountId,
              amountCents: entry.amountCents,
            })),
          );
        } catch (err) {
          if (err instanceof DomainMathError) {
            if (err.code === 'UNBALANCED_LEDGER_ENTRIES') {
              throw new HttpError(422, 'UNBALANCED_LEDGER_ENTRIES', err.message);
            }
            throw new HttpError(400, 'VALIDATION_ERROR', err.message);
          }
          throw err;
        }

        try {
          return await withTransaction(async (client) => {
            // 1. Live workspace membership & RBAC verification
            const membership = await queryActiveMembership(
              client,
              input.workspaceId,
              input.ownerUserId,
            );
            if (membership === null) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }
            if (membership.role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot post ledger transactions',
              );
            }

            // 2. User-scoped idempotency fast-path lookup (QG-SEC-004)
            const alreadyPosted = await findExistingIdempotentTransaction(
              client,
              input.workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (alreadyPosted !== null) {
              return { transaction: alreadyPosted, replayed: true };
            }

            // 3. Deterministic ORDER BY id FOR UPDATE locking on all referenced accounts (QG-SEC-007)
            const uniqueAccountIds = [...new Set(input.entries.map((e) => e.accountId))].sort();
            const acctRowsRes = await client.query<{
              id: string;
              owner_user_id: string;
              currency: string;
              visibility: Visibility;
              is_archived: boolean;
            }>(
              `SELECT id, owner_user_id, currency, visibility, is_archived
                 FROM public.accounts
                WHERE workspace_id = $1
                  AND id = ANY($2::uuid[])
                ORDER BY id ASC
                  FOR UPDATE`,
              [input.workspaceId, uniqueAccountIds],
            );

            // Re-check idempotency after acquiring account locks so concurrent identical retries
            // (including reversals or concurrent account archival) return 200 replay (QG-SEC-024)
            const postAccountLockReplay = await findExistingIdempotentTransaction(
              client,
              input.workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (postAccountLockReplay !== null) {
              return { transaction: postAccountLockReplay, replayed: true };
            }

            const accountMap = new Map(acctRowsRes.rows.map((row) => [row.id, row]));
            const currencies = new Set<string>();

            for (const accountId of uniqueAccountIds) {
              const acct = accountMap.get(accountId);
              // Stealth 404 for unknown, cross-workspace, or another member's PRIVATE account
              if (
                acct === undefined ||
                (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.ownerUserId)
              ) {
                throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
              }

              if (acct.is_archived) {
                throw new HttpError(
                  422,
                  'ARCHIVED_ACCOUNT',
                  'Cannot post ledger entry to an archived account',
                );
              }

              if (input.visibility === 'SHARED' && acct.visibility === 'PRIVATE') {
                throw new HttpError(
                  422,
                  'VISIBILITY_MISMATCH',
                  'SHARED transaction cannot reference a PRIVATE account',
                );
              }

              currencies.add(acct.currency.trim());
            }

            if (currencies.size !== 1) {
              throw new HttpError(
                422,
                'CURRENCY_MISMATCH',
                'All accounts in a ledger transaction must share the same currency',
              );
            }
            const [txCurrency] = currencies;
            if (txCurrency === undefined) {
              throw new HttpError(422, 'CURRENCY_MISMATCH', 'Unable to determine transaction currency');
            }

            // 4. Reversal verification with transaction-scoped advisory lock (BR-113, QG-SEC-003, QG-SEC-018, QG-SEC-024):
            // Uses pg_advisory_xact_lock instead of FOR UPDATE so least-privilege qg_app never needs UPDATE on append-only ledger_transactions.
            if (input.reversalOfTransactionId !== null) {
              await client.query(
                `SELECT pg_advisory_xact_lock(
                   hashtextextended('qg_reversal:' || $1::text || ':' || $2::text, 0::bigint)
                 )`,
                [input.workspaceId, input.reversalOfTransactionId],
              );

              const targetRes = await client.query<{
                id: string;
                owner_user_id: string;
                currency: string;
                visibility: Visibility;
                reversal_of_transaction_id: string | null;
              }>(
                `SELECT id, owner_user_id, currency, visibility, reversal_of_transaction_id
                   FROM public.ledger_transactions
                  WHERE id = $1
                    AND workspace_id = $2`,
                [input.reversalOfTransactionId, input.workspaceId],
              );

              // Re-check idempotency after acquiring reversal advisory lock BEFORE existingReversalRes
              // so concurrent identical reversal retries return 200 Idempotency-Replayed: true (QG-SEC-024)
              const postTargetLockReplay = await findExistingIdempotentTransaction(
                client,
                input.workspaceId,
                input.ownerUserId,
                input.idempotencyKey,
                input.requestHash,
              );
              if (postTargetLockReplay !== null) {
                return { transaction: postTargetLockReplay, replayed: true };
              }

              const target = targetRes.rows[0];
              if (
                target === undefined ||
                (target.visibility === 'PRIVATE' && target.owner_user_id !== input.ownerUserId)
              ) {
                throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Target transaction not found');
              }

              if (target.reversal_of_transaction_id !== null) {
                throw new HttpError(
                  422,
                  'REVERSAL_OF_REVERSAL_FORBIDDEN',
                  'Cannot reverse a transaction that is already a reversal',
                );
              }

              const existingReversalRes = await client.query<{ exists: boolean }>(
                `SELECT EXISTS (
                   SELECT 1
                     FROM public.ledger_transactions
                    WHERE reversal_of_transaction_id = $1
                 ) AS exists`,
                [target.id],
              );
              if (existingReversalRes.rows[0]?.exists === true) {
                throw new HttpError(
                  409,
                  'TRANSACTION_ALREADY_REVERSED',
                  'Target transaction has already been reversed',
                );
              }

              if (input.visibility !== target.visibility) {
                throw new HttpError(
                  422,
                  'VISIBILITY_MISMATCH',
                  'Reversal visibility must exactly match the target transaction visibility',
                );
              }

              if (txCurrency !== target.currency.trim()) {
                throw new HttpError(
                  422,
                  'CURRENCY_MISMATCH',
                  'Reversal currency must match the target transaction currency',
                );
              }

              const targetEntries = await fetchEntriesForTransaction(
                client,
                input.workspaceId,
                target.id,
              );
              if (!isExactNegationMultiset(targetEntries, input.entries)) {
                throw new HttpError(
                  422,
                  'INVALID_REVERSAL_ENTRIES',
                  'Reversal entries must exactly negate the target transaction entries',
                );
              }
            }

            // 5. 25P02-safe idempotent insert via ON CONFLICT DO NOTHING (QG-SEC-007)
            const insertTxRes = await client.query<RawTransactionHeaderRow>(
              `INSERT INTO public.ledger_transactions (
                 workspace_id, owner_user_id, idempotency_key, request_hash,
                 currency, effective_date, description, visibility, reversal_of_transaction_id
               )
               VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9)
               ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING
               RETURNING id, workspace_id, owner_user_id, idempotency_key, request_hash, currency,
                         to_char(effective_date, 'YYYY-MM-DD') AS effective_date,
                         description, visibility, reversal_of_transaction_id, created_at`,
              [
                input.workspaceId,
                input.ownerUserId,
                input.idempotencyKey,
                input.requestHash,
                txCurrency,
                input.effectiveDate,
                input.description,
                input.visibility,
                input.reversalOfTransactionId,
              ],
            );

            const insertedTx = insertTxRes.rows[0];
            if (insertedTx === undefined) {
              // Concurrent duplicate Idempotency-Key committed first; transaction stays healthy (no 25P02)
              const winner = await findExistingIdempotentTransaction(
                client,
                input.workspaceId,
                input.ownerUserId,
                input.idempotencyKey,
                input.requestHash,
              );
              if (winner === null) {
                throw new HttpError(
                  409,
                  'IDEMPOTENCY_KEY_CONFLICT',
                  'Concurrent idempotency conflict detected',
                );
              }
              return { transaction: winner, replayed: true };
            }

            // 6. Insert all double-entry legs inside the same database transaction
            const createdEntries: LedgerEntryRecord[] = [];
            for (const entry of input.entries) {
              const entryRes = await client.query<RawEntryRow>(
                `INSERT INTO public.ledger_entries (
                   workspace_id, transaction_id, account_id, currency, amount_cents, memo
                 )
                 VALUES ($1, $2, $3, $4, $5, $6)
                 RETURNING id, transaction_id, account_id, amount_cents, memo`,
                [
                  input.workspaceId,
                  insertedTx.id,
                  entry.accountId,
                  txCurrency,
                  entry.amountCents,
                  entry.memo,
                ],
              );

              const entryRow = entryRes.rows[0];
              if (entryRow === undefined) {
                throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to insert ledger entry');
              }

              createdEntries.push({
                id: entryRow.id,
                accountId: entryRow.account_id,
                amountCents: parseSafeBigIntCents(entryRow.amount_cents, 'amount_cents'),
                memo: entryRow.memo,
              });
            }

            return {
              transaction: mapTransactionHeader(insertedTx, createdEntries),
              replayed: false,
            };
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (
            pgErr?.code === '23505' &&
            pgErr.constraint === 'uq_ledger_transactions_single_reversal'
          ) {
            throw new HttpError(
              409,
              'TRANSACTION_ALREADY_REVERSED',
              'Target transaction has already been reversed',
            );
          }
          if (pgErr?.code === '23514') {
            throw mapPgCheckViolation(pgErr);
          }
          throw err;
        }
      },

      async listVisibleTransactions(
        input: ListVisibleTransactionsInput,
      ): Promise<ListVisibleTransactionsResult> {
        const pool = resolvePool();
        const membership = await queryActiveMembership(pool, input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        if (input.accountId !== undefined) {
          const visibleAcctRes = await pool.query<{ exists: boolean }>(
            `SELECT EXISTS (
               SELECT 1
                 FROM public.accounts
                WHERE id = $1
                  AND workspace_id = $2
                  AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $3))
             ) AS exists`,
            [input.accountId, input.workspaceId, input.userId],
          );
          if (visibleAcctRes.rows[0]?.exists !== true) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
          }
        }

        const params: unknown[] = [input.workspaceId, input.userId];
        const clauses: string[] = [
          'lt.workspace_id = $1',
          "(lt.visibility = 'SHARED' OR (lt.visibility = 'PRIVATE' AND lt.owner_user_id = $2))",
        ];

        if (input.visibility !== undefined) {
          params.push(input.visibility);
          clauses.push(`lt.visibility = $${params.length}`);
        }
        if (input.fromDate !== undefined) {
          params.push(input.fromDate);
          clauses.push(`lt.effective_date >= $${params.length}::date`);
        }
        if (input.toDate !== undefined) {
          params.push(input.toDate);
          clauses.push(`lt.effective_date <= $${params.length}::date`);
        }
        if (input.accountId !== undefined) {
          params.push(input.accountId);
          clauses.push(
            `EXISTS (
               SELECT 1
                 FROM public.ledger_entries le
                WHERE le.transaction_id = lt.id
                  AND le.workspace_id = lt.workspace_id
                  AND le.account_id = $${params.length}
             )`,
          );
        }

        const whereSql = clauses.join(' AND ');

        const countRes = await pool.query<{ total: string }>(
          `SELECT COUNT(*)::bigint AS total
             FROM public.ledger_transactions lt
            WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRes.rows[0]?.total ?? 0);

        const pageParams = [...params, input.limit, input.offset];
        const limitIdx = params.length + 1;
        const offsetIdx = params.length + 2;

        const txRes = await pool.query<RawTransactionHeaderRow>(
          `SELECT lt.id, lt.workspace_id, lt.owner_user_id, lt.idempotency_key,
                  lt.request_hash, lt.currency,
                  to_char(lt.effective_date, 'YYYY-MM-DD') AS effective_date,
                  lt.description, lt.visibility, lt.reversal_of_transaction_id, lt.created_at
             FROM public.ledger_transactions lt
            WHERE ${whereSql}
            ORDER BY lt.effective_date DESC, lt.created_at DESC, lt.id DESC
            LIMIT $${limitIdx}
           OFFSET $${offsetIdx}`,
          pageParams,
        );

        const txIds = txRes.rows.map((row) => row.id);
        const entriesByTxId = new Map<string, LedgerEntryRecord[]>();

        if (txIds.length > 0) {
          const entriesRes = await pool.query<RawEntryRow>(
            `SELECT id, transaction_id, account_id, amount_cents, memo
               FROM public.ledger_entries
              WHERE workspace_id = $1
                AND transaction_id = ANY($2::uuid[])
              ORDER BY id ASC`,
            [input.workspaceId, txIds],
          );

          for (const row of entriesRes.rows) {
            const list = entriesByTxId.get(row.transaction_id) ?? [];
            list.push({
              id: row.id,
              accountId: row.account_id,
              amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
              memo: row.memo,
            });
            entriesByTxId.set(row.transaction_id, list);
          }
        }

        const transactions = txRes.rows.map((row) =>
          mapTransactionHeader(row, entriesByTxId.get(row.id) ?? []),
        );

        return {
          workspaceId: input.workspaceId,
          transactions,
          pagination: {
            limit: input.limit,
            offset: input.offset,
            total,
            hasMore: input.offset + transactions.length < total,
          },
        };
      },
    },
  };
}
