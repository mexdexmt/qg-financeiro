export const BASIS_POINTS_TOTAL = 10_000 as const;

/** Maximum installments allowed per credit card plan (matches DB CHECK 1..120; closes QG-SEC-009). */
export const MAX_INSTALLMENT_COUNT = 120 as const;

/** Signed safe integer representing minor currency units (e.g., 10000 = R$ 100.00). */
export type Cents = number;

/** Non-negative safe integer in [0, 10_000] where 10_000 = 100.00%. */
export type BasisPoints = number;

/** ISO-4217 3-letter uppercase currency code (default 'BRL'). */
export type CurrencyCode = 'BRL' | 'USD' | 'EUR' | (string & {});

/** Controls where indivisible remainder cents are placed when splitting installments. */
export type RemainderStrategy = 'FIRST' | 'LAST';

export interface LedgerEntryInput {
  accountId: string;
  amountCents: Cents;
}

export interface AllocationBucketInput {
  bucketId: string;
  targetBps: BasisPoints;
}

export interface AllocationBucketResult {
  bucketId: string;
  targetBps: BasisPoints;
  allocatedCents: Cents;
}

export type DomainMathErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_TOTAL_AMOUNT'
  | 'INVALID_INSTALLMENT_COUNT'
  | 'INVALID_BASIS_POINTS'
  | 'BASIS_POINTS_SUM_MISMATCH'
  | 'EMPTY_ALLOCATION_BUCKETS'
  | 'DUPLICATE_BUCKET_ID'
  | 'INVALID_BUCKET_ID'
  | 'INSUFFICIENT_LEDGER_ENTRIES'
  | 'ZERO_AMOUNT_ENTRY'
  | 'UNBALANCED_LEDGER_ENTRIES';

export class DomainMathError extends Error {
  public readonly code: DomainMathErrorCode;

  constructor(code: DomainMathErrorCode, message: string) {
    super(message);
    this.name = 'DomainMathError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Splits a positive integer cent amount into `installmentCount` exact integer installments
 * using the penny-spread algorithm so that:
 *   1. SUM(result) === totalCents
 *   2. result.length === installmentCount
 *   3. max(result) - min(result) <= 1 cent
 */
export function splitInstallments(
  totalCents: Cents,
  installmentCount: number,
  strategy: RemainderStrategy = 'FIRST',
): Cents[] {
  if (!Number.isSafeInteger(totalCents)) {
    throw new DomainMathError(
      'INVALID_INTEGER_CENTS',
      `totalCents must be a safe integer (received ${String(totalCents)})`,
    );
  }

  if (totalCents <= 0) {
    throw new DomainMathError(
      'INVALID_TOTAL_AMOUNT',
      `totalCents must be strictly positive (received ${totalCents})`,
    );
  }

  if (
    !Number.isSafeInteger(installmentCount) ||
    installmentCount < 1 ||
    installmentCount > MAX_INSTALLMENT_COUNT
  ) {
    throw new DomainMathError(
      'INVALID_INSTALLMENT_COUNT',
      `installmentCount must be a safe integer in [1, ${MAX_INSTALLMENT_COUNT}] (received ${String(installmentCount)})`,
    );
  }

  const totalBig = BigInt(totalCents);
  const countBig = BigInt(installmentCount);
  const base = Number(totalBig / countBig);
  const remainder = Number(totalBig % countBig);

  const installments = new Array<Cents>(installmentCount);

  if (strategy === 'LAST') {
    const bumpStart = installmentCount - remainder;
    for (let i = 0; i < installmentCount; i += 1) {
      installments[i] = i >= bumpStart ? base + 1 : base;
    }
  } else {
    for (let i = 0; i < installmentCount; i += 1) {
      installments[i] = i < remainder ? base + 1 : base;
    }
  }

  return installments;
}

interface BucketComputation {
  readonly index: number;
  readonly bucketId: string;
  readonly targetBps: BasisPoints;
  allocatedCents: Cents;
  readonly remFraction: bigint;
}

/**
 * Allocates a non-negative integer cent amount across buckets whose `targetBps` sum to 10_000
 * using Hamilton's Largest Remainder Method with BigInt intermediate arithmetic (overflow-safe).
 */
export function allocateByBasisPoints(
  totalCents: Cents,
  buckets: readonly AllocationBucketInput[],
): AllocationBucketResult[] {
  if (!Number.isSafeInteger(totalCents)) {
    throw new DomainMathError(
      'INVALID_INTEGER_CENTS',
      `totalCents must be a safe integer (received ${String(totalCents)})`,
    );
  }

  if (totalCents < 0) {
    throw new DomainMathError(
      'INVALID_TOTAL_AMOUNT',
      `totalCents must be non-negative (received ${totalCents})`,
    );
  }

  if (buckets.length === 0) {
    throw new DomainMathError(
      'EMPTY_ALLOCATION_BUCKETS',
      'At least one allocation bucket is required',
    );
  }

  const seenBucketIds = new Set<string>();
  let bpsSum = 0;

  for (const bucket of buckets) {
    if (typeof bucket.bucketId !== 'string' || bucket.bucketId.trim().length === 0) {
      throw new DomainMathError('INVALID_BUCKET_ID', 'bucketId must be a non-empty string');
    }

    if (seenBucketIds.has(bucket.bucketId)) {
      throw new DomainMathError(
        'DUPLICATE_BUCKET_ID',
        `Duplicate bucketId "${bucket.bucketId}" in allocation buckets`,
      );
    }
    seenBucketIds.add(bucket.bucketId);

    if (
      !Number.isSafeInteger(bucket.targetBps) ||
      bucket.targetBps < 0 ||
      bucket.targetBps > BASIS_POINTS_TOTAL
    ) {
      throw new DomainMathError(
        'INVALID_BASIS_POINTS',
        `targetBps for bucket "${bucket.bucketId}" must be a safe integer in [0, ${BASIS_POINTS_TOTAL}]`,
      );
    }

    bpsSum += bucket.targetBps;
  }

  if (bpsSum !== BASIS_POINTS_TOTAL) {
    throw new DomainMathError(
      'BASIS_POINTS_SUM_MISMATCH',
      `Sum of targetBps must equal ${BASIS_POINTS_TOTAL} (received ${bpsSum})`,
    );
  }

  const totalBig = BigInt(totalCents);
  const bpsTotalBig = BigInt(BASIS_POINTS_TOTAL);
  let floorSumBig = 0n;

  const computed: BucketComputation[] = buckets.map((bucket, index) => {
    const numerator = totalBig * BigInt(bucket.targetBps);
    const floorBig = numerator / bpsTotalBig;
    const remFraction = numerator % bpsTotalBig;
    floorSumBig += floorBig;

    return {
      index,
      bucketId: bucket.bucketId,
      targetBps: bucket.targetBps,
      allocatedCents: Number(floorBig),
      remFraction,
    };
  });

  const remainingCents = Number(totalBig - floorSumBig);

  if (remainingCents > 0) {
    const ranked = [...computed].sort((a, b) => {
      if (a.remFraction !== b.remFraction) {
        return a.remFraction > b.remFraction ? -1 : 1;
      }
      if (a.targetBps !== b.targetBps) {
        return b.targetBps - a.targetBps;
      }
      return a.index - b.index;
    });

    for (let i = 0; i < remainingCents; i += 1) {
      const winner = ranked[i];
      if (winner !== undefined) {
        winner.allocatedCents += 1;
      }
    }
  }

  return computed.map((item) => ({
    bucketId: item.bucketId,
    targetBps: item.targetBps,
    allocatedCents: item.allocatedCents,
  }));
}

/**
 * Asserts double-entry balance invariants for a set of ledger entry inputs.
 * Uses BigInt summation internally so large entries cannot overflow intermediate addition.
 */
export function assertBalancedEntries(entries: readonly LedgerEntryInput[]): void {
  if (entries.length < 2) {
    throw new DomainMathError(
      'INSUFFICIENT_LEDGER_ENTRIES',
      `At least 2 ledger entries are required (received ${entries.length})`,
    );
  }

  let runningSum = 0n;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry === undefined) {
      continue;
    }

    if (!Number.isSafeInteger(entry.amountCents)) {
      throw new DomainMathError(
        'INVALID_INTEGER_CENTS',
        `Entry at index ${i} must have a safe integer amountCents (received ${String(entry.amountCents)})`,
      );
    }

    if (entry.amountCents === 0) {
      throw new DomainMathError(
        'ZERO_AMOUNT_ENTRY',
        `Entry at index ${i} must have a non-zero amountCents`,
      );
    }

    runningSum += BigInt(entry.amountCents);
  }

  if (runningSum !== 0n) {
    throw new DomainMathError(
      'UNBALANCED_LEDGER_ENTRIES',
      `Ledger entries must sum to 0 cents (computed sum = ${runningSum.toString()} cents)`,
    );
  }
}
