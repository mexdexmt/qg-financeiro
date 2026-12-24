export type WorkspaceType = 'PERSONAL' | 'FAMILY';
export type WorkspaceRole = 'OWNER' | 'PARTNER' | 'VIEWER';
export type Visibility = 'PRIVATE' | 'SHARED';

export type AccountType = 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
export type AccountSubtype =
  | 'CHECKING'
  | 'SAVINGS'
  | 'CASH'
  | 'INVESTMENT'
  | 'CREDIT_CARD'
  | 'LOAN'
  | 'SALARY'
  | 'OPERATING_EXPENSE'
  | 'OPENING_BALANCE'
  | 'OTHER';

export type RemainderStrategy = 'FIRST' | 'LAST';
export type StatementStatus = 'OPEN' | 'CLOSED' | 'PARTIAL' | 'PAID' | 'OVERDUE';
export type InstallmentPlanStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
export type InstallmentItemStatus = 'SCHEDULED' | 'BILLED' | 'PAID' | 'CANCELLED';
export type RecurringDirection = 'INCOME' | 'EXPENSE';

export interface ApiErrorDetail {
  path?: string;
  message: string;
}

export interface ApiErrorEnvelope {
  error: string;
  message: string;
  details?: ApiErrorDetail[];
}

export interface HealthResponse {
  status: string;
  service: string;
  timestamp: string;
}

export interface AuthUser {
  id: string;
  email: string;
  display_name: string;
  created_at?: string;
}

export interface Workspace {
  id: string;
  name: string;
  type: WorkspaceType;
  default_currency: string;
  role: WorkspaceRole;
  joined_at?: string;
}

export interface RegisterRequest {
  email: string;
  password: string;
  display_name: string;
}

export interface RegisterResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  user: AuthUser;
  default_workspace: Workspace;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface LoginResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  user: AuthUser;
}

export interface WorkspacesMeResponse {
  default_workspace_id: string;
  workspaces: Workspace[];
}

export interface Account {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  name: string;
  type: AccountType;
  subtype: AccountSubtype;
  currency: string;
  visibility: Visibility;
  is_archived: boolean;
  created_at: string;
}

export interface ListAccountsResponse {
  workspace_id: string;
  accounts: Account[];
  count: number;
}

export interface CreateAccountRequest {
  workspace_id: string;
  name: string;
  type: AccountType;
  subtype: AccountSubtype;
  currency: string;
  visibility: Visibility;
}

export interface AccountBalanceResponse {
  account_id: string;
  workspace_id: string;
  name: string;
  type: AccountType;
  currency: string;
  normal_side: 'DEBIT' | 'CREDIT';
  balance_cents: number;
  signed_balance_cents: number;
  entry_count: number;
  as_of: string | null;
  computed_at: string;
}

export interface LedgerEntry {
  id: string;
  account_id: string;
  amount_cents: number;
  memo: string | null;
}

export interface LedgerTransaction {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  idempotency_key: string;
  currency: string;
  effective_date: string;
  description: string;
  visibility: Visibility;
  reversal_of_transaction_id: string | null;
  created_at: string;
  entries: LedgerEntry[];
}

export interface ListTransactionsResponse {
  workspace_id: string;
  transactions: LedgerTransaction[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
    has_more: boolean;
  };
}

export interface CreateTransactionEntryInput {
  account_id: string;
  amount_cents: number;
  memo?: string | null;
}

export interface CreateTransactionRequest {
  workspace_id: string;
  effective_date: string;
  description: string;
  visibility: Visibility;
  reversal_of_transaction_id: string | null;
  entries: CreateTransactionEntryInput[];
}

export interface CreditCardSummary {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  liability_account_id: string;
  name: string;
  last_four: string | null;
  currency: string;
  credit_limit_cents: number;
  closing_day: number;
  due_day: number;
  visibility: Visibility;
  is_archived: boolean;
  used_limit_cents: number;
  available_limit_cents: number;
  next_statement_month: string | null;
  next_statement_due_date: string | null;
  next_statement_total_cents: number;
  next_statement_remaining_cents: number;
  active_installment_plans_count: number;
  created_at: string;
}

export interface ListCardsResponse {
  workspace_id: string;
  cards: CreditCardSummary[];
  count: number;
}

export interface CreateCardAutoAccountRequest {
  workspace_id: string;
  name: string;
  last_four?: string;
  currency: string;
  credit_limit_cents: number;
  closing_day: number;
  due_day: number;
  visibility: Visibility;
  auto_create_account: true;
}

export interface CreateCardLinkedAccountRequest {
  workspace_id: string;
  name: string;
  last_four?: string;
  currency: string;
  credit_limit_cents: number;
  closing_day: number;
  due_day: number;
  visibility: Visibility;
  liability_account_id: string;
}

export type CreateCardRequest =
  | CreateCardAutoAccountRequest
  | CreateCardLinkedAccountRequest;

export interface CreateCardResponse {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  liability_account_id: string;
  name: string;
  last_four: string | null;
  currency: string;
  credit_limit_cents: number;
  closing_day: number;
  due_day: number;
  visibility: Visibility;
  is_archived: boolean;
  used_limit_cents: number;
  available_limit_cents: number;
  created_at: string;
}

export interface CreateCardPurchaseRequest {
  description: string;
  purchase_date: string;
  total_cents: number;
  installment_count: number;
  expense_account_id: string;
  remainder_strategy: RemainderStrategy;
  allow_over_limit: boolean;
}

export interface ScheduledInstallmentResponseItem {
  id: string;
  card_statement_id?: string;
  installment_number: number;
  total_installments: number;
  amount_cents: number;
  statement_month: string;
  closing_date?: string;
  due_date: string;
  status: InstallmentItemStatus;
}

export interface CardPurchaseResponse {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  credit_card_id: string;
  expense_account_id: string;
  ledger_transaction_id: string;
  idempotency_key: string;
  description: string;
  purchase_date: string;
  total_cents: number;
  installment_count: number;
  remainder_strategy: RemainderStrategy;
  visibility: Visibility;
  status: InstallmentPlanStatus;
  created_at: string;
  items: ScheduledInstallmentResponseItem[];
}

export interface CardStatement {
  id: string;
  statement_month: string;
  period_start_date: string;
  closing_date: string;
  due_date: string;
  status: StatementStatus;
  total_cents: number;
  paid_cents: number;
  remaining_cents: number;
  installment_count: number;
}

export interface ListCardStatementsResponse {
  credit_card_id: string;
  workspace_id: string;
  currency: string;
  statements: CardStatement[];
  count: number;
}

export interface PayStatementRequest {
  source_account_id: string;
  amount_cents?: number;
  effective_date?: string;
  memo?: string;
}

export interface PayStatementResponse {
  payment_id: string;
  workspace_id: string;
  credit_card_id: string;
  card_statement_id: string;
  source_account_id: string;
  ledger_transaction_id: string;
  idempotency_key: string;
  amount_cents: number;
  effective_date: string;
  statement: {
    id: string;
    statement_month: string;
    status: StatementStatus;
    total_cents: number;
    paid_cents: number;
    remaining_cents: number;
  };
  created_at: string;
}

export interface InstallmentPlanDetail {
  id: string;
  description: string;
  purchase_date: string;
  total_cents: number;
  installment_count: number;
  remainder_strategy: RemainderStrategy;
  expense_account_id: string | null;
  ledger_transaction_id: string | null;
  status: InstallmentPlanStatus;
  paid_installments_count: number;
  remaining_cents: number;
  items: ScheduledInstallmentResponseItem[];
}

export interface ListCardInstallmentsResponse {
  credit_card_id: string;
  workspace_id: string;
  currency: string;
  installment_plans: InstallmentPlanDetail[];
  count: number;
}

export interface ForecastCardBreakdown {
  card_id: string;
  card_name: string;
  statement_id: string;
  due_date: string;
  amount_cents: number;
  installment_count: number;
}

export interface ForecastMonth {
  month: string;
  expected_income_cents: number;
  fixed_expenses_cents: number;
  card_statements_due_cents: number;
  net_cashflow_cents: number;
  projected_ending_balance_cents: number;
  is_deficit: boolean;
  card_breakdown: ForecastCardBreakdown[];
}

export interface CashflowForecastResponse {
  workspace_id: string;
  currency: string;
  from_month: string;
  months_count: number;
  starting_liquid_balance_cents: number;
  baseline_source: {
    income_override_applied: boolean;
    fixed_expenses_override_applied: boolean;
    expected_monthly_income_cents: number;
    expected_monthly_fixed_expenses_cents: number;
  };
  months: ForecastMonth[];
  summary: {
    total_committed_card_cents: number;
    min_projected_balance_cents: number;
    deficit_months_count: number;
    first_deficit_month: string | null;
  };
}

export interface RecurringCashflowItem {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  visibility: Visibility;
  name: string;
  direction: RecurringDirection;
  amount_cents: number;
  currency: string;
  day_of_month: number;
  is_active: boolean;
  created_at: string;
}

export interface ListRecurringCashflowsResponse {
  workspace_id: string;
  items: RecurringCashflowItem[];
  totals: {
    monthly_income_cents: number;
    monthly_fixed_expenses_cents: number;
  };
  count: number;
}

export interface CreateRecurringCashflowRequest {
  workspace_id: string;
  name: string;
  direction: RecurringDirection;
  amount_cents: number;
  currency: string;
  day_of_month: number;
  visibility: Visibility;
}

export interface DeleteRecurringCashflowResponse {
  id: string;
  is_active: false;
}

// ============================================================================
// M3: ALLOCATION BUCKETS (10_000 BPS) & SAVINGS GOALS
// ============================================================================

export type BucketCategory =
  | 'EMERGENCY_RESERVE'
  | 'FIXED_INCOME'
  | 'VARIABLE_INCOME'
  | 'ESSENTIALS'
  | 'GOALS'
  | 'CUSTOM';

export type GoalProjectionStatus = 'COMPLETED' | 'ON_TRACK' | 'BEHIND' | 'NO_CONTRIBUTION';
export type GoalStatus = 'ACTIVE' | 'ACHIEVED' | 'PAUSED' | 'ARCHIVED';

export interface AllocationBucketItem {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  name: string;
  category: BucketCategory;
  target_bps: number;
  linked_account_id: string | null;
  linked_account_name: string | null;
  actual_cents: number;
  actual_bps: number;
  drift_bps: number;
  target_cents: number;
  rebalance_delta_cents: number;
  visibility: Visibility;
  sort_order: number;
}

export interface BucketsSummary {
  total_allocated_assets_cents: number;
  target_bps_total: number;
  is_configured: boolean;
  max_abs_drift_bps: number;
}

export interface ListBucketsResponse {
  workspace_id: string;
  currency: string;
  visibility: Visibility | null;
  buckets: AllocationBucketItem[];
  summary: BucketsSummary;
}

export interface ReplaceBucketItemInput {
  id?: string;
  name: string;
  category?: BucketCategory;
  target_bps: number;
  linked_account_id?: string | null;
  sort_order?: number;
}

export interface ReplaceBucketsRequest {
  workspace_id: string;
  visibility?: Visibility;
  currency?: string;
  buckets: ReplaceBucketItemInput[];
}

export interface PreviewSplitRequest {
  workspace_id: string;
  total_cents: number;
  currency?: string;
  visibility?: Visibility;
}

export interface PreviewSplitAllocationItem {
  bucket_id: string;
  name: string;
  target_bps: number;
  allocated_cents: number;
  linked_account_id: string | null;
  linked_account_name: string | null;
}

export interface PreviewSplitResponse {
  workspace_id: string;
  currency: string;
  visibility: Visibility;
  total_cents: number;
  allocations: PreviewSplitAllocationItem[];
}

export interface ApplySplitRequest {
  workspace_id: string;
  source_account_id: string;
  total_cents: number;
  effective_date: string;
  description?: string;
  currency?: string;
  visibility?: Visibility;
}

export interface ApplySplitAllocationItem {
  bucket_id: string;
  name: string;
  target_bps: number;
  allocated_cents: number;
  transferred_cents: number;
  retained_in_source: boolean;
  target_account_id: string | null;
}

export interface ApplySplitResponse {
  execution_id: string;
  workspace_id: string;
  source_account_id: string;
  ledger_transaction_id: string;
  idempotency_key: string;
  currency: string;
  visibility: Visibility;
  effective_date: string;
  description: string;
  total_cents: number;
  net_transferred_cents: number;
  retained_in_source_cents: number;
  allocations: ApplySplitAllocationItem[];
  created_at: string;
}

export interface SavingsGoalItem {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  name: string;
  currency: string;
  target_cents: number;
  current_cents: number;
  manual_current_cents: number;
  remaining_cents: number;
  progress_bps: number;
  target_date: string | null;
  monthly_contribution_cents: number;
  required_monthly_cents: number | null;
  months_to_completion: number | null;
  estimated_completion_month: string | null;
  projection_status: GoalProjectionStatus;
  allocation_bucket_id: string | null;
  linked_account_id: string | null;
  linked_account_name: string | null;
  visibility: Visibility;
  status: GoalStatus;
  is_active: boolean;
  created_at: string;
}

export interface GoalsSummary {
  total_target_cents: number;
  total_current_cents: number;
  total_remaining_cents: number;
  completed_count: number;
  active_count: number;
}

export interface ListGoalsResponse {
  workspace_id: string;
  current_month: string;
  goals: SavingsGoalItem[];
  summary: GoalsSummary;
  count: number;
}

export interface CreateGoalRequest {
  workspace_id: string;
  name: string;
  currency: string;
  target_cents: number;
  target_date: string | null;
  monthly_contribution_cents: number;
  manual_current_cents: number;
  allocation_bucket_id: string | null;
  linked_account_id: string | null;
  visibility: Visibility;
}

export interface UpdateGoalRequest {
  name?: string;
  target_cents?: number;
  target_date?: string | null;
  monthly_contribution_cents?: number;
  manual_current_cents?: number;
  allocation_bucket_id?: string | null;
  linked_account_id?: string | null;
  status?: 'ACTIVE' | 'PAUSED';
}

export interface DeleteGoalResponse {
  id: string;
  is_active: false;
}

// ============================================================================
// WAVE 2: PROFILE, USER PREFERENCES, PASSWORD/LOGOUT & YIELD SIMULATOR
// ============================================================================

export type AppLocale = 'pt-BR' | 'en-US';

export type HomeModuleId =
  | 'wealth_hero'
  | 'accounts_assets'
  | 'cards_summary'
  | 'long_term_planning'
  | 'yield_simulator'
  | 'recent_activity';

export interface HomeModuleConfig {
  module_id: HomeModuleId;
  visible: boolean;
  order: number;
}

export interface UserPreferences {
  locale: AppLocale;
  hide_values: boolean;
  home_modules: HomeModuleConfig[];
}

export interface UserPreferencesResponse extends UserPreferences {
  updated_at: string | null;
}

export interface GetMeResponse {
  user: AuthUser;
  workspaces: Workspace[];
  preferences: UserPreferences;
}

export interface UpdateMeRequest {
  display_name: string;
}

export interface UpdateMeResponse {
  user: AuthUser;
}

export interface UpdatePreferencesRequest {
  locale?: AppLocale;
  hide_values?: boolean;
  home_modules?: HomeModuleConfig[];
}

export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
}

export interface ChangePasswordResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
}

export interface LogoutResponse {
  logged_out: true;
}

export interface SimulateYieldRequest {
  initial_balance_cents: number;
  monthly_contribution_cents: number;
  years: number;
  annual_rate_bps: number;
}

export interface YearlyYieldPoint {
  year: number;
  contributed_cents: number;
  yield_cents: number;
  ending_balance_cents: number;
}

export interface SimulateYieldResponse {
  initial_balance_cents: number;
  total_contributed_cents: number;
  total_yield_cents: number;
  final_balance_cents: number;
  yearly_series: YearlyYieldPoint[];
}

// ============================================================================
// PHASE 2: SHARED FAMILY WORKSPACES, INVITES & HARDENED STATEMENT IMPORTS
// ============================================================================

export type InviteRole = 'PARTNER' | 'VIEWER';
export type InviteStatus = 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
export type StatementImportFormat = 'CSV' | 'OFX';

export interface CreateFamilyWorkspaceRequest {
  name: string;
  default_currency?: string;
}

export interface CreateFamilyWorkspaceResponse {
  workspace: Workspace;
}

export interface CreateWorkspaceInviteRequest {
  email: string;
  role: InviteRole;
  expires_in_hours?: number;
}

export interface WorkspaceInviteItem {
  id: string;
  workspace_id?: string;
  invitee_email: string;
  role: InviteRole;
  status: InviteStatus;
  invited_by_user_id?: string;
  expires_at: string;
  created_at: string;
  accepted_at?: string | null;
  revoked_at?: string | null;
}

export interface CreateWorkspaceInviteResponse {
  invite: WorkspaceInviteItem;
  invite_token: string;
}

export interface ListWorkspaceInvitesResponse {
  workspace_id: string;
  invites: WorkspaceInviteItem[];
  count: number;
}

export interface RevokeWorkspaceInviteResponse {
  id: string;
  status: 'REVOKED';
}

export interface AcceptWorkspaceInviteRequest {
  token: string;
}

export interface AcceptWorkspaceInviteResponse {
  workspace: Workspace;
}

export interface WorkspaceMemberItem {
  user_id: string;
  display_name: string;
  email: string;
  role: WorkspaceRole;
  joined_at: string;
}

export interface ListWorkspaceMembersResponse {
  workspace_id: string;
  members: WorkspaceMemberItem[];
  count: number;
}

export interface UpdateWorkspaceMemberRoleRequest {
  role: WorkspaceRole;
}

export interface UpdateWorkspaceMemberRoleResponse {
  member: WorkspaceMemberItem;
}

export interface RevokeWorkspaceMemberResponse {
  user_id: string;
  status: 'REVOKED';
}

export interface PreviewStatementImportRequest {
  workspace_id: string;
  target_account_id: string;
  format: StatementImportFormat;
  content: string;
}

export interface PreviewStatementRow {
  external_fingerprint: string;
  effective_date: string;
  amount_cents: number;
  description: string;
  is_duplicate: boolean;
  fitid: string | null;
}

export interface PreviewStatementImportResponse {
  format: StatementImportFormat;
  target_account_id: string;
  total_rows: number;
  duplicate_rows: number;
  ready_rows: number;
  total_inflow_cents: number;
  total_outflow_cents: number;
  rows: PreviewStatementRow[];
}

export interface CommitStatementRowInput {
  external_fingerprint: string;
  effective_date: string;
  amount_cents: number;
  description: string;
}

export interface CommitStatementImportRequest {
  workspace_id: string;
  target_account_id: string;
  default_income_account_id: string;
  default_expense_account_id: string;
  visibility: Visibility;
  format: StatementImportFormat;
  filename: string;
  rows: CommitStatementRowInput[];
}

export interface StatementImportBatchSummary {
  batch_id: string;
  workspace_id?: string;
  target_account_id: string;
  format: StatementImportFormat;
  filename: string;
  visibility: Visibility;
  imported_count: number;
  skipped_duplicates_count: number;
  total_inflow_cents: number;
  total_outflow_cents: number;
  created_at: string;
}

export interface CommitStatementImportResponse extends StatementImportBatchSummary {
  workspace_id: string;
}

export interface ListImportBatchesResponse {
  workspace_id: string;
  batches: StatementImportBatchSummary[];
  count: number;
}
