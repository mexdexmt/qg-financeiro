import type { BillingYearMonth, IsoDateString } from './billing-cycle';
import type { Cents } from './money';

export const MIN_FORECAST_MONTHS = 1 as const;
export const MAX_FORECAST_MONTHS = 12 as const;

export interface ForecastCardCommitmentInput {
  cardId: string;
  cardName: string;
  statementId: string;
  statementMonth: BillingYearMonth;
  dueDate: IsoDateString;
  /** Unpaid remaining amount due on this statement (total_cents - paid_cents > 0). */
  remainingDueCents: Cents;
  /** Count of unpaid installment items attached to this statement (>= 0). */
  installmentCount: number;
}

export interface CashflowForecastInput {
  /** Starting calendar month in strict 'YYYY-MM' (1970-01..2100-12). */
  fromMonth: BillingYearMonth;
  /** Projection horizon in months (safe integer in 1..12). */
  months: number;
  /** Current liquid ASSET balance in signed safe-integer cents (may be negative if overdrawn). */
  startingLiquidBalanceCents: Cents;
  /** Monthly recurring/expected income in non-negative safe-integer cents. */
  expectedMonthlyIncomeCents: Cents;
  /** Monthly recurring/expected fixed expenses in non-negative safe-integer cents. */
  expectedMonthlyFixedExpensesCents: Cents;
  /** Unpaid card statement commitments across the horizon (items outside horizon are ignored). */
  cardCommitments: readonly ForecastCardCommitmentInput[];
}

export interface ForecastCardBreakdownItem {
  cardId: string;
  cardName: string;
  statementId: string;
  dueDate: IsoDateString;
  amountCents: Cents;
  installmentCount: number;
}

export interface ForecastMonthProjection {
  month: BillingYearMonth;
  expectedIncomeCents: Cents;
  fixedExpensesCents: Cents;
  cardStatementsDueCents: Cents;
  netCashflowCents: Cents;
  projectedEndingBalanceCents: Cents;
  isDeficit: boolean;
  cardBreakdown: ForecastCardBreakdownItem[];
}

export interface CashflowForecastSummary {
  totalCommittedCardCents: Cents;
  minProjectedBalanceCents: Cents;
  deficitMonthsCount: number;
  firstDeficitMonth: BillingYearMonth | null;
}

export interface CashflowForecastResult {
  fromMonth: BillingYearMonth;
  monthsCount: number;
  startingLiquidBalanceCents: Cents;
  months: ForecastMonthProjection[];
  summary: CashflowForecastSummary;
}

export type ForecastErrorCode =
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_FORECAST_MONTHS'
  | 'INVALID_INTEGER_CENTS'
  | 'NEGATIVE_RECURRING_AMOUNT'
  | 'INVALID_COMMITMENT_AMOUNT';

export class ForecastError extends Error {
  public readonly code: ForecastErrorCode;

  constructor(code: ForecastErrorCode, message: string) {
    super(message);
    this.name = 'ForecastError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;
const MIN_YEAR = 1970;
const MAX_YEAR = 2100;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function parseYearMonth(
  raw: BillingYearMonth,
  enforceYearBounds: boolean,
): { readonly year: number; readonly month: number } {
  if (typeof raw !== 'string') {
    throw new ForecastError('INVALID_YEAR_MONTH', 'Month must be a YYYY-MM string');
  }

  const match = YEAR_MONTH_REGEX.exec(raw);
  if (match === null) {
    throw new ForecastError(
      'INVALID_YEAR_MONTH',
      `Month "${raw}" must match strict YYYY-MM format`,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  if (enforceYearBounds && (year < MIN_YEAR || year > MAX_YEAR)) {
    throw new ForecastError(
      'INVALID_YEAR_MONTH',
      `Year ${year} in "${raw}" must be between ${MIN_YEAR} and ${MAX_YEAR}`,
    );
  }

  return { year, month };
}

function addCalendarMonths(year: number, month: number, offset: number): BillingYearMonth {
  const zeroBased = year * 12 + (month - 1) + offset;
  const nextYear = Math.floor(zeroBased / 12);
  const nextMonth = (((zeroBased % 12) + 12) % 12) + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

function bigIntToSafeCents(value: bigint, label: string): Cents {
  if (value < MIN_SAFE_BIGINT || value > MAX_SAFE_BIGINT) {
    throw new ForecastError(
      'INVALID_INTEGER_CENTS',
      `Computed ${label} (${value.toString()}) exceeds JavaScript safe integer bounds`,
    );
  }
  const num = Number(value);
  return num === 0 ? 0 : num;
}

/**
 * Pure deterministic 1..12 month cash-flow projection engine using BigInt intermediate sums.
 */
export function computeCashflowForecast(input: CashflowForecastInput): CashflowForecastResult {
  const startYm = parseYearMonth(input.fromMonth, true);

  if (
    !Number.isSafeInteger(input.months) ||
    input.months < MIN_FORECAST_MONTHS ||
    input.months > MAX_FORECAST_MONTHS
  ) {
    throw new ForecastError(
      'INVALID_FORECAST_MONTHS',
      `months must be a safe integer in [${MIN_FORECAST_MONTHS}, ${MAX_FORECAST_MONTHS}] (received ${String(input.months)})`,
    );
  }

  if (!Number.isSafeInteger(input.startingLiquidBalanceCents)) {
    throw new ForecastError(
      'INVALID_INTEGER_CENTS',
      `startingLiquidBalanceCents must be a safe integer (received ${String(input.startingLiquidBalanceCents)})`,
    );
  }

  if (!Number.isSafeInteger(input.expectedMonthlyIncomeCents)) {
    throw new ForecastError(
      'INVALID_INTEGER_CENTS',
      `expectedMonthlyIncomeCents must be a safe integer (received ${String(input.expectedMonthlyIncomeCents)})`,
    );
  }
  if (input.expectedMonthlyIncomeCents < 0) {
    throw new ForecastError(
      'NEGATIVE_RECURRING_AMOUNT',
      `expectedMonthlyIncomeCents must be non-negative (received ${input.expectedMonthlyIncomeCents})`,
    );
  }

  if (!Number.isSafeInteger(input.expectedMonthlyFixedExpensesCents)) {
    throw new ForecastError(
      'INVALID_INTEGER_CENTS',
      `expectedMonthlyFixedExpensesCents must be a safe integer (received ${String(input.expectedMonthlyFixedExpensesCents)})`,
    );
  }
  if (input.expectedMonthlyFixedExpensesCents < 0) {
    throw new ForecastError(
      'NEGATIVE_RECURRING_AMOUNT',
      `expectedMonthlyFixedExpensesCents must be non-negative (received ${input.expectedMonthlyFixedExpensesCents})`,
    );
  }

  // Generate horizon months deterministically across Dec -> Jan boundaries
  const horizonMonths: BillingYearMonth[] = [];
  const horizonSet = new Set<BillingYearMonth>();
  for (let i = 0; i < input.months; i += 1) {
    const ym = addCalendarMonths(startYm.year, startYm.month, i);
    horizonMonths.push(ym);
    horizonSet.add(ym);
  }

  // Validate all commitments and bucket those falling within the horizon
  const commitmentsByMonth = new Map<BillingYearMonth, ForecastCardCommitmentInput[]>();
  for (const commitment of input.cardCommitments) {
    parseYearMonth(commitment.statementMonth, false);

    if (!Number.isSafeInteger(commitment.remainingDueCents)) {
      throw new ForecastError(
        'INVALID_INTEGER_CENTS',
        `remainingDueCents must be a safe integer (received ${String(commitment.remainingDueCents)})`,
      );
    }
    if (commitment.remainingDueCents <= 0) {
      throw new ForecastError(
        'INVALID_COMMITMENT_AMOUNT',
        `remainingDueCents must be strictly positive (received ${commitment.remainingDueCents})`,
      );
    }
    if (!Number.isSafeInteger(commitment.installmentCount) || commitment.installmentCount < 0) {
      throw new ForecastError(
        'INVALID_COMMITMENT_AMOUNT',
        `installmentCount must be a non-negative safe integer (received ${String(commitment.installmentCount)})`,
      );
    }

    if (!horizonSet.has(commitment.statementMonth)) {
      continue;
    }

    const bucket = commitmentsByMonth.get(commitment.statementMonth) ?? [];
    bucket.push(commitment);
    commitmentsByMonth.set(commitment.statementMonth, bucket);
  }

  const incomeBig = BigInt(input.expectedMonthlyIncomeCents);
  const fixedExpensesBig = BigInt(input.expectedMonthlyFixedExpensesCents);
  let runningBalanceBig = BigInt(input.startingLiquidBalanceCents);
  let totalCommittedBig = 0n;
  let minProjectedBalanceCents = Number.POSITIVE_INFINITY;
  let deficitMonthsCount = 0;
  let firstDeficitMonth: BillingYearMonth | null = null;

  const months: ForecastMonthProjection[] = [];

  for (const month of horizonMonths) {
    const rawItems = commitmentsByMonth.get(month) ?? [];
    const sortedItems = [...rawItems].sort((a, b) => {
      if (a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      if (a.cardName !== b.cardName) return a.cardName.localeCompare(b.cardName);
      if (a.cardId !== b.cardId) return a.cardId.localeCompare(b.cardId);
      return a.statementId.localeCompare(b.statementId);
    });

    let monthCardDueBig = 0n;
    const cardBreakdown: ForecastCardBreakdownItem[] = sortedItems.map((item) => {
      monthCardDueBig += BigInt(item.remainingDueCents);
      return {
        cardId: item.cardId,
        cardName: item.cardName,
        statementId: item.statementId,
        dueDate: item.dueDate,
        amountCents: item.remainingDueCents,
        installmentCount: item.installmentCount,
      };
    });

    totalCommittedBig += monthCardDueBig;
    const netBig = incomeBig - fixedExpensesBig - monthCardDueBig;
    runningBalanceBig += netBig;

    const cardStatementsDueCents = bigIntToSafeCents(monthCardDueBig, 'cardStatementsDueCents');
    const netCashflowCents = bigIntToSafeCents(netBig, 'netCashflowCents');
    const projectedEndingBalanceCents = bigIntToSafeCents(
      runningBalanceBig,
      'projectedEndingBalanceCents',
    );
    const isDeficit = projectedEndingBalanceCents < 0;

    if (projectedEndingBalanceCents < minProjectedBalanceCents) {
      minProjectedBalanceCents = projectedEndingBalanceCents;
    }
    if (isDeficit) {
      deficitMonthsCount += 1;
      if (firstDeficitMonth === null) {
        firstDeficitMonth = month;
      }
    }

    months.push({
      month,
      expectedIncomeCents: input.expectedMonthlyIncomeCents === 0 ? 0 : input.expectedMonthlyIncomeCents,
      fixedExpensesCents:
        input.expectedMonthlyFixedExpensesCents === 0
          ? 0
          : input.expectedMonthlyFixedExpensesCents,
      cardStatementsDueCents,
      netCashflowCents,
      projectedEndingBalanceCents,
      isDeficit,
      cardBreakdown,
    });
  }

  return {
    fromMonth: input.fromMonth,
    monthsCount: input.months,
    startingLiquidBalanceCents:
      input.startingLiquidBalanceCents === 0 ? 0 : input.startingLiquidBalanceCents,
    months,
    summary: {
      totalCommittedCardCents: bigIntToSafeCents(totalCommittedBig, 'totalCommittedCardCents'),
      minProjectedBalanceCents:
        minProjectedBalanceCents === Number.POSITIVE_INFINITY ? 0 : minProjectedBalanceCents,
      deficitMonthsCount,
      firstDeficitMonth,
    },
  };
}
