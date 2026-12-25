import { normalizeMerchantKey, sanitizeMetadataString } from './reconciliation-and-rules';

export type BenchmarkIndexCode = 'CDI' | 'IPCA';

export interface BenchmarkSeriesPoint {
  readonly indexCode: BenchmarkIndexCode;
  readonly yearMonth: string; // 'YYYY-MM'
  readonly monthlyRateBps: number;
  readonly sourceLabel: string;
}

/**
 * Canonical Brazilian CDI & IPCA monthly rates in basis points (`bps`) for 2025-01..2026-12.
 * Mirrors the idempotent SQL seed in `db/migrations/012_phase6a_reconciliation_rules_benchmarks.sql`.
 */
export const DEFAULT_BENCHMARK_SERIES: readonly BenchmarkSeriesPoint[] = [
  // CDI 2025 (BCB) — 96..105 bps/mo
  { indexCode: 'CDI', yearMonth: '2025-01', monthlyRateBps: 101, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-02', monthlyRateBps: 99, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-03', monthlyRateBps: 96, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-04', monthlyRateBps: 105, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-05', monthlyRateBps: 104, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-06', monthlyRateBps: 102, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-07', monthlyRateBps: 105, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-08', monthlyRateBps: 103, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-09', monthlyRateBps: 101, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-10', monthlyRateBps: 100, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-11', monthlyRateBps: 98, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2025-12', monthlyRateBps: 97, sourceLabel: 'BCB/IBGE' },
  // CDI 2026 (BCB) — 82..96 bps/mo
  { indexCode: 'CDI', yearMonth: '2026-01', monthlyRateBps: 96, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-02', monthlyRateBps: 92, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-03', monthlyRateBps: 95, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-04', monthlyRateBps: 93, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-05', monthlyRateBps: 92, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-06', monthlyRateBps: 90, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-07', monthlyRateBps: 89, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-08', monthlyRateBps: 88, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-09', monthlyRateBps: 86, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-10', monthlyRateBps: 85, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-11', monthlyRateBps: 84, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'CDI', yearMonth: '2026-12', monthlyRateBps: 82, sourceLabel: 'BCB/IBGE' },
  // IPCA 2025 (IBGE) — 22..56 bps/mo
  { indexCode: 'IPCA', yearMonth: '2025-01', monthlyRateBps: 24, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-02', monthlyRateBps: 52, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-03', monthlyRateBps: 56, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-04', monthlyRateBps: 43, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-05', monthlyRateBps: 38, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-06', monthlyRateBps: 26, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-07', monthlyRateBps: 28, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-08', monthlyRateBps: 22, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-09', monthlyRateBps: 44, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-10', monthlyRateBps: 48, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-11', monthlyRateBps: 39, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2025-12', monthlyRateBps: 51, sourceLabel: 'BCB/IBGE' },
  // IPCA 2026 (IBGE) — 18..46 bps/mo
  { indexCode: 'IPCA', yearMonth: '2026-01', monthlyRateBps: 42, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-02', monthlyRateBps: 46, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-03', monthlyRateBps: 37, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-04', monthlyRateBps: 34, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-05', monthlyRateBps: 29, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-06', monthlyRateBps: 21, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-07', monthlyRateBps: 25, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-08', monthlyRateBps: 18, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-09', monthlyRateBps: 31, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-10', monthlyRateBps: 36, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-11', monthlyRateBps: 33, sourceLabel: 'BCB/IBGE' },
  { indexCode: 'IPCA', yearMonth: '2026-12', monthlyRateBps: 41, sourceLabel: 'BCB/IBGE' },
] as const;

export const SUBSCRIPTION_CADENCES = ['WEEKLY', 'MONTHLY', 'ANNUAL'] as const;
export type SubscriptionCadence = (typeof SUBSCRIPTION_CADENCES)[number];

export const SUBSCRIPTION_STATUSES = ['SUGGESTED', 'CONFIRMED', 'IGNORED', 'CANCELLED'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const SAFE_TO_SPEND_STATUSES = ['HEALTHY', 'TIGHT', 'DEFICIT'] as const;
export type SafeToSpendStatus = (typeof SAFE_TO_SPEND_STATUSES)[number];

export const PROACTIVE_ALERT_SEVERITIES = ['HIGH', 'MEDIUM', 'INFO'] as const;
export type ProactiveAlertSeverity = (typeof PROACTIVE_ALERT_SEVERITIES)[number];

export const PROACTIVE_ALERT_TYPES = [
  'CREDIT_CONTAINMENT_EXCEEDED',
  'CREDIT_CONTAINMENT_NEAR',
  'OPEN_FINANCE_CONSENT_EXPIRING',
  'OPEN_FINANCE_CONSENT_EXPIRED',
  'SUBSCRIPTION_PRICE_HIKE',
  'BUDGET_OVER_LIMIT',
  'UNRECONCILED_TRANSFERS',
] as const;
export type ProactiveAlertType = (typeof PROACTIVE_ALERT_TYPES)[number];

export type ProactiveAlertTargetTab = 'cards' | 'open_finance' | 'intelligence';

const COMPOUND_SCALE = 1_000_000_000_000n; // 10^12 fixed-point BigInt precision
const MIN_CLAMPED_BPS = -10_000;
const MAX_CLAMPED_BPS = 1_000_000;
const MAX_ROLLOVER_LOOKBACK_MONTHS = 60;

/**
 * Exact integer-rounded BigInt division (symmetric half-away-from-zero).
 */
function divRoundBigInt(numerator: bigint, denominator: bigint): number {
  if (denominator === 0n) {
    return 0;
  }
  const neg = (numerator < 0n) !== (denominator < 0n);
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const quotient = (absNum + absDen / 2n) / absDen;
  const signed = neg ? -quotient : quotient;
  const asNum = Number(signed);
  return asNum === 0 ? 0 : asNum;
}

function clampBps(value: number): number {
  if (value < MIN_CLAMPED_BPS) {
    return MIN_CLAMPED_BPS;
  }
  if (value > MAX_CLAMPED_BPS) {
    return MAX_CLAMPED_BPS;
  }
  return value === 0 ? 0 : value;
}

/**
 * Deterministic fixed-point integer-precision compounding of monthly rates in basis points (`bps`).
 * Computes `round((prod(1 + r_i / 10000) - 1) * 10000)` using 10^12-scaled BigInt arithmetic
 * (zero floating-point drift).
 */
export function compoundMonthlyBps(monthlyRatesBps: readonly number[]): number {
  if (monthlyRatesBps.length === 0) {
    return 0;
  }

  let factor = COMPOUND_SCALE;
  for (const rawRate of monthlyRatesBps) {
    const rate = Math.max(-9_999, Math.min(50_000, Math.trunc(rawRate)));
    const mult = BigInt(10_000 + rate);
    factor = (factor * mult + 5_000n) / 10_000n;
  }

  const deltaScaled = factor - COMPOUND_SCALE;
  const resultBps = divRoundBigInt(deltaScaled * 10_000n, COMPOUND_SCALE);
  return clampBps(resultBps);
}

/**
 * Exact Fisher real-return equation in basis points (zero floats):
 *   `round(((1 + nominal/10000) / (1 + ipca/10000) - 1) * 10000)`
 *   `= round(((nominal - ipca) * 10000) / (10000 + ipca))`
 */
export function computeRealReturnBps(nominalBps: number, ipcaBps: number): number {
  const nominal = Math.trunc(nominalBps);
  const ipca = Math.trunc(ipcaBps);
  const denominator = BigInt(10_000 + ipca);
  if (denominator <= 0n) {
    return 0;
  }
  const numerator = BigInt(nominal - ipca) * 10_000n;
  return clampBps(divRoundBigInt(numerator, denominator));
}

export interface MonthlyPortfolioSeriesInput {
  readonly yearMonth: string; // 'YYYY-MM'
  readonly cdiBps: number;
  readonly ipcaBps: number;
  /** Optional pre-computed monthly return in bps; if omitted, derived via Modified Dietz from balances. */
  readonly portfolioReturnBps?: number;
  readonly openingCents?: number;
  readonly netDepositsCents?: number;
  readonly endingCents?: number;
}

export interface PortfolioProfitabilityInput {
  readonly currency: string;
  readonly periodMonths: number;
  readonly openingPortfolioCents: number;
  readonly netDepositsCents: number;
  readonly endingPortfolioCents: number;
  readonly monthlySeries: readonly MonthlyPortfolioSeriesInput[];
}

export interface MonthlyProfitabilityPoint {
  readonly year_month: string;
  readonly portfolio_return_bps: number;
  readonly cdi_bps: number;
  readonly ipca_bps: number;
}

export interface PortfolioProfitabilityResult {
  readonly currency: string;
  readonly period_months: number;
  readonly opening_portfolio_cents: number;
  readonly net_deposits_cents: number;
  readonly effective_return_cents: number;
  readonly ending_portfolio_cents: number;
  readonly nominal_return_bps: number;
  readonly cdi_benchmark_bps: number;
  readonly ipca_benchmark_bps: number;
  readonly pct_of_cdi_bps: number;
  readonly real_return_bps: number;
  readonly monthly_series: readonly MonthlyProfitabilityPoint[];
}

function computeModifiedDietzBps(
  openingCents: number,
  netDepositsCents: number,
  endingCents: number,
): number {
  const effectiveReturn = BigInt(endingCents) - BigInt(openingCents) - BigInt(netDepositsCents);
  const halfDeposits = BigInt(divRoundBigInt(BigInt(netDepositsCents), 2n));
  const weightedCapital = BigInt(openingCents) + halfDeposits;
  if (weightedCapital <= 0n) {
    return 0;
  }
  return clampBps(divRoundBigInt(effectiveReturn * 10_000n, weightedCapital));
}

/**
 * Separates net deposits from effective investment return in integer cents, computes exact
 * Modified Dietz `nominal_return_bps`, compounded `cdi_benchmark_bps` & `ipca_benchmark_bps`,
 * `pct_of_cdi_bps` (`10_000` = 100.00% CDI), and Fisher `real_return_bps` (INV-1103).
 */
export function computePortfolioProfitability(
  input: PortfolioProfitabilityInput,
): PortfolioProfitabilityResult {
  const opening = Math.trunc(input.openingPortfolioCents);
  const netDeposits = Math.trunc(input.netDepositsCents);
  const ending = Math.trunc(input.endingPortfolioCents);
  const effectiveReturnCents = ending - opening - netDeposits;

  const nominalReturnBps = computeModifiedDietzBps(opening, netDeposits, ending);

  const monthlySeries: MonthlyProfitabilityPoint[] = input.monthlySeries.map((pt) => {
    const portfolioReturnBps =
      pt.portfolioReturnBps !== undefined
        ? clampBps(Math.trunc(pt.portfolioReturnBps))
        : pt.openingCents !== undefined &&
            pt.netDepositsCents !== undefined &&
            pt.endingCents !== undefined
          ? computeModifiedDietzBps(pt.openingCents, pt.netDepositsCents, pt.endingCents)
          : 0;
    return {
      year_month: pt.yearMonth,
      portfolio_return_bps: portfolioReturnBps,
      cdi_bps: Math.trunc(pt.cdiBps),
      ipca_bps: Math.trunc(pt.ipcaBps),
    };
  });

  const cdiBenchmarkBps = compoundMonthlyBps(monthlySeries.map((m) => m.cdi_bps));
  const ipcaBenchmarkBps = compoundMonthlyBps(monthlySeries.map((m) => m.ipca_bps));
  const pctOfCdiBps =
    cdiBenchmarkBps > 0
      ? clampBps(divRoundBigInt(BigInt(nominalReturnBps) * 10_000n, BigInt(cdiBenchmarkBps)))
      : 0;
  const realReturnBps = computeRealReturnBps(nominalReturnBps, ipcaBenchmarkBps);

  return {
    currency: input.currency.trim().toUpperCase(),
    period_months: Math.max(1, Math.trunc(input.periodMonths)),
    opening_portfolio_cents: opening === 0 ? 0 : opening,
    net_deposits_cents: netDeposits === 0 ? 0 : netDeposits,
    effective_return_cents: effectiveReturnCents === 0 ? 0 : effectiveReturnCents,
    ending_portfolio_cents: ending === 0 ? 0 : ending,
    nominal_return_bps: nominalReturnBps,
    cdi_benchmark_bps: cdiBenchmarkBps,
    ipca_benchmark_bps: ipcaBenchmarkBps,
    pct_of_cdi_bps: pctOfCdiBps,
    real_return_bps: realReturnBps,
    monthly_series: monthlySeries,
  };
}

// ============================================================================
// Recurring Subscriptions & Price-Hike Detector (INV-1104)
// ============================================================================

export interface RecurringOutflowInput {
  readonly transactionId: string;
  readonly effectiveDate: string; // 'YYYY-MM-DD'
  readonly amountCents: number;
  readonly currency: string;
  readonly description: string;
  readonly counterparty?: string | null;
  readonly category?: string | null;
  readonly accountId?: string | null;
  readonly visibility?: 'PRIVATE' | 'SHARED';
  readonly isInternalTransfer?: boolean;
}

export interface ExistingSubscriptionInput {
  readonly id?: string;
  readonly normalizedMerchant: string;
  readonly displayName: string;
  readonly category: string;
  readonly status: SubscriptionStatus;
  readonly visibility?: 'PRIVATE' | 'SHARED';
  readonly linkedAccountId?: string | null;
}

export interface DetectedSubscriptionCandidate {
  readonly normalizedMerchant: string;
  readonly displayName: string;
  readonly category: string;
  readonly cadence: SubscriptionCadence;
  readonly expectedAmountCents: number;
  readonly previousAmountCents: number | null;
  readonly priceDeltaCents: number;
  readonly annualizedCostCents: number;
  readonly expectedDayOfMonth: number;
  readonly currency: string;
  readonly status: SubscriptionStatus;
  readonly lastSeenDate: string;
  readonly nextExpectedDate: string;
  readonly linkedAccountId: string | null;
  readonly visibility: 'PRIVATE' | 'SHARED';
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInCalendarMonth(year: number, month: number): number {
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
      return 30;
  }
}

function parseIsoDateParts(iso: string): { readonly y: number; readonly m: number; readonly d: number } | null {
  if (iso.length < 10) {
    return null;
  }
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) {
    return null;
  }
  return { y, m, d };
}

function formatIsoDate(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function isoDateToEpochDay(iso: string): number | null {
  const parts = parseIsoDateParts(iso);
  if (parts === null) {
    return null;
  }
  return Math.floor(Date.UTC(parts.y, parts.m - 1, parts.d) / 86_400_000);
}

function epochDayToIsoDate(epochDay: number): string {
  const dt = new Date(epochDay * 86_400_000);
  return formatIsoDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function advanceDateByCadence(
  isoDate: string,
  cadence: SubscriptionCadence,
  anchorDayOfMonth: number,
): string {
  const parts = parseIsoDateParts(isoDate);
  if (parts === null) {
    return isoDate;
  }
  if (cadence === 'WEEKLY') {
    const day = isoDateToEpochDay(isoDate);
    return day === null ? isoDate : epochDayToIsoDate(day + 7);
  }
  if (cadence === 'MONTHLY') {
    const nextMonthIdx = parts.m === 12 ? 1 : parts.m + 1;
    const nextYear = parts.m === 12 ? parts.y + 1 : parts.y;
    const clampedDay = Math.min(anchorDayOfMonth, daysInCalendarMonth(nextYear, nextMonthIdx));
    return formatIsoDate(nextYear, nextMonthIdx, clampedDay);
  }
  // ANNUAL
  const nextYear = parts.y + 1;
  const clampedDay = Math.min(anchorDayOfMonth, daysInCalendarMonth(nextYear, parts.m));
  return formatIsoDate(nextYear, parts.m, clampedDay);
}

export function computeAnnualizedSubscriptionCents(
  expectedAmountCents: number,
  cadence: SubscriptionCadence,
): number {
  const amt = Math.abs(Math.trunc(expectedAmountCents));
  switch (cadence) {
    case 'WEEKLY':
      return amt * 52;
    case 'MONTHLY':
      return amt * 12;
    case 'ANNUAL':
      return amt;
  }
}

export function computeMonthlyEquivalentSubscriptionCents(
  expectedAmountCents: number,
  cadence: SubscriptionCadence,
): number {
  const amt = BigInt(Math.abs(Math.trunc(expectedAmountCents)));
  switch (cadence) {
    case 'WEEKLY':
      return divRoundBigInt(amt * 52n, 12n);
    case 'MONTHLY':
      return Number(amt);
    case 'ANNUAL':
      return divRoundBigInt(amt, 12n);
  }
}

/**
 * Pure recurring subscription detector & price-hike radar (Spec 11A §2.2, INV-1104):
 *   - Groups non-transfer outflow transactions by `(currency, normalizedMerchant)`.
 *   - Requires >= 2 occurrences with median interval 5..9d (`WEEKLY`), 25..35d (`MONTHLY`),
 *     or 350..380d (`ANNUAL`), and all amounts within ±35% of the group average (catches price hikes
 *     while filtering erratic ad-hoc spending).
 *   - Computes `previousAmountCents`, `expectedAmountCents` (latest), `priceDeltaCents`,
 *     `annualizedCostCents`, `expectedDayOfMonth`, and `nextExpectedDate` >= `referenceDate`.
 */
export function detectRecurringSubscriptions(
  outflows: readonly RecurringOutflowInput[],
  existingRecords: readonly ExistingSubscriptionInput[] = [],
  referenceDate: string = new Date().toISOString().slice(0, 10),
): DetectedSubscriptionCandidate[] {
  const existingByMerchant = new Map<string, ExistingSubscriptionInput>();
  for (const rec of existingRecords) {
    existingByMerchant.set(rec.normalizedMerchant, rec);
  }

  const groups = new Map<
    string,
    Array<RecurringOutflowInput & { readonly epochDay: number; readonly absCents: number; readonly merchantKey: string }>
  >();

  for (const flow of outflows) {
    if (flow.isInternalTransfer === true) {
      continue;
    }
    if (!Number.isSafeInteger(flow.amountCents) || flow.amountCents === 0) {
      continue;
    }
    const epochDay = isoDateToEpochDay(flow.effectiveDate);
    if (epochDay === null) {
      continue;
    }
    const rawLabel =
      flow.counterparty !== undefined && flow.counterparty !== null && flow.counterparty.trim().length > 0
        ? flow.counterparty
        : flow.description;
    const merchantKey = normalizeMerchantKey(rawLabel);
    if (merchantKey.length === 0) {
      continue;
    }
    const currency = flow.currency.trim().toUpperCase();
    const groupKey = `${currency}:${merchantKey}`;
    const list = groups.get(groupKey) ?? [];
    list.push({
      ...flow,
      currency,
      epochDay,
      absCents: Math.abs(flow.amountCents),
      merchantKey,
    });
    groups.set(groupKey, list);
  }

  const detected: DetectedSubscriptionCandidate[] = [];

  for (const group of groups.values()) {
    if (group.length < 2) {
      continue;
    }

    group.sort((a, b) => {
      if (a.epochDay !== b.epochDay) {
        return a.epochDay - b.epochDay;
      }
      return a.transactionId.localeCompare(b.transactionId);
    });

    const intervals: number[] = [];
    for (let i = 1; i < group.length; i += 1) {
      const diff = group[i]!.epochDay - group[i - 1]!.epochDay;
      if (diff > 0) {
        intervals.push(diff);
      }
    }
    if (intervals.length === 0) {
      continue;
    }

    const sortedIntervals = [...intervals].sort((a, b) => a - b);
    const mid = Math.floor(sortedIntervals.length / 2);
    const medianInterval =
      sortedIntervals.length % 2 === 1
        ? sortedIntervals[mid]!
        : Math.round((sortedIntervals[mid - 1]! + sortedIntervals[mid]!) / 2);

    let cadence: SubscriptionCadence | null = null;
    if (medianInterval >= 5 && medianInterval <= 9) {
      cadence = 'WEEKLY';
    } else if (medianInterval >= 25 && medianInterval <= 35) {
      cadence = 'MONTHLY';
    } else if (medianInterval >= 350 && medianInterval <= 380) {
      cadence = 'ANNUAL';
    }
    if (cadence === null) {
      continue;
    }

    // Verify all occurrences lie within ±35% of the group mean using pure BigInt math:
    // |amt_i * N - sum| * 100 <= sum * 35
    let sumBig = 0n;
    for (const item of group) {
      sumBig += BigInt(item.absCents);
    }
    const countBig = BigInt(group.length);
    const maxDeviationBig = sumBig * 35n;
    let amountConsistent = true;
    for (const item of group) {
      const scaledDiff = BigInt(item.absCents) * countBig - sumBig;
      const absScaledDiff = scaledDiff < 0n ? -scaledDiff : scaledDiff;
      if (absScaledDiff * 100n > maxDeviationBig) {
        amountConsistent = false;
        break;
      }
    }
    if (!amountConsistent) {
      continue;
    }

    const latest = group[group.length - 1]!;
    const previous = group[group.length - 2]!;
    const expectedAmountCents = latest.absCents;
    const previousAmountCents = previous.absCents;
    const priceDeltaCents = expectedAmountCents - previousAmountCents;
    const annualizedCostCents = computeAnnualizedSubscriptionCents(expectedAmountCents, cadence);
    const latestParts = parseIsoDateParts(latest.effectiveDate);
    const expectedDayOfMonth = latestParts !== null ? latestParts.d : 1;

    let nextExpectedDate = advanceDateByCadence(latest.effectiveDate, cadence, expectedDayOfMonth);
    // Advance until nextExpectedDate >= referenceDate (bounded max 240 steps for safety)
    for (let step = 0; step < 240 && nextExpectedDate < referenceDate; step += 1) {
      const advanced = advanceDateByCadence(nextExpectedDate, cadence, expectedDayOfMonth);
      if (advanced <= nextExpectedDate) {
        break;
      }
      nextExpectedDate = advanced;
    }

    const existing = existingByMerchant.get(latest.merchantKey);
    const rawDisplay =
      existing?.displayName ??
      (latest.counterparty !== undefined &&
      latest.counterparty !== null &&
      latest.counterparty.trim().length > 0
        ? latest.counterparty
        : latest.description);
    const displayName = sanitizeMetadataString(rawDisplay, 120) || latest.merchantKey;

    const rawCategory =
      existing?.category ??
      (latest.category !== undefined &&
      latest.category !== null &&
      latest.category.trim().length > 0
        ? latest.category
        : 'Assinaturas');
    const category = sanitizeMetadataString(rawCategory, 64) || 'Assinaturas';

    const status: SubscriptionStatus = existing?.status ?? 'SUGGESTED';
    const visibility: 'PRIVATE' | 'SHARED' =
      existing?.visibility ?? (group.some((g) => g.visibility === 'SHARED') ? 'SHARED' : 'PRIVATE');

    detected.push({
      normalizedMerchant: latest.merchantKey,
      displayName,
      category,
      cadence,
      expectedAmountCents,
      previousAmountCents,
      priceDeltaCents: priceDeltaCents === 0 ? 0 : priceDeltaCents,
      annualizedCostCents,
      expectedDayOfMonth,
      currency: latest.currency,
      status,
      lastSeenDate: latest.effectiveDate,
      nextExpectedDate,
      linkedAccountId: existing?.linkedAccountId ?? latest.accountId ?? null,
      visibility,
    });
  }

  detected.sort((a, b) => {
    if (b.expectedAmountCents !== a.expectedAmountCents) {
      return b.expectedAmountCents - a.expectedAmountCents;
    }
    return a.normalizedMerchant.localeCompare(b.normalizedMerchant);
  });

  return detected;
}

// ============================================================================
// Safe-to-Spend Engine (INV-1105)
// ============================================================================

export interface SafeToSpendInput {
  readonly month: string; // 'YYYY-MM'
  readonly currency: string;
  readonly liquidCashCents: number;
  readonly pendingRecurringBillsCents: number;
  readonly pendingSubscriptionsCents: number;
  readonly openCardStatementsCents: number;
  readonly plannedBucketContributionsCents: number;
}

export interface SafeToSpendResult {
  readonly month: string;
  readonly currency: string;
  readonly liquid_cash_cents: number;
  readonly pending_recurring_bills_cents: number;
  readonly pending_subscriptions_cents: number;
  readonly open_card_statements_cents: number;
  readonly planned_bucket_contributions_cents: number;
  readonly safe_to_spend_cents: number;
  readonly status: SafeToSpendStatus;
}

/**
 * Pure integer-cent Safe-to-Spend breakdown (Spec 11A §2.2, INV-1105):
 *   `safe = liquid - bills - subscriptions - cards - buckets`
 *   - `DEFICIT` if `safe < 0`
 *   - `TIGHT`   if `safe >= 0` and (`liquid <= 0` or `safe * 100 < liquid * 15`)
 *   - `HEALTHY` otherwise
 */
export function computeSafeToSpend(input: SafeToSpendInput): SafeToSpendResult {
  const liquid = Math.trunc(input.liquidCashCents);
  const bills = Math.max(0, Math.trunc(input.pendingRecurringBillsCents));
  const subs = Math.max(0, Math.trunc(input.pendingSubscriptionsCents));
  const cards = Math.max(0, Math.trunc(input.openCardStatementsCents));
  const buckets = Math.max(0, Math.trunc(input.plannedBucketContributionsCents));

  const safeToSpendCents = liquid - bills - subs - cards - buckets;

  let status: SafeToSpendStatus;
  if (safeToSpendCents < 0) {
    status = 'DEFICIT';
  } else if (liquid <= 0 || BigInt(safeToSpendCents) * 100n < BigInt(liquid) * 15n) {
    status = 'TIGHT';
  } else {
    status = 'HEALTHY';
  }

  return {
    month: input.month,
    currency: input.currency.trim().toUpperCase(),
    liquid_cash_cents: liquid === 0 ? 0 : liquid,
    pending_recurring_bills_cents: bills === 0 ? 0 : bills,
    pending_subscriptions_cents: subs === 0 ? 0 : subs,
    open_card_statements_cents: cards === 0 ? 0 : cards,
    planned_bucket_contributions_cents: buckets === 0 ? 0 : buckets,
    safe_to_spend_cents: safeToSpendCents === 0 ? 0 : safeToSpendCents,
    status,
  };
}

// ============================================================================
// Category Rollover Budgets Engine (INV-1106)
// ============================================================================

export interface CategoryBudgetConfigInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: 'PRIVATE' | 'SHARED';
  readonly category: string;
  readonly currency: string;
  readonly monthlyLimitCents: number;
  readonly rolloverEnabled: boolean;
  readonly rolloverCapCents: number | null;
  readonly effectiveFromMonth: string; // 'YYYY-MM'
  readonly isActive: boolean;
}

export interface MonthlyCategorySpendInput {
  readonly yearMonth: string; // 'YYYY-MM'
  readonly category: string;
  readonly currency: string;
  readonly spentCents: number;
}

export interface EvaluatedCategoryBudget {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: 'PRIVATE' | 'SHARED';
  readonly category: string;
  readonly currency: string;
  readonly monthly_limit_cents: number;
  readonly rollover_enabled: boolean;
  readonly rollover_cap_cents: number | null;
  readonly effective_from_month: string;
  readonly rollover_carryover_cents: number;
  readonly effective_limit_cents: number;
  readonly spent_cents: number;
  readonly remaining_cents: number;
  readonly utilization_bps: number;
  readonly is_over_budget: boolean;
  readonly is_active: boolean;
}

function yearMonthToIndex(ym: string): number {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  return year * 12 + (month - 1);
}

function indexToYearMonth(idx: number): string {
  const year = Math.floor(idx / 12);
  const month = (idx % 12) + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

/**
 * Computes per-category budgets with optional unspent-surplus rollover (Spec 11A §2.2, INV-1106):
 *   - For `rollover_enabled === true`, steps month-by-month from `effective_from_month`
 *     (clamped to at most 60 months prior) through `targetMonth - 1`, carrying positive surplus
 *     clamped to `[0, rollover_cap_cents]` (or `>= 0` if uncapped).
 *   - For `rollover_enabled === false`, `rollover_carryover_cents = 0`.
 */
export function computeCategoryRolloverBudgets(
  budgets: readonly CategoryBudgetConfigInput[],
  monthlySpends: readonly MonthlyCategorySpendInput[],
  targetMonth: string,
): EvaluatedCategoryBudget[] {
  const spendIndex = new Map<string, bigint>();
  for (const row of monthlySpends) {
    const key = `${row.yearMonth}|${row.currency.trim().toUpperCase()}|${row.category.trim().toLowerCase()}`;
    const prev = spendIndex.get(key) ?? 0n;
    spendIndex.set(key, prev + BigInt(Math.max(0, Math.trunc(row.spentCents))));
  }

  const getSpent = (ym: string, currency: string, categoryLower: string): number => {
    const val = spendIndex.get(`${ym}|${currency}|${categoryLower}`);
    return val === undefined ? 0 : Number(val);
  };

  const targetIdx = yearMonthToIndex(targetMonth);
  const results: EvaluatedCategoryBudget[] = [];

  for (const budget of budgets) {
    if (!budget.isActive) {
      continue;
    }
    const currency = budget.currency.trim().toUpperCase();
    const categoryLower = budget.category.trim().toLowerCase();
    const monthlyLimit = Math.max(1, Math.trunc(budget.monthlyLimitCents));
    const cap = budget.rolloverCapCents !== null ? Math.max(0, Math.trunc(budget.rolloverCapCents)) : null;

    let carryover = 0;
    if (budget.rolloverEnabled) {
      const fromIdx = yearMonthToIndex(budget.effectiveFromMonth);
      const startIdx = Math.max(fromIdx, targetIdx - MAX_ROLLOVER_LOOKBACK_MONTHS);
      for (let mIdx = startIdx; mIdx < targetIdx; mIdx += 1) {
        const ym = indexToYearMonth(mIdx);
        const spentInMonth = getSpent(ym, currency, categoryLower);
        const rawSurplus = monthlyLimit + carryover - spentInMonth;
        let nextCarry = rawSurplus > 0 ? rawSurplus : 0;
        if (cap !== null && nextCarry > cap) {
          nextCarry = cap;
        }
        carryover = nextCarry;
      }
    }

    const effectiveLimit = monthlyLimit + carryover;
    const spentCents = getSpent(targetMonth, currency, categoryLower);
    const remainingCents = effectiveLimit - spentCents;
    const utilizationBps =
      effectiveLimit > 0 ? divRoundBigInt(BigInt(spentCents) * 10_000n, BigInt(effectiveLimit)) : 0;
    const isOverBudget = spentCents > effectiveLimit;

    results.push({
      id: budget.id,
      workspace_id: budget.workspaceId,
      owner_user_id: budget.ownerUserId,
      visibility: budget.visibility,
      category: budget.category,
      currency,
      monthly_limit_cents: monthlyLimit,
      rollover_enabled: budget.rolloverEnabled,
      rollover_cap_cents: cap,
      effective_from_month: budget.effectiveFromMonth,
      rollover_carryover_cents: carryover === 0 ? 0 : carryover,
      effective_limit_cents: effectiveLimit,
      spent_cents: spentCents === 0 ? 0 : spentCents,
      remaining_cents: remainingCents === 0 ? 0 : remainingCents,
      utilization_bps: utilizationBps,
      is_over_budget: isOverBudget,
      is_active: budget.isActive,
    });
  }

  results.sort((a, b) => {
    if (a.is_over_budget !== b.is_over_budget) {
      return a.is_over_budget ? -1 : 1;
    }
    if (b.utilization_bps !== a.utilization_bps) {
      return b.utilization_bps - a.utilization_bps;
    }
    return a.category.localeCompare(b.category);
  });

  return results;
}

// ============================================================================
// Proactive Alerts Synthesizer (INV-1107)
// ============================================================================

export interface ProactiveAlertItem {
  readonly id: string;
  readonly severity: ProactiveAlertSeverity;
  readonly type: ProactiveAlertType;
  readonly code: ProactiveAlertType;
  readonly title_key: string;
  readonly target_tab: ProactiveAlertTargetTab;
  readonly metadata: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ProactiveAlertsInput {
  readonly workspaceId: string;
  readonly creditContainment?: {
    readonly month: string;
    readonly globalStatus: 'SAFE' | 'WARNING' | 'EXCEEDED';
    readonly globalUtilizationBps: number;
    readonly totalMonthCents: number;
    readonly globalMonthlyCeilingCents: number;
  } | null;
  readonly openFinanceConnections?: ReadonlyArray<{
    readonly id: string;
    readonly institutionName: string;
    readonly status: string;
    readonly consentExpiresAt: string | null;
  }>;
  readonly subscriptions?: ReadonlyArray<{
    readonly id: string;
    readonly displayName: string;
    readonly status: SubscriptionStatus;
    readonly expectedAmountCents: number;
    readonly previousAmountCents: number | null;
    readonly priceDeltaCents: number;
    readonly currency: string;
  }>;
  readonly budgets?: readonly EvaluatedCategoryBudget[];
  readonly pendingTransferSuggestionsCount?: number;
  readonly pendingTransferSuggestionsVolumeCents?: number;
}

const SEVERITY_RANK: Readonly<Record<ProactiveAlertSeverity, number>> = {
  HIGH: 0,
  MEDIUM: 1,
  INFO: 2,
};

/**
 * Synthesizes prioritized, deduplicated, i18n-key-driven proactive alerts (Spec 11A §2.2, INV-1107).
 * Never hardcodes natural-language text so the frontend localizes 100% cleanly in pt-BR / en-US.
 */
export function computeProactiveAlerts(input: ProactiveAlertsInput): ProactiveAlertItem[] {
  const byId = new Map<string, ProactiveAlertItem>();

  const addAlert = (alert: ProactiveAlertItem): void => {
    if (!byId.has(alert.id)) {
      byId.set(alert.id, alert);
    }
  };

  // 1. Credit Containment thresholds (>=80% WARNING, >100% EXCEEDED)
  if (input.creditContainment !== undefined && input.creditContainment !== null) {
    const c = input.creditContainment;
    if (c.globalStatus === 'EXCEEDED' || c.globalUtilizationBps > 10_000) {
      addAlert({
        id: `credit_containment_exceeded:${input.workspaceId}:${c.month}`,
        severity: 'HIGH',
        type: 'CREDIT_CONTAINMENT_EXCEEDED',
        code: 'CREDIT_CONTAINMENT_EXCEEDED',
        title_key: 'alerts.creditContainmentExceeded',
        target_tab: 'cards',
        metadata: {
          month: c.month,
          utilization_bps: c.globalUtilizationBps,
          total_month_cents: c.totalMonthCents,
          ceiling_cents: c.globalMonthlyCeilingCents,
        },
      });
    } else if (c.globalStatus === 'WARNING' || c.globalUtilizationBps >= 8_000) {
      addAlert({
        id: `credit_containment_near:${input.workspaceId}:${c.month}`,
        severity: 'MEDIUM',
        type: 'CREDIT_CONTAINMENT_NEAR',
        code: 'CREDIT_CONTAINMENT_NEAR',
        title_key: 'alerts.creditContainmentNear',
        target_tab: 'cards',
        metadata: {
          month: c.month,
          utilization_bps: c.globalUtilizationBps,
          total_month_cents: c.totalMonthCents,
          ceiling_cents: c.globalMonthlyCeilingCents,
        },
      });
    }
  }

  // 2. Open Finance expiring / expired consents
  for (const conn of input.openFinanceConnections ?? []) {
    if (conn.status === 'EXPIRED' || conn.status === 'REQUIRES_REAUTH') {
      addAlert({
        id: `open_finance_expired:${conn.id}`,
        severity: 'HIGH',
        type: 'OPEN_FINANCE_CONSENT_EXPIRED',
        code: 'OPEN_FINANCE_CONSENT_EXPIRED',
        title_key: 'alerts.openFinanceConsentExpired',
        target_tab: 'open_finance',
        metadata: {
          connection_id: conn.id,
          institution_name: conn.institutionName,
          status: conn.status,
          consent_expires_at: conn.consentExpiresAt,
        },
      });
    } else if (conn.status === 'EXPIRING_SOON') {
      addAlert({
        id: `open_finance_expiring:${conn.id}`,
        severity: 'MEDIUM',
        type: 'OPEN_FINANCE_CONSENT_EXPIRING',
        code: 'OPEN_FINANCE_CONSENT_EXPIRING',
        title_key: 'alerts.openFinanceConsentExpiring',
        target_tab: 'open_finance',
        metadata: {
          connection_id: conn.id,
          institution_name: conn.institutionName,
          status: conn.status,
          consent_expires_at: conn.consentExpiresAt,
        },
      });
    }
  }

  // 3. Subscription price hikes
  for (const sub of input.subscriptions ?? []) {
    if ((sub.status === 'SUGGESTED' || sub.status === 'CONFIRMED') && sub.priceDeltaCents > 0) {
      addAlert({
        id: `subscription_price_hike:${sub.id}`,
        severity: 'MEDIUM',
        type: 'SUBSCRIPTION_PRICE_HIKE',
        code: 'SUBSCRIPTION_PRICE_HIKE',
        title_key: 'alerts.subscriptionPriceHike',
        target_tab: 'intelligence',
        metadata: {
          subscription_id: sub.id,
          display_name: sub.displayName,
          previous_amount_cents: sub.previousAmountCents,
          expected_amount_cents: sub.expectedAmountCents,
          price_delta_cents: sub.priceDeltaCents,
          currency: sub.currency,
        },
      });
    }
  }

  // 4. Category budgets over limit
  for (const budget of input.budgets ?? []) {
    if (budget.is_active && budget.is_over_budget) {
      addAlert({
        id: `budget_over_limit:${budget.id}`,
        severity: 'HIGH',
        type: 'BUDGET_OVER_LIMIT',
        code: 'BUDGET_OVER_LIMIT',
        title_key: 'alerts.budgetOverLimit',
        target_tab: 'intelligence',
        metadata: {
          budget_id: budget.id,
          category: budget.category,
          effective_limit_cents: budget.effective_limit_cents,
          spent_cents: budget.spent_cents,
          over_by_cents: budget.spent_cents - budget.effective_limit_cents,
          utilization_bps: budget.utilization_bps,
          currency: budget.currency,
        },
      });
    }
  }

  // 5. Pending internal transfer suggestions
  const pendingCount = Math.max(0, Math.trunc(input.pendingTransferSuggestionsCount ?? 0));
  if (pendingCount > 0) {
    addAlert({
      id: `unreconciled_transfers:${input.workspaceId}`,
      severity: 'INFO',
      type: 'UNRECONCILED_TRANSFERS',
      code: 'UNRECONCILED_TRANSFERS',
      title_key: 'alerts.unreconciledTransfers',
      target_tab: 'intelligence',
      metadata: {
        pending_count: pendingCount,
        suggested_volume_cents: Math.max(
          0,
          Math.trunc(input.pendingTransferSuggestionsVolumeCents ?? 0),
        ),
      },
    });
  }

  return [...byId.values()].sort((a, b) => {
    const rankDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (rankDiff !== 0) {
      return rankDiff;
    }
    if (a.type !== b.type) {
      return a.type.localeCompare(b.type);
    }
    return a.id.localeCompare(b.id);
  });
}
