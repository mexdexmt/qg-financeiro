import { BASIS_POINTS_TOTAL, type BasisPoints, type Cents } from './money';

/** Typical Brazilian revolving credit monthly CET: 14.50%/mês (1_450 bps). */
export const DEFAULT_MONTHLY_REVOLVING_RATE_BPS = 1_450 as const;

/** Allowed monthly revolving rate bounds: 1.00%/mês .. 35.00%/mês. */
export const MIN_MONTHLY_REVOLVING_RATE_BPS = 100 as const;
export const MAX_MONTHLY_REVOLVING_RATE_BPS = 3_500 as const;

/** Brazilian card statement minimum payment floor: 15.00% (1_500 bps). */
export const MINIMUM_PAYMENT_BPS = 1_500 as const;

/** Near-cap containment warning threshold: 80.00% (8_000 bps). */
export const CONTAINMENT_NEAR_CAP_THRESHOLD_BPS = 8_000 as const;

/** Low-risk partial payoff ratio threshold: 75.00% (7_500 bps). */
export const PARTIAL_LOW_RISK_THRESHOLD_BPS = 7_500 as const;

export type CreditPayoffErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'PROPOSED_PAYMENT_OUT_OF_RANGE'
  | 'INVALID_REVOLVING_RATE_BPS';

export class CreditPayoffError extends Error {
  public readonly code: CreditPayoffErrorCode;

  constructor(code: CreditPayoffErrorCode, message: string) {
    super(message);
    this.name = 'CreditPayoffError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type StatementContainmentStatus = 'NO_CAP' | 'WITHIN_CAP' | 'NEAR_CAP' | 'OVER_CAP';

export type StatementPayoffRiskZone =
  | 'FULL_ZERO_INTEREST'
  | 'PARTIAL_LOW_RISK'
  | 'PARTIAL_HIGH_INTEREST'
  | 'MINIMUM_DANGER';

export interface SimulateStatementPayoffInput {
  /** Remaining unpaid statement balance in non-negative safe-integer cents (>= 0). */
  readonly statementRemainingCents: Cents;
  /** Proposed payment amount in safe-integer cents in [0, statementRemainingCents]. */
  readonly proposedPaymentCents: Cents;
  /** Optional full statement total cents (defaults to statementRemainingCents). */
  readonly statementTotalCents?: Cents;
  /** Optional amount already paid on statement (defaults to max(0, total - remaining)). */
  readonly alreadyPaidCents?: Cents;
  /** Optional monthly revolving rate in bps in [100, 3500] (defaults to 1450 = 14.50%/mês). */
  readonly monthlyRevolvingRateBps?: BasisPoints;
  /** Optional containment ceiling cents for this card/workspace. */
  readonly containmentCapCents?: Cents | null;
  /** Optional active credit exit plan monthly cap cents. */
  readonly exitPlanMonthlyCapCents?: Cents | null;
}

export interface SimulateStatementPayoffResult {
  readonly statement_total_cents: Cents;
  readonly already_paid_cents: Cents;
  readonly remaining_due_cents: Cents;
  readonly minimum_payment_cents: Cents;
  readonly proposed_payment_cents: Cents;
  readonly unpaid_balance_cents: Cents;
  readonly payment_ratio_bps: BasisPoints;
  readonly monthly_revolving_rate_bps: BasisPoints;
  readonly next_cycle_revolving_interest_cents: Cents;
  readonly interest_avoided_vs_minimum_cents: Cents;
  readonly full_payoff_additional_savings_cents: Cents;
  readonly containment_cap_cents: Cents | null;
  readonly containment_status: StatementContainmentStatus;
  readonly estimated_exit_months_delta: number;
  readonly risk_zone: StatementPayoffRiskZone;
}

const BPS_TOTAL_BIG = BigInt(BASIS_POINTS_TOTAL);
const HALF_BPS_BIG = 5_000n;
const MIN_PAYMENT_BPS_BIG = BigInt(MINIMUM_PAYMENT_BPS);
const NEAR_CAP_BPS_BIG = BigInt(CONTAINMENT_NEAR_CAP_THRESHOLD_BPS);
const MAX_EXIT_MONTHS_DELTA = 24;

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/**
 * Exact BigInt half-up rounding for `(amount * bps) / 10_000` (zero floating-point).
 */
function multiplyBpsHalfUp(amountCents: Cents, rateBps: BasisPoints): Cents {
  if (amountCents <= 0 || rateBps <= 0) {
    return 0;
  }
  const resultBig = (BigInt(amountCents) * BigInt(rateBps) + HALF_BPS_BIG) / BPS_TOTAL_BIG;
  return Number(resultBig);
}

/**
 * Pure deterministic Brazilian credit-card statement payoff simulator (Spec 11B §2.3, INV-1154):
 *   - Exact BigInt half-up rounding for revolving interest (`14.50%/mês` default CET) and 15% minimum floor.
 *   - Computes `interest_avoided_vs_minimum_cents`, `full_payoff_additional_savings_cents`,
 *     `payment_ratio_bps`, `containment_status`, `estimated_exit_months_delta`, and `risk_zone`.
 */
export function simulateStatementPayoff(
  input: SimulateStatementPayoffInput,
): SimulateStatementPayoffResult {
  if (!Number.isSafeInteger(input.statementRemainingCents) || input.statementRemainingCents < 0) {
    throw new CreditPayoffError(
      'INVALID_INTEGER_CENTS',
      `statementRemainingCents must be a non-negative safe integer (received ${String(input.statementRemainingCents)})`,
    );
  }

  const statementRemainingCents = normalizeZero(input.statementRemainingCents);

  const statementTotalCents =
    input.statementTotalCents !== undefined
      ? normalizeZero(input.statementTotalCents)
      : statementRemainingCents;
  if (!Number.isSafeInteger(statementTotalCents) || statementTotalCents < 0) {
    throw new CreditPayoffError(
      'INVALID_INTEGER_CENTS',
      `statementTotalCents must be a non-negative safe integer`,
    );
  }

  const alreadyPaidCents =
    input.alreadyPaidCents !== undefined
      ? normalizeZero(input.alreadyPaidCents)
      : Math.max(0, statementTotalCents - statementRemainingCents);
  if (!Number.isSafeInteger(alreadyPaidCents) || alreadyPaidCents < 0) {
    throw new CreditPayoffError(
      'INVALID_INTEGER_CENTS',
      `alreadyPaidCents must be a non-negative safe integer`,
    );
  }

  if (!Number.isSafeInteger(input.proposedPaymentCents)) {
    throw new CreditPayoffError(
      'INVALID_INTEGER_CENTS',
      `proposedPaymentCents must be a safe integer (received ${String(input.proposedPaymentCents)})`,
    );
  }
  if (input.proposedPaymentCents < 0 || input.proposedPaymentCents > statementRemainingCents) {
    throw new CreditPayoffError(
      'PROPOSED_PAYMENT_OUT_OF_RANGE',
      `proposedPaymentCents (${input.proposedPaymentCents}) must be between 0 and remaining balance (${statementRemainingCents})`,
    );
  }
  const proposedPaymentCents = normalizeZero(input.proposedPaymentCents);

  const monthlyRevolvingRateBps =
    input.monthlyRevolvingRateBps !== undefined
      ? input.monthlyRevolvingRateBps
      : DEFAULT_MONTHLY_REVOLVING_RATE_BPS;

  if (
    !Number.isSafeInteger(monthlyRevolvingRateBps) ||
    monthlyRevolvingRateBps < MIN_MONTHLY_REVOLVING_RATE_BPS ||
    monthlyRevolvingRateBps > MAX_MONTHLY_REVOLVING_RATE_BPS
  ) {
    throw new CreditPayoffError(
      'INVALID_REVOLVING_RATE_BPS',
      `monthlyRevolvingRateBps must be a safe integer in [${MIN_MONTHLY_REVOLVING_RATE_BPS}, ${MAX_MONTHLY_REVOLVING_RATE_BPS}]`,
    );
  }

  const containmentCapCents = input.containmentCapCents ?? null;
  if (
    containmentCapCents !== null &&
    (!Number.isSafeInteger(containmentCapCents) || containmentCapCents < 1)
  ) {
    throw new CreditPayoffError(
      'INVALID_INTEGER_CENTS',
      'containmentCapCents must be a positive safe integer or null',
    );
  }

  const exitPlanMonthlyCapCents = input.exitPlanMonthlyCapCents ?? null;
  if (
    exitPlanMonthlyCapCents !== null &&
    (!Number.isSafeInteger(exitPlanMonthlyCapCents) || exitPlanMonthlyCapCents < 0)
  ) {
    throw new CreditPayoffError(
      'INVALID_INTEGER_CENTS',
      'exitPlanMonthlyCapCents must be a non-negative safe integer or null',
    );
  }

  // 15.00% Brazilian minimum payment floor (half-up BigInt, >= 1 cent when remaining > 0)
  const minimumPaymentCents =
    statementRemainingCents === 0
      ? 0
      : Math.max(
          1,
          Number(
            (BigInt(statementRemainingCents) * MIN_PAYMENT_BPS_BIG + HALF_BPS_BIG) / BPS_TOTAL_BIG,
          ),
        );

  const unpaidBalanceCents = Math.max(0, statementRemainingCents - proposedPaymentCents);
  const nextCycleRevolvingInterestCents = multiplyBpsHalfUp(
    unpaidBalanceCents,
    monthlyRevolvingRateBps,
  );

  const minimumUnpaidBalanceCents = Math.max(0, statementRemainingCents - minimumPaymentCents);
  const minimumRevolvingInterestCents = multiplyBpsHalfUp(
    minimumUnpaidBalanceCents,
    monthlyRevolvingRateBps,
  );

  const interestAvoidedVsMinimumCents = Math.max(
    0,
    minimumRevolvingInterestCents - nextCycleRevolvingInterestCents,
  );
  const fullPayoffAdditionalSavingsCents = nextCycleRevolvingInterestCents;

  // Exact BigInt half-up ratio in [0, 10_000]
  const paymentRatioBps =
    statementRemainingCents > 0
      ? Number(
          (BigInt(proposedPaymentCents) * BPS_TOTAL_BIG + BigInt(statementRemainingCents) / 2n) /
            BigInt(statementRemainingCents),
        )
      : BASIS_POINTS_TOTAL;

  // Containment plan classification against statement total
  let containmentStatus: StatementContainmentStatus;
  if (containmentCapCents === null) {
    containmentStatus = 'NO_CAP';
  } else {
    const totalBig = BigInt(statementTotalCents);
    const capBig = BigInt(containmentCapCents);
    if (totalBig > capBig) {
      containmentStatus = 'OVER_CAP';
    } else if (totalBig * BPS_TOTAL_BIG >= capBig * NEAR_CAP_BPS_BIG) {
      containmentStatus = 'NEAR_CAP';
    } else {
      containmentStatus = 'WITHIN_CAP';
    }
  }

  // Deterministic Credit Exit Plan horizon delta (0 when full payoff; >= +1 when rolling unpaid balance)
  let estimatedExitMonthsDelta = 0;
  if (unpaidBalanceCents > 0) {
    const rolloverTotalBig = BigInt(unpaidBalanceCents) + BigInt(nextCycleRevolvingInterestCents);
    if (exitPlanMonthlyCapCents !== null && exitPlanMonthlyCapCents > 0) {
      const capBig = BigInt(exitPlanMonthlyCapCents);
      const ceilCycles = Number((rolloverTotalBig + capBig - 1n) / capBig);
      estimatedExitMonthsDelta = Math.max(1, Math.min(MAX_EXIT_MONTHS_DELTA, ceilCycles));
    } else if (paymentRatioBps >= PARTIAL_LOW_RISK_THRESHOLD_BPS) {
      estimatedExitMonthsDelta = 1;
    } else if (paymentRatioBps >= 4_000) {
      estimatedExitMonthsDelta = 2;
    } else {
      estimatedExitMonthsDelta = 3;
    }
  }

  // Payoff risk-zone classification
  let riskZone: StatementPayoffRiskZone;
  if (unpaidBalanceCents === 0) {
    riskZone = 'FULL_ZERO_INTEREST';
  } else if (paymentRatioBps >= PARTIAL_LOW_RISK_THRESHOLD_BPS) {
    riskZone = 'PARTIAL_LOW_RISK';
  } else if (proposedPaymentCents > minimumPaymentCents) {
    riskZone = 'PARTIAL_HIGH_INTEREST';
  } else {
    riskZone = 'MINIMUM_DANGER';
  }

  return {
    statement_total_cents: statementTotalCents,
    already_paid_cents: alreadyPaidCents,
    remaining_due_cents: statementRemainingCents,
    minimum_payment_cents: minimumPaymentCents,
    proposed_payment_cents: proposedPaymentCents,
    unpaid_balance_cents: unpaidBalanceCents,
    payment_ratio_bps: paymentRatioBps,
    monthly_revolving_rate_bps: monthlyRevolvingRateBps,
    next_cycle_revolving_interest_cents: nextCycleRevolvingInterestCents,
    interest_avoided_vs_minimum_cents: interestAvoidedVsMinimumCents,
    full_payoff_additional_savings_cents: fullPayoffAdditionalSavingsCents,
    containment_cap_cents: containmentCapCents,
    containment_status: containmentStatus,
    estimated_exit_months_delta: estimatedExitMonthsDelta,
    risk_zone: riskZone,
  };
}
