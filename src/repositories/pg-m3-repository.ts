import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import {
  BucketsGoalsError,
  computeBucketDrift,
  computeGoalProjection,
} from '../domain/buckets-and-goals';
import { allocateByBasisPoints, BASIS_POINTS_TOTAL, DomainMathError } from '../domain/money';
import { HttpError } from '../http/errors';
import {
  deriveInternalBucketSplitLedgerKey,
  type AllocationBucketItemView,
  type AllocationBucketsResult,
  type AppliedBucketAllocationItem,
  type ApplyBucketSplitInput,
  type ApplyBucketSplitResult,
  type BucketCategory,
  type BucketRepository,
  type BucketSplitExecutionRecord,
  type CreateGoalInput,
  type GetBucketsInput,
  type GoalRecordStatus,
  type GoalRepository,
  type ListGoalsInput,
  type ListGoalsResult,
  type PreviewBucketAllocationItem,
  type PreviewBucketSplitInput,
  type PreviewBucketSplitResult,
  type ReplaceBucketsInput,
  type SavingsGoalView,
  type UpdateGoalInput,
} from './m3-types';
import {
  computeTransactionRequestHash,
  parseSafeBigIntCents,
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

function mapPgM3CheckViolation(pgErr: PgErrorLike): HttpError {
  const msg = (pgErr.message ?? '').toLowerCase();
  if (msg.includes('must reference an asset')) {
    return new HttpError(422, 'INVALID_ACCOUNT_TYPE', 'Linked account must be of type ASSET');
  }
  if (msg.includes('archived account')) {
    return new HttpError(422, 'ARCHIVED_ACCOUNT', 'Referenced account is archived');
  }
  if (msg.includes('visibility') || msg.includes('private')) {
    return new HttpError(
      422,
      'VISIBILITY_MISMATCH',
      'Visibility conflicts with linked account or allocation bucket',
    );
  }
  if (msg.includes('currency')) {
    return new HttpError(422, 'CURRENCY_MISMATCH', 'Currency mismatch across linked entities');
  }
  return new HttpError(422, 'UNPROCESSABLE_ENTITY', 'Database constraint validation failed');
}

async function queryWorkspaceContext(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  userId: string,
): Promise<{ readonly defaultCurrency: string; readonly role: WorkspaceRole } | null> {
  const res = await queryable.query<{ default_currency: string; role: WorkspaceRole }>(
    `SELECT w.default_currency, wm.role
       FROM public.workspaces w
       JOIN public.workspace_members wm
         ON wm.workspace_id = w.id
        AND wm.user_id = $2
        AND wm.status = 'ACTIVE'
      WHERE w.id = $1`,
    [workspaceId, userId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    defaultCurrency: row.default_currency.trim(),
    role: row.role,
  };
}

interface RawBucketWithBalanceRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly name: string;
  readonly category: BucketCategory;
  readonly target_bps: number;
  readonly currency: string;
  readonly linked_account_id: string | null;
  readonly linked_account_name: string | null;
  readonly visibility: Visibility;
  readonly sort_order: number;
  readonly actual_cents: string | number;
}

async function queryActiveBucketsForScope(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  currency: string,
  visibility: Visibility,
  userId: string,
): Promise<RawBucketWithBalanceRow[]> {
  const params: unknown[] = [workspaceId, currency, visibility];
  let ownerFilter = '';
  if (visibility === 'PRIVATE') {
    params.push(userId);
    ownerFilter = `AND ab.owner_user_id = $${params.length}`;
  }

  const res = await queryable.query<RawBucketWithBalanceRow>(
    `SELECT ab.id, ab.workspace_id, ab.owner_user_id, ab.name, ab.category,
            ab.target_bps, ab.currency, ab.linked_account_id,
            a.name AS linked_account_name,
            ab.visibility, ab.sort_order,
            COALESCE(bal.signed_balance_cents, 0)::bigint AS actual_cents
       FROM public.allocation_buckets ab
       LEFT JOIN public.accounts a
         ON a.id = ab.linked_account_id
        AND a.workspace_id = ab.workspace_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(le.amount_cents), 0)::bigint AS signed_balance_cents
           FROM public.ledger_entries le
          WHERE ab.linked_account_id IS NOT NULL
            AND le.workspace_id = ab.workspace_id
            AND le.account_id = ab.linked_account_id
       ) bal ON true
      WHERE ab.workspace_id = $1
        AND ab.currency = $2
        AND ab.visibility = $3
        AND ab.is_active = true
        ${ownerFilter}
      ORDER BY ab.sort_order ASC, ab.id ASC`,
    params,
  );

  return res.rows;
}

async function resolveActiveBucketScope(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  currency: string,
  requestedVisibility: Visibility | undefined,
  userId: string,
): Promise<{ readonly visibility: Visibility | null; readonly rows: RawBucketWithBalanceRow[] }> {
  if (requestedVisibility !== undefined) {
    const rows = await queryActiveBucketsForScope(
      queryable,
      workspaceId,
      currency,
      requestedVisibility,
      userId,
    );
    return { visibility: requestedVisibility, rows };
  }

  const privateRows = await queryActiveBucketsForScope(
    queryable,
    workspaceId,
    currency,
    'PRIVATE',
    userId,
  );
  if (privateRows.length > 0) {
    return { visibility: 'PRIVATE', rows: privateRows };
  }

  const sharedRows = await queryActiveBucketsForScope(
    queryable,
    workspaceId,
    currency,
    'SHARED',
    userId,
  );
  if (sharedRows.length > 0) {
    return { visibility: 'SHARED', rows: sharedRows };
  }

  return { visibility: null, rows: [] };
}

function buildBucketsResponse(
  workspaceId: string,
  currency: string,
  visibility: Visibility | null,
  rows: readonly RawBucketWithBalanceRow[],
): AllocationBucketsResult {
  if (rows.length === 0) {
    return {
      workspaceId,
      currency,
      visibility,
      buckets: [],
      summary: {
        totalAllocatedAssetsCents: 0,
        targetBpsTotal: 0,
        isConfigured: false,
        maxAbsDriftBps: 0,
      },
    };
  }

  const drift = computeBucketDrift(
    rows.map((row) => ({
      bucketId: row.id,
      targetBps: Number(row.target_bps),
      actualCents: parseSafeBigIntCents(row.actual_cents, 'actual_cents'),
    })),
  );

  const buckets: AllocationBucketItemView[] = rows.map((row, idx) => {
    const d = drift.buckets[idx]!;
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      ownerUserId: row.owner_user_id,
      name: row.name,
      category: row.category,
      targetBps: d.targetBps,
      linkedAccountId: row.linked_account_id,
      linkedAccountName: row.linked_account_name,
      actualCents: d.actualCents,
      actualBps: d.actualBps,
      driftBps: d.driftBps,
      targetCents: d.targetCents,
      rebalanceDeltaCents: d.rebalanceDeltaCents,
      visibility: row.visibility,
      sortOrder: Number(row.sort_order),
    };
  });

  return {
    workspaceId,
    currency,
    visibility,
    buckets,
    summary: {
      totalAllocatedAssetsCents: drift.totalAllocatedAssetsCents,
      targetBpsTotal: drift.targetBpsTotal,
      isConfigured: true,
      maxAbsDriftBps: drift.maxAbsDriftBps,
    },
  };
}

interface RawSplitExecutionRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly source_account_id: string;
  readonly ledger_transaction_id: string;
  readonly idempotency_key: string;
  readonly request_hash: string;
  readonly currency: string;
  readonly visibility: Visibility;
  readonly total_cents: string | number;
  readonly net_transferred_cents: string | number;
  readonly retained_in_source_cents: string | number;
  readonly effective_date: string;
  readonly description: string;
  readonly allocations_json: unknown;
  readonly created_at: Date | string;
}

interface SerializedAllocationJsonItem {
  readonly bucket_id: string;
  readonly name: string;
  readonly target_bps: number;
  readonly allocated_cents: number;
  readonly transferred_cents: number;
  readonly retained_in_source: boolean;
  readonly target_account_id: string | null;
}

function hydrateSplitExecutionRow(row: RawSplitExecutionRow): BucketSplitExecutionRecord {
  const rawList = Array.isArray(row.allocations_json)
    ? (row.allocations_json as SerializedAllocationJsonItem[])
    : [];

  const allocations: AppliedBucketAllocationItem[] = rawList.map((item) => ({
    bucketId: item.bucket_id,
    name: item.name,
    targetBps: Number(item.target_bps),
    allocatedCents: Number(item.allocated_cents),
    transferredCents: Number(item.transferred_cents),
    retainedInSource: Boolean(item.retained_in_source),
    targetAccountId: item.target_account_id ?? null,
  }));

  return {
    executionId: row.id,
    workspaceId: row.workspace_id,
    sourceAccountId: row.source_account_id,
    ledgerTransactionId: row.ledger_transaction_id,
    idempotencyKey: row.idempotency_key,
    currency: row.currency.trim(),
    visibility: row.visibility,
    effectiveDate: row.effective_date,
    description: row.description,
    totalCents: parseSafeBigIntCents(row.total_cents, 'total_cents'),
    netTransferredCents: parseSafeBigIntCents(row.net_transferred_cents, 'net_transferred_cents'),
    retainedInSourceCents: parseSafeBigIntCents(
      row.retained_in_source_cents,
      'retained_in_source_cents',
    ),
    allocations,
    createdAt: toIsoTimestamp(row.created_at),
  };
}

async function findExistingBucketSplitExecution(
  client: PoolClient,
  workspaceId: string,
  ownerUserId: string,
  idempotencyKey: string,
  expectedRequestHash: string,
): Promise<BucketSplitExecutionRecord | null> {
  const res = await client.query<RawSplitExecutionRow>(
    `SELECT id, workspace_id, source_account_id, ledger_transaction_id,
            idempotency_key, request_hash, currency, visibility,
            total_cents, net_transferred_cents, retained_in_source_cents,
            to_char(effective_date, 'YYYY-MM-DD') AS effective_date,
            description, allocations_json, created_at
       FROM public.bucket_split_executions
      WHERE workspace_id = $1
        AND owner_user_id = $2
        AND idempotency_key = $3`,
    [workspaceId, ownerUserId, idempotencyKey],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  if (row.request_hash !== expectedRequestHash) {
    throw new HttpError(
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
      'Idempotency-Key was already used with a different split payload',
    );
  }
  return hydrateSplitExecutionRow(row);
}

interface RawGoalRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly name: string;
  readonly currency: string;
  readonly target_cents: string | number;
  readonly manual_current_cents: string | number;
  readonly monthly_contribution_cents: string | number;
  readonly target_date: string | null;
  readonly allocation_bucket_id: string | null;
  readonly linked_account_id: string | null;
  readonly linked_account_name: string | null;
  readonly linked_account_balance_cents: string | number;
  readonly visibility: Visibility;
  readonly status: GoalRecordStatus;
  readonly is_active: boolean;
  readonly created_at: Date | string;
}

function hydrateGoalRow(row: RawGoalRow, currentMonth: string): SavingsGoalView {
  const targetCents = parseSafeBigIntCents(row.target_cents, 'target_cents');
  const manualCurrentCents = parseSafeBigIntCents(row.manual_current_cents, 'manual_current_cents');
  const monthlyContributionCents = parseSafeBigIntCents(
    row.monthly_contribution_cents,
    'monthly_contribution_cents',
  );
  const currentCents =
    row.linked_account_id !== null
      ? parseSafeBigIntCents(row.linked_account_balance_cents, 'current_cents')
      : manualCurrentCents;

  const projection = computeGoalProjection({
    targetCents,
    currentCents,
    monthlyContributionCents,
    currentMonth,
    targetDate: row.target_date,
  });

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    name: row.name,
    currency: row.currency.trim(),
    targetCents,
    currentCents,
    manualCurrentCents,
    remainingCents: projection.remainingCents,
    progressBps: projection.progressBps,
    targetDate: row.target_date,
    monthlyContributionCents,
    requiredMonthlyCents: projection.requiredMonthlyCents,
    monthsToCompletion: projection.monthsToCompletion,
    estimatedCompletionMonth: projection.estimatedCompletionMonth,
    projectionStatus: projection.status,
    allocationBucketId: row.allocation_bucket_id,
    linkedAccountId: row.linked_account_id,
    linkedAccountName: row.linked_account_name,
    visibility: row.visibility,
    status: row.status,
    isActive: row.is_active,
    createdAt: toIsoTimestamp(row.created_at),
  };
}

async function queryHydratedGoalById(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  goalId: string,
  currentMonth: string,
): Promise<SavingsGoalView> {
  const res = await queryable.query<RawGoalRow>(
    `SELECT sg.id, sg.workspace_id, sg.owner_user_id, sg.name, sg.currency,
            sg.target_cents, sg.manual_current_cents, sg.monthly_contribution_cents,
            to_char(sg.target_date, 'YYYY-MM-DD') AS target_date,
            sg.allocation_bucket_id, sg.linked_account_id,
            a.name AS linked_account_name,
            COALESCE(bal.signed_balance_cents, 0)::bigint AS linked_account_balance_cents,
            sg.visibility, sg.status, sg.is_active, sg.created_at
       FROM public.savings_goals sg
       LEFT JOIN public.accounts a
         ON a.id = sg.linked_account_id
        AND a.workspace_id = sg.workspace_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(le.amount_cents), 0)::bigint AS signed_balance_cents
           FROM public.ledger_entries le
          WHERE sg.linked_account_id IS NOT NULL
            AND le.workspace_id = sg.workspace_id
            AND le.account_id = sg.linked_account_id
       ) bal ON true
      WHERE sg.id = $1`,
    [goalId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new HttpError(404, 'GOAL_NOT_FOUND', 'Savings goal not found');
  }
  return hydrateGoalRow(row, currentMonth);
}

/**
 * Creates the Stage M3 PostgreSQL 16 repositories (`buckets` + `goals`)
 * honoring global DAG lock ordering (`accounts` -> `allocation_buckets` -> `savings_goals` -> advisory lock)
 * and zero `FOR UPDATE` on append-only tables (`QG-SEC-003`).
 */
export function createPgM3Repositories(resolvePool: () => Pool): {
  readonly buckets: BucketRepository;
  readonly goals: GoalRepository;
} {
  return {
    buckets: {
      async getBuckets(input: GetBucketsInput): Promise<AllocationBucketsResult> {
        const pool = resolvePool();
        const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
        if (ws === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const currency = input.currency ?? ws.defaultCurrency;
        const resolved = await resolveActiveBucketScope(
          pool,
          input.workspaceId,
          currency,
          input.visibility,
          input.userId,
        );

        return buildBucketsResponse(input.workspaceId, currency, resolved.visibility, resolved.rows);
      },

      async replaceBuckets(input: ReplaceBucketsInput): Promise<AllocationBucketsResult> {
        // Pre-validate exact 10_000 bps sum, unique trimmed names, and unique non-null linked accounts
        let bpsSum = 0;
        const seenNames = new Set<string>();
        const seenAccounts = new Set<string>();
        const seenIds = new Set<string>();

        for (const item of input.buckets) {
          bpsSum += item.targetBps;

          const normName = item.name.trim().toLowerCase();
          if (seenNames.has(normName)) {
            throw new HttpError(
              422,
              'DUPLICATE_BUCKET_NAME',
              `Duplicate bucket name "${item.name.trim()}" in allocation set`,
            );
          }
          seenNames.add(normName);

          if (item.linkedAccountId !== null) {
            if (seenAccounts.has(item.linkedAccountId)) {
              throw new HttpError(
                422,
                'DUPLICATE_LINKED_ACCOUNT',
                'Each active allocation bucket must link to a distinct ASSET account',
              );
            }
            seenAccounts.add(item.linkedAccountId);
          }

          if (item.id !== undefined) {
            if (seenIds.has(item.id)) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                'Duplicate bucket id in submitted allocation set',
              );
            }
            seenIds.add(item.id);
          }
        }

        if (bpsSum !== BASIS_POINTS_TOTAL) {
          throw new HttpError(
            422,
            'INVALID_BASIS_POINTS_SUM',
            `Sum of target_bps must equal ${BASIS_POINTS_TOTAL} (received ${bpsSum})`,
          );
        }

        try {
          return await withTransaction(async (client) => {
            const ws = await queryWorkspaceContext(client, input.workspaceId, input.ownerUserId);
            if (ws === null) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }
            if (ws.role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot modify allocation buckets',
              );
            }

            const currency = input.currency ?? ws.defaultCurrency;
            const scopeOwnerKey = input.visibility === 'PRIVATE' ? input.ownerUserId : 'SHARED';

            // Global lock Level 1: accounts ORDER BY id ASC FOR UPDATE
            const uniqueAccountIds = [...seenAccounts].sort();
            const accountMap = new Map<
              string,
              {
                readonly id: string;
                readonly owner_user_id: string;
                readonly type: AccountType;
                readonly currency: string;
                readonly visibility: Visibility;
                readonly is_archived: boolean;
              }
            >();

            if (uniqueAccountIds.length > 0) {
              const acctsRes = await client.query<{
                id: string;
                owner_user_id: string;
                type: AccountType;
                currency: string;
                visibility: Visibility;
                is_archived: boolean;
              }>(
                `SELECT id, owner_user_id, type, currency, visibility, is_archived
                   FROM public.accounts
                  WHERE workspace_id = $1
                    AND id = ANY($2::uuid[])
                  ORDER BY id ASC
                    FOR UPDATE`,
                [input.workspaceId, uniqueAccountIds],
              );

              for (const row of acctsRes.rows) {
                accountMap.set(row.id, row);
              }
            }

            // Global lock Level 2: lock existing buckets in this scope ORDER BY id ASC FOR UPDATE
            const scopeParams: unknown[] = [input.workspaceId, currency, input.visibility];
            let ownerWhere = '';
            if (input.visibility === 'PRIVATE') {
              scopeParams.push(input.ownerUserId);
              ownerWhere = `AND owner_user_id = $${scopeParams.length}`;
            }

            const existingBucketsRes = await client.query<{ id: string }>(
              `SELECT id
                 FROM public.allocation_buckets
                WHERE workspace_id = $1
                  AND currency = $2
                  AND visibility = $3
                  ${ownerWhere}
                ORDER BY id ASC
                  FOR UPDATE`,
              scopeParams,
            );
            const existingScopeIds = new Set(existingBucketsRes.rows.map((r) => r.id));

            // Global lock Level 3: serialize concurrent PUT /buckets & apply-split on this scope
            await client.query(
              `SELECT pg_advisory_xact_lock(
                 hashtextextended('qg_buckets_scope:' || $1::text || ':' || $2::text || ':' || $3::text || ':' || $4::text, 0::bigint)
               )`,
              [input.workspaceId, currency, input.visibility, scopeOwnerKey],
            );

            // Validate every referenced linked_account_id
            for (const accountId of uniqueAccountIds) {
              const acct = accountMap.get(accountId);
              if (
                acct === undefined ||
                (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.ownerUserId)
              ) {
                throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Linked account not found');
              }
              if (acct.is_archived) {
                throw new HttpError(
                  422,
                  'ARCHIVED_ACCOUNT',
                  'Cannot link allocation bucket to an archived account',
                );
              }
              if (acct.type !== 'ASSET') {
                throw new HttpError(
                  422,
                  'INVALID_ACCOUNT_TYPE',
                  'Allocation bucket linked_account_id must reference an ASSET account',
                );
              }
              if (acct.currency.trim() !== currency) {
                throw new HttpError(
                  422,
                  'CURRENCY_MISMATCH',
                  'Linked account currency must match allocation bucket currency',
                );
              }
              if (input.visibility === 'SHARED' && acct.visibility === 'PRIVATE') {
                throw new HttpError(
                  422,
                  'VISIBILITY_MISMATCH',
                  'SHARED allocation bucket cannot link to a PRIVATE account',
                );
              }
            }

            // Validate every supplied existing bucket id belongs strictly to this scope
            for (const id of seenIds) {
              if (!existingScopeIds.has(id)) {
                throw new HttpError(404, 'BUCKET_NOT_FOUND', 'Allocation bucket not found in scope');
              }
            }

            // Step A: Soft-deactivate all currently active rows in scope (clears partial unique indexes cleanly; zero DELETE!)
            await client.query(
              `UPDATE public.allocation_buckets
                  SET is_active = false,
                      updated_at = now()
                WHERE workspace_id = $1
                  AND currency = $2
                  AND visibility = $3
                  AND is_active = true
                  ${ownerWhere}`,
              scopeParams,
            );

            // Step B: Reactivate/update preserved IDs and insert newly added buckets
            for (const item of input.buckets) {
              if (item.id !== undefined) {
                await client.query(
                  `UPDATE public.allocation_buckets
                      SET name = $1,
                          category = $2,
                          target_bps = $3,
                          linked_account_id = $4,
                          sort_order = $5,
                          is_active = true,
                          updated_at = now()
                    WHERE id = $6
                      AND workspace_id = $7`,
                  [
                    item.name,
                    item.category,
                    item.targetBps,
                    item.linkedAccountId,
                    item.sortOrder,
                    item.id,
                    input.workspaceId,
                  ],
                );
              } else {
                await client.query(
                  `INSERT INTO public.allocation_buckets (
                     workspace_id, owner_user_id, name, category, target_bps,
                     currency, linked_account_id, visibility, is_active, sort_order
                   )
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9)`,
                  [
                    input.workspaceId,
                    input.ownerUserId,
                    item.name,
                    item.category,
                    item.targetBps,
                    currency,
                    item.linkedAccountId,
                    input.visibility,
                    item.sortOrder,
                  ],
                );
              }
            }

            const refreshed = await queryActiveBucketsForScope(
              client,
              input.workspaceId,
              currency,
              input.visibility,
              input.ownerUserId,
            );

            return buildBucketsResponse(input.workspaceId, currency, input.visibility, refreshed);
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          if (err instanceof BucketsGoalsError || err instanceof DomainMathError) {
            throw new HttpError(422, 'INVALID_BASIS_POINTS_SUM', err.message);
          }
          const pgErr = asPgError(err);
          if (pgErr?.code === '23505') {
            if (
              pgErr.constraint === 'uq_allocation_buckets_private_account_active' ||
              pgErr.constraint === 'uq_allocation_buckets_shared_account_active'
            ) {
              throw new HttpError(
                422,
                'DUPLICATE_LINKED_ACCOUNT',
                'Each active allocation bucket must link to a distinct ASSET account',
              );
            }
            throw new HttpError(
              422,
              'DUPLICATE_BUCKET_NAME',
              'Duplicate bucket name in allocation set',
            );
          }
          if (pgErr?.code === '23514') {
            throw mapPgM3CheckViolation(pgErr);
          }
          throw err;
        }
      },

      async previewBucketSplit(input: PreviewBucketSplitInput): Promise<PreviewBucketSplitResult> {
        const pool = resolvePool();
        const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
        if (ws === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const currency = input.currency ?? ws.defaultCurrency;
        const resolved = await resolveActiveBucketScope(
          pool,
          input.workspaceId,
          currency,
          input.visibility,
          input.userId,
        );

        if (resolved.rows.length === 0 || resolved.visibility === null) {
          throw new HttpError(
            422,
            'BUCKETS_NOT_CONFIGURED',
            'No active allocation buckets are configured for this workspace scope',
          );
        }

        const split = allocateByBasisPoints(
          input.totalCents,
          resolved.rows.map((row) => ({
            bucketId: row.id,
            targetBps: Number(row.target_bps),
          })),
        );

        const allocations: PreviewBucketAllocationItem[] = resolved.rows.map((row, idx) => ({
          bucketId: row.id,
          name: row.name,
          targetBps: Number(row.target_bps),
          allocatedCents: split[idx]?.allocatedCents ?? 0,
          linkedAccountId: row.linked_account_id,
          linkedAccountName: row.linked_account_name,
        }));

        return {
          workspaceId: input.workspaceId,
          currency,
          visibility: resolved.visibility,
          totalCents: input.totalCents,
          allocations,
        };
      },

      async applyBucketSplit(input: ApplyBucketSplitInput): Promise<ApplyBucketSplitResult> {
        try {
          return await withTransaction(async (client) => {
            // 1. Live membership & RBAC check
            const ws = await queryWorkspaceContext(client, input.workspaceId, input.ownerUserId);
            if (ws === null) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }
            if (ws.role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot execute allocation bucket splits',
              );
            }

            // 2. Fast-path user-scoped idempotency check
            const fastReplay = await findExistingBucketSplitExecution(
              client,
              input.workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (fastReplay !== null) {
              return { execution: fastReplay, replayed: true };
            }

            const currency = input.currency ?? ws.defaultCurrency;

            // 3. Preliminary scope read to discover referenced linked accounts for deterministic locking
            const prelim = await resolveActiveBucketScope(
              client,
              input.workspaceId,
              currency,
              input.visibility,
              input.ownerUserId,
            );
            const prelimAccountIds = [
              input.sourceAccountId,
              ...prelim.rows
                .map((r) => r.linked_account_id)
                .filter((id): id is string => id !== null),
            ];
            const uniqueLockAccountIds = [...new Set(prelimAccountIds)].sort();

            // 4. Global lock Level 1: accounts ORDER BY id ASC FOR UPDATE
            const acctsRes = await client.query<{
              id: string;
              owner_user_id: string;
              type: AccountType;
              currency: string;
              visibility: Visibility;
              is_archived: boolean;
            }>(
              `SELECT id, owner_user_id, type, currency, visibility, is_archived
                 FROM public.accounts
                WHERE workspace_id = $1
                  AND id = ANY($2::uuid[])
                ORDER BY id ASC
                  FOR UPDATE`,
              [input.workspaceId, uniqueLockAccountIds],
            );

            // 5. Global lock Level 2: lock active buckets in scope ORDER BY id ASC FOR UPDATE
            if (prelim.visibility !== null) {
              const lockBucketParams: unknown[] = [
                input.workspaceId,
                currency,
                prelim.visibility,
              ];
              let ownerClause = '';
              if (prelim.visibility === 'PRIVATE') {
                lockBucketParams.push(input.ownerUserId);
                ownerClause = `AND owner_user_id = $${lockBucketParams.length}`;
              }
              await client.query(
                `SELECT id
                   FROM public.allocation_buckets
                  WHERE workspace_id = $1
                    AND currency = $2
                    AND visibility = $3
                    AND is_active = true
                    ${ownerClause}
                  ORDER BY id ASC
                    FOR UPDATE`,
                lockBucketParams,
              );

              // 6. Global lock Level 3: scope advisory lock (shared with PUT /buckets)
              const scopeOwnerKey =
                prelim.visibility === 'PRIVATE' ? input.ownerUserId : 'SHARED';
              await client.query(
                `SELECT pg_advisory_xact_lock(
                   hashtextextended('qg_buckets_scope:' || $1::text || ':' || $2::text || ':' || $3::text || ':' || $4::text, 0::bigint)
                 )`,
                [input.workspaceId, currency, prelim.visibility, scopeOwnerKey],
              );
            }

            // 7. Post-lock idempotency re-check BEFORE validating buckets/accounts (QG-SEC-024 pattern)
            const postLockReplay = await findExistingBucketSplitExecution(
              client,
              input.workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (postLockReplay !== null) {
              return { execution: postLockReplay, replayed: true };
            }

            // Re-resolve active buckets cleanly under lock
            const resolved = await resolveActiveBucketScope(
              client,
              input.workspaceId,
              currency,
              input.visibility,
              input.ownerUserId,
            );
            if (resolved.rows.length === 0 || resolved.visibility === null) {
              throw new HttpError(
                422,
                'BUCKETS_NOT_CONFIGURED',
                'No active allocation buckets are configured for this workspace scope',
              );
            }

            const accountMap = new Map(acctsRes.rows.map((r) => [r.id, r]));

            // Fetch any newly linked account if a concurrent PUT added one just before lock
            const missingAccountIds = resolved.rows
              .map((r) => r.linked_account_id)
              .filter((id): id is string => id !== null && !accountMap.has(id));
            if (missingAccountIds.length > 0) {
              const extraRes = await client.query<{
                id: string;
                owner_user_id: string;
                type: AccountType;
                currency: string;
                visibility: Visibility;
                is_archived: boolean;
              }>(
                `SELECT id, owner_user_id, type, currency, visibility, is_archived
                   FROM public.accounts
                  WHERE workspace_id = $1
                    AND id = ANY($2::uuid[])`,
                [input.workspaceId, missingAccountIds],
              );
              for (const row of extraRes.rows) {
                accountMap.set(row.id, row);
              }
            }

            // Validate source_account_id
            const sourceAcct = accountMap.get(input.sourceAccountId);
            if (
              sourceAcct === undefined ||
              (sourceAcct.visibility === 'PRIVATE' &&
                sourceAcct.owner_user_id !== input.ownerUserId)
            ) {
              throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Source account not found');
            }
            if (sourceAcct.is_archived) {
              throw new HttpError(
                422,
                'ARCHIVED_ACCOUNT',
                'Cannot execute allocation split from an archived account',
              );
            }
            if (sourceAcct.type !== 'ASSET') {
              throw new HttpError(
                422,
                'INVALID_ACCOUNT_TYPE',
                'source_account_id must reference an ASSET account',
              );
            }
            if (sourceAcct.currency.trim() !== currency) {
              throw new HttpError(
                422,
                'CURRENCY_MISMATCH',
                'Source account currency must match allocation bucket currency',
              );
            }

            // Compute exact cent split via allocateByBasisPoints
            const split = allocateByBasisPoints(
              input.totalCents,
              resolved.rows.map((row) => ({
                bucketId: row.id,
                targetBps: Number(row.target_bps),
              })),
            );

            // Validate every funded bucket & apply self-account folding (BR-304)
            let retainedInSourceCents = 0;
            let anyTargetPrivate = false;
            const externalEntries: Array<{
              readonly accountId: string;
              readonly amountCents: number;
              readonly memo: string;
            }> = [];
            const allocations: AppliedBucketAllocationItem[] = [];

            for (let i = 0; i < resolved.rows.length; i += 1) {
              const bucket = resolved.rows[i]!;
              const allocatedCents = split[i]?.allocatedCents ?? 0;

              if (allocatedCents === 0) {
                allocations.push({
                  bucketId: bucket.id,
                  name: bucket.name,
                  targetBps: Number(bucket.target_bps),
                  allocatedCents: 0,
                  transferredCents: 0,
                  retainedInSource: false,
                  targetAccountId: bucket.linked_account_id,
                });
                continue;
              }

              if (bucket.linked_account_id === null) {
                throw new HttpError(
                  422,
                  'BUCKET_ACCOUNT_UNLINKED',
                  `Allocation bucket "${bucket.name}" must be linked to an ASSET account before executing a split`,
                );
              }

              const targetAcct = accountMap.get(bucket.linked_account_id);
              if (
                targetAcct === undefined ||
                (targetAcct.visibility === 'PRIVATE' &&
                  targetAcct.owner_user_id !== input.ownerUserId)
              ) {
                throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Bucket target account not found');
              }
              if (targetAcct.is_archived) {
                throw new HttpError(
                  422,
                  'ARCHIVED_ACCOUNT',
                  `Linked account for bucket "${bucket.name}" is archived`,
                );
              }
              if (targetAcct.type !== 'ASSET') {
                throw new HttpError(
                  422,
                  'INVALID_ACCOUNT_TYPE',
                  `Linked account for bucket "${bucket.name}" must be of type ASSET`,
                );
              }
              if (targetAcct.currency.trim() !== currency) {
                throw new HttpError(
                  422,
                  'CURRENCY_MISMATCH',
                  `Linked account for bucket "${bucket.name}" has mismatched currency`,
                );
              }

              if (targetAcct.visibility === 'PRIVATE') {
                anyTargetPrivate = true;
              }

              if (targetAcct.id === sourceAcct.id) {
                retainedInSourceCents += allocatedCents;
                allocations.push({
                  bucketId: bucket.id,
                  name: bucket.name,
                  targetBps: Number(bucket.target_bps),
                  allocatedCents,
                  transferredCents: 0,
                  retainedInSource: true,
                  targetAccountId: targetAcct.id,
                });
              } else {
                externalEntries.push({
                  accountId: targetAcct.id,
                  amountCents: allocatedCents,
                  memo: `Balde: ${bucket.name}`,
                });
                allocations.push({
                  bucketId: bucket.id,
                  name: bucket.name,
                  targetBps: Number(bucket.target_bps),
                  allocatedCents,
                  transferredCents: allocatedCents,
                  retainedInSource: false,
                  targetAccountId: targetAcct.id,
                });
              }
            }

            const netTransferredCents = input.totalCents - retainedInSourceCents;
            if (netTransferredCents <= 0 || externalEntries.length === 0) {
              throw new HttpError(
                422,
                'NO_EXTERNAL_TRANSFER_REQUIRED',
                'All funded allocation buckets point to source_account_id; no external ledger transfer is needed',
              );
            }

            const txVisibility: Visibility =
              resolved.visibility === 'PRIVATE' ||
              sourceAcct.visibility === 'PRIVATE' ||
              anyTargetPrivate
                ? 'PRIVATE'
                : 'SHARED';

            const ledgerEntriesInput = [
              {
                accountId: sourceAcct.id,
                amountCents: -netTransferredCents,
                memo: input.description,
              },
              ...externalEntries,
            ];

            const internalLedgerKey = deriveInternalBucketSplitLedgerKey(
              input.workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
            );
            const ledgerRequestHash = computeTransactionRequestHash({
              workspaceId: input.workspaceId,
              effectiveDate: input.effectiveDate,
              description: input.description,
              visibility: txVisibility,
              reversalOfTransactionId: null,
              entries: ledgerEntriesInput,
            });

            const txRes = await client.query<{ id: string }>(
              `INSERT INTO public.ledger_transactions (
                 workspace_id, owner_user_id, idempotency_key, request_hash,
                 currency, effective_date, description, visibility, reversal_of_transaction_id
               )
               VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, NULL)
               RETURNING id`,
              [
                input.workspaceId,
                input.ownerUserId,
                internalLedgerKey,
                ledgerRequestHash,
                currency,
                input.effectiveDate,
                input.description,
                txVisibility,
              ],
            );
            const ledgerTransactionId = txRes.rows[0]?.id;
            if (ledgerTransactionId === undefined) {
              throw new HttpError(
                500,
                'INTERNAL_SERVER_ERROR',
                'Failed to create bucket split ledger transaction',
              );
            }

            for (const entry of ledgerEntriesInput) {
              await client.query(
                `INSERT INTO public.ledger_entries (
                   workspace_id, transaction_id, account_id, currency, amount_cents, memo
                 )
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                  input.workspaceId,
                  ledgerTransactionId,
                  entry.accountId,
                  currency,
                  entry.amountCents,
                  entry.memo,
                ],
              );
            }

            const serializedAllocations: SerializedAllocationJsonItem[] = allocations.map((a) => ({
              bucket_id: a.bucketId,
              name: a.name,
              target_bps: a.targetBps,
              allocated_cents: a.allocatedCents,
              transferred_cents: a.transferredCents,
              retained_in_source: a.retainedInSource,
              target_account_id: a.targetAccountId,
            }));

            // 25P02-safe append-only bucket_split_executions insert
            const execRes = await client.query<RawSplitExecutionRow>(
              `INSERT INTO public.bucket_split_executions (
                 workspace_id, owner_user_id, source_account_id, ledger_transaction_id,
                 idempotency_key, request_hash, currency, visibility,
                 total_cents, net_transferred_cents, retained_in_source_cents,
                 effective_date, description, allocations_json
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::date, $13, $14::jsonb)
               ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING
               RETURNING id, workspace_id, source_account_id, ledger_transaction_id,
                         idempotency_key, request_hash, currency, visibility,
                         total_cents, net_transferred_cents, retained_in_source_cents,
                         to_char(effective_date, 'YYYY-MM-DD') AS effective_date,
                         description, allocations_json, created_at`,
              [
                input.workspaceId,
                input.ownerUserId,
                sourceAcct.id,
                ledgerTransactionId,
                input.idempotencyKey,
                input.requestHash,
                currency,
                resolved.visibility,
                input.totalCents,
                netTransferredCents,
                retainedInSourceCents,
                input.effectiveDate,
                input.description,
                JSON.stringify(serializedAllocations),
              ],
            );

            const insertedExec = execRes.rows[0];
            if (insertedExec === undefined) {
              throw new HttpError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with another split execution',
              );
            }

            return {
              execution: hydrateSplitExecutionRow(insertedExec),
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
            (pgErr.constraint === 'uq_ledger_transactions_idempotency' ||
              pgErr.constraint === 'uq_bucket_split_executions_idempotency')
          ) {
            throw new HttpError(
              409,
              'IDEMPOTENCY_KEY_CONFLICT',
              'Idempotency-Key was already used with another transaction or split',
            );
          }
          if (pgErr?.code === '23514') {
            throw mapPgM3CheckViolation(pgErr);
          }
          throw err;
        }
      },
    },

    goals: {
      async listGoals(input: ListGoalsInput): Promise<ListGoalsResult> {
        const pool = resolvePool();
        const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
        if (ws === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const params: unknown[] = [input.workspaceId, input.userId];
        const clauses: string[] = [
          'sg.workspace_id = $1',
          "(sg.visibility = 'SHARED' OR (sg.visibility = 'PRIVATE' AND sg.owner_user_id = $2))",
        ];

        if (!input.includeInactive) {
          clauses.push('sg.is_active = true');
        }
        if (input.currency !== undefined) {
          params.push(input.currency);
          clauses.push(`sg.currency = $${params.length}`);
        }

        const res = await pool.query<RawGoalRow>(
          `SELECT sg.id, sg.workspace_id, sg.owner_user_id, sg.name, sg.currency,
                  sg.target_cents, sg.manual_current_cents, sg.monthly_contribution_cents,
                  to_char(sg.target_date, 'YYYY-MM-DD') AS target_date,
                  sg.allocation_bucket_id, sg.linked_account_id,
                  a.name AS linked_account_name,
                  COALESCE(bal.signed_balance_cents, 0)::bigint AS linked_account_balance_cents,
                  sg.visibility, sg.status, sg.is_active, sg.created_at
             FROM public.savings_goals sg
             LEFT JOIN public.accounts a
               ON a.id = sg.linked_account_id
              AND a.workspace_id = sg.workspace_id
             LEFT JOIN LATERAL (
               SELECT COALESCE(SUM(le.amount_cents), 0)::bigint AS signed_balance_cents
                 FROM public.ledger_entries le
                WHERE sg.linked_account_id IS NOT NULL
                  AND le.workspace_id = sg.workspace_id
                  AND le.account_id = sg.linked_account_id
             ) bal ON true
            WHERE ${clauses.join(' AND ')}
            ORDER BY sg.target_date ASC NULLS LAST, sg.created_at ASC, sg.id ASC`,
          params,
        );

        const goals = res.rows.map((row) => hydrateGoalRow(row, input.currentMonth));

        let totalTargetBig = 0n;
        let totalCurrentBig = 0n;
        let totalRemainingBig = 0n;
        let completedCount = 0;
        let activeCount = 0;

        for (const goal of goals) {
          totalTargetBig += BigInt(goal.targetCents);
          totalCurrentBig += BigInt(goal.currentCents);
          totalRemainingBig += BigInt(goal.remainingCents);
          if (goal.projectionStatus === 'COMPLETED') {
            completedCount += 1;
          }
          if (goal.isActive && goal.status === 'ACTIVE') {
            activeCount += 1;
          }
        }

        return {
          workspaceId: input.workspaceId,
          currentMonth: input.currentMonth,
          goals,
          summary: {
            totalTargetCents: parseSafeBigIntCents(totalTargetBig, 'total_target_cents'),
            totalCurrentCents: parseSafeBigIntCents(totalCurrentBig, 'total_current_cents'),
            totalRemainingCents: parseSafeBigIntCents(totalRemainingBig, 'total_remaining_cents'),
            completedCount,
            activeCount,
          },
        };
      },

      async createGoal(input: CreateGoalInput): Promise<SavingsGoalView> {
        try {
          return await withTransaction(async (client) => {
            const ws = await queryWorkspaceContext(client, input.workspaceId, input.ownerUserId);
            if (ws === null) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }
            if (ws.role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot create savings goals',
              );
            }

            const currency = input.currency ?? ws.defaultCurrency;

            if (input.linkedAccountId !== null) {
              const acctRes = await client.query<{
                id: string;
                owner_user_id: string;
                type: AccountType;
                currency: string;
                visibility: Visibility;
                is_archived: boolean;
              }>(
                `SELECT id, owner_user_id, type, currency, visibility, is_archived
                   FROM public.accounts
                  WHERE id = $1
                    AND workspace_id = $2
                    FOR UPDATE`,
                [input.linkedAccountId, input.workspaceId],
              );
              const acct = acctRes.rows[0];
              if (
                acct === undefined ||
                (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.ownerUserId)
              ) {
                throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Linked account not found');
              }
              if (acct.is_archived) {
                throw new HttpError(
                  422,
                  'ARCHIVED_ACCOUNT',
                  'Cannot link savings goal to an archived account',
                );
              }
              if (acct.type !== 'ASSET') {
                throw new HttpError(
                  422,
                  'INVALID_ACCOUNT_TYPE',
                  'Savings goal linked_account_id must reference an ASSET account',
                );
              }
              if (acct.currency.trim() !== currency) {
                throw new HttpError(
                  422,
                  'CURRENCY_MISMATCH',
                  'Savings goal currency must match linked account currency',
                );
              }
              if (input.visibility === 'SHARED' && acct.visibility === 'PRIVATE') {
                throw new HttpError(
                  422,
                  'VISIBILITY_MISMATCH',
                  'SHARED savings goal cannot link to a PRIVATE account',
                );
              }
            }

            if (input.allocationBucketId !== null) {
              const bucketRes = await client.query<{
                id: string;
                owner_user_id: string;
                currency: string;
                visibility: Visibility;
                is_active: boolean;
              }>(
                `SELECT id, owner_user_id, currency, visibility, is_active
                   FROM public.allocation_buckets
                  WHERE id = $1
                    AND workspace_id = $2
                    AND is_active = true`,
                [input.allocationBucketId, input.workspaceId],
              );
              const bucket = bucketRes.rows[0];
              if (
                bucket === undefined ||
                (bucket.visibility === 'PRIVATE' && bucket.owner_user_id !== input.ownerUserId)
              ) {
                throw new HttpError(404, 'BUCKET_NOT_FOUND', 'Allocation bucket not found');
              }
              if (bucket.currency.trim() !== currency) {
                throw new HttpError(
                  422,
                  'CURRENCY_MISMATCH',
                  'Savings goal currency must match allocation bucket currency',
                );
              }
              if (input.visibility === 'SHARED' && bucket.visibility === 'PRIVATE') {
                throw new HttpError(
                  422,
                  'VISIBILITY_MISMATCH',
                  'SHARED savings goal cannot link to a PRIVATE allocation bucket',
                );
              }
            }

            const manualCurrentCents =
              input.linkedAccountId !== null ? 0 : input.manualCurrentCents;

            const insertRes = await client.query<{ id: string }>(
              `INSERT INTO public.savings_goals (
                 workspace_id, owner_user_id, allocation_bucket_id, linked_account_id,
                 name, currency, target_cents, target_date,
                 manual_current_cents, monthly_contribution_cents,
                 visibility, status, is_active
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, 'ACTIVE', true)
               RETURNING id`,
              [
                input.workspaceId,
                input.ownerUserId,
                input.allocationBucketId,
                input.linkedAccountId,
                input.name,
                currency,
                input.targetCents,
                input.targetDate,
                manualCurrentCents,
                input.monthlyContributionCents,
                input.visibility,
              ],
            );

            const createdId = insertRes.rows[0]?.id;
            if (createdId === undefined) {
              throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create savings goal');
            }

            return queryHydratedGoalById(client, createdId, input.currentMonth);
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (pgErr?.code === '23514') {
            throw mapPgM3CheckViolation(pgErr);
          }
          throw err;
        }
      },

      async updateGoal(input: UpdateGoalInput): Promise<SavingsGoalView> {
        try {
          return await withTransaction(async (client) => {
            // Plain lookup first to discover workspace & validate access before acquiring locks in DAG order
            const lookupRes = await client.query<{
              id: string;
              workspace_id: string;
              owner_user_id: string;
              currency: string;
              visibility: Visibility;
              linked_account_id: string | null;
              role: WorkspaceRole;
            }>(
              `SELECT sg.id, sg.workspace_id, sg.owner_user_id, sg.currency,
                      sg.visibility, sg.linked_account_id, wm.role
                 FROM public.savings_goals sg
                 JOIN public.workspace_members wm
                   ON wm.workspace_id = sg.workspace_id
                  AND wm.user_id = $2
                  AND wm.status = 'ACTIVE'
                WHERE sg.id = $1
                  AND sg.is_active = true
                  AND (sg.visibility = 'SHARED' OR (sg.visibility = 'PRIVATE' AND sg.owner_user_id = $2))`,
              [input.goalId, input.userId],
            );

            const meta = lookupRes.rows[0];
            if (meta === undefined) {
              throw new HttpError(404, 'GOAL_NOT_FOUND', 'Savings goal not found');
            }
            if (meta.role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot update savings goals',
              );
            }

            const goalCurrency = meta.currency.trim();
            const nextLinkedAccountId =
              input.linkedAccountId !== undefined ? input.linkedAccountId : meta.linked_account_id;

            // Global lock Level 1: accounts FOR UPDATE (if linking an account)
            if (input.linkedAccountId !== undefined && input.linkedAccountId !== null) {
              const acctRes = await client.query<{
                id: string;
                owner_user_id: string;
                type: AccountType;
                currency: string;
                visibility: Visibility;
                is_archived: boolean;
              }>(
                `SELECT id, owner_user_id, type, currency, visibility, is_archived
                   FROM public.accounts
                  WHERE id = $1
                    AND workspace_id = $2
                    FOR UPDATE`,
                [input.linkedAccountId, meta.workspace_id],
              );
              const acct = acctRes.rows[0];
              if (
                acct === undefined ||
                (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.userId)
              ) {
                throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Linked account not found');
              }
              if (acct.is_archived) {
                throw new HttpError(
                  422,
                  'ARCHIVED_ACCOUNT',
                  'Cannot link savings goal to an archived account',
                );
              }
              if (acct.type !== 'ASSET') {
                throw new HttpError(
                  422,
                  'INVALID_ACCOUNT_TYPE',
                  'Savings goal linked_account_id must reference an ASSET account',
                );
              }
              if (acct.currency.trim() !== goalCurrency) {
                throw new HttpError(
                  422,
                  'CURRENCY_MISMATCH',
                  'Savings goal currency must match linked account currency',
                );
              }
              if (meta.visibility === 'SHARED' && acct.visibility === 'PRIVATE') {
                throw new HttpError(
                  422,
                  'VISIBILITY_MISMATCH',
                  'SHARED savings goal cannot link to a PRIVATE account',
                );
              }
            }

            // Validate allocation_bucket_id if changed to non-null
            if (input.allocationBucketId !== undefined && input.allocationBucketId !== null) {
              const bucketRes = await client.query<{
                id: string;
                owner_user_id: string;
                currency: string;
                visibility: Visibility;
              }>(
                `SELECT id, owner_user_id, currency, visibility
                   FROM public.allocation_buckets
                  WHERE id = $1
                    AND workspace_id = $2
                    AND is_active = true`,
                [input.allocationBucketId, meta.workspace_id],
              );
              const bucket = bucketRes.rows[0];
              if (
                bucket === undefined ||
                (bucket.visibility === 'PRIVATE' && bucket.owner_user_id !== input.userId)
              ) {
                throw new HttpError(404, 'BUCKET_NOT_FOUND', 'Allocation bucket not found');
              }
              if (bucket.currency.trim() !== goalCurrency) {
                throw new HttpError(
                  422,
                  'CURRENCY_MISMATCH',
                  'Savings goal currency must match allocation bucket currency',
                );
              }
              if (meta.visibility === 'SHARED' && bucket.visibility === 'PRIVATE') {
                throw new HttpError(
                  422,
                  'VISIBILITY_MISMATCH',
                  'SHARED savings goal cannot link to a PRIVATE allocation bucket',
                );
              }
            }

            // Lock target goal row
            const lockedGoalRes = await client.query<{ id: string }>(
              `SELECT id
                 FROM public.savings_goals
                WHERE id = $1
                  AND workspace_id = $2
                  AND is_active = true
                  FOR UPDATE`,
              [meta.id, meta.workspace_id],
            );
            if (lockedGoalRes.rows[0] === undefined) {
              throw new HttpError(404, 'GOAL_NOT_FOUND', 'Savings goal not found');
            }

            const sets: string[] = [];
            const params: unknown[] = [];

            if (input.name !== undefined) {
              params.push(input.name);
              sets.push(`name = $${params.length}`);
            }
            if (input.targetCents !== undefined) {
              params.push(input.targetCents);
              sets.push(`target_cents = $${params.length}`);
            }
            if (input.targetDate !== undefined) {
              params.push(input.targetDate);
              sets.push(`target_date = $${params.length}::date`);
            }
            if (input.monthlyContributionCents !== undefined) {
              params.push(input.monthlyContributionCents);
              sets.push(`monthly_contribution_cents = $${params.length}`);
            }
            if (input.allocationBucketId !== undefined) {
              params.push(input.allocationBucketId);
              sets.push(`allocation_bucket_id = $${params.length}`);
            }
            if (input.linkedAccountId !== undefined) {
              params.push(input.linkedAccountId);
              sets.push(`linked_account_id = $${params.length}`);
              if (input.linkedAccountId !== null) {
                params.push(0);
                sets.push(`manual_current_cents = $${params.length}`);
              }
            }
            if (input.manualCurrentCents !== undefined && nextLinkedAccountId === null) {
              params.push(input.manualCurrentCents);
              sets.push(`manual_current_cents = $${params.length}`);
            }
            if (input.status !== undefined) {
              params.push(input.status);
              sets.push(`status = $${params.length}`);
            }

            sets.push('updated_at = now()');
            params.push(meta.id);
            const idIdx = params.length;

            await client.query(
              `UPDATE public.savings_goals
                  SET ${sets.join(', ')}
                WHERE id = $${idIdx}`,
              params,
            );

            return queryHydratedGoalById(client, meta.id, input.currentMonth);
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (pgErr?.code === '23514') {
            throw mapPgM3CheckViolation(pgErr);
          }
          throw err;
        }
      },

      async deactivateGoal(input: {
        readonly goalId: string;
        readonly userId: string;
      }): Promise<{ readonly id: string; readonly isActive: false }> {
        return withTransaction(async (client) => {
          const res = await client.query<{ id: string; role: WorkspaceRole }>(
            `SELECT sg.id, wm.role
               FROM public.savings_goals sg
               JOIN public.workspace_members wm
                 ON wm.workspace_id = sg.workspace_id
                AND wm.user_id = $2
                AND wm.status = 'ACTIVE'
              WHERE sg.id = $1
                AND sg.is_active = true
                AND (sg.visibility = 'SHARED' OR (sg.visibility = 'PRIVATE' AND sg.owner_user_id = $2))
                FOR UPDATE OF sg`,
            [input.goalId, input.userId],
          );

          const row = res.rows[0];
          if (row === undefined) {
            throw new HttpError(404, 'GOAL_NOT_FOUND', 'Savings goal not found');
          }
          if (row.role === 'VIEWER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'VIEWER members cannot archive savings goals',
            );
          }

          await client.query(
            `UPDATE public.savings_goals
                SET is_active = false,
                    status = 'ARCHIVED',
                    updated_at = now()
              WHERE id = $1`,
            [row.id],
          );

          return { id: row.id, isActive: false };
        }, resolvePool());
      },
    },
  };
}
