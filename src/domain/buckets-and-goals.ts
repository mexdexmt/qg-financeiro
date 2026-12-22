import type { BillingYearMonth, IsoDateString } from './billing-cycle';
import { allocateByBasisPoints, BASIS_POINTS_TOTAL, type BasisPoints, type Cents } from './money';

export const MAX_ALLOCATION_BUCKETS = 20 as const;

export type BucketsGoalsErrorCode =
  | 'EMPTY_BUCKETS'
  | 'TOO_MANY_BUCKETS'
  | 'INVALID_BUCKET_ID'
  | 'DUPLICATE_BUCKET_ID'
  | 'INVALID_BASIS_POINTS'
  | 'BASIS_POINTS_SUM_MISMATCH'
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_TARGET_CENTS'
  | 'NEGATIVE_CONTRIBUTION'
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_DATE_FORMAT'
  | 'INVALID_CALENDAR_DATE';

export class BucketsGoalsError extends Error {
  public readonly code: BucketsGoalsErrorCode;

  constructor(code: BucketsGoalsErrorCode, message: string) {
    super(message);
    this.name = 'BucketsGoalsError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface BucketDriftInput {
  bucketId: string;
  targetBps: BasisPoints;
  /** Live linked ASSET balance (signed safe integer cents; 0 if unlinked; negative clamped to 0 for weights). */
  actualCents: Cents;
}

export interface BucketDriftItem {
  bucketId: string;
  targetBps: BasisPoints;
  /** Original signed actualCents passed in. */
  actualCents: Cents;
  /** Effective non-negative allocation share in basis points (SUM === 10_000 when totalAssets > 0, else all 0). */
  actualBps: BasisPoints;
  /** Exact signed drift: actualBps - targetBps. */
  driftBps: number;
  /** Target balance for this bucket at current positive total assets (from allocateByBasisPoints). */
  targetCents: Cents;
  /** Signed cents needed to reach target: targetCents - Math.max(0, actualCents). SUM === 0! */
  rebalanceDeltaCents: Cents;
}

export interface BucketDriftResult {
  /** Sum of Math.max(0, actualCents) across all buckets. */
  totalAllocatedAssetsCents: Cents;
  /** Always 10_000 for valid inputs. */
  targetBpsTotal: BasisPoints;
  /** Maximum Math.abs(driftBps) across all buckets. */
  maxAbsDriftBps: number;
  /** Results in ORIGINAL input order. */
  buckets: BucketDriftItem[];
}

export type GoalProjectionStatus = 'COMPLETED' | 'ON_TRACK' | 'BEHIND' | 'NO_CONTRIBUTION';

export interface GoalProjectionInput {
  /** Positive goal target in safe-integer cents (> 0). */
  targetCents: Cents;
  /** Current saved balance in safe-integer cents (negative clamped to 0 for progress). */
  currentCents: Cents;
  /** Planned monthly contribution in non-negative safe-integer cents (>= 0). */
  monthlyContributionCents: Cents;
  /** Reference current month in strict 'YYYY-MM' (year 1970..2100). */
  currentMonth: BillingYearMonth;
  /** Optional target calendar date in strict 'YYYY-MM-DD' (year 1970..2100) or null. */
  targetDate: IsoDateString | null;
}

export interface GoalProjectionResult {
  remainingCents: Cents;
  progressBps: BasisPoints;
  requiredMonthlyCents: Cents | null;
  monthsToCompletion: number | null;
  estimatedCompletionMonth: BillingYearMonth | null;
  status: GoalProjectionStatus;
}

const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;
const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_YEAR = 1970;
const MAX_YEAR = 2100;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const BPS_TOTAL_BIG = BigInt(BASIS_POINTS_TOTAL);

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

function parseBoundedYearMonth(raw: BillingYearMonth): {
  readonly year: number;
  readonly month: number;
} {
  if (typeof raw !== 'string') {
    throw new BucketsGoalsError('INVALID_YEAR_MONTH', 'currentMonth must be a YYYY-MM string');
  }
  const match = YEAR_MONTH_REGEX.exec(raw);
  if (match === null) {
    throw new BucketsGoalsError(
      'INVALID_YEAR_MONTH',
      `currentMonth "${raw}" must match strict YYYY-MM format`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < MIN_YEAR || year > MAX_YEAR) {
    throw new BucketsGoalsError(
      'INVALID_YEAR_MONTH',
      `currentMonth year ${year} must be within ${MIN_YEAR}..${MAX_YEAR}`,
    );
  }
  return { year, month };
}

function parseBoundedIsoDate(raw: IsoDateString): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
} {
  if (typeof raw !== 'string') {
    throw new BucketsGoalsError('INVALID_DATE_FORMAT', 'targetDate must be a YYYY-MM-DD string');
  }
  const match = ISO_DATE_REGEX.exec(raw);
  if (match === null) {
    throw new BucketsGoalsError(
      'INVALID_DATE_FORMAT',
      `targetDate "${raw}" must match strict YYYY-MM-DD format`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12) {
    throw new BucketsGoalsError(
      'INVALID_CALENDAR_DATE',
      `targetDate "${raw}" is outside valid Gregorian bounds (${MIN_YEAR}..${MAX_YEAR})`,
    );
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    throw new BucketsGoalsError(
      'INVALID_CALENDAR_DATE',
      `targetDate "${raw}" is not a valid Gregorian calendar date`,
    );
  }
  return { year, month, day };
}

interface ActualBpsEntry {
  readonly index: number;
  readonly effectiveCents: Cents;
  actualBps: BasisPoints;
  readonly remFrac: bigint;
}

/**
 * Computes portfolio actual basis points, drift, and exact zero-sum rebalance deltas
 * using BigInt intermediate arithmetic (zero floating-point operations).
 */
export function computeBucketDrift(buckets: readonly BucketDriftInput[]): BucketDriftResult {
  if (buckets.length === 0) {
    throw new BucketsGoalsError('EMPTY_BUCKETS', 'At least one allocation bucket is required');
  }
  if (buckets.length > MAX_ALLOCATION_BUCKETS) {
    throw new BucketsGoalsError(
      'TOO_MANY_BUCKETS',
      `At most ${MAX_ALLOCATION_BUCKETS} allocation buckets are allowed (received ${buckets.length})`,
    );
  }

  const seenIds = new Set<string>();
  let bpsSum = 0;
  let totalAssetsBig = 0n;
  const effectiveCentsList: Cents[] = new Array<Cents>(buckets.length);

  for (let i = 0; i < buckets.length; i += 1) {
    const bucket = buckets[i];
    if (bucket === undefined) {
      continue;
    }

    if (typeof bucket.bucketId !== 'string' || bucket.bucketId.trim().length === 0) {
      throw new BucketsGoalsError('INVALID_BUCKET_ID', 'bucketId must be a non-empty string');
    }
    if (seenIds.has(bucket.bucketId)) {
      throw new BucketsGoalsError(
        'DUPLICATE_BUCKET_ID',
        `Duplicate bucketId "${bucket.bucketId}" in allocation buckets`,
      );
    }
    seenIds.add(bucket.bucketId);

    if (
      !Number.isSafeInteger(bucket.targetBps) ||
      bucket.targetBps < 0 ||
      bucket.targetBps > BASIS_POINTS_TOTAL
    ) {
      throw new BucketsGoalsError(
        'INVALID_BASIS_POINTS',
        `targetBps for bucket "${bucket.bucketId}" must be a safe integer in [0, ${BASIS_POINTS_TOTAL}]`,
      );
    }

    if (!Number.isSafeInteger(bucket.actualCents)) {
      throw new BucketsGoalsError(
        'INVALID_INTEGER_CENTS',
        `actualCents for bucket "${bucket.bucketId}" must be a safe integer`,
      );
    }

    bpsSum += bucket.targetBps;
    const effective = bucket.actualCents > 0 ? bucket.actualCents : 0;
    effectiveCentsList[i] = effective;
    totalAssetsBig += BigInt(effective);
  }

  if (bpsSum !== BASIS_POINTS_TOTAL) {
    throw new BucketsGoalsError(
      'BASIS_POINTS_SUM_MISMATCH',
      `Sum of targetBps must equal ${BASIS_POINTS_TOTAL} (received ${bpsSum})`,
    );
  }

  if (totalAssetsBig > MAX_SAFE_BIGINT) {
    throw new BucketsGoalsError(
      'INVALID_INTEGER_CENTS',
      'Total allocated assets exceed JavaScript safe integer bounds',
    );
  }

  const totalAllocatedAssetsCents = Number(totalAssetsBig);
  const targetAllocations = allocateByBasisPoints(
    totalAllocatedAssetsCents,
    buckets.map((b) => ({ bucketId: b.bucketId, targetBps: b.targetBps })),
  );

  // Compute actualBps via Hamilton Largest Remainder Method (BigInt)
  const actualBpsList: BasisPoints[] = new Array<BasisPoints>(buckets.length).fill(0);

  if (totalAssetsBig > 0n) {
    let floorBpsSum = 0;
    const computed: ActualBpsEntry[] = buckets.map((_bucket, index) => {
      const effective = effectiveCentsList[index] ?? 0;
      const numerator = BigInt(effective) * BPS_TOTAL_BIG;
      const floorBps = Number(numerator / totalAssetsBig);
      const remFrac = numerator % totalAssetsBig;
      floorBpsSum += floorBps;
      return {
        index,
        effectiveCents: effective,
        actualBps: floorBps,
        remFrac,
      };
    });

    const remainingBps = BASIS_POINTS_TOTAL - floorBpsSum;
    if (remainingBps > 0) {
      const ranked = [...computed].sort((a, b) => {
        if (a.remFrac !== b.remFrac) {
          return a.remFrac > b.remFrac ? -1 : 1;
        }
        if (a.effectiveCents !== b.effectiveCents) {
          return b.effectiveCents - a.effectiveCents;
        }
        return a.index - b.index;
      });

      for (let i = 0; i < remainingBps; i += 1) {
        const winner = ranked[i];
        if (winner !== undefined) {
          winner.actualBps += 1;
        }
      }
    }

    for (const item of computed) {
      actualBpsList[item.index] = item.actualBps;
    }
  }

  let maxAbsDriftBps = 0;
  const items: BucketDriftItem[] = buckets.map((bucket, index) => {
    const effective = effectiveCentsList[index] ?? 0;
    const actualBps = actualBpsList[index] ?? 0;
    const driftBps = normalizeZero(actualBps - bucket.targetBps);
    const targetCents = targetAllocations[index]?.allocatedCents ?? 0;
    const deltaBig = BigInt(targetCents) - BigInt(effective);
    if (deltaBig < MIN_SAFE_BIGINT || deltaBig > MAX_SAFE_BIGINT) {
      throw new BucketsGoalsError(
        'INVALID_INTEGER_CENTS',
        'Computed rebalanceDeltaCents exceeds JavaScript safe integer bounds',
      );
    }
    const rebalanceDeltaCents = normalizeZero(Number(deltaBig));
    const absDrift = Math.abs(driftBps);
    if (absDrift > maxAbsDriftBps) {
      maxAbsDriftBps = absDrift;
    }

    return {
      bucketId: bucket.bucketId,
      targetBps: bucket.targetBps,
      actualCents: normalizeZero(bucket.actualCents),
      actualBps,
      driftBps,
      targetCents,
      rebalanceDeltaCents,
    };
  });

  return {
    totalAllocatedAssetsCents,
    targetBpsTotal: BASIS_POINTS_TOTAL,
    maxAbsDriftBps,
    buckets: items,
  };
}

/**
 * Pure deterministic savings goal progress, integer-ceiling required contribution,
 * and calendar ETA calculator using BigInt arithmetic.
 */
export function computeGoalProjection(input: GoalProjectionInput): GoalProjectionResult {
  if (!Number.isSafeInteger(input.targetCents)) {
    throw new BucketsGoalsError(
      'INVALID_INTEGER_CENTS',
      `targetCents must be a safe integer (received ${String(input.targetCents)})`,
    );
  }
  if (input.targetCents <= 0) {
    throw new BucketsGoalsError(
      'INVALID_TARGET_CENTS',
      `targetCents must be strictly positive (received ${input.targetCents})`,
    );
  }

  if (!Number.isSafeInteger(input.currentCents)) {
    throw new BucketsGoalsError(
      'INVALID_INTEGER_CENTS',
      `currentCents must be a safe integer (received ${String(input.currentCents)})`,
    );
  }

  if (!Number.isSafeInteger(input.monthlyContributionCents)) {
    throw new BucketsGoalsError(
      'INVALID_INTEGER_CENTS',
      `monthlyContributionCents must be a safe integer (received ${String(input.monthlyContributionCents)})`,
    );
  }
  if (input.monthlyContributionCents < 0) {
    throw new BucketsGoalsError(
      'NEGATIVE_CONTRIBUTION',
      `monthlyContributionCents must be non-negative (received ${input.monthlyContributionCents})`,
    );
  }

  const currentYm = parseBoundedYearMonth(input.currentMonth);
  const parsedTargetDate =
    input.targetDate !== null ? parseBoundedIsoDate(input.targetDate) : null;

  const effectiveCurrent = input.currentCents > 0 ? input.currentCents : 0;
  const remainingBig = BigInt(input.targetCents) - BigInt(effectiveCurrent);
  const remainingCents = remainingBig > 0n ? Number(remainingBig) : 0;

  const progressBps =
    remainingCents === 0
      ? BASIS_POINTS_TOTAL
      : Number((BigInt(effectiveCurrent) * BPS_TOTAL_BIG) / BigInt(input.targetCents));

  let requiredMonthlyCents: Cents | null = null;
  if (parsedTargetDate !== null) {
    if (remainingCents === 0) {
      requiredMonthlyCents = 0;
    } else {
      const currentMonthIdx = currentYm.year * 12 + (currentYm.month - 1);
      const targetMonthIdx = parsedTargetDate.year * 12 + (parsedTargetDate.month - 1);
      const monthsUntilTarget = Math.max(1, targetMonthIdx - currentMonthIdx);
      const mBig = BigInt(monthsUntilTarget);
      const reqBig = (BigInt(remainingCents) + mBig - 1n) / mBig;
      requiredMonthlyCents = Number(reqBig);
    }
  }

  let monthsToCompletion: number | null;
  let estimatedCompletionMonth: BillingYearMonth | null;

  if (remainingCents === 0) {
    monthsToCompletion = 0;
    estimatedCompletionMonth = input.currentMonth;
  } else if (input.monthlyContributionCents === 0) {
    monthsToCompletion = null;
    estimatedCompletionMonth = null;
  } else {
    const contribBig = BigInt(input.monthlyContributionCents);
    const monthsBig = (BigInt(remainingCents) + contribBig - 1n) / contribBig;
    monthsToCompletion = Number(monthsBig);

    const totalMonthBig =
      BigInt(currentYm.year) * 12n + BigInt(currentYm.month - 1) + monthsBig;
    const estYearBig = totalMonthBig / 12n;
    if (estYearBig <= 9_999n) {
      const estMonth = Number(totalMonthBig % 12n) + 1;
      estimatedCompletionMonth = `${String(Number(estYearBig)).padStart(4, '0')}-${String(estMonth).padStart(2, '0')}`;
    } else {
      estimatedCompletionMonth = null;
    }
  }

  let status: GoalProjectionStatus;
  if (remainingCents === 0) {
    status = 'COMPLETED';
  } else if (input.monthlyContributionCents === 0) {
    status = 'NO_CONTRIBUTION';
  } else if (input.targetDate === null) {
    status = 'ON_TRACK';
  } else if (
    estimatedCompletionMonth !== null &&
    estimatedCompletionMonth <= input.targetDate.slice(0, 7)
  ) {
    status = 'ON_TRACK';
  } else {
    status = 'BEHIND';
  }

  return {
    remainingCents,
    progressBps,
    requiredMonthlyCents,
    monthsToCompletion,
    estimatedCompletionMonth,
    status,
  };
}
