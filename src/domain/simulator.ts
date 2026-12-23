import type { BasisPoints, Cents } from './money';

export const MIN_SIMULATOR_YEARS = 1 as const;
export const MAX_SIMULATOR_YEARS = 50 as const;
export const MAX_ANNUAL_RATE_BPS = 10_000 as const;
export const MAX_INITIAL_BALANCE_CENTS = 10_000_000_000_000 as const; // R$ 100 billion
export const MAX_MONTHLY_CONTRIBUTION_CENTS = 10_000_000_000 as const; // R$ 100 million/month

export type SimulatorErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_INITIAL_BALANCE'
  | 'INVALID_MONTHLY_CONTRIBUTION'
  | 'INVALID_YEARS'
  | 'INVALID_ANNUAL_RATE_BPS'
  | 'PROJECTION_OVERFLOW';

export class SimulatorError extends Error {
  public readonly code: SimulatorErrorCode;

  constructor(code: SimulatorErrorCode, message: string) {
    super(message);
    this.name = 'SimulatorError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface CompoundYieldInput {
  /** Starting principal in non-negative safe-integer cents (0..10_000_000_000_000). */
  initialBalanceCents: Cents;
  /** Recurring monthly deposit in non-negative safe-integer cents (0..10_000_000_000). */
  monthlyContributionCents: Cents;
  /** Investment horizon in whole years (safe integer in 1..50). */
  years: number;
  /** Nominal annual yield rate in basis points (safe integer in 0..10_000, e.g., 1200 = 12.00% a.a.). */
  annualRateBps: BasisPoints;
}

export interface YearlyYieldPoint {
  /** 1-based year index (1..years). */
  year: number;
  /** Cumulative monthly contributions deposited through end of this year (excludes initial balance). */
  contributedCents: Cents;
  /** Cumulative compound yield accrued through end of this year. */
  yieldCents: Cents;
  /** Ending balance at end of this year: initialBalanceCents + contributedCents + yieldCents. */
  endingBalanceCents: Cents;
}

export interface CompoundYieldResult {
  initialBalanceCents: Cents;
  totalContributedCents: Cents;
  totalYieldCents: Cents;
  finalBalanceCents: Cents;
  yearlySeries: YearlyYieldPoint[];
}

const MONTHLY_DENOMINATOR = 120_000n; // 10_000 bps * 12 months
const HALF_ROUND = 60_000n; // MONTHLY_DENOMINATOR / 2n (exact half-up rounding)
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/**
 * Simulates monthly compound yield using 100% pure BigInt integer arithmetic (zero floats).
 *
 * Ordinary Annuity / End-of-Month Deposit formula:
 *   monthYield            = (balance * BigInt(annualRateBps) + 60_000n) / 120_000n
 *   balance               = balance + monthYield + BigInt(monthlyContributionCents)
 *   cumulativeYield       = cumulativeYield + monthYield
 *   cumulativeContributed = cumulativeContributed + BigInt(monthlyContributionCents)
 */
export function simulateCompoundYield(input: CompoundYieldInput): CompoundYieldResult {
  if (!Number.isSafeInteger(input.initialBalanceCents)) {
    throw new SimulatorError(
      'INVALID_INTEGER_CENTS',
      `initialBalanceCents must be a safe integer (received ${String(input.initialBalanceCents)})`,
    );
  }
  if (input.initialBalanceCents < 0 || input.initialBalanceCents > MAX_INITIAL_BALANCE_CENTS) {
    throw new SimulatorError(
      'INVALID_INITIAL_BALANCE',
      `initialBalanceCents must be between 0 and ${MAX_INITIAL_BALANCE_CENTS}`,
    );
  }

  if (!Number.isSafeInteger(input.monthlyContributionCents)) {
    throw new SimulatorError(
      'INVALID_INTEGER_CENTS',
      `monthlyContributionCents must be a safe integer (received ${String(input.monthlyContributionCents)})`,
    );
  }
  if (
    input.monthlyContributionCents < 0 ||
    input.monthlyContributionCents > MAX_MONTHLY_CONTRIBUTION_CENTS
  ) {
    throw new SimulatorError(
      'INVALID_MONTHLY_CONTRIBUTION',
      `monthlyContributionCents must be between 0 and ${MAX_MONTHLY_CONTRIBUTION_CENTS}`,
    );
  }

  if (
    !Number.isSafeInteger(input.years) ||
    input.years < MIN_SIMULATOR_YEARS ||
    input.years > MAX_SIMULATOR_YEARS
  ) {
    throw new SimulatorError(
      'INVALID_YEARS',
      `years must be an integer between ${MIN_SIMULATOR_YEARS} and ${MAX_SIMULATOR_YEARS}`,
    );
  }

  if (
    !Number.isSafeInteger(input.annualRateBps) ||
    input.annualRateBps < 0 ||
    input.annualRateBps > MAX_ANNUAL_RATE_BPS
  ) {
    throw new SimulatorError(
      'INVALID_ANNUAL_RATE_BPS',
      `annualRateBps must be an integer between 0 and ${MAX_ANNUAL_RATE_BPS}`,
    );
  }

  let balance = BigInt(input.initialBalanceCents);
  let cumulativeContributed = 0n;
  let cumulativeYield = 0n;

  const monthlyContributionBig = BigInt(input.monthlyContributionCents);
  const annualRateBpsBig = BigInt(input.annualRateBps);
  const yearlySeries: YearlyYieldPoint[] = [];

  for (let year = 1; year <= input.years; year += 1) {
    for (let month = 1; month <= 12; month += 1) {
      const monthYield = (balance * annualRateBpsBig + HALF_ROUND) / MONTHLY_DENOMINATOR;
      balance = balance + monthYield + monthlyContributionBig;
      cumulativeYield += monthYield;
      cumulativeContributed += monthlyContributionBig;

      if (balance > MAX_SAFE_BIGINT) {
        throw new SimulatorError(
          'PROJECTION_OVERFLOW',
          'Projected balance exceeds safe integer precision limits',
        );
      }
    }

    yearlySeries.push({
      year,
      contributedCents: normalizeZero(Number(cumulativeContributed)),
      yieldCents: normalizeZero(Number(cumulativeYield)),
      endingBalanceCents: normalizeZero(Number(balance)),
    });
  }

  return {
    initialBalanceCents: normalizeZero(input.initialBalanceCents),
    totalContributedCents: normalizeZero(Number(cumulativeContributed)),
    totalYieldCents: normalizeZero(Number(cumulativeYield)),
    finalBalanceCents: normalizeZero(Number(balance)),
    yearlySeries,
  };
}
