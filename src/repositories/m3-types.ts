import crypto from 'node:crypto';
import type { GoalProjectionStatus } from '../domain/buckets-and-goals';
import type { Visibility } from './types';

export type BucketCategory =
  | 'EMERGENCY_RESERVE'
  | 'FIXED_INCOME'
  | 'VARIABLE_INCOME'
  | 'ESSENTIALS'
  | 'GOALS'
  | 'CUSTOM';

export type GoalRecordStatus = 'ACTIVE' | 'ACHIEVED' | 'PAUSED' | 'ARCHIVED';
export type GoalPatchableStatus = 'ACTIVE' | 'PAUSED';

export interface AllocationBucketItemView {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly category: BucketCategory;
  readonly targetBps: number;
  readonly linkedAccountId: string | null;
  readonly linkedAccountName: string | null;
  readonly actualCents: number;
  readonly actualBps: number;
  readonly driftBps: number;
  readonly targetCents: number;
  readonly rebalanceDeltaCents: number;
  readonly visibility: Visibility;
  readonly sortOrder: number;
}

export interface AllocationBucketsResult {
  readonly workspaceId: string;
  readonly currency: string;
  readonly visibility: Visibility | null;
  readonly buckets: readonly AllocationBucketItemView[];
  readonly summary: {
    readonly totalAllocatedAssetsCents: number;
    readonly targetBpsTotal: number;
    readonly isConfigured: boolean;
    readonly maxAbsDriftBps: number;
  };
}

export interface GetBucketsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly currency?: string;
  readonly visibility?: Visibility;
}

export interface ReplaceBucketItemInput {
  readonly id?: string;
  readonly name: string;
  readonly category: BucketCategory;
  readonly targetBps: number;
  readonly linkedAccountId: string | null;
  readonly sortOrder: number;
}

export interface ReplaceBucketsInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly currency?: string;
  readonly buckets: readonly ReplaceBucketItemInput[];
}

export interface PreviewBucketSplitInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly totalCents: number;
  readonly currency?: string;
  readonly visibility?: Visibility;
}

export interface PreviewBucketAllocationItem {
  readonly bucketId: string;
  readonly name: string;
  readonly targetBps: number;
  readonly allocatedCents: number;
  readonly linkedAccountId: string | null;
  readonly linkedAccountName: string | null;
}

export interface PreviewBucketSplitResult {
  readonly workspaceId: string;
  readonly currency: string;
  readonly visibility: Visibility;
  readonly totalCents: number;
  readonly allocations: readonly PreviewBucketAllocationItem[];
}

export interface ApplyBucketSplitInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly sourceAccountId: string;
  readonly totalCents: number;
  readonly effectiveDate: string;
  readonly description: string;
  readonly currency?: string;
  readonly visibility?: Visibility;
}

export interface AppliedBucketAllocationItem {
  readonly bucketId: string;
  readonly name: string;
  readonly targetBps: number;
  readonly allocatedCents: number;
  readonly transferredCents: number;
  readonly retainedInSource: boolean;
  readonly targetAccountId: string | null;
}

export interface BucketSplitExecutionRecord {
  readonly executionId: string;
  readonly workspaceId: string;
  readonly sourceAccountId: string;
  readonly ledgerTransactionId: string;
  readonly idempotencyKey: string;
  readonly currency: string;
  readonly visibility: Visibility;
  readonly effectiveDate: string;
  readonly description: string;
  readonly totalCents: number;
  readonly netTransferredCents: number;
  readonly retainedInSourceCents: number;
  readonly allocations: readonly AppliedBucketAllocationItem[];
  readonly createdAt: string;
}

export interface ApplyBucketSplitResult {
  readonly execution: BucketSplitExecutionRecord;
  readonly replayed: boolean;
}

export interface SavingsGoalView {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly currency: string;
  readonly targetCents: number;
  readonly currentCents: number;
  readonly manualCurrentCents: number;
  readonly remainingCents: number;
  readonly progressBps: number;
  readonly targetDate: string | null;
  readonly monthlyContributionCents: number;
  readonly requiredMonthlyCents: number | null;
  readonly monthsToCompletion: number | null;
  readonly estimatedCompletionMonth: string | null;
  readonly projectionStatus: GoalProjectionStatus;
  readonly allocationBucketId: string | null;
  readonly linkedAccountId: string | null;
  readonly linkedAccountName: string | null;
  readonly visibility: Visibility;
  readonly status: GoalRecordStatus;
  readonly isActive: boolean;
  readonly createdAt: string;
}

export interface ListGoalsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly currency?: string;
  readonly includeInactive: boolean;
  readonly currentMonth: string;
}

export interface ListGoalsResult {
  readonly workspaceId: string;
  readonly currentMonth: string;
  readonly goals: readonly SavingsGoalView[];
  readonly summary: {
    readonly totalTargetCents: number;
    readonly totalCurrentCents: number;
    readonly totalRemainingCents: number;
    readonly completedCount: number;
    readonly activeCount: number;
  };
}

export interface CreateGoalInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly currency?: string;
  readonly targetCents: number;
  readonly targetDate: string | null;
  readonly monthlyContributionCents: number;
  readonly manualCurrentCents: number;
  readonly allocationBucketId: string | null;
  readonly linkedAccountId: string | null;
  readonly visibility: Visibility;
  readonly currentMonth: string;
}

export interface UpdateGoalInput {
  readonly goalId: string;
  readonly userId: string;
  readonly name?: string;
  readonly targetCents?: number;
  readonly targetDate?: string | null;
  readonly monthlyContributionCents?: number;
  readonly manualCurrentCents?: number;
  readonly allocationBucketId?: string | null;
  readonly linkedAccountId?: string | null;
  readonly status?: GoalPatchableStatus;
  readonly currentMonth: string;
}

export interface BucketRepository {
  getBuckets(input: GetBucketsInput): Promise<AllocationBucketsResult>;
  replaceBuckets(input: ReplaceBucketsInput): Promise<AllocationBucketsResult>;
  previewBucketSplit(input: PreviewBucketSplitInput): Promise<PreviewBucketSplitResult>;
  applyBucketSplit(input: ApplyBucketSplitInput): Promise<ApplyBucketSplitResult>;
}

export interface GoalRepository {
  listGoals(input: ListGoalsInput): Promise<ListGoalsResult>;
  createGoal(input: CreateGoalInput): Promise<SavingsGoalView>;
  updateGoal(input: UpdateGoalInput): Promise<SavingsGoalView>;
  deactivateGoal(input: {
    readonly goalId: string;
    readonly userId: string;
  }): Promise<{ readonly id: string; readonly isActive: false }>;
}

// ============================================================================
// M3 Deterministic Hashing Helpers (QG-SEC-029 whitespace-disjoint internal keys)
// ============================================================================

export function computeBucketSplitRequestHash(payload: {
  readonly workspaceId: string;
  readonly sourceAccountId: string;
  readonly totalCents: number;
  readonly effectiveDate: string;
  readonly description: string;
  readonly currency: string | null;
  readonly visibility: Visibility | null;
}): string {
  const canonical = JSON.stringify({
    workspace_id: payload.workspaceId,
    source_account_id: payload.sourceAccountId,
    total_cents: payload.totalCents,
    effective_date: payload.effectiveDate,
    description: payload.description,
    currency: payload.currency,
    visibility: payload.visibility,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Derives a deterministic internal ledger idempotency key prefixed with whitespace
 * (`internal bs:<64-hex>`), which is mathematically disjoint from HTTP `Idempotency-Key`
 * (`/^[!-~]{1,128}$/`) so manual `/transactions` calls can never collide (QG-SEC-029).
 */
export function deriveInternalBucketSplitLedgerKey(
  workspaceId: string,
  ownerUserId: string,
  reqIdempotencyKey: string,
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${workspaceId}:${ownerUserId}:${reqIdempotencyKey}`, 'utf8')
    .digest('hex');
  return `internal bs:${digest}`;
}
