import type { BillingYearMonth } from '../domain/billing-cycle';
import type {
  CardSkin,
  ContainmentStatusResult,
  CreditExitPlanResult,
} from '../domain/credit-plans';
import type { InstallmentItemStatus, StatementStatus } from './m2-types';
import type { Visibility } from './types';

export type AggregateInvoiceStatus =
  | 'EMPTY'
  | 'OPEN'
  | 'CLOSED'
  | 'PARTIAL'
  | 'PAID'
  | 'FUTURE'
  | 'OVERDUE';

export interface UpdateCardAppearanceInput {
  readonly cardId: string;
  readonly userId: string;
  readonly skin?: CardSkin;
  readonly lastFour?: string | null;
  readonly ipHash: string | null;
}

export interface CardAppearanceResult {
  readonly id: string;
  readonly workspaceId: string;
  readonly skin: CardSkin;
  readonly lastFour: string | null;
  readonly monthlyCeilingCents: number | null;
  readonly updatedAt: string;
}

export interface ListCardInvoicesInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly cardId?: string;
  readonly month?: BillingYearMonth;
  readonly fromMonth?: BillingYearMonth;
  readonly months?: number;
  readonly currency?: string;
}

export interface PerCardInvoiceSummary {
  readonly cardId: string;
  readonly cardName: string;
  readonly skin: CardSkin;
  readonly lastFour: string | null;
  readonly statementId: string;
  readonly closingDate: string;
  readonly dueDate: string;
  readonly status: StatementStatus;
  readonly totalCents: number;
  readonly paidCents: number;
  readonly remainingCents: number;
}

export interface InvoiceInstallmentItemView {
  readonly id: string;
  readonly cardId: string;
  readonly cardName: string;
  readonly installmentPlanId: string;
  readonly description: string;
  readonly purchaseDate: string;
  readonly installmentNumber: number;
  readonly totalInstallments: number;
  readonly amountCents: number;
  readonly dueDate: string;
  readonly status: InstallmentItemStatus;
}

export interface MonthlyInvoiceWindowItem {
  readonly month: BillingYearMonth;
  readonly status: AggregateInvoiceStatus;
  readonly totalCents: number;
  readonly paidCents: number;
  readonly remainingCents: number;
  readonly earliestDueDate: string | null;
  readonly perCard: readonly PerCardInvoiceSummary[];
  readonly installmentItems: readonly InvoiceInstallmentItemView[];
}

export interface CardInvoicesWindowResult {
  readonly workspaceId: string;
  readonly currency: string;
  readonly cardId: string | null;
  readonly fromMonth: BillingYearMonth;
  readonly monthsCount: number;
  readonly invoices: readonly MonthlyInvoiceWindowItem[];
}

export interface GetContainmentPlanInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly month: BillingYearMonth;
  readonly visibility?: Visibility;
  readonly currency?: string;
}

export interface CardCeilingInput {
  readonly cardId: string;
  readonly monthlyCeilingCents: number | null;
}

export interface UpsertContainmentPlanInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly visibility?: Visibility;
  readonly currency?: string;
  readonly month: BillingYearMonth;
  readonly globalMonthlyCeilingCents: number;
  readonly cardCeilings: readonly CardCeilingInput[];
  readonly ipHash: string | null;
}

export interface ContainmentPlanRecord {
  readonly id: string;
  readonly visibility: Visibility;
  readonly globalMonthlyCeilingCents: number;
  readonly updatedAt: string;
}

export interface ContainmentPlanResponse {
  readonly workspaceId: string;
  readonly currency: string;
  readonly isConfigured: boolean;
  readonly plan: ContainmentPlanRecord | null;
  readonly evaluation: ContainmentStatusResult | null;
}

export interface GetCreditExitPlanInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly visibility?: Visibility;
  readonly currency?: string;
}

export interface UpsertCreditExitPlanInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly visibility?: Visibility;
  readonly currency?: string;
  readonly monthlyCreditCapCents: number;
  readonly targetMonths: number;
  readonly startMonth: BillingYearMonth;
  readonly ipHash: string | null;
}

export interface CreditExitPlanRecord {
  readonly id: string;
  readonly visibility: Visibility;
  readonly monthlyCreditCapCents: number;
  readonly targetMonths: number;
  readonly startMonth: BillingYearMonth;
  readonly updatedAt: string;
}

export interface CreditExitPlanResponse {
  readonly workspaceId: string;
  readonly currency: string;
  readonly isConfigured: boolean;
  readonly plan: CreditExitPlanRecord | null;
  readonly evaluation: CreditExitPlanResult | null;
}

export interface Phase3bRepositories {
  updateCardAppearance(input: UpdateCardAppearanceInput): Promise<CardAppearanceResult>;
  listCardInvoices(input: ListCardInvoicesInput): Promise<CardInvoicesWindowResult>;
  getContainmentPlan(input: GetContainmentPlanInput): Promise<ContainmentPlanResponse>;
  upsertContainmentPlan(input: UpsertContainmentPlanInput): Promise<ContainmentPlanResponse>;
  getCreditExitPlan(input: GetCreditExitPlanInput): Promise<CreditExitPlanResponse>;
  upsertCreditExitPlan(input: UpsertCreditExitPlanInput): Promise<CreditExitPlanResponse>;
}

// ============================================================================
// Shared Pure Helpers for Monthly Invoice Windows & Aggregate Status (BR-703)
// ============================================================================

export function currentUtcYearMonth(): BillingYearMonth {
  return new Date().toISOString().slice(0, 7);
}

export function buildMonthWindow(
  fromMonth: BillingYearMonth,
  monthsCount: number,
): BillingYearMonth[] {
  const startYear = Number(fromMonth.slice(0, 4));
  const startMonth = Number(fromMonth.slice(5, 7));
  const out: BillingYearMonth[] = [];
  for (let i = 0; i < monthsCount; i += 1) {
    const total = startYear * 12 + (startMonth - 1) + i;
    const year = Math.floor(total / 12);
    const month = (total % 12) + 1;
    out.push(`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`);
  }
  return out;
}

/**
 * Exact BR-703 7-step aggregate invoice status classifier:
 *   1. perCard.length === 0 || totalCents === 0 -> 'EMPTY'
 *   2. Any card statement 'OVERDUE' -> 'OVERDUE'
 *   3. paidCents === totalCents (remainingCents === 0) -> 'PAID'
 *   4. paidCents > 0 (0 < paidCents < totalCents) -> 'PARTIAL'
 *   5. Any card statement 'CLOSED' -> 'CLOSED'
 *   6. month > currentUtcMonth -> 'FUTURE'
 *   7. Otherwise -> 'OPEN'
 */
export function deriveAggregateInvoiceStatus(
  month: BillingYearMonth,
  currentMonth: BillingYearMonth,
  perCard: readonly PerCardInvoiceSummary[],
  totalCents: number,
  paidCents: number,
): AggregateInvoiceStatus {
  if (perCard.length === 0 || totalCents === 0) {
    return 'EMPTY';
  }
  if (perCard.some((c) => c.status === 'OVERDUE')) {
    return 'OVERDUE';
  }
  if (paidCents >= totalCents) {
    return 'PAID';
  }
  if (paidCents > 0) {
    return 'PARTIAL';
  }
  if (perCard.some((c) => c.status === 'CLOSED')) {
    return 'CLOSED';
  }
  if (month > currentMonth) {
    return 'FUTURE';
  }
  return 'OPEN';
}
