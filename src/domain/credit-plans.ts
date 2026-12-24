import type { BillingYearMonth } from './billing-cycle';
import type { Cents } from './money';

export const CARD_SKINS = [
  'black',
  'platinum',
  'green',
  'blue',
  'qg_orange',
  'graphite',
  'burgundy',
] as const;

export type CardSkin = (typeof CARD_SKINS)[number];

export const MIN_EXIT_PLAN_MONTHS = 1 as const;
export const MAX_EXIT_PLAN_MONTHS = 60 as const;
export const CONTAINMENT_WARNING_THRESHOLD_BPS = 8_000 as const; // 80.00%
export const CONTAINMENT_EXCEEDED_THRESHOLD_BPS = 10_000 as const; // 100.00%
export const MAX_PLAN_CENTS = 10_000_000_000_000 as const; // R$ 100 billion

export type CreditPlanErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_CEILING_CENTS'
  | 'INVALID_MONTHLY_CAP_CENTS'
  | 'INVALID_TARGET_MONTHS'
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_CARD_ID'
  | 'DUPLICATE_CARD_ID';

export class CreditPlanError extends Error {
  public readonly code: CreditPlanErrorCode;

  constructor(code: CreditPlanErrorCode, message: string) {
    super(message);
    this.name = 'CreditPlanError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type ContainmentAlertStatus = 'SAFE' | 'WARNING' | 'EXCEEDED';

export interface CardContainmentInput {
  readonly cardId: string;
  readonly cardName: string;
  /** Optional per-card monthly ceiling in positive cents (1..10^13), or null if uncapped. */
  readonly monthlyCeilingCents: Cents | null;
  /** Target-month invoice total in non-negative cents (>= 0). */
  readonly monthTotalCents: Cents;
}

export interface ContainmentStatusInput {
  /** Target calendar month ('YYYY-MM', year 1970..2100). */
  readonly month: BillingYearMonth;
  /** Global monthly ceiling in positive cents (1..10^13). */
  readonly globalMonthlyCeilingCents: Cents;
  /** Cards included in containment evaluation. */
  readonly cards: readonly CardContainmentInput[];
}

export interface CardContainmentEvaluation {
  readonly cardId: string;
  readonly cardName: string;
  readonly monthlyCeilingCents: Cents | null;
  readonly monthTotalCents: Cents;
  /** Floored utilization in bps: floor(monthTotalCents * 10_000 / monthlyCeilingCents), or null if uncapped. */
  readonly utilizationBps: number | null;
  /** Signed remaining ceiling: monthlyCeilingCents - monthTotalCents (negative when exceeded), or null if uncapped. */
  readonly remainingCents: Cents | null;
  /** Exact rule: total > ceiling -> 'EXCEEDED'; else total*10000 >= ceiling*8000 -> 'WARNING'; else 'SAFE'. */
  readonly status: ContainmentAlertStatus;
}

export interface ContainmentStatusResult {
  readonly month: BillingYearMonth;
  readonly globalMonthlyCeilingCents: Cents;
  readonly totalMonthCents: Cents;
  readonly globalUtilizationBps: number;
  readonly remainingGlobalCents: Cents;
  readonly globalStatus: ContainmentAlertStatus;
  readonly cards: CardContainmentEvaluation[];
}

export type ExitPlanStatus = 'DEBT_FREE' | 'ON_TRACK' | 'COMPROMISED';

export interface CreditExitPlanInput {
  /** Desired monthly credit spending cap in non-negative cents (0..10^13). */
  readonly monthlyCreditCapCents: Cents;
  /** Target exit horizon in months (safe integer in 1..60). */
  readonly targetMonths: number;
  /** Starting calendar month ('YYYY-MM', year 1970..2100). */
  readonly startMonth: BillingYearMonth;
  /** Committed unpaid statement cents keyed by 'YYYY-MM' (months < startMonth are ignored). */
  readonly committedByMonth: Readonly<Record<BillingYearMonth, Cents>>;
}

export interface ExitPlanMonthPoint {
  readonly month: BillingYearMonth;
  readonly monthIndex: number;
  readonly targetCapCents: Cents;
  readonly committedCents: Cents;
  readonly excessCents: Cents;
  readonly isCompromised: boolean;
}

export interface CreditExitPlanSummary {
  readonly compromisedMonthsCount: number;
  readonly firstCompromisedMonth: BillingYearMonth | null;
  readonly totalExcessCents: Cents;
  readonly totalCommittedHorizonCents: Cents;
  readonly beyondHorizonCommittedCents: Cents;
  /** First month >= startMonth where committed installments drop permanently to 0 (null if year > 9999). */
  readonly projectedZeroMonth: BillingYearMonth | null;
  readonly withinTargetHorizon: boolean;
  readonly planStatus: ExitPlanStatus;
}

export interface CreditExitPlanResult {
  readonly startMonth: BillingYearMonth;
  readonly targetMonths: number;
  readonly monthlyCreditCapCents: Cents;
  readonly months: ExitPlanMonthPoint[];
  readonly summary: CreditExitPlanSummary;
}

const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;
const BPS_TOTAL_BIG = BigInt(CONTAINMENT_EXCEEDED_THRESHOLD_BPS);
const WARNING_BPS_BIG = BigInt(CONTAINMENT_WARNING_THRESHOLD_BPS);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function toSafeNumber(value: bigint, fieldName: string): number {
  if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
    throw new CreditPlanError(
      'INVALID_INTEGER_CENTS',
      `Computed value for "${fieldName}" exceeds JavaScript safe integer bounds`,
    );
  }
  return normalizeZero(Number(value));
}

function parseBoundedYearMonth(
  raw: string,
  enforceOperationalRange: boolean,
): { readonly year: number; readonly month: number } {
  if (typeof raw !== 'string') {
    throw new CreditPlanError('INVALID_YEAR_MONTH', 'Year-month must be a YYYY-MM string');
  }
  const match = YEAR_MONTH_REGEX.exec(raw);
  if (match === null) {
    throw new CreditPlanError(
      'INVALID_YEAR_MONTH',
      `Expected YYYY-MM calendar month (received "${raw}")`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (enforceOperationalRange && (year < 1970 || year > 2100)) {
    throw new CreditPlanError(
      'INVALID_YEAR_MONTH',
      `Year-month "${raw}" must be between 1970-01 and 2100-12`,
    );
  }
  return { year, month };
}

function addCalendarMonths(
  ym: BillingYearMonth,
  deltaMonths: number,
): BillingYearMonth | null {
  const { year, month } = parseBoundedYearMonth(ym, false);
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  if (nextYear < 0 || nextYear > 9999) {
    return null;
  }
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

function classifyContainment(totalBig: bigint, ceilingBig: bigint): ContainmentAlertStatus {
  // Exact cent inequality guarantees even a 1-cent breach (ceiling + 1) classifies as EXCEEDED
  if (totalBig > ceilingBig) {
    return 'EXCEEDED';
  }
  if (totalBig * BPS_TOTAL_BIG >= ceilingBig * WARNING_BPS_BIG) {
    return 'WARNING';
  }
  return 'SAFE';
}

/**
 * Evaluates per-card and global monthly credit containment status using exact BigInt arithmetic.
 */
export function evaluateContainmentStatus(
  input: ContainmentStatusInput,
): ContainmentStatusResult {
  parseBoundedYearMonth(input.month, true);

  if (!Number.isSafeInteger(input.globalMonthlyCeilingCents)) {
    throw new CreditPlanError(
      'INVALID_INTEGER_CENTS',
      `globalMonthlyCeilingCents must be a safe integer`,
    );
  }
  if (
    input.globalMonthlyCeilingCents < 1 ||
    input.globalMonthlyCeilingCents > MAX_PLAN_CENTS
  ) {
    throw new CreditPlanError(
      'INVALID_CEILING_CENTS',
      `globalMonthlyCeilingCents must be between 1 and ${MAX_PLAN_CENTS}`,
    );
  }

  const seenCardIds = new Set<string>();
  let totalMonthBig = 0n;
  const evaluations: CardContainmentEvaluation[] = [];

  for (const card of input.cards) {
    if (typeof card.cardId !== 'string' || card.cardId.trim().length === 0) {
      throw new CreditPlanError('INVALID_CARD_ID', 'cardId must be a non-empty string');
    }
    if (seenCardIds.has(card.cardId)) {
      throw new CreditPlanError('DUPLICATE_CARD_ID', `Duplicate cardId "${card.cardId}"`);
    }
    seenCardIds.add(card.cardId);

    if (!Number.isSafeInteger(card.monthTotalCents) || card.monthTotalCents < 0) {
      throw new CreditPlanError(
        'INVALID_INTEGER_CENTS',
        `monthTotalCents for card "${card.cardId}" must be a non-negative safe integer`,
      );
    }

    if (card.monthlyCeilingCents !== null) {
      if (!Number.isSafeInteger(card.monthlyCeilingCents)) {
        throw new CreditPlanError(
          'INVALID_INTEGER_CENTS',
          `monthlyCeilingCents for card "${card.cardId}" must be a safe integer`,
        );
      }
      if (card.monthlyCeilingCents < 1 || card.monthlyCeilingCents > MAX_PLAN_CENTS) {
        throw new CreditPlanError(
          'INVALID_CEILING_CENTS',
          `monthlyCeilingCents for card "${card.cardId}" must be between 1 and ${MAX_PLAN_CENTS}`,
        );
      }
    }

    const cardTotalBig = BigInt(card.monthTotalCents);
    totalMonthBig += cardTotalBig;

    if (card.monthlyCeilingCents === null) {
      evaluations.push({
        cardId: card.cardId,
        cardName: card.cardName,
        monthlyCeilingCents: null,
        monthTotalCents: normalizeZero(card.monthTotalCents),
        utilizationBps: null,
        remainingCents: null,
        status: 'SAFE',
      });
    } else {
      const cardCeilingBig = BigInt(card.monthlyCeilingCents);
      const utilBps = toSafeNumber(
        (cardTotalBig * BPS_TOTAL_BIG) / cardCeilingBig,
        'utilizationBps',
      );
      const remainingCents = toSafeNumber(cardCeilingBig - cardTotalBig, 'remainingCents');
      evaluations.push({
        cardId: card.cardId,
        cardName: card.cardName,
        monthlyCeilingCents: normalizeZero(card.monthlyCeilingCents),
        monthTotalCents: normalizeZero(card.monthTotalCents),
        utilizationBps: utilBps,
        remainingCents,
        status: classifyContainment(cardTotalBig, cardCeilingBig),
      });
    }
  }

  const globalCeilingBig = BigInt(input.globalMonthlyCeilingCents);
  const totalMonthCents = toSafeNumber(totalMonthBig, 'totalMonthCents');
  const globalUtilizationBps = toSafeNumber(
    (totalMonthBig * BPS_TOTAL_BIG) / globalCeilingBig,
    'globalUtilizationBps',
  );
  const remainingGlobalCents = toSafeNumber(
    globalCeilingBig - totalMonthBig,
    'remainingGlobalCents',
  );

  return {
    month: input.month,
    globalMonthlyCeilingCents: normalizeZero(input.globalMonthlyCeilingCents),
    totalMonthCents,
    globalUtilizationBps,
    remainingGlobalCents,
    globalStatus: classifyContainment(totalMonthBig, globalCeilingBig),
    cards: evaluations,
  };
}

/**
 * Evaluates a Credit Exit Plan over [startMonth .. startMonth + targetMonths - 1] using BigInt math.
 */
export function evaluateCreditExitPlan(input: CreditExitPlanInput): CreditExitPlanResult {
  if (!Number.isSafeInteger(input.monthlyCreditCapCents)) {
    throw new CreditPlanError(
      'INVALID_INTEGER_CENTS',
      'monthlyCreditCapCents must be a safe integer',
    );
  }
  if (input.monthlyCreditCapCents < 0 || input.monthlyCreditCapCents > MAX_PLAN_CENTS) {
    throw new CreditPlanError(
      'INVALID_MONTHLY_CAP_CENTS',
      `monthlyCreditCapCents must be between 0 and ${MAX_PLAN_CENTS}`,
    );
  }

  if (
    !Number.isSafeInteger(input.targetMonths) ||
    input.targetMonths < MIN_EXIT_PLAN_MONTHS ||
    input.targetMonths > MAX_EXIT_PLAN_MONTHS
  ) {
    throw new CreditPlanError(
      'INVALID_TARGET_MONTHS',
      `targetMonths must be an integer between ${MIN_EXIT_PLAN_MONTHS} and ${MAX_EXIT_PLAN_MONTHS}`,
    );
  }

  parseBoundedYearMonth(input.startMonth, true);

  // Validate committedByMonth entries
  const validatedCommitted = new Map<BillingYearMonth, bigint>();
  for (const [ym, rawCents] of Object.entries(input.committedByMonth)) {
    parseBoundedYearMonth(ym, false);
    if (!Number.isSafeInteger(rawCents) || rawCents < 0) {
      throw new CreditPlanError(
        'INVALID_INTEGER_CENTS',
        `committedByMonth["${ym}"] must be a non-negative safe integer`,
      );
    }
    validatedCommitted.set(ym, BigInt(rawCents));
  }

  const capBig = BigInt(input.monthlyCreditCapCents);
  const months: ExitPlanMonthPoint[] = [];

  let compromisedMonthsCount = 0;
  let firstCompromisedMonth: BillingYearMonth | null = null;
  let totalExcessBig = 0n;
  let totalCommittedHorizonBig = 0n;

  for (let i = 0; i < input.targetMonths; i += 1) {
    const month = addCalendarMonths(input.startMonth, i);
    if (month === null) {
      throw new CreditPlanError('INVALID_YEAR_MONTH', 'Horizon month exceeds year 9999');
    }

    const committedBig = validatedCommitted.get(month) ?? 0n;
    const isCompromised = committedBig > capBig;
    const excessBig = isCompromised ? committedBig - capBig : 0n;

    if (isCompromised) {
      compromisedMonthsCount += 1;
      if (firstCompromisedMonth === null) {
        firstCompromisedMonth = month;
      }
    }

    totalExcessBig += excessBig;
    totalCommittedHorizonBig += committedBig;

    months.push({
      month,
      monthIndex: i + 1,
      targetCapCents: normalizeZero(input.monthlyCreditCapCents),
      committedCents: toSafeNumber(committedBig, 'committedCents'),
      excessCents: toSafeNumber(excessBig, 'excessCents'),
      isCompromised,
    });
  }

  const lastHorizonMonth = months[months.length - 1]!.month;
  let beyondHorizonCommittedBig = 0n;
  let maxCommittedMonth: BillingYearMonth | null = null;

  for (const [ym, committedBig] of validatedCommitted.entries()) {
    if (ym < input.startMonth) {
      continue;
    }
    if (committedBig > 0n) {
      if (maxCommittedMonth === null || ym > maxCommittedMonth) {
        maxCommittedMonth = ym;
      }
      if (ym > lastHorizonMonth) {
        beyondHorizonCommittedBig += committedBig;
      }
    }
  }

  const projectedZeroMonth =
    maxCommittedMonth === null ? input.startMonth : addCalendarMonths(maxCommittedMonth, 1);

  const withinTargetHorizon = beyondHorizonCommittedBig === 0n;
  const planStatus: ExitPlanStatus =
    totalCommittedHorizonBig === 0n && beyondHorizonCommittedBig === 0n
      ? 'DEBT_FREE'
      : compromisedMonthsCount > 0
        ? 'COMPROMISED'
        : 'ON_TRACK';

  return {
    startMonth: input.startMonth,
    targetMonths: input.targetMonths,
    monthlyCreditCapCents: normalizeZero(input.monthlyCreditCapCents),
    months,
    summary: {
      compromisedMonthsCount,
      firstCompromisedMonth,
      totalExcessCents: toSafeNumber(totalExcessBig, 'totalExcessCents'),
      totalCommittedHorizonCents: toSafeNumber(
        totalCommittedHorizonBig,
        'totalCommittedHorizonCents',
      ),
      beyondHorizonCommittedCents: toSafeNumber(
        beyondHorizonCommittedBig,
        'beyondHorizonCommittedCents',
      ),
      projectedZeroMonth,
      withinTargetHorizon,
      planStatus,
    },
  };
}
