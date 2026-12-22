import { splitInstallments, type Cents, type RemainderStrategy } from './money';

/** Strict calendar date string 'YYYY-MM-DD' (timezone-independent). */
export type IsoDateString = string;

/** Strict calendar year-month string 'YYYY-MM' (e.g., '2026-04'). */
export type BillingYearMonth = string;

export interface BillingCycleConfig {
  /** Statement closing day of month (safe integer in 1..31). Clamped to month length when shorter. */
  closingDay: number;
  /** Statement payment due day of month (safe integer in 1..31). Clamped to month length when shorter. */
  dueDay: number;
}

export interface ResolvedBillingCycle {
  /**
   * Reference billing month in 'YYYY-MM', ALWAYS equal to `dueDate.slice(0, 7)`
   * (cash-flow payment month / Brazilian "Mês de Referência da Fatura").
   */
  statementMonth: BillingYearMonth;
  /** Inclusive start date of the billing period (previous cycle's clamped closingDate). */
  periodStartDate: IsoDateString;
  /**
   * Clamped closing date of this cycle (exclusive upper bound for purchases).
   * Purchases ON or AFTER `closingDate` belong to the NEXT cycle ("melhor dia de compra").
   */
  closingDate: IsoDateString;
  /** Clamped payment due date for this cycle. Always satisfies `dueDate >= closingDate`. */
  dueDate: IsoDateString;
}

export interface InstallmentScheduleInput {
  /** Purchase calendar date in strict 'YYYY-MM-DD'. */
  purchaseDate: IsoDateString;
  /** Total purchase amount in positive safe-integer cents. */
  totalCents: Cents;
  /** Number of installments (safe integer >= 1). */
  installmentCount: number;
  /** Credit card closing and due day configuration. */
  billingCycle: BillingCycleConfig;
  /** Optional remainder distribution strategy (default: 'FIRST'). */
  remainderStrategy?: RemainderStrategy;
}

export interface ScheduledInstallmentItem {
  /** 1-based installment index (1..installmentCount). */
  installmentNumber: number;
  /** Total number of installments in the plan. */
  installmentCount: number;
  /** Exact integer cents for this installment. */
  amountCents: Cents;
  /** Reference billing / cash-flow month ('YYYY-MM' of `dueDate`). */
  statementMonth: BillingYearMonth;
  /** Clamped closing date ('YYYY-MM-DD') for this installment's statement. */
  closingDate: IsoDateString;
  /** Clamped due date ('YYYY-MM-DD') for this installment's statement. */
  dueDate: IsoDateString;
}

export type BillingCycleErrorCode =
  | 'INVALID_DATE_FORMAT'
  | 'INVALID_CALENDAR_DATE'
  | 'INVALID_CLOSING_DAY'
  | 'INVALID_DUE_DAY';

export class BillingCycleError extends Error {
  public readonly code: BillingCycleErrorCode;

  constructor(code: BillingCycleErrorCode, message: string) {
    super(message);
    this.name = 'BillingCycleError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

interface CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

interface YearMonth {
  readonly year: number;
  readonly month: number;
}

const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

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

function parseIsoDate(dateStr: IsoDateString): CalendarDate {
  if (typeof dateStr !== 'string') {
    throw new BillingCycleError(
      'INVALID_DATE_FORMAT',
      'Date must be a string in strict YYYY-MM-DD format',
    );
  }

  const match = ISO_DATE_REGEX.exec(dateStr);
  if (match === null) {
    throw new BillingCycleError(
      'INVALID_DATE_FORMAT',
      `Date "${dateStr}" must match strict YYYY-MM-DD format`,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12) {
    throw new BillingCycleError(
      'INVALID_CALENDAR_DATE',
      `Date "${dateStr}" has invalid calendar month ${month}`,
    );
  }

  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new BillingCycleError(
      'INVALID_CALENDAR_DATE',
      `Date "${dateStr}" is not a valid Gregorian calendar date`,
    );
  }

  return { year, month, day };
}

function validateBillingCycleConfig(config: BillingCycleConfig): void {
  if (
    !Number.isSafeInteger(config.closingDay) ||
    config.closingDay < 1 ||
    config.closingDay > 31
  ) {
    throw new BillingCycleError(
      'INVALID_CLOSING_DAY',
      `closingDay must be a safe integer in [1, 31] (received ${String(config.closingDay)})`,
    );
  }

  if (!Number.isSafeInteger(config.dueDay) || config.dueDay < 1 || config.dueDay > 31) {
    throw new BillingCycleError(
      'INVALID_DUE_DAY',
      `dueDay must be a safe integer in [1, 31] (received ${String(config.dueDay)})`,
    );
  }
}

function addMonths(year: number, month: number, deltaMonths: number): YearMonth {
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (((totalMonths % 12) + 12) % 12) + 1;
  return { year: nextYear, month: nextMonth };
}

function formatIsoDate(year: number, month: number, day: number): IsoDateString {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function clampDate(year: number, month: number, targetDay: number): IsoDateString {
  const clampedDay = Math.min(targetDay, daysInMonth(year, month));
  return formatIsoDate(year, month, clampedDay);
}

function buildCycleForClosingMonth(
  closingYm: YearMonth,
  config: BillingCycleConfig,
): ResolvedBillingCycle {
  const prevClosingYm = addMonths(closingYm.year, closingYm.month, -1);
  const periodStartDate = clampDate(prevClosingYm.year, prevClosingYm.month, config.closingDay);
  const closingDate = clampDate(closingYm.year, closingYm.month, config.closingDay);

  const dueYm =
    config.dueDay > config.closingDay
      ? closingYm
      : addMonths(closingYm.year, closingYm.month, 1);
  const dueDate = clampDate(dueYm.year, dueYm.month, config.dueDay);

  return {
    statementMonth: dueDate.slice(0, 7),
    periodStartDate,
    closingDate,
    dueDate,
  };
}

/**
 * Resolves the exact credit card billing cycle to which a purchase on `purchaseDate` belongs.
 */
export function resolveBillingCycle(
  purchaseDate: IsoDateString,
  config: BillingCycleConfig,
): ResolvedBillingCycle {
  const parsed = parseIsoDate(purchaseDate);
  validateBillingCycleConfig(config);

  const currentMonthClosing = clampDate(parsed.year, parsed.month, config.closingDay);
  const closingYm: YearMonth =
    purchaseDate < currentMonthClosing
      ? { year: parsed.year, month: parsed.month }
      : addMonths(parsed.year, parsed.month, 1);

  return buildCycleForClosingMonth(closingYm, config);
}

/**
 * Generates the complete month-by-month installment schedule (*parcelas*) for a credit card purchase.
 */
export function generateInstallmentSchedule(
  input: InstallmentScheduleInput,
): ScheduledInstallmentItem[] {
  const firstCycle = resolveBillingCycle(input.purchaseDate, input.billingCycle);
  const installmentAmounts = splitInstallments(
    input.totalCents,
    input.installmentCount,
    input.remainderStrategy,
  );

  const firstClosingYear = Number(firstCycle.closingDate.slice(0, 4));
  const firstClosingMonth = Number(firstCycle.closingDate.slice(5, 7));

  const schedule: ScheduledInstallmentItem[] = new Array<ScheduledInstallmentItem>(
    input.installmentCount,
  );

  for (let i = 0; i < input.installmentCount; i += 1) {
    const amountCents = installmentAmounts[i];
    if (amountCents === undefined) {
      throw new Error('Invariant violation: missing installment amount');
    }

    const cycle =
      i === 0
        ? firstCycle
        : buildCycleForClosingMonth(
            addMonths(firstClosingYear, firstClosingMonth, i),
            input.billingCycle,
          );

    schedule[i] = {
      installmentNumber: i + 1,
      installmentCount: input.installmentCount,
      amountCents,
      statementMonth: cycle.statementMonth,
      closingDate: cycle.closingDate,
      dueDate: cycle.dueDate,
    };
  }

  return schedule;
}
