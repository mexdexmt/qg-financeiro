import crypto from 'node:crypto';
import type { CardSkin } from '../domain/credit-plans';
import type { CashflowForecastResult } from '../domain/forecast';
import type { RemainderStrategy } from '../domain/money';
import type { Visibility } from './types';

export type StatementStatus = 'OPEN' | 'CLOSED' | 'PARTIAL' | 'PAID' | 'OVERDUE';
export type InstallmentPlanStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
export type InstallmentItemStatus = 'SCHEDULED' | 'BILLED' | 'PAID' | 'CANCELLED';
export type RecurringDirection = 'INCOME' | 'EXPENSE';

export interface CreditCardRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly liabilityAccountId: string;
  readonly name: string;
  readonly lastFour: string | null;
  readonly skin: CardSkin;
  readonly monthlyCeilingCents: number | null;
  readonly currency: string;
  readonly creditLimitCents: number;
  readonly closingDay: number;
  readonly dueDay: number;
  readonly visibility: Visibility;
  readonly isArchived: boolean;
  readonly usedLimitCents: number;
  readonly availableLimitCents: number;
  readonly createdAt: string;
}

export interface CreditCardListItem extends CreditCardRecord {
  readonly nextStatementMonth: string | null;
  readonly nextStatementDueDate: string | null;
  readonly nextStatementTotalCents: number;
  readonly nextStatementRemainingCents: number;
  readonly activeInstallmentPlansCount: number;
}

export interface CreateCardInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly lastFour: string | null;
  readonly skin?: CardSkin;
  readonly monthlyCeilingCents?: number | null;
  readonly currency: string;
  readonly creditLimitCents: number;
  readonly closingDay: number;
  readonly dueDay: number;
  readonly visibility: Visibility;
  readonly liabilityAccountId?: string;
  readonly autoCreateAccount: boolean;
}

export interface ListCardsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly includeArchived: boolean;
}

export interface CreateCardPurchaseInput {
  readonly cardId: string;
  readonly ownerUserId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly description: string;
  readonly purchaseDate: string;
  readonly totalCents: number;
  readonly installmentCount: number;
  readonly expenseAccountId: string;
  readonly remainderStrategy: RemainderStrategy;
  readonly allowOverLimit: boolean;
}

export interface CreatedInstallmentItemRecord {
  readonly id: string;
  readonly cardStatementId: string;
  readonly installmentNumber: number;
  readonly totalInstallments: number;
  readonly amountCents: number;
  readonly statementMonth: string;
  readonly closingDate: string;
  readonly dueDate: string;
  readonly status: InstallmentItemStatus;
}

export interface CreatedCardPurchaseRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly creditCardId: string;
  readonly expenseAccountId: string;
  readonly ledgerTransactionId: string;
  readonly idempotencyKey: string;
  readonly description: string;
  readonly purchaseDate: string;
  readonly totalCents: number;
  readonly installmentCount: number;
  readonly remainderStrategy: RemainderStrategy;
  readonly visibility: Visibility;
  readonly status: InstallmentPlanStatus;
  readonly createdAt: string;
  readonly items: readonly CreatedInstallmentItemRecord[];
}

export interface CreateCardPurchaseResult {
  readonly purchase: CreatedCardPurchaseRecord;
  readonly replayed: boolean;
}

export interface CardStatementSummary {
  readonly id: string;
  readonly statementMonth: string;
  readonly periodStartDate: string;
  readonly closingDate: string;
  readonly dueDate: string;
  readonly status: StatementStatus;
  readonly totalCents: number;
  readonly paidCents: number;
  readonly remainingCents: number;
  readonly installmentCount: number;
}

export interface ListCardStatementsInput {
  readonly cardId: string;
  readonly userId: string;
  readonly status?: StatementStatus;
  readonly fromMonth?: string;
  readonly toMonth?: string;
}

export interface ListCardStatementsResult {
  readonly creditCardId: string;
  readonly workspaceId: string;
  readonly currency: string;
  readonly statements: readonly CardStatementSummary[];
}

export interface PayCardStatementInput {
  readonly cardId: string;
  readonly statementId: string;
  readonly ownerUserId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly sourceAccountId: string;
  readonly amountCents: number | null;
  readonly effectiveDate: string;
  readonly memo: string | null;
}

export interface StatementPaymentRecord {
  readonly paymentId: string;
  readonly workspaceId: string;
  readonly creditCardId: string;
  readonly cardStatementId: string;
  readonly sourceAccountId: string;
  readonly ledgerTransactionId: string;
  readonly idempotencyKey: string;
  readonly amountCents: number;
  readonly effectiveDate: string;
  readonly statement: {
    readonly id: string;
    readonly statementMonth: string;
    readonly status: StatementStatus;
    readonly totalCents: number;
    readonly paidCents: number;
    readonly remainingCents: number;
  };
  readonly createdAt: string;
}

export interface PayCardStatementResult {
  readonly payment: StatementPaymentRecord;
  readonly replayed: boolean;
}

export interface CardInstallmentPlanItemView {
  readonly id: string;
  readonly installmentNumber: number;
  readonly totalInstallments: number;
  readonly statementMonth: string;
  readonly dueDate: string;
  readonly amountCents: number;
  readonly status: InstallmentItemStatus;
}

export interface CardInstallmentPlanView {
  readonly id: string;
  readonly description: string;
  readonly purchaseDate: string;
  readonly totalCents: number;
  readonly installmentCount: number;
  readonly remainderStrategy: RemainderStrategy;
  readonly expenseAccountId: string | null;
  readonly ledgerTransactionId: string | null;
  readonly status: InstallmentPlanStatus;
  readonly paidInstallmentsCount: number;
  readonly remainingCents: number;
  readonly items: readonly CardInstallmentPlanItemView[];
}

export interface ListCardInstallmentsInput {
  readonly cardId: string;
  readonly userId: string;
  readonly status: InstallmentPlanStatus | 'ALL';
}

export interface ListCardInstallmentsResult {
  readonly creditCardId: string;
  readonly workspaceId: string;
  readonly currency: string;
  readonly installmentPlans: readonly CardInstallmentPlanView[];
}

export interface RecurringCashflowRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly direction: RecurringDirection;
  readonly amountCents: number;
  readonly currency: string;
  readonly dayOfMonth: number;
  readonly isActive: boolean;
  readonly createdAt: string;
}

export interface CreateRecurringCashflowInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly direction: RecurringDirection;
  readonly amountCents: number;
  readonly currency: string;
  readonly dayOfMonth: number;
}

export interface ListRecurringCashflowsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly currency?: string;
}

export interface ListRecurringCashflowsResult {
  readonly workspaceId: string;
  readonly items: readonly RecurringCashflowRecord[];
  readonly totals: {
    readonly monthlyIncomeCents: number;
    readonly monthlyFixedExpensesCents: number;
  };
}

export interface GetCashflowForecastInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly months: number;
  readonly fromMonth: string;
  readonly currency?: string;
  readonly expectedMonthlyIncomeCents?: number;
  readonly expectedMonthlyFixedExpensesCents?: number;
}

export interface WorkspaceCashflowForecastResult {
  readonly workspaceId: string;
  readonly currency: string;
  readonly baselineSource: {
    readonly incomeOverrideApplied: boolean;
    readonly fixedExpensesOverrideApplied: boolean;
    readonly expectedMonthlyIncomeCents: number;
    readonly expectedMonthlyFixedExpensesCents: number;
  };
  readonly forecast: CashflowForecastResult;
}

export interface CardRepository {
  createCard(input: CreateCardInput): Promise<CreditCardRecord>;
  listVisibleCards(input: ListCardsInput): Promise<CreditCardListItem[]>;
  createCardPurchase(input: CreateCardPurchaseInput): Promise<CreateCardPurchaseResult>;
  listCardStatements(input: ListCardStatementsInput): Promise<ListCardStatementsResult>;
  payCardStatement(input: PayCardStatementInput): Promise<PayCardStatementResult>;
  listCardInstallments(input: ListCardInstallmentsInput): Promise<ListCardInstallmentsResult>;
}

export interface ForecastRepository {
  getCashflowForecast(input: GetCashflowForecastInput): Promise<WorkspaceCashflowForecastResult>;
  listRecurringCashflows(
    input: ListRecurringCashflowsInput,
  ): Promise<ListRecurringCashflowsResult>;
  createRecurringCashflow(input: CreateRecurringCashflowInput): Promise<RecurringCashflowRecord>;
  deactivateRecurringCashflow(input: {
    readonly recurringId: string;
    readonly userId: string;
  }): Promise<{ readonly id: string; readonly isActive: false }>;
}

// ============================================================================
// M2 Deterministic Hashing & Limit Helpers
// ============================================================================

export function computeCardPurchaseRequestHash(payload: {
  readonly cardId: string;
  readonly description: string;
  readonly purchaseDate: string;
  readonly totalCents: number;
  readonly installmentCount: number;
  readonly expenseAccountId: string;
  readonly remainderStrategy: RemainderStrategy;
  readonly allowOverLimit: boolean;
}): string {
  const canonical = JSON.stringify({
    card_id: payload.cardId,
    description: payload.description,
    purchase_date: payload.purchaseDate,
    total_cents: payload.totalCents,
    installment_count: payload.installmentCount,
    expense_account_id: payload.expenseAccountId,
    remainder_strategy: payload.remainderStrategy,
    allow_over_limit: payload.allowOverLimit,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function computeStatementPaymentRequestHash(payload: {
  readonly cardId: string;
  readonly statementId: string;
  readonly sourceAccountId: string;
  readonly amountCents: number | null;
  readonly effectiveDate: string;
  readonly memo: string | null;
}): string {
  const canonical = JSON.stringify({
    card_id: payload.cardId,
    statement_id: payload.statementId,
    source_account_id: payload.sourceAccountId,
    amount_cents: payload.amountCents,
    effective_date: payload.effectiveDate,
    memo: payload.memo,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Derives a deterministic internal ledger idempotency key prefixed with whitespace
 * (`internal cp:` / `internal sp:`), which is intentionally disjoint from the HTTP
 * `Idempotency-Key` regex (`/^[!-~]{1,128}$/`) so user `/transactions` calls can
 * never collide with M2 card purchases or statement payments (QG-SEC-029).
 */
export function deriveInternalLedgerIdempotencyKey(
  prefix: 'cp' | 'sp',
  resourceId: string,
  reqIdempotencyKey: string,
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${resourceId}:${reqIdempotencyKey}`, 'utf8')
    .digest('hex');
  return `internal ${prefix}:${digest}`;
}

export function computeCardLimitMetrics(
  creditLimitCents: number,
  signedLiabilityBalanceCents: number,
): {
  readonly outstandingBalanceCents: number;
  readonly usedLimitCents: number;
  readonly availableLimitCents: number;
} {
  const rawOutstanding = -signedLiabilityBalanceCents;
  const outstandingBalanceCents = rawOutstanding === 0 ? 0 : rawOutstanding;
  const usedLimitCents = outstandingBalanceCents > 0 ? outstandingBalanceCents : 0;
  const rawAvailable = creditLimitCents - outstandingBalanceCents;
  const availableLimitCents = rawAvailable === 0 ? 0 : rawAvailable;
  return {
    outstandingBalanceCents,
    usedLimitCents,
    availableLimitCents,
  };
}
