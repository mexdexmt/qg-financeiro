import { allocateByBasisPoints, BASIS_POINTS_TOTAL, type BasisPoints, type Cents } from './money';
import { sanitizeMetadataString } from './reconciliation-and-rules';

export const PAYDAY_SORTER_ERROR_CODES = {
  PAYDAY_SUGGESTION_NOT_FOUND: 'PAYDAY_SUGGESTION_NOT_FOUND',
  PAYDAY_SUGGESTION_ALREADY_PROCESSED: 'PAYDAY_SUGGESTION_ALREADY_PROCESSED',
  PAYDAY_NO_ACTIVE_BUCKETS: 'PAYDAY_NO_ACTIVE_BUCKETS',
  PAYDAY_INVALID_SPLIT_TOTAL: 'PAYDAY_INVALID_SPLIT_TOTAL',
} as const;

export type PaydaySorterErrorCode =
  (typeof PAYDAY_SORTER_ERROR_CODES)[keyof typeof PAYDAY_SORTER_ERROR_CODES];

export class PaydaySorterError extends Error {
  public readonly code: PaydaySorterErrorCode;

  constructor(code: PaydaySorterErrorCode, message: string) {
    super(message);
    this.name = 'PaydaySorterError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export const PAYDAY_SUGGESTION_STATUSES = ['PENDING', 'APPLIED', 'DISMISSED'] as const;
export type PaydaySuggestionStatus = (typeof PAYDAY_SUGGESTION_STATUSES)[number];

/** Default minimum salary inflow threshold: R$ 1.000,00 (100_000 cents). */
export const DEFAULT_PAYDAY_MIN_AMOUNT_CENTS = 100_000 as const;

const DEFAULT_PAYDAY_CATEGORIES: ReadonlySet<string> = new Set([
  'salario',
  'receitas',
  'salary',
  'payroll',
]);

const DEFAULT_PAYDAY_KEYWORDS: readonly string[] = [
  'credito salario',
  'salario',
  'folha',
  'pagamento',
  'pro-labore',
  'pro labore',
  'salary',
  'payroll',
];

const BPS_TOTAL_BIG = BigInt(BASIS_POINTS_TOTAL);

/**
 * Strips combining diacritical marks (U+0300..U+036F) and lowercases using zero regular expressions
 * so pattern matching is 100% ReDoS-proof.
 */
function foldLowercaseAscii(input: string): string {
  const nfd = input.normalize('NFD').toLowerCase();
  let out = '';
  for (let i = 0; i < nfd.length; i += 1) {
    const code = nfd.charCodeAt(i);
    if (code >= 0x0300 && code <= 0x036f) {
      continue;
    }
    out += nfd.charAt(i);
  }
  return out;
}

export interface PaydayInflowInput {
  readonly transactionId: string;
  readonly workspaceId: string;
  readonly sourceAccountId: string;
  readonly sourceAccountName: string;
  readonly accountType?: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
  readonly amountCents: Cents;
  readonly currency: string;
  readonly paydayDate: string; // 'YYYY-MM-DD'
  readonly description: string;
  readonly category?: string | null;
  readonly counterparty?: string | null;
  readonly visibility?: 'PRIVATE' | 'SHARED';
  readonly isOpeningEquity?: boolean;
}

export interface ExistingPaydaySuggestionRef {
  readonly transactionId: string;
  readonly status: PaydaySuggestionStatus;
}

export interface PaydayRuleConfig {
  readonly minAmountCents: Cents;
  readonly matchPattern: string | null;
  readonly sourceAccountId: string | null;
  readonly prioritizeDrift?: boolean;
  readonly isActive?: boolean;
}

export interface PaydayCandidate {
  readonly transactionId: string;
  readonly workspaceId: string;
  readonly sourceAccountId: string;
  readonly sourceAccountName: string;
  readonly amountCents: Cents;
  readonly currency: string;
  readonly paydayDate: string;
  readonly description: string;
  readonly visibility: 'PRIVATE' | 'SHARED';
}

/**
 * Pure deterministic Salary Sorter candidate detector (Spec 11B §2.1, INV-1151):
 *   - Scans visible ASSET inflows (`amountCents > 0`) excluding confirmed internal transfer
 *     transactions (`confirmedTransferTxIds`) and already-processed suggestions (`APPLIED`/`DISMISSED`).
 *   - Enforces `minAmountCents` (default `100_000`) and optional `sourceAccountId`.
 *   - Uses strictly literal case- & diacritic-insensitive substring matching (zero regex -> ReDoS-proof).
 */
export function detectPaydayCandidates(
  inflows: readonly PaydayInflowInput[],
  confirmedTransferTxIds: ReadonlySet<string> | readonly string[] = new Set<string>(),
  existingSuggestions: readonly ExistingPaydaySuggestionRef[] = [],
  activeRule: PaydayRuleConfig | null = null,
): PaydayCandidate[] {
  if (activeRule !== null && activeRule.isActive === false) {
    return [];
  }

  const confirmedSet: ReadonlySet<string> =
    confirmedTransferTxIds instanceof Set
      ? confirmedTransferTxIds
      : new Set<string>(confirmedTransferTxIds);

  const processedTxIds = new Set<string>();
  for (const existing of existingSuggestions) {
    if (existing.status === 'APPLIED' || existing.status === 'DISMISSED') {
      processedTxIds.add(existing.transactionId);
    }
  }

  const minAmountCents =
    activeRule !== null && Number.isSafeInteger(activeRule.minAmountCents) && activeRule.minAmountCents >= 1
      ? activeRule.minAmountCents
      : DEFAULT_PAYDAY_MIN_AMOUNT_CENTS;

  const requiredSourceAccountId =
    activeRule !== null && activeRule.sourceAccountId !== null && activeRule.sourceAccountId.trim().length > 0
      ? activeRule.sourceAccountId
      : null;

  const customPatternFolded =
    activeRule !== null && activeRule.matchPattern !== null
      ? foldLowercaseAscii(activeRule.matchPattern).trim()
      : '';

  const seenTxIds = new Set<string>();
  const candidates: PaydayCandidate[] = [];

  for (const inflow of inflows) {
    if (inflow.accountType !== undefined && inflow.accountType !== 'ASSET') {
      continue;
    }
    if (inflow.isOpeningEquity === true) {
      continue;
    }
    if (!Number.isSafeInteger(inflow.amountCents) || inflow.amountCents <= 0) {
      continue;
    }
    if (seenTxIds.has(inflow.transactionId)) {
      continue;
    }
    if (confirmedSet.has(inflow.transactionId)) {
      continue;
    }
    if (processedTxIds.has(inflow.transactionId)) {
      continue;
    }
    if (inflow.amountCents < minAmountCents) {
      continue;
    }
    if (requiredSourceAccountId !== null && inflow.sourceAccountId !== requiredSourceAccountId) {
      continue;
    }

    const descFolded = foldLowercaseAscii(inflow.description);
    const counterpartyFolded =
      inflow.counterparty !== undefined && inflow.counterparty !== null
        ? foldLowercaseAscii(inflow.counterparty)
        : '';
    const categoryFolded =
      inflow.category !== undefined && inflow.category !== null
        ? foldLowercaseAscii(inflow.category).trim()
        : '';

    let matched: boolean;
    if (customPatternFolded.length > 0) {
      // Strictly literal substring check (zero regex -> ReDoS-proof)
      matched =
        descFolded.includes(customPatternFolded) ||
        counterpartyFolded.includes(customPatternFolded) ||
        categoryFolded.includes(customPatternFolded);
    } else {
      const categoryMatched =
        categoryFolded.length > 0 && DEFAULT_PAYDAY_CATEGORIES.has(categoryFolded);
      const keywordMatched = DEFAULT_PAYDAY_KEYWORDS.some(
        (kw) => descFolded.includes(kw) || counterpartyFolded.includes(kw),
      );
      matched = categoryMatched || keywordMatched;
    }

    if (!matched) {
      continue;
    }

    seenTxIds.add(inflow.transactionId);
    candidates.push({
      transactionId: inflow.transactionId,
      workspaceId: inflow.workspaceId,
      sourceAccountId: inflow.sourceAccountId,
      sourceAccountName: inflow.sourceAccountName,
      amountCents: inflow.amountCents,
      currency: inflow.currency.trim().toUpperCase(),
      paydayDate: inflow.paydayDate,
      description: sanitizeMetadataString(inflow.description, 255) || inflow.description.slice(0, 255),
      visibility: inflow.visibility ?? 'PRIVATE',
    });
  }

  candidates.sort((a, b) => {
    if (a.paydayDate !== b.paydayDate) {
      return b.paydayDate.localeCompare(a.paydayDate);
    }
    if (a.amountCents !== b.amountCents) {
      return b.amountCents - a.amountCents;
    }
    return a.transactionId.localeCompare(b.transactionId);
  });

  return candidates;
}

export interface PaydaySortBucketInput {
  readonly bucketId: string;
  readonly bucketName?: string;
  readonly category?: string;
  readonly targetBps: BasisPoints;
  /** Optional current actual share in bps (used if `driftBps` is omitted). */
  readonly actualBps?: BasisPoints;
  /** Optional signed drift (`actualBps - targetBps`; negative means under-allocated). */
  readonly driftBps?: number;
  readonly linkedAccountId?: string | null;
}

export interface ComputePaydaySortAllocationInput {
  readonly amountCents: Cents;
  readonly buckets: readonly PaydaySortBucketInput[];
  readonly prioritizeDrift: boolean;
}

export interface PaydaySortAllocationItem {
  readonly bucketId: string;
  readonly bucketName: string;
  readonly category: string;
  readonly targetBps: BasisPoints;
  readonly effectiveBps: BasisPoints;
  readonly allocatedCents: Cents;
  readonly linkedAccountId: string | null;
  readonly driftBps: number;
}

interface DriftWeightEntry {
  readonly index: number;
  readonly targetBps: BasisPoints;
  readonly deficitBps: number;
  effectiveBps: BasisPoints;
  readonly remFraction: bigint;
}

/**
 * Pure deterministic Salary Sorter allocator (Spec 11B §2.1, INV-1152):
 *   - Standard mode (`prioritizeDrift = false`): exact Hamilton Largest Remainder via
 *     `allocateByBasisPoints`, preserving exact `SUM(effectiveBps) === 10_000` and
 *     `SUM(allocatedCents) === amountCents`.
 *   - Drift-priority mode (`prioritizeDrift = true`): boosts under-allocated buckets
 *     (`deficitBps = max(0, targetBps - actualBps)`) proportionally while preserving every
 *     non-zero target bucket, normalizes weights to exact `10_000 bps` via BigInt Hamilton
 *     Largest Remainder, then allocates exact integer cents via `allocateByBasisPoints`.
 */
export function computePaydaySortAllocation(
  input: ComputePaydaySortAllocationInput,
): PaydaySortAllocationItem[] {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
    throw new PaydaySorterError(
      PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
      `amountCents must be a strictly positive safe integer (received ${String(input.amountCents)})`,
    );
  }

  if (input.buckets.length === 0) {
    throw new PaydaySorterError(
      PAYDAY_SORTER_ERROR_CODES.PAYDAY_NO_ACTIVE_BUCKETS,
      'At least one active allocation bucket is required',
    );
  }

  const seenIds = new Set<string>();
  let targetBpsSum = 0;

  const resolvedDrifts: number[] = new Array<number>(input.buckets.length);

  for (let i = 0; i < input.buckets.length; i += 1) {
    const bucket = input.buckets[i];
    if (bucket === undefined) {
      continue;
    }
    if (typeof bucket.bucketId !== 'string' || bucket.bucketId.trim().length === 0) {
      throw new PaydaySorterError(
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
        'bucketId must be a non-empty string',
      );
    }
    if (seenIds.has(bucket.bucketId)) {
      throw new PaydaySorterError(
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
        `Duplicate bucketId "${bucket.bucketId}"`,
      );
    }
    seenIds.add(bucket.bucketId);

    if (
      !Number.isSafeInteger(bucket.targetBps) ||
      bucket.targetBps < 0 ||
      bucket.targetBps > BASIS_POINTS_TOTAL
    ) {
      throw new PaydaySorterError(
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
        `targetBps for bucket "${bucket.bucketId}" must be a safe integer in [0, ${BASIS_POINTS_TOTAL}]`,
      );
    }

    targetBpsSum += bucket.targetBps;

    const rawDrift =
      bucket.driftBps !== undefined && Number.isSafeInteger(bucket.driftBps)
        ? bucket.driftBps
        : bucket.actualBps !== undefined && Number.isSafeInteger(bucket.actualBps)
          ? bucket.actualBps - bucket.targetBps
          : 0;
    resolvedDrifts[i] = rawDrift === 0 ? 0 : rawDrift;
  }

  if (targetBpsSum !== BASIS_POINTS_TOTAL) {
    throw new PaydaySorterError(
      PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
      `Sum of targetBps must equal ${BASIS_POINTS_TOTAL} (received ${targetBpsSum})`,
    );
  }

  const effectiveBpsList: BasisPoints[] = new Array<BasisPoints>(input.buckets.length);

  if (!input.prioritizeDrift) {
    for (let i = 0; i < input.buckets.length; i += 1) {
      effectiveBpsList[i] = input.buckets[i]!.targetBps;
    }
  } else {
    // Compute proportional drift-boosted integer weights (BigInt, zero floats):
    // Under-allocated buckets (`driftBps < 0` => `deficitBps = -driftBps > 0`) receive
    // `rawWeight = targetBps + deficitBps`; zero-target buckets remain at 0.
    const rawWeights: bigint[] = new Array<bigint>(input.buckets.length);
    const deficits: number[] = new Array<number>(input.buckets.length);
    let totalRawWeight = 0n;

    for (let i = 0; i < input.buckets.length; i += 1) {
      const bucket = input.buckets[i]!;
      const drift = resolvedDrifts[i] ?? 0;
      const deficit = bucket.targetBps > 0 && drift < 0 ? -drift : 0;
      deficits[i] = deficit;
      const weight = bucket.targetBps > 0 ? BigInt(bucket.targetBps) + BigInt(deficit) : 0n;
      rawWeights[i] = weight;
      totalRawWeight += weight;
    }

    if (totalRawWeight <= 0n) {
      for (let i = 0; i < input.buckets.length; i += 1) {
        effectiveBpsList[i] = input.buckets[i]!.targetBps;
      }
    } else {
      let floorSum = 0;
      const entries: DriftWeightEntry[] = input.buckets.map((bucket, index) => {
        const weight = rawWeights[index] ?? 0n;
        const numerator = weight * BPS_TOTAL_BIG;
        const floorBps = Number(numerator / totalRawWeight);
        const remFraction = numerator % totalRawWeight;
        floorSum += floorBps;
        return {
          index,
          targetBps: bucket.targetBps,
          deficitBps: deficits[index] ?? 0,
          effectiveBps: floorBps,
          remFraction,
        };
      });

      const remainingBps = BASIS_POINTS_TOTAL - floorSum;
      if (remainingBps > 0) {
        const ranked = [...entries].sort((a, b) => {
          if (a.remFraction !== b.remFraction) {
            return a.remFraction > b.remFraction ? -1 : 1;
          }
          if (a.deficitBps !== b.deficitBps) {
            return b.deficitBps - a.deficitBps;
          }
          if (a.targetBps !== b.targetBps) {
            return b.targetBps - a.targetBps;
          }
          return a.index - b.index;
        });

        for (let i = 0; i < remainingBps; i += 1) {
          const winner = ranked[i];
          if (winner !== undefined) {
            winner.effectiveBps += 1;
          }
        }
      }

      // Preserve non-zero target buckets strictly >= 1 bps while keeping SUM === 10_000
      for (const entry of entries) {
        if (entry.targetBps > 0 && entry.effectiveBps === 0) {
          let donor: DriftWeightEntry | null = null;
          for (const candidate of entries) {
            if (candidate.effectiveBps > 1) {
              if (
                donor === null ||
                candidate.effectiveBps > donor.effectiveBps ||
                (candidate.effectiveBps === donor.effectiveBps && candidate.index < donor.index)
              ) {
                donor = candidate;
              }
            }
          }
          if (donor !== null) {
            donor.effectiveBps -= 1;
            entry.effectiveBps += 1;
          }
        }
      }

      for (const entry of entries) {
        effectiveBpsList[entry.index] = entry.effectiveBps;
      }
    }
  }

  const split = allocateByBasisPoints(
    input.amountCents,
    input.buckets.map((bucket, idx) => ({
      bucketId: bucket.bucketId,
      targetBps: effectiveBpsList[idx] ?? bucket.targetBps,
    })),
  );

  return input.buckets.map((bucket, idx) => ({
    bucketId: bucket.bucketId,
    bucketName: bucket.bucketName ?? bucket.bucketId,
    category: bucket.category ?? 'CUSTOM',
    targetBps: bucket.targetBps,
    effectiveBps: effectiveBpsList[idx] ?? bucket.targetBps,
    allocatedCents: split[idx]?.allocatedCents ?? 0,
    linkedAccountId: bucket.linkedAccountId ?? null,
    driftBps: resolvedDrifts[idx] ?? 0,
  }));
}
