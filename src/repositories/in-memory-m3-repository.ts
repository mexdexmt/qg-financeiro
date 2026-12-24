import crypto from 'node:crypto';
import {
  BucketsGoalsError,
  computeBucketDrift,
  computeGoalProjection,
} from '../domain/buckets-and-goals';
import { allocateByBasisPoints, BASIS_POINTS_TOTAL, DomainMathError } from '../domain/money';
import { HttpError } from '../http/errors';
import type { InMemorySharedState } from './in-memory-m2-repository';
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
  type LedgerEntryRecord,
  type LedgerTransactionRecord,
  type Visibility,
} from './types';

interface MutableAllocationBucket {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  name: string;
  category: BucketCategory;
  targetBps: number;
  readonly currency: string;
  linkedAccountId: string | null;
  readonly visibility: Visibility;
  isActive: boolean;
  sortOrder: number;
}

interface StoredSplitExecution {
  readonly record: BucketSplitExecutionRecord;
  readonly requestHash: string;
}

interface MutableSavingsGoal {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  name: string;
  readonly currency: string;
  targetCents: number;
  manualCurrentCents: number;
  monthlyContributionCents: number;
  targetDate: string | null;
  allocationBucketId: string | null;
  linkedAccountId: string | null;
  readonly visibility: Visibility;
  status: GoalRecordStatus;
  isActive: boolean;
  readonly createdAt: string;
}

export interface InMemoryM3Bundle {
  readonly buckets: BucketRepository;
  readonly goals: GoalRepository;
  readonly hasSharedAccountLinks: (
    accountId: string,
    workspaceId: string,
    accountOwnerUserId: string,
  ) => boolean;
}

export function createInMemoryM3Repositories(shared: InMemorySharedState): InMemoryM3Bundle {
  const bucketsById = new Map<string, MutableAllocationBucket>();
  const splitExecutionsById = new Map<string, StoredSplitExecution>();
  const splitExecutionIdByIdempotency = new Map<string, string>();
  const goalsById = new Map<string, MutableSavingsGoal>();

  const idemScopeKey = (workspaceId: string, userId: string, key: string): string =>
    `${workspaceId}:${userId}:${key}`;

  function computeSignedAccountBalance(workspaceId: string, accountId: string): number {
    let sum = 0n;
    for (const stored of shared.transactionsById.values()) {
      if (stored.record.workspaceId !== workspaceId) {
        continue;
      }
      for (const entry of stored.record.entries) {
        if (entry.accountId === accountId) {
          sum += BigInt(entry.amountCents);
        }
      }
    }
    return parseSafeBigIntCents(sum, 'signed_balance_cents');
  }

  function listActiveBucketsForScopeSync(
    workspaceId: string,
    currency: string,
    visibility: Visibility,
    userId: string,
  ): MutableAllocationBucket[] {
    const list: MutableAllocationBucket[] = [];
    for (const bucket of bucketsById.values()) {
      if (
        bucket.workspaceId !== workspaceId ||
        bucket.currency !== currency ||
        bucket.visibility !== visibility ||
        !bucket.isActive
      ) {
        continue;
      }
      if (visibility === 'PRIVATE' && bucket.ownerUserId !== userId) {
        continue;
      }
      list.push(bucket);
    }
    list.sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return a.id.localeCompare(b.id);
    });
    return list;
  }

  function resolveActiveScopeSync(
    workspaceId: string,
    currency: string,
    requestedVisibility: Visibility | undefined,
    userId: string,
  ): { readonly visibility: Visibility | null; readonly rows: MutableAllocationBucket[] } {
    if (requestedVisibility !== undefined) {
      return {
        visibility: requestedVisibility,
        rows: listActiveBucketsForScopeSync(workspaceId, currency, requestedVisibility, userId),
      };
    }

    const privateRows = listActiveBucketsForScopeSync(workspaceId, currency, 'PRIVATE', userId);
    if (privateRows.length > 0) {
      return { visibility: 'PRIVATE', rows: privateRows };
    }

    const sharedRows = listActiveBucketsForScopeSync(workspaceId, currency, 'SHARED', userId);
    if (sharedRows.length > 0) {
      return { visibility: 'SHARED', rows: sharedRows };
    }

    return { visibility: null, rows: [] };
  }

  function buildBucketsResponse(
    workspaceId: string,
    currency: string,
    visibility: Visibility | null,
    rows: readonly MutableAllocationBucket[],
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
      rows.map((bucket) => ({
        bucketId: bucket.id,
        targetBps: bucket.targetBps,
        actualCents:
          bucket.linkedAccountId !== null
            ? computeSignedAccountBalance(workspaceId, bucket.linkedAccountId)
            : 0,
      })),
    );

    const buckets: AllocationBucketItemView[] = rows.map((bucket, idx) => {
      const d = drift.buckets[idx]!;
      const linkedAcct =
        bucket.linkedAccountId !== null ? shared.accountsById.get(bucket.linkedAccountId) : undefined;
      return {
        id: bucket.id,
        workspaceId: bucket.workspaceId,
        ownerUserId: bucket.ownerUserId,
        name: bucket.name,
        category: bucket.category,
        targetBps: d.targetBps,
        linkedAccountId: bucket.linkedAccountId,
        linkedAccountName: linkedAcct?.name ?? null,
        actualCents: d.actualCents,
        actualBps: d.actualBps,
        driftBps: d.driftBps,
        targetCents: d.targetCents,
        rebalanceDeltaCents: d.rebalanceDeltaCents,
        visibility: bucket.visibility,
        sortOrder: bucket.sortOrder,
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

  function hydrateGoal(goal: MutableSavingsGoal, currentMonth: string): SavingsGoalView {
    const linkedAcct =
      goal.linkedAccountId !== null ? shared.accountsById.get(goal.linkedAccountId) : undefined;
    const currentCents =
      goal.linkedAccountId !== null
        ? computeSignedAccountBalance(goal.workspaceId, goal.linkedAccountId)
        : goal.manualCurrentCents;

    const projection = computeGoalProjection({
      targetCents: goal.targetCents,
      currentCents,
      monthlyContributionCents: goal.monthlyContributionCents,
      currentMonth,
      targetDate: goal.targetDate,
    });

    return {
      id: goal.id,
      workspaceId: goal.workspaceId,
      ownerUserId: goal.ownerUserId,
      name: goal.name,
      currency: goal.currency,
      targetCents: goal.targetCents,
      currentCents,
      manualCurrentCents: goal.manualCurrentCents,
      remainingCents: projection.remainingCents,
      progressBps: projection.progressBps,
      targetDate: goal.targetDate,
      monthlyContributionCents: goal.monthlyContributionCents,
      requiredMonthlyCents: projection.requiredMonthlyCents,
      monthsToCompletion: projection.monthsToCompletion,
      estimatedCompletionMonth: projection.estimatedCompletionMonth,
      projectionStatus: projection.status,
      allocationBucketId: goal.allocationBucketId,
      linkedAccountId: goal.linkedAccountId,
      linkedAccountName: linkedAcct?.name ?? null,
      visibility: goal.visibility,
      status: goal.status,
      isActive: goal.isActive,
      createdAt: goal.createdAt,
    };
  }

  return {
    hasSharedAccountLinks(
      accountId: string,
      workspaceId: string,
      accountOwnerUserId: string,
    ): boolean {
      for (const bucket of bucketsById.values()) {
        if (
          bucket.isActive &&
          bucket.workspaceId === workspaceId &&
          bucket.linkedAccountId === accountId &&
          (bucket.visibility === 'SHARED' || bucket.ownerUserId !== accountOwnerUserId)
        ) {
          return true;
        }
      }
      for (const goal of goalsById.values()) {
        if (
          goal.isActive &&
          goal.workspaceId === workspaceId &&
          goal.linkedAccountId === accountId &&
          (goal.visibility === 'SHARED' || goal.ownerUserId !== accountOwnerUserId)
        ) {
          return true;
        }
      }
      return false;
    },
    buckets: {
      async getBuckets(input: GetBucketsInput): Promise<AllocationBucketsResult> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.userId);
        const ws = shared.workspacesById.get(input.workspaceId);
        if (membership === null || ws === undefined) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const currency = input.currency ?? ws.defaultCurrency;
        const resolved = resolveActiveScopeSync(
          input.workspaceId,
          currency,
          input.visibility,
          input.userId,
        );
        return buildBucketsResponse(input.workspaceId, currency, resolved.visibility, resolved.rows);
      },

      async replaceBuckets(input: ReplaceBucketsInput): Promise<AllocationBucketsResult> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.ownerUserId);
        const ws = shared.workspacesById.get(input.workspaceId);
        if (membership === null || ws === undefined) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot modify allocation buckets',
          );
        }

        const currency = input.currency ?? ws.defaultCurrency;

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

        // Validate linked accounts
        for (const accountId of seenAccounts) {
          const acct = shared.accountsById.get(accountId);
          if (
            acct === undefined ||
            acct.workspaceId !== input.workspaceId ||
            (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Linked account not found');
          }
          if (acct.isArchived) {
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
          if (acct.currency !== currency) {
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

        // Validate preserved IDs belong to this exact scope
        for (const id of seenIds) {
          const existing = bucketsById.get(id);
          if (
            existing === undefined ||
            existing.workspaceId !== input.workspaceId ||
            existing.currency !== currency ||
            existing.visibility !== input.visibility ||
            (input.visibility === 'PRIVATE' && existing.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'BUCKET_NOT_FOUND', 'Allocation bucket not found in scope');
          }
        }

        // Soft-deactivate all currently active rows in scope
        for (const bucket of bucketsById.values()) {
          if (
            bucket.workspaceId === input.workspaceId &&
            bucket.currency === currency &&
            bucket.visibility === input.visibility &&
            bucket.isActive &&
            (input.visibility === 'SHARED' || bucket.ownerUserId === input.ownerUserId)
          ) {
            bucket.isActive = false;
          }
        }

        // Reactivate preserved IDs & create new buckets
        for (const item of input.buckets) {
          if (item.id !== undefined) {
            const existing = bucketsById.get(item.id)!;
            existing.name = item.name;
            existing.category = item.category;
            existing.targetBps = item.targetBps;
            existing.linkedAccountId = item.linkedAccountId;
            existing.sortOrder = item.sortOrder;
            existing.isActive = true;
          } else {
            const created: MutableAllocationBucket = {
              id: crypto.randomUUID(),
              workspaceId: input.workspaceId,
              ownerUserId: input.ownerUserId,
              name: item.name,
              category: item.category,
              targetBps: item.targetBps,
              currency,
              linkedAccountId: item.linkedAccountId,
              visibility: input.visibility,
              isActive: true,
              sortOrder: item.sortOrder,
            };
            bucketsById.set(created.id, created);
          }
        }

        try {
          const refreshed = listActiveBucketsForScopeSync(
            input.workspaceId,
            currency,
            input.visibility,
            input.ownerUserId,
          );
          return buildBucketsResponse(input.workspaceId, currency, input.visibility, refreshed);
        } catch (err) {
          if (err instanceof BucketsGoalsError || err instanceof DomainMathError) {
            throw new HttpError(422, 'INVALID_BASIS_POINTS_SUM', err.message);
          }
          throw err;
        }
      },

      async previewBucketSplit(input: PreviewBucketSplitInput): Promise<PreviewBucketSplitResult> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.userId);
        const ws = shared.workspacesById.get(input.workspaceId);
        if (membership === null || ws === undefined) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const currency = input.currency ?? ws.defaultCurrency;
        const resolved = resolveActiveScopeSync(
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
          resolved.rows.map((bucket) => ({
            bucketId: bucket.id,
            targetBps: bucket.targetBps,
          })),
        );

        const allocations: PreviewBucketAllocationItem[] = resolved.rows.map((bucket, idx) => {
          const linkedAcct =
            bucket.linkedAccountId !== null
              ? shared.accountsById.get(bucket.linkedAccountId)
              : undefined;
          return {
            bucketId: bucket.id,
            name: bucket.name,
            targetBps: bucket.targetBps,
            allocatedCents: split[idx]?.allocatedCents ?? 0,
            linkedAccountId: bucket.linkedAccountId,
            linkedAccountName: linkedAcct?.name ?? null,
          };
        });

        return {
          workspaceId: input.workspaceId,
          currency,
          visibility: resolved.visibility,
          totalCents: input.totalCents,
          allocations,
        };
      },

      async applyBucketSplit(input: ApplyBucketSplitInput): Promise<ApplyBucketSplitResult> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.ownerUserId);
        const ws = shared.workspacesById.get(input.workspaceId);
        if (membership === null || ws === undefined) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot execute allocation bucket splits',
          );
        }

        const idemKey = idemScopeKey(input.workspaceId, input.ownerUserId, input.idempotencyKey);
        const existingExecId = splitExecutionIdByIdempotency.get(idemKey);
        if (existingExecId !== undefined) {
          const existing = splitExecutionsById.get(existingExecId);
          if (existing !== undefined) {
            if (existing.requestHash !== input.requestHash) {
              throw new HttpError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with a different split payload',
              );
            }
            return { execution: existing.record, replayed: true };
          }
        }

        const currency = input.currency ?? ws.defaultCurrency;
        const resolved = resolveActiveScopeSync(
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

        const sourceAcct = shared.accountsById.get(input.sourceAccountId);
        if (
          sourceAcct === undefined ||
          sourceAcct.workspaceId !== input.workspaceId ||
          (sourceAcct.visibility === 'PRIVATE' && sourceAcct.ownerUserId !== input.ownerUserId)
        ) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Source account not found');
        }
        if (sourceAcct.isArchived) {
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
        if (sourceAcct.currency !== currency) {
          throw new HttpError(
            422,
            'CURRENCY_MISMATCH',
            'Source account currency must match allocation bucket currency',
          );
        }

        const split = allocateByBasisPoints(
          input.totalCents,
          resolved.rows.map((bucket) => ({
            bucketId: bucket.id,
            targetBps: bucket.targetBps,
          })),
        );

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
              targetBps: bucket.targetBps,
              allocatedCents: 0,
              transferredCents: 0,
              retainedInSource: false,
              targetAccountId: bucket.linkedAccountId,
            });
            continue;
          }

          if (bucket.linkedAccountId === null) {
            throw new HttpError(
              422,
              'BUCKET_ACCOUNT_UNLINKED',
              `Allocation bucket "${bucket.name}" must be linked to an ASSET account before executing a split`,
            );
          }

          const targetAcct = shared.accountsById.get(bucket.linkedAccountId);
          if (
            targetAcct === undefined ||
            targetAcct.workspaceId !== input.workspaceId ||
            (targetAcct.visibility === 'PRIVATE' && targetAcct.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Bucket target account not found');
          }
          if (targetAcct.isArchived) {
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
          if (targetAcct.currency !== currency) {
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
              targetBps: bucket.targetBps,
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
              targetBps: bucket.targetBps,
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

        const ledgerEntriesRaw = [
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
        const now = new Date().toISOString();
        const txId = crypto.randomUUID();
        const entries: LedgerEntryRecord[] = ledgerEntriesRaw.map((e) => ({
          id: crypto.randomUUID(),
          accountId: e.accountId,
          amountCents: e.amountCents,
          memo: e.memo,
        }));
        const txRecord: LedgerTransactionRecord = {
          id: txId,
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          idempotencyKey: internalLedgerKey,
          currency,
          effectiveDate: input.effectiveDate,
          description: input.description,
          visibility: txVisibility,
          reversalOfTransactionId: null,
          createdAt: now,
          entries,
        };
        const txRequestHash = computeTransactionRequestHash({
          workspaceId: input.workspaceId,
          effectiveDate: input.effectiveDate,
          description: input.description,
          visibility: txVisibility,
          reversalOfTransactionId: null,
          entries: ledgerEntriesRaw,
        });
        shared.transactionsById.set(txId, { record: txRecord, requestHash: txRequestHash });
        shared.transactionIdByIdempotency.set(
          idemScopeKey(input.workspaceId, input.ownerUserId, internalLedgerKey),
          txId,
        );

        const execution: BucketSplitExecutionRecord = {
          executionId: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          sourceAccountId: sourceAcct.id,
          ledgerTransactionId: txId,
          idempotencyKey: input.idempotencyKey,
          currency,
          visibility: resolved.visibility,
          effectiveDate: input.effectiveDate,
          description: input.description,
          totalCents: input.totalCents,
          netTransferredCents,
          retainedInSourceCents,
          allocations,
          createdAt: now,
        };

        splitExecutionsById.set(execution.executionId, {
          record: execution,
          requestHash: input.requestHash,
        });
        splitExecutionIdByIdempotency.set(idemKey, execution.executionId);

        return { execution, replayed: false };
      },
    },

    goals: {
      async listGoals(input: ListGoalsInput): Promise<ListGoalsResult> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const matched: MutableSavingsGoal[] = [];
        for (const goal of goalsById.values()) {
          if (goal.workspaceId !== input.workspaceId) {
            continue;
          }
          if (!input.includeInactive && !goal.isActive) {
            continue;
          }
          if (goal.visibility === 'PRIVATE' && goal.ownerUserId !== input.userId) {
            continue;
          }
          if (input.currency !== undefined && goal.currency !== input.currency) {
            continue;
          }
          matched.push(goal);
        }

        matched.sort((a, b) => {
          if (a.targetDate !== b.targetDate) {
            if (a.targetDate === null) return 1;
            if (b.targetDate === null) return -1;
            return a.targetDate.localeCompare(b.targetDate);
          }
          if (a.createdAt !== b.createdAt) {
            return a.createdAt.localeCompare(b.createdAt);
          }
          return a.id.localeCompare(b.id);
        });

        const goals = matched.map((g) => hydrateGoal(g, input.currentMonth));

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
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.ownerUserId);
        const ws = shared.workspacesById.get(input.workspaceId);
        if (membership === null || ws === undefined) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot create savings goals',
          );
        }

        const currency = input.currency ?? ws.defaultCurrency;

        if (input.linkedAccountId !== null) {
          const acct = shared.accountsById.get(input.linkedAccountId);
          if (
            acct === undefined ||
            acct.workspaceId !== input.workspaceId ||
            (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Linked account not found');
          }
          if (acct.isArchived) {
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
          if (acct.currency !== currency) {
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
          const bucket = bucketsById.get(input.allocationBucketId);
          if (
            bucket === undefined ||
            !bucket.isActive ||
            bucket.workspaceId !== input.workspaceId ||
            (bucket.visibility === 'PRIVATE' && bucket.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'BUCKET_NOT_FOUND', 'Allocation bucket not found');
          }
          if (bucket.currency !== currency) {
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

        const goal: MutableSavingsGoal = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          name: input.name,
          currency,
          targetCents: input.targetCents,
          manualCurrentCents: input.linkedAccountId !== null ? 0 : input.manualCurrentCents,
          monthlyContributionCents: input.monthlyContributionCents,
          targetDate: input.targetDate,
          allocationBucketId: input.allocationBucketId,
          linkedAccountId: input.linkedAccountId,
          visibility: input.visibility,
          status: 'ACTIVE',
          isActive: true,
          createdAt: new Date().toISOString(),
        };

        goalsById.set(goal.id, goal);
        return hydrateGoal(goal, input.currentMonth);
      },

      async updateGoal(input: UpdateGoalInput): Promise<SavingsGoalView> {
        const goal = goalsById.get(input.goalId);
        if (goal === undefined || !goal.isActive) {
          throw new HttpError(404, 'GOAL_NOT_FOUND', 'Savings goal not found');
        }

        const membership = shared.getActiveMembershipSync(goal.workspaceId, input.userId);
        if (
          membership === null ||
          (goal.visibility === 'PRIVATE' && goal.ownerUserId !== input.userId)
        ) {
          throw new HttpError(404, 'GOAL_NOT_FOUND', 'Savings goal not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot update savings goals',
          );
        }

        if (input.linkedAccountId !== undefined && input.linkedAccountId !== null) {
          const acct = shared.accountsById.get(input.linkedAccountId);
          if (
            acct === undefined ||
            acct.workspaceId !== goal.workspaceId ||
            (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.userId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Linked account not found');
          }
          if (acct.isArchived) {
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
          if (acct.currency !== goal.currency) {
            throw new HttpError(
              422,
              'CURRENCY_MISMATCH',
              'Savings goal currency must match linked account currency',
            );
          }
          if (goal.visibility === 'SHARED' && acct.visibility === 'PRIVATE') {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'SHARED savings goal cannot link to a PRIVATE account',
            );
          }
        }

        if (input.allocationBucketId !== undefined && input.allocationBucketId !== null) {
          const bucket = bucketsById.get(input.allocationBucketId);
          if (
            bucket === undefined ||
            !bucket.isActive ||
            bucket.workspaceId !== goal.workspaceId ||
            (bucket.visibility === 'PRIVATE' && bucket.ownerUserId !== input.userId)
          ) {
            throw new HttpError(404, 'BUCKET_NOT_FOUND', 'Allocation bucket not found');
          }
          if (bucket.currency !== goal.currency) {
            throw new HttpError(
              422,
              'CURRENCY_MISMATCH',
              'Savings goal currency must match allocation bucket currency',
            );
          }
          if (goal.visibility === 'SHARED' && bucket.visibility === 'PRIVATE') {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'SHARED savings goal cannot link to a PRIVATE allocation bucket',
            );
          }
        }

        if (input.name !== undefined) goal.name = input.name;
        if (input.targetCents !== undefined) goal.targetCents = input.targetCents;
        if (input.targetDate !== undefined) goal.targetDate = input.targetDate;
        if (input.monthlyContributionCents !== undefined) {
          goal.monthlyContributionCents = input.monthlyContributionCents;
        }
        if (input.allocationBucketId !== undefined) {
          goal.allocationBucketId = input.allocationBucketId;
        }
        if (input.linkedAccountId !== undefined) {
          goal.linkedAccountId = input.linkedAccountId;
          if (input.linkedAccountId !== null) {
            goal.manualCurrentCents = 0;
          }
        }
        if (input.manualCurrentCents !== undefined && goal.linkedAccountId === null) {
          goal.manualCurrentCents = input.manualCurrentCents;
        }
        if (input.status !== undefined) goal.status = input.status;

        return hydrateGoal(goal, input.currentMonth);
      },

      async deactivateGoal(input: {
        readonly goalId: string;
        readonly userId: string;
      }): Promise<{ readonly id: string; readonly isActive: false }> {
        const goal = goalsById.get(input.goalId);
        if (goal === undefined || !goal.isActive) {
          throw new HttpError(404, 'GOAL_NOT_FOUND', 'Savings goal not found');
        }

        const membership = shared.getActiveMembershipSync(goal.workspaceId, input.userId);
        if (
          membership === null ||
          (goal.visibility === 'PRIVATE' && goal.ownerUserId !== input.userId)
        ) {
          throw new HttpError(404, 'GOAL_NOT_FOUND', 'Savings goal not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot archive savings goals',
          );
        }

        goal.isActive = false;
        goal.status = 'ARCHIVED';
        return { id: goal.id, isActive: false };
      },
    },
  };
}
