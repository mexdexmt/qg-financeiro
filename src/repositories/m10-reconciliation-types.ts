import type { CashFlowSankeyResult } from '../domain/cashflow-sankey';
import type { PaydaySuggestionStatus } from '../domain/payday-sorter';
import type {
  EvaluatedCategoryBudget,
  PortfolioProfitabilityResult,
  ProactiveAlertItem,
  SafeToSpendResult,
  SubscriptionCadence,
  SubscriptionStatus,
} from '../domain/profitability-and-subscriptions';
import type {
  InternalTransferStatus,
  RuleDirectionFilter,
  RuleMatchField,
  RuleMatchOperator,
} from '../domain/reconciliation-and-rules';
import type { Visibility } from './types';

// ============================================================================
// 1. Transfer Reconciliation Records & Results
// ============================================================================

export interface InternalTransferItemRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly outflowTransactionId: string;
  readonly inflowTransactionId: string;
  readonly outflowAccountId: string;
  readonly outflowAccountName: string;
  readonly inflowAccountId: string;
  readonly inflowAccountName: string;
  readonly outflowDescription: string;
  readonly inflowDescription: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly transferDate: string; // 'YYYY-MM-DD'
  readonly matchConfidenceBps: number;
  readonly status: InternalTransferStatus;
  readonly confirmedAt: string | null;
}

export interface ListTransfersInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly includeDismissed: boolean;
}

export interface ListTransfersResult {
  readonly workspaceId: string;
  readonly confirmedCount: number;
  readonly suggestedCount: number;
  readonly deduplicatedVolumeCents: number;
  readonly transfers: readonly InternalTransferItemRecord[];
}

export interface ConfirmTransferInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly outflowTransactionId: string;
  readonly inflowTransactionId: string;
  readonly action: 'CONFIRM' | 'DISMISS';
  readonly ipHash: string | null;
}

// ============================================================================
// 2. Transaction Auto-Categorization Rules Records & Results
// ============================================================================

export interface TransactionRuleRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly priority: number;
  readonly matchField: RuleMatchField;
  readonly matchOperator: RuleMatchOperator;
  readonly matchPattern: string;
  readonly directionFilter: RuleDirectionFilter | null;
  readonly minAmountCents: number | null;
  readonly maxAmountCents: number | null;
  readonly targetCategory: string;
  readonly targetCounterparty: string | null;
  readonly markAsInternalTransfer: boolean;
  readonly isActive: boolean;
  readonly timesApplied: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ListRulesInput {
  readonly workspaceId: string;
  readonly userId: string;
}

export interface CreateTransactionRuleInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly priority: number;
  readonly matchField: RuleMatchField;
  readonly matchOperator: RuleMatchOperator;
  readonly matchPattern: string;
  readonly directionFilter: RuleDirectionFilter | null;
  readonly minAmountCents: number | null;
  readonly maxAmountCents: number | null;
  readonly targetCategory: string;
  readonly targetCounterparty: string | null;
  readonly markAsInternalTransfer: boolean;
  readonly ipHash: string | null;
}

export interface UpdateTransactionRuleInput {
  readonly ruleId: string;
  readonly userId: string;
  readonly name?: string;
  readonly priority?: number;
  readonly matchField?: RuleMatchField;
  readonly matchOperator?: RuleMatchOperator;
  readonly matchPattern?: string;
  readonly directionFilter?: RuleDirectionFilter | null;
  readonly minAmountCents?: number | null;
  readonly maxAmountCents?: number | null;
  readonly targetCategory?: string;
  readonly targetCounterparty?: string | null;
  readonly markAsInternalTransfer?: boolean;
  readonly isActive?: boolean;
  readonly ipHash: string | null;
}

export interface DeleteTransactionRuleInput {
  readonly ruleId: string;
  readonly userId: string;
  readonly ipHash: string | null;
}

export interface ApplyTransactionRulesInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly dryRun: boolean;
  readonly onlyUncategorized: boolean;
  readonly ipHash: string | null;
}

export interface AppliedRuleMatchItem {
  readonly transactionId: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly description: string;
  readonly targetCategory: string;
  readonly targetCounterparty: string | null;
}

export interface ApplyTransactionRulesResult {
  readonly workspaceId: string;
  readonly dryRun: boolean;
  readonly matchedCount: number;
  readonly updatedCount: number;
  readonly matches: readonly AppliedRuleMatchItem[];
}

// ============================================================================
// 3. Subscriptions Radar Records & Results
// ============================================================================

export interface DetectedSubscriptionRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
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
}

export interface ListSubscriptionsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly includeIgnored: boolean;
  readonly referenceDate?: string;
}

export interface ListSubscriptionsResult {
  readonly workspaceId: string;
  readonly monthlyTotalCents: number;
  readonly annualTotalCents: number;
  readonly priceHikesCount: number;
  readonly subscriptions: readonly DetectedSubscriptionRecord[];
}

export interface UpdateSubscriptionInput {
  readonly subscriptionId: string;
  readonly userId: string;
  readonly status?: 'CONFIRMED' | 'IGNORED' | 'CANCELLED';
  readonly displayName?: string;
  readonly category?: string;
  readonly expectedAmountCents?: number;
  readonly expectedDayOfMonth?: number;
  readonly ipHash: string | null;
}

// ============================================================================
// 4. Category Rollover Budgets Records & Results
// ============================================================================

export interface ListCategoryBudgetsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly month: string; // 'YYYY-MM'
}

export interface ListCategoryBudgetsResult {
  readonly workspaceId: string;
  readonly month: string;
  readonly totalEffectiveLimitCents: number;
  readonly totalSpentCents: number;
  readonly budgets: readonly EvaluatedCategoryBudget[];
}

export interface UpsertCategoryBudgetInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly category: string;
  readonly currency?: string;
  readonly monthlyLimitCents: number;
  readonly rolloverEnabled: boolean;
  readonly rolloverCapCents: number | null;
  readonly effectiveFromMonth?: string;
  readonly isActive?: boolean;
  readonly evaluationMonth?: string;
  readonly ipHash: string | null;
}

// ============================================================================
// 5. Phase 11A Executive Overview Aggregation
// ============================================================================

export interface GetReconciliationOverviewInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly month: string; // 'YYYY-MM'
  readonly months: number; // 3..24
  readonly now?: Date;
}

export interface ReconciliationOverviewKpis {
  readonly deduplicatedTransfersCount: number;
  readonly deduplicatedVolumeCents: number;
  readonly pendingTransferSuggestionsCount: number;
  readonly activeRulesCount: number;
  readonly activeSubscriptionsMonthlyCents: number;
  readonly activeSubscriptionsAnnualCents: number;
  readonly priceHikesCount: number;
  readonly overBudgetCategoriesCount: number;
}

export interface ReconciliationOverviewResult {
  readonly workspaceId: string;
  readonly month: string;
  readonly safeToSpend: SafeToSpendResult;
  readonly profitability: PortfolioProfitabilityResult;
  readonly alerts: readonly ProactiveAlertItem[];
  readonly kpis: ReconciliationOverviewKpis;
}

// ============================================================================
// 6. Phase 11B Contextual Salary Sorter & Interactive Cash-Flow Sankey Records
// ============================================================================

export interface PaydayRuleRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly matchPattern: string | null;
  readonly minAmountCents: number;
  readonly sourceAccountId: string | null;
  readonly prioritizeDrift: boolean;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PaydayAllocationLineRecord {
  readonly bucketId: string;
  readonly bucketName: string;
  readonly category: string;
  readonly targetBps: number;
  readonly effectiveBps: number;
  readonly allocatedCents: number;
  readonly linkedAccountId: string | null;
  readonly driftBps: number;
}

export interface PaydaySuggestionRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly transactionId: string;
  readonly sourceAccountId: string;
  readonly sourceAccountName: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly paydayDate: string; // 'YYYY-MM-DD'
  readonly description: string;
  readonly status: PaydaySuggestionStatus;
  readonly appliedExecutionId: string | null;
  readonly appliedAt: string | null;
  readonly standardAllocations: readonly PaydayAllocationLineRecord[];
  readonly driftAllocations: readonly PaydayAllocationLineRecord[];
}

export interface ListPaydaySuggestionsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly includeHistory: boolean;
}

export interface ListPaydaySuggestionsResult {
  readonly workspaceId: string;
  readonly rule: PaydayRuleRecord | null;
  readonly suggestions: readonly PaydaySuggestionRecord[];
}

export interface UpsertPaydayRuleInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly matchPattern: string | null;
  readonly minAmountCents: number;
  readonly sourceAccountId: string | null;
  readonly prioritizeDrift: boolean;
  readonly isActive: boolean;
  readonly ipHash: string | null;
}

export interface CustomPaydayAllocationInput {
  readonly bucketId: string;
  readonly targetBps: number;
}

export interface ApplyPaydaySuggestionInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly transactionId: string;
  readonly idempotencyKey: string;
  readonly prioritizeDrift: boolean;
  readonly saveAsDefaultRule: boolean;
  readonly customAllocations?: readonly CustomPaydayAllocationInput[];
  readonly ipHash: string | null;
}

export interface ApplyPaydaySuggestionResult {
  readonly suggestion: PaydaySuggestionRecord;
  readonly appliedAllocations: readonly PaydayAllocationLineRecord[];
  readonly executionId: string;
  readonly replayed: boolean;
}

export interface DismissPaydaySuggestionInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly transactionId: string;
  readonly ipHash: string | null;
}

export interface GetCashFlowSankeyInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly fromDate: string; // 'YYYY-MM-DD'
  readonly toDate: string; // 'YYYY-MM-DD'
}

export interface CashFlowSankeyWorkspaceResult extends CashFlowSankeyResult {
  readonly workspace_id: string;
}

// ============================================================================
// 7. Reconciliation Repository Interface (PG16 + In-Memory Parity)
// ============================================================================

export interface ReconciliationRepository {
  getOverview(input: GetReconciliationOverviewInput): Promise<ReconciliationOverviewResult>;
  listTransfers(input: ListTransfersInput): Promise<ListTransfersResult>;
  confirmTransfer(input: ConfirmTransferInput): Promise<InternalTransferItemRecord>;
  listRules(input: ListRulesInput): Promise<TransactionRuleRecord[]>;
  createRule(input: CreateTransactionRuleInput): Promise<TransactionRuleRecord>;
  updateRule(input: UpdateTransactionRuleInput): Promise<TransactionRuleRecord>;
  deleteRule(input: DeleteTransactionRuleInput): Promise<{ readonly deleted: true; readonly ruleId: string }>;
  applyRules(input: ApplyTransactionRulesInput): Promise<ApplyTransactionRulesResult>;
  listSubscriptions(input: ListSubscriptionsInput): Promise<ListSubscriptionsResult>;
  updateSubscription(input: UpdateSubscriptionInput): Promise<DetectedSubscriptionRecord>;
  listBudgets(input: ListCategoryBudgetsInput): Promise<ListCategoryBudgetsResult>;
  upsertBudget(input: UpsertCategoryBudgetInput): Promise<EvaluatedCategoryBudget>;
  // Phase 11B (Stage 11B) — Salary Sorter & Cash-Flow Sankey
  listPaydaySuggestions(input: ListPaydaySuggestionsInput): Promise<ListPaydaySuggestionsResult>;
  upsertPaydayRule(input: UpsertPaydayRuleInput): Promise<PaydayRuleRecord>;
  applyPaydaySuggestion(input: ApplyPaydaySuggestionInput): Promise<ApplyPaydaySuggestionResult>;
  dismissPaydaySuggestion(input: DismissPaydaySuggestionInput): Promise<PaydaySuggestionRecord>;
  getCashFlowSankey(input: GetCashFlowSankeyInput): Promise<CashFlowSankeyWorkspaceResult>;
}
