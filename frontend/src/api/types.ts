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

export interface LoginSuccessResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  user: AuthUser;
}

export type MfaChallengeMethod = 'totp' | 'email' | 'backup_code';

export interface MfaRequiredResponse {
  mfa_required: true;
  error: 'MFA_REQUIRED';
  mfa_challenge_token: string;
  expires_in: number;
  available_methods: MfaChallengeMethod[];
}

export type LoginResponse = LoginSuccessResponse | MfaRequiredResponse;

export function isMfaRequiredResponse(
  res: LoginSuccessResponse | OAuthCallbackSuccessResponse | MfaRequiredResponse,
): res is MfaRequiredResponse {
  return 'mfa_required' in res && res.mfa_required === true;
}

export interface WorkspacesMeResponse {
  default_workspace_id: string;
  workspaces: Workspace[];
}

export interface AccountPocket {
  id: string;
  account_id: string;
  name: string;
  allocated_cents: number;
  target_cents: number | null;
  note: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface AccountPocketInput {
  id?: string;
  name: string;
  allocated_cents: number;
  target_cents?: number | null;
  note?: string | null;
  sort_order?: number;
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
  pockets?: AccountPocket[];
}

export interface UpdateAccountRequest {
  name?: string;
  subtype?: AccountSubtype;
  visibility?: Visibility;
  pockets?: AccountPocketInput[];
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
  // Additive Phase 3A metadata & direction enrichment
  custom_description?: string | null;
  category?: string | null;
  counterparty?: string | null;
  custom_date?: string | null;
  notes_count?: number;
  direction?: LedgerDirection;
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
  skin?: CardSkin;
  monthly_ceiling_cents?: number | null;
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
  skin?: CardSkin;
  monthly_ceiling_cents?: number | null;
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
  skin?: CardSkin;
  monthly_ceiling_cents?: number | null;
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
  skin?: CardSkin;
  monthly_ceiling_cents?: number | null;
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
  theme?: UserTheme;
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
  theme?: UserTheme;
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

// ============================================================================
// PHASE 3A: FAMILY WIZARD, INTERACTIVE LEDGER METADATA & UNIFIED NOTES/PLANS
// ============================================================================

export type LedgerDirection = 'inflow' | 'outflow' | 'transfer';
export type NoteScope = 'personal' | 'family';
export type NoteSourceType = 'free' | 'plan' | 'transaction' | 'card';
export type NoteHorizon = '1y' | '5y' | '10y';
export type FamilyBucketPreset = '50_20_22_8' | 'custom' | 'none';

export interface FamilyWorkspaceSettings {
  share_accounts: boolean;
  share_goals: boolean;
  share_notes: boolean;
  share_cards: boolean;
  members_can_edit_plans: boolean;
  updated_at?: string;
}

export interface FamilyWizardCustomBucketInput {
  name: string;
  target_bps: number;
}

export interface FamilyWizardInitialGoalInput {
  name: string;
  target_cents: number;
  target_date?: string | null;
  monthly_contribution_cents?: number;
}

export interface FamilyWizardInitialPlanNoteInput {
  horizon: NoteHorizon;
  title: string;
  content: string;
}

export interface CreateFamilyWizardRequest {
  name: string;
  default_currency?: string;
  settings?: {
    share_accounts: boolean;
    share_goals: boolean;
    share_notes: boolean;
    share_cards: boolean;
    members_can_edit_plans: boolean;
  };
  initial_invites?: CreateWorkspaceInviteRequest[];
  initial_setup?: {
    create_shared_accounts?: boolean;
    bucket_preset?: FamilyBucketPreset;
    custom_buckets?: FamilyWizardCustomBucketInput[];
    initial_goal?: FamilyWizardInitialGoalInput;
    initial_plan_note?: FamilyWizardInitialPlanNoteInput;
  };
}

export interface CreateFamilyWizardResponse {
  workspace: Workspace;
  settings: FamilyWorkspaceSettings;
  invites: CreateWorkspaceInviteResponse[];
  starter_summary: {
    accounts_created: number;
    buckets_created: number;
    goals_created: number;
    plan_notes_created: number;
  };
}

export interface JoinFamilyRequest {
  token: string;
}

export interface JoinFamilyResponse {
  workspace: Workspace;
}

export interface LeaveFamilyResponse {
  workspace_id: string;
  user_id: string;
  status: 'REVOKED';
}

export interface UpdateTransactionMetadataRequest {
  description?: string | null;
  category?: string | null;
  counterparty?: string | null;
  effective_date?: string | null;
}

export interface TransactionMetadataResponse {
  transaction_id: string;
  workspace_id: string;
  custom_description: string | null;
  category: string | null;
  counterparty: string | null;
  custom_date: string | null;
  updated_by_user_id: string;
  updated_at: string;
}

export interface NoteItem {
  id: string;
  workspace_id: string;
  author_user_id: string;
  author_display_name: string;
  scope: NoteScope;
  source_type: NoteSourceType;
  format?: NoteFormat;
  horizon: NoteHorizon | null;
  source_id: string | null;
  account_id: string | null;
  account_name: string | null;
  category: string | null;
  note_date: string;
  title: string;
  content: string;
  created_at: string;
  updated_at: string;
}

export interface FacetValueCount<T extends string | number = string> {
  value: T;
  count: number;
}

export interface AccountFacetCount {
  id: string;
  name: string;
  count: number;
}

export interface NotesFacets {
  scope: FacetValueCount<NoteScope>[];
  account: AccountFacetCount[];
  year: FacetValueCount<number>[];
  month: FacetValueCount<number>[];
  category: FacetValueCount<string>[];
  source_type: FacetValueCount<NoteSourceType>[];
  horizon: FacetValueCount<NoteHorizon>[];
}

export interface ListNotesParams {
  workspace_id?: string;
  scope?: 'personal' | 'family' | 'both';
  account_id?: string;
  year?: number;
  month?: number;
  category?: string;
  source_type?: NoteSourceType;
  horizon?: NoteHorizon;
  source_id?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListNotesResponse {
  items: NoteItem[];
  total: number;
  facets: NotesFacets;
}

export interface CreateNoteRequest {
  workspace_id: string;
  scope: NoteScope;
  source_type: NoteSourceType;
  format?: NoteFormat;
  horizon?: NoteHorizon | null;
  source_id?: string | null;
  account_id?: string | null;
  category?: string | null;
  note_date?: string;
  title: string;
  content: string;
}

export interface UpdateNoteRequest {
  title?: string;
  content?: string;
  format?: NoteFormat;
  category?: string | null;
  note_date?: string;
  horizon?: NoteHorizon;
}

export interface DeleteNoteResponse {
  id: string;
  is_active: false;
}

// ============================================================================
// PHASE 3B: GRAPHICAL CARD SKINS, INVOICES CAROUSEL, CONTAINMENT & EXIT PLANS
// ============================================================================

export type CardSkin =
  | 'black'
  | 'platinum'
  | 'green'
  | 'blue'
  | 'qg_orange'
  | 'graphite'
  | 'burgundy';

export const CARD_SKINS: readonly CardSkin[] = [
  'black',
  'platinum',
  'green',
  'blue',
  'qg_orange',
  'graphite',
  'burgundy',
] as const;

export interface UpdateCardAppearanceRequest {
  skin?: CardSkin;
  last_four?: string | null;
}

export interface UpdateCardAppearanceResponse {
  id: string;
  workspace_id: string;
  skin: CardSkin;
  last_four: string | null;
  monthly_ceiling_cents: number | null;
  updated_at: string;
}

export type MonthlyInvoiceAggregateStatus =
  | 'EMPTY'
  | 'OPEN'
  | 'CLOSED'
  | 'PARTIAL'
  | 'PAID'
  | 'FUTURE'
  | 'OVERDUE';

export interface MonthlyInvoiceCardEntry {
  card_id: string;
  card_name: string;
  skin: CardSkin;
  last_four: string | null;
  statement_id: string;
  closing_date: string;
  due_date: string;
  status: StatementStatus;
  total_cents: number;
  paid_cents: number;
  remaining_cents: number;
}

export interface MonthlyInvoiceInstallmentItem {
  id: string;
  card_id: string;
  card_name: string;
  installment_plan_id: string;
  description: string;
  purchase_date: string;
  installment_number: number;
  total_installments: number;
  amount_cents: number;
  due_date: string;
  status: InstallmentItemStatus;
}

export interface MonthlyInvoiceSummary {
  month: string;
  status: MonthlyInvoiceAggregateStatus;
  total_cents: number;
  paid_cents: number;
  remaining_cents: number;
  earliest_due_date: string | null;
  per_card: MonthlyInvoiceCardEntry[];
  installment_items: MonthlyInvoiceInstallmentItem[];
}

export interface GetCardInvoicesResponse {
  workspace_id: string;
  currency: string;
  card_id: string | null;
  from_month: string;
  months_count: number;
  invoices: MonthlyInvoiceSummary[];
}

export type ContainmentAlertStatus = 'SAFE' | 'WARNING' | 'EXCEEDED';

export interface CardContainmentEvaluationItem {
  card_id: string;
  card_name: string;
  monthly_ceiling_cents: number | null;
  month_total_cents: number;
  utilization_bps: number | null;
  remaining_cents: number | null;
  status: ContainmentAlertStatus;
}

export interface ContainmentPlanDto {
  id: string;
  visibility: Visibility;
  global_monthly_ceiling_cents: number;
  updated_at: string;
}

export interface ContainmentEvaluationDto {
  month: string;
  global_monthly_ceiling_cents: number;
  total_month_cents: number;
  global_utilization_bps: number;
  remaining_global_cents: number;
  global_status: ContainmentAlertStatus;
  cards: CardContainmentEvaluationItem[];
}

export interface ContainmentPlanResponse {
  workspace_id: string;
  currency: string;
  is_configured: boolean;
  plan: ContainmentPlanDto | null;
  evaluation: ContainmentEvaluationDto | null;
}

export interface PutContainmentPlanRequest {
  workspace_id: string;
  visibility?: Visibility;
  currency?: string;
  month?: string;
  global_monthly_ceiling_cents: number;
  card_ceilings?: Array<{
    card_id: string;
    monthly_ceiling_cents: number | null;
  }>;
}

export type ExitPlanStatus = 'DEBT_FREE' | 'ON_TRACK' | 'COMPROMISED';

export interface ExitPlanMonthPoint {
  month: string;
  month_index: number;
  target_cap_cents: number;
  committed_cents: number;
  excess_cents: number;
  is_compromised: boolean;
}

export interface CreditExitPlanSummaryDto {
  compromised_months_count: number;
  first_compromised_month: string | null;
  total_excess_cents: number;
  total_committed_horizon_cents: number;
  beyond_horizon_committed_cents: number;
  projected_zero_month: string | null;
  within_target_horizon: boolean;
  plan_status: ExitPlanStatus;
}

export interface CreditExitPlanDto {
  id: string;
  visibility: Visibility;
  monthly_credit_cap_cents: number;
  target_months: number;
  start_month: string;
  updated_at: string;
}

export interface CreditExitPlanEvaluationDto {
  start_month: string;
  target_months: number;
  monthly_credit_cap_cents: number;
  months: ExitPlanMonthPoint[];
  summary: CreditExitPlanSummaryDto;
}

export interface CreditExitPlanResponse {
  workspace_id: string;
  currency: string;
  is_configured: boolean;
  plan: CreditExitPlanDto | null;
  evaluation: CreditExitPlanEvaluationDto | null;
}

export interface PutCreditExitPlanRequest {
  workspace_id: string;
  visibility?: Visibility;
  currency?: string;
  monthly_credit_cap_cents: number;
  target_months: number;
  start_month: string;
}

// ============================================================================
// PHASE 3C: DARK MODE THEME, NOTE FORMATS (20K) & ACCOUNT SUB-BALLOONS
// ============================================================================

export const USER_THEMES = ['light', 'dark'] as const;
export type UserTheme = (typeof USER_THEMES)[number];

export const NOTE_FORMATS = ['sticky', 'document'] as const;
export type NoteFormat = (typeof NOTE_FORMATS)[number];

export const MAX_NOTE_CONTENT_LENGTH = 20_000 as const;
export const MAX_ACCOUNT_POCKETS = 20 as const;
export const MAX_POCKET_NAME_LENGTH = 80 as const;
export const MAX_POCKET_NOTE_LENGTH = 280 as const;
export const MAX_POCKET_SORT_ORDER = 100 as const;
export const MAX_POCKET_CENTS = 10_000_000_000_000 as const;

export const NOTE_PREVIEW_DELAY_MS = 5_000 as const;
export const NOTE_PREVIEW_INDICATOR_DELAY_MS = 1_000 as const;
export const WHEEL_DELTA_THRESHOLD = 30 as const;
export const CARD_DECK_LOCK_DURATION_MS = 550 as const;

// ============================================================================
// PHASE 4 (STAGE 9): ENTERPRISE IAM — SESSIONS, STEP-UP, OAUTH, 2FA & PASSKEYS
// ============================================================================

export type OAuthProvider = 'google' | 'apple';
export type EmailMfaPurpose = 'login_mfa' | 'step_up' | 'enable_email_mfa';

export interface RefreshSessionResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
}

export interface UserSessionItem {
  id: string;
  device_info: string;
  ip_address: string | null;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  is_current: boolean;
}

export interface ListSessionsResponse {
  sessions: UserSessionItem[];
}

export interface RevokeSessionResponse {
  revoked: true;
  session_id: string;
}

export interface LogoutAllSessionsRequest {
  except_current?: boolean;
}

export interface LogoutAllSessionsResponse {
  revoked_count: number;
  current_session_kept: boolean;
}

export type StepUpRequest =
  | { method: 'password'; password: string }
  | { method: 'totp'; code: string }
  | { method: 'backup_code'; code: string }
  | { method: 'email'; code: string };

export interface StepUpResponse {
  step_up_verified: true;
  step_up_expires_in: number;
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
}

export interface OAuthStartResponse {
  provider: OAuthProvider;
  authorization_url: string;
  state: string;
  expires_in: number;
}

export interface OAuthCallbackRequest {
  code: string;
  state: string;
  display_name?: string;
}

export interface OAuthCallbackSuccessResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  is_new_user: boolean;
  provider: OAuthProvider;
  user: AuthUser;
  default_workspace?: Workspace;
}

export type OAuthCallbackResponse = OAuthCallbackSuccessResponse | MfaRequiredResponse;

export interface OAuthIdentityItem {
  id: string;
  provider: OAuthProvider;
  email: string;
  email_verified: boolean;
  created_at: string;
}

export interface ListOAuthIdentitiesResponse {
  identities: OAuthIdentityItem[];
  has_password: boolean;
  passkey_count: number;
}

export interface LinkOAuthProviderRequest {
  code: string;
  state: string;
}

export interface LinkOAuthProviderResponse {
  linked: true;
  identity: OAuthIdentityItem;
}

export interface UnlinkOAuthProviderResponse {
  unlinked: true;
  provider: OAuthProvider;
}

export interface MfaStatusResponse {
  totp_enabled: boolean;
  email_enabled: boolean;
  email_fallback_enabled: boolean;
  backup_codes_remaining: number;
  totp_verified_at: string | null;
  passkeys_count: number;
  available_methods: MfaChallengeMethod[];
}

export interface TotpSetupResponse {
  secret: string;
  manual_secret: string;
  otpauth_url: string;
  issuer: string;
}

export interface TotpVerifySetupRequest {
  code: string;
}

export interface TotpVerifySetupResponse {
  enabled: true;
  totp_enabled: true;
  backup_codes: string[];
}

export interface DisableTotpResponse {
  enabled: false;
  totp_enabled: false;
}

export interface RegenerateBackupCodesResponse {
  backup_codes: string[];
}

export interface DisableEmailMfaResponse {
  email_enabled: false;
}

export interface SendEmailMfaCodeRequest {
  mfa_challenge_token?: string;
  purpose?: EmailMfaPurpose;
}

export interface SendEmailMfaCodeResponse {
  sent: true;
  expires_in: number;
}

export interface VerifyEmailMfaCodeRequest {
  mfa_challenge_token?: string;
  code: string;
  purpose?: EmailMfaPurpose;
}

export type VerifyEmailMfaCodeResponse =
  | LoginSuccessResponse
  | StepUpResponse
  | { email_enabled: true };

export interface MfaChallengeRequest {
  mfa_challenge_token?: string;
  method: MfaChallengeMethod;
  code: string;
}

export type MfaChallengeResponse = LoginSuccessResponse | StepUpResponse;

export interface PasskeyItem {
  id: string;
  credential_id: string;
  device_name: string;
  transports: string[];
  backed_up: boolean;
  created_at: string;
  last_used_at: string | null;
}

export interface ListPasskeysResponse {
  passkeys: PasskeyItem[];
}

export interface PasskeyCredentialDescriptor {
  id: string;
  type: 'public-key';
  transports?: string[];
}

export interface PasskeyRegistrationOptionsPayload {
  rp: {
    id: string;
    name: string;
  };
  user: {
    id: string;
    name: string;
    displayName: string;
  };
  challenge: string;
  pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>;
  timeout: number;
  attestation: AttestationConveyancePreference;
  excludeCredentials: PasskeyCredentialDescriptor[];
  authenticatorSelection: {
    residentKey?: ResidentKeyRequirement;
    userVerification?: UserVerificationRequirement;
  };
}

export interface PasskeyRegisterOptionsResponse {
  challenge_id: string;
  options: PasskeyRegistrationOptionsPayload;
}

export interface WebAuthnRegistrationCredentialPayload {
  id: string;
  rawId: string;
  type: 'public-key';
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
}

export interface PasskeyRegisterVerifyRequest {
  challenge_id: string;
  device_name?: string;
  credential: WebAuthnRegistrationCredentialPayload;
}

export interface PasskeyRegisterVerifyResponse {
  passkey: PasskeyItem;
}

export interface PasskeyLoginOptionsRequest {
  email?: string;
  mode?: 'login' | 'step_up';
}

export interface PasskeyLoginOptionsPayload {
  challenge: string;
  rpId: string;
  timeout: number;
  userVerification: UserVerificationRequirement;
  allowCredentials: PasskeyCredentialDescriptor[];
}

export interface PasskeyLoginOptionsResponse {
  challenge_id: string;
  options: PasskeyLoginOptionsPayload;
}

export interface WebAuthnAssertionCredentialPayload {
  id: string;
  rawId: string;
  type: 'public-key';
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
}

export interface PasskeyLoginVerifyRequest {
  challenge_id: string;
  mode?: 'login' | 'step_up';
  credential: WebAuthnAssertionCredentialPayload;
}

export type PasskeyLoginVerifyResponse = LoginSuccessResponse | StepUpResponse;

export interface DeletePasskeyResponse {
  removed: true;
  passkey_id: string;
}

export function isStepUpResponse(
  res: LoginSuccessResponse | StepUpResponse | { email_enabled: true },
): res is StepUpResponse {
  return 'step_up_verified' in res && res.step_up_verified === true;
}

export function isLoginSuccessResponse(
  res: LoginSuccessResponse | StepUpResponse | { email_enabled: true },
): res is LoginSuccessResponse {
  return 'user' in res && 'access_token' in res;
}

// ============================================================================
// PHASE 5 (STAGE 10): OPEN FINANCE BRASIL & REGULATED BANK AGGREGATION
// ============================================================================

export type OpenFinanceProvider = 'pluggy' | 'belvo' | 'sandbox';

export type OpenFinanceConnectionStatus =
  | 'PENDING_CONSENT'
  | 'CONNECTED'
  | 'SYNCING'
  | 'REQUIRES_REAUTH'
  | 'EXPIRING_SOON'
  | 'EXPIRED'
  | 'ERROR'
  | 'REVOKED';

export type OpenFinanceConsentHealth =
  | 'HEALTHY'
  | 'EXPIRING_SOON'
  | 'EXPIRED'
  | 'REQUIRES_REAUTH'
  | 'PENDING'
  | 'REVOKED';

export type OpenFinanceRevokeReason =
  | 'USER_REVOKED'
  | 'PROVIDER_REVOKED'
  | 'CONSENT_EXPIRED'
  | 'SECURITY_REVOKED';

export type OpenFinanceExternalAccountType =
  | 'CHECKING'
  | 'SAVINGS'
  | 'CREDIT_CARD'
  | 'RESERVE_BOX'
  | 'INVESTMENT';

export type OpenFinanceLiquidityType = 'DAILY' | 'MATURITY' | 'NONE';

export type OpenFinanceRecommendedBucketCategory =
  | 'EMERGENCY_RESERVE'
  | 'FIXED_INCOME'
  | 'VARIABLE_INCOME'
  | 'GOALS';

export type OpenFinanceEventType =
  | 'ITEM_CREATED'
  | 'ITEM_UPDATED'
  | 'TRANSACTIONS_CREATED'
  | 'BALANCE_UPDATED'
  | 'INVOICE_CLOSED'
  | 'CONSENT_EXPIRING'
  | 'CONSENT_REVOKED'
  | 'MANUAL_SYNC';

export type OpenFinanceSyncEventStatus =
  | 'RECEIVED'
  | 'PROCESSED'
  | 'IGNORED_DUPLICATE'
  | 'FAILED';

export interface OpenFinanceProviderInfo {
  provider: OpenFinanceProvider;
  configured: boolean;
  is_sandbox: boolean;
}

export interface OpenFinanceInstitution {
  code: string;
  name: string;
  short_code: string;
  brand_accent: string;
  supported_products: OpenFinanceExternalAccountType[];
  typical_reserve_product: string | null;
}

export interface ListOpenFinanceInstitutionsResponse {
  providers: OpenFinanceProviderInfo[];
  institutions: OpenFinanceInstitution[];
}

export interface OpenFinanceLinkedAccount {
  id: string;
  connection_id: string;
  workspace_id: string;
  external_account_id: string;
  external_type: OpenFinanceExternalAccountType;
  external_subtype: string;
  product_name: string;
  mask: string | null;
  currency: string;
  external_balance_cents: number;
  credit_limit_cents: number | null;
  statement_due_date: string | null;
  yield_rate_bps: number | null;
  liquidity_type: OpenFinanceLiquidityType;
  is_reserve_box: boolean;
  recommended_bucket_category: OpenFinanceRecommendedBucketCategory | null;
  recommended_plan_horizon: NoteHorizon | null;
  qg_account_id: string | null;
  qg_card_id: string | null;
  mapped_bucket_id: string | null;
  mapped_plan_note_id: string | null;
  mapped_plan_horizon: NoteHorizon | null;
  auto_sync_enabled: boolean;
  last_balance_synced_at: string | null;
}

export interface OpenFinanceConnection {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  visibility: Visibility;
  provider: OpenFinanceProvider;
  institution_code: string;
  institution_name: string;
  external_item_id: string | null;
  external_consent_id: string | null;
  consent_scopes: string[];
  status: OpenFinanceConnectionStatus;
  consent_health: OpenFinanceConsentHealth;
  days_until_expiry: number | null;
  consent_granted_at: string | null;
  consent_expires_at: string | null;
  last_synced_at: string | null;
  last_sync_error: string | null;
  revoked_at: string | null;
  revoke_reason: OpenFinanceRevokeReason | null;
  created_at: string;
  updated_at: string;
  linked_accounts: OpenFinanceLinkedAccount[];
}

export interface OpenFinanceSyncSummary {
  accounts_updated: number;
  reserves_updated: number;
  transactions_ingested: number;
  transactions_deduplicated: number;
}

export interface OpenFinanceSyncEvent {
  id: string;
  connection_id: string;
  workspace_id: string;
  provider: OpenFinanceProvider;
  external_event_id: string;
  event_type: OpenFinanceEventType;
  status: OpenFinanceSyncEventStatus;
  transactions_ingested: number;
  transactions_deduplicated: number;
  accounts_updated: number;
  reserves_updated: number;
  error_code: string | null;
  received_at: string;
  processed_at: string | null;
}

export interface StartOpenFinanceConnectRequest {
  workspace_id: string;
  institution_code: string;
  provider?: OpenFinanceProvider;
  visibility?: Visibility;
  consent_days?: number;
  scopes?: string[];
}

export interface StartOpenFinanceConnectResponse {
  connection: OpenFinanceConnection;
  connect_token: string;
  widget_url: string;
  expires_in: number;
  sandbox_item_id: string | null;
}

export interface CompleteOpenFinanceConnectRequest {
  external_item_id: string;
  consent_days?: number;
}

export interface CompleteOpenFinanceConnectResponse {
  connection: OpenFinanceConnection;
  sync_summary: OpenFinanceSyncSummary;
}

export interface OpenFinanceConnectionsSummary {
  connected_count: number;
  expiring_soon_count: number;
  total_bank_balance_cents: number;
  total_reserves_cents: number;
  mapped_reserves_count: number;
}

export interface ListOpenFinanceConnectionsResponse {
  workspace_id: string;
  summary: OpenFinanceConnectionsSummary;
  connections: OpenFinanceConnection[];
}

export interface SyncOpenFinanceConnectionResponse {
  connection: OpenFinanceConnection;
  sync_summary: OpenFinanceSyncSummary;
}

export interface UpdateOpenFinanceLinkedAccountMappingRequest {
  qg_account_id?: string | null;
  mapped_bucket_id?: string | null;
  mapped_plan_note_id?: string | null;
  mapped_plan_horizon?: NoteHorizon | null;
  auto_sync_enabled?: boolean;
}

export interface UpdateOpenFinanceLinkedAccountMappingResponse {
  linked_account: OpenFinanceLinkedAccount;
}

export interface RenewOpenFinanceConnectionRequest {
  consent_days?: number;
}

export interface RenewOpenFinanceConnectionResponse {
  connection: OpenFinanceConnection;
  connect_token: string;
  widget_url: string;
  expires_in: number;
  sandbox_item_id: string | null;
}

export interface RevokeOpenFinanceConnectionResponse {
  revoked: true;
  connection_id: string;
  revoked_at: string;
}

export interface ListOpenFinanceEventsResponse {
  events: OpenFinanceSyncEvent[];
}

// ============================================================================
// PHASE 6A (STAGE 11A): RECONCILIATION, AUTO-CATEGORIZATION RULES,
// CDI/IPCA REAL PROFITABILITY, SUBSCRIPTIONS RADAR, SAFE-TO-SPEND & BUDGETS
// ============================================================================

export type InternalTransferStatus = 'SUGGESTED' | 'CONFIRMED' | 'DISMISSED';
export type InternalTransferAction = 'CONFIRM' | 'DISMISS';

export type TransactionRuleMatchField = 'DESCRIPTION' | 'COUNTERPARTY' | 'ANY';
export type TransactionRuleMatchOperator = 'CONTAINS' | 'EXACT' | 'STARTS_WITH';
export type TransactionRuleDirectionFilter = 'INFLOW' | 'OUTFLOW';

export type SubscriptionCadence = 'WEEKLY' | 'MONTHLY' | 'ANNUAL';
export type SubscriptionStatus = 'SUGGESTED' | 'CONFIRMED' | 'IGNORED' | 'CANCELLED';

export type SafeToSpendStatus = 'HEALTHY' | 'TIGHT' | 'DEFICIT';

export type ProactiveAlertSeverity = 'HIGH' | 'MEDIUM' | 'INFO';
export type ProactiveAlertType =
  | 'CREDIT_CONTAINMENT_EXCEEDED'
  | 'CREDIT_CONTAINMENT_NEAR'
  | 'OPEN_FINANCE_CONSENT_EXPIRING'
  | 'OPEN_FINANCE_CONSENT_EXPIRED'
  | 'SUBSCRIPTION_PRICE_HIKE'
  | 'BUDGET_OVER_LIMIT'
  | 'UNRECONCILED_TRANSFERS';
export type ProactiveAlertTargetTab = 'cards' | 'open_finance' | 'intelligence';

export interface InternalTransferItem {
  id: string;
  workspace_id: string;
  outflow_transaction_id: string;
  inflow_transaction_id: string;
  outflow_account_id: string;
  outflow_account_name: string;
  inflow_account_id: string;
  inflow_account_name: string;
  outflow_description: string;
  inflow_description: string;
  amount_cents: number;
  currency: string;
  transfer_date: string;
  match_confidence_bps: number;
  status: InternalTransferStatus;
  confirmed_at: string | null;
}

export interface ListInternalTransfersResponse {
  workspace_id: string;
  confirmed_count: number;
  suggested_count: number;
  deduplicated_volume_cents: number;
  transfers: InternalTransferItem[];
}

export interface ConfirmInternalTransferRequest {
  workspace_id: string;
  outflow_transaction_id: string;
  inflow_transaction_id: string;
  action: InternalTransferAction;
}

export interface ConfirmInternalTransferResponse {
  transfer: InternalTransferItem;
}

export interface TransactionRuleItem {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  visibility: Visibility;
  name: string;
  priority: number;
  match_field: TransactionRuleMatchField;
  match_operator: TransactionRuleMatchOperator;
  match_pattern: string;
  direction_filter: TransactionRuleDirectionFilter | null;
  min_amount_cents: number | null;
  max_amount_cents: number | null;
  target_category: string;
  target_counterparty: string | null;
  mark_as_internal_transfer: boolean;
  is_active: boolean;
  times_applied: number;
  created_at: string;
  updated_at: string;
}

export interface ListTransactionRulesResponse {
  workspace_id: string;
  rules: TransactionRuleItem[];
}

export interface CreateTransactionRuleRequest {
  workspace_id: string;
  visibility?: Visibility;
  name: string;
  priority?: number;
  match_field: TransactionRuleMatchField;
  match_operator: TransactionRuleMatchOperator;
  match_pattern: string;
  direction_filter?: TransactionRuleDirectionFilter | null;
  min_amount_cents?: number | null;
  max_amount_cents?: number | null;
  target_category: string;
  target_counterparty?: string | null;
  mark_as_internal_transfer?: boolean;
}

export interface UpdateTransactionRuleRequest {
  name?: string;
  priority?: number;
  match_field?: TransactionRuleMatchField;
  match_operator?: TransactionRuleMatchOperator;
  match_pattern?: string;
  direction_filter?: TransactionRuleDirectionFilter | null;
  min_amount_cents?: number | null;
  max_amount_cents?: number | null;
  target_category?: string;
  target_counterparty?: string | null;
  mark_as_internal_transfer?: boolean;
  is_active?: boolean;
}

export interface TransactionRuleResponse {
  rule: TransactionRuleItem;
}

export interface DeleteTransactionRuleResponse {
  deleted: true;
  rule_id: string;
}

export interface ApplyTransactionRulesRequest {
  workspace_id: string;
  dry_run?: boolean;
  only_uncategorized?: boolean;
}

export interface ApplyTransactionRuleMatchItem {
  transaction_id: string;
  rule_id: string;
  rule_name: string;
  description: string;
  target_category: string;
  target_counterparty: string | null;
}

export interface ApplyTransactionRulesResponse {
  workspace_id: string;
  dry_run: boolean;
  matched_count: number;
  updated_count: number;
  matches: ApplyTransactionRuleMatchItem[];
}

export interface SubscriptionItem {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  visibility: Visibility;
  normalized_merchant: string;
  display_name: string;
  category: string;
  cadence: SubscriptionCadence;
  expected_amount_cents: number;
  previous_amount_cents: number | null;
  price_delta_cents: number;
  annualized_cost_cents: number;
  expected_day_of_month: number;
  currency: string;
  status: SubscriptionStatus;
  last_seen_date: string;
  next_expected_date: string;
  linked_account_id: string | null;
}

export interface ListSubscriptionsResponse {
  workspace_id: string;
  monthly_total_cents: number;
  annual_total_cents: number;
  price_hikes_count: number;
  subscriptions: SubscriptionItem[];
}

export interface UpdateSubscriptionRequest {
  status?: 'CONFIRMED' | 'IGNORED' | 'CANCELLED';
  display_name?: string;
  category?: string;
  expected_amount_cents?: number;
  expected_day_of_month?: number;
}

export interface SubscriptionResponse {
  subscription: SubscriptionItem;
}

export interface CategoryBudgetItem {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  visibility: Visibility;
  category: string;
  currency: string;
  monthly_limit_cents: number;
  rollover_enabled: boolean;
  rollover_cap_cents: number | null;
  effective_from_month: string;
  rollover_carryover_cents: number;
  effective_limit_cents: number;
  spent_cents: number;
  remaining_cents: number;
  utilization_bps: number;
  is_over_budget: boolean;
  is_active: boolean;
}

export interface ListCategoryBudgetsResponse {
  workspace_id: string;
  month: string;
  total_effective_limit_cents: number;
  total_spent_cents: number;
  budgets: CategoryBudgetItem[];
}

export interface UpsertCategoryBudgetRequest {
  workspace_id: string;
  visibility?: Visibility;
  category: string;
  currency?: string;
  monthly_limit_cents: number;
  rollover_enabled: boolean;
  rollover_cap_cents?: number | null;
  effective_from_month?: string;
  is_active?: boolean;
}

export interface CategoryBudgetResponse {
  budget: CategoryBudgetItem;
}

export interface SafeToSpendBreakdown {
  month: string;
  currency: string;
  liquid_cash_cents: number;
  pending_recurring_bills_cents: number;
  pending_subscriptions_cents: number;
  open_card_statements_cents: number;
  planned_bucket_contributions_cents: number;
  safe_to_spend_cents: number;
  status: SafeToSpendStatus;
}

export interface ProfitabilityMonthlyPoint {
  year_month: string;
  portfolio_return_bps: number;
  cdi_bps: number;
  ipca_bps: number;
}

export interface PortfolioProfitabilitySummary {
  currency: string;
  period_months: number;
  opening_portfolio_cents: number;
  net_deposits_cents: number;
  effective_return_cents: number;
  ending_portfolio_cents: number;
  nominal_return_bps: number;
  cdi_benchmark_bps: number;
  ipca_benchmark_bps: number;
  pct_of_cdi_bps: number;
  real_return_bps: number;
  monthly_series: ProfitabilityMonthlyPoint[];
}

export interface ProactiveAlertItem {
  id: string;
  severity: ProactiveAlertSeverity;
  type: ProactiveAlertType;
  target_tab: ProactiveAlertTargetTab;
  metadata: Record<string, string | number | boolean | null>;
}

export interface ReconciliationOverviewKpis {
  deduplicated_transfers_count: number;
  deduplicated_volume_cents: number;
  pending_transfer_suggestions_count: number;
  active_rules_count: number;
  active_subscriptions_monthly_cents: number;
  active_subscriptions_annual_cents: number;
  price_hikes_count: number;
  over_budget_categories_count: number;
}

export interface ReconciliationOverviewResponse {
  workspace_id: string;
  month: string;
  safe_to_spend: SafeToSpendBreakdown;
  profitability: PortfolioProfitabilitySummary;
  alerts: ProactiveAlertItem[];
  kpis: ReconciliationOverviewKpis;
}

// ============================================================================
// PHASE 6B (STAGE 11B): CONTEXTUAL SALARY SORTER, INTERACTIVE CASH-FLOW SANKEY
// & INTERACTIVE CARD STATEMENT PAYMENT WHEEL
// ============================================================================

export type PaydaySuggestionStatus = 'PENDING' | 'APPLIED' | 'DISMISSED';

export interface PaydayRuleItem {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  visibility: Visibility;
  name: string;
  match_pattern: string | null;
  min_amount_cents: number;
  source_account_id: string | null;
  prioritize_drift: boolean;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface UpsertPaydayRuleRequest {
  workspace_id: string;
  visibility?: Visibility;
  name: string;
  match_pattern?: string | null;
  min_amount_cents: number;
  source_account_id?: string | null;
  prioritize_drift: boolean;
  is_active?: boolean;
}

export interface UpsertPaydayRuleResponse {
  rule: PaydayRuleItem;
}

export interface PaydayAllocationLine {
  bucket_id: string;
  bucket_name: string;
  category: BucketCategory;
  target_bps: number;
  effective_bps: number;
  allocated_cents: number;
  linked_account_id: string | null;
  drift_bps: number;
}

export interface PaydaySuggestionItem {
  id: string;
  workspace_id: string;
  transaction_id: string;
  source_account_id: string;
  source_account_name: string;
  amount_cents: number;
  currency: string;
  payday_date: string;
  description: string;
  status: PaydaySuggestionStatus;
  applied_execution_id: string | null;
  applied_at: string | null;
  standard_allocations: PaydayAllocationLine[];
  drift_allocations: PaydayAllocationLine[];
}

export interface ListPaydaySuggestionsResponse {
  workspace_id: string;
  rule: PaydayRuleItem | null;
  suggestions: PaydaySuggestionItem[];
}

export interface PaydayCustomAllocationInput {
  bucket_id: string;
  target_bps: number;
}

export interface ApplyPaydaySuggestionRequest {
  workspace_id: string;
  prioritize_drift?: boolean;
  save_as_default_rule?: boolean;
  custom_allocations?: PaydayCustomAllocationInput[];
}

export interface ApplyPaydaySuggestionResponse {
  suggestion: PaydaySuggestionItem;
  applied_allocations: PaydayAllocationLine[];
  execution_id: string;
  replayed: boolean;
}

export interface DismissPaydaySuggestionResponse {
  suggestion: PaydaySuggestionItem;
}

export type SankeyColumn = 0 | 1 | 2;

export type SankeyGroup =
  | 'INCOME'
  | 'POOL'
  | 'EXPENSE'
  | 'CARD'
  | 'RESERVE'
  | 'NET_SAVINGS'
  | 'DEFICIT';

export interface SankeyNodeItem {
  id: string;
  label: string;
  column: SankeyColumn;
  group: SankeyGroup;
  category: string | null;
  amount_cents: number;
  share_bps: number;
}

export interface SankeyLinkItem {
  source_id: string;
  target_id: string;
  amount_cents: number;
  share_bps: number;
  group: SankeyGroup;
}

export interface CashFlowSankeyResponse {
  workspace_id: string;
  currency: string;
  from_date: string;
  to_date: string;
  total_inflow_cents: number;
  total_outflow_cents: number;
  net_savings_cents: number;
  savings_rate_bps: number;
  excluded_transfers_count: number;
  nodes: SankeyNodeItem[];
  links: SankeyLinkItem[];
}

export type StatementContainmentStatus = 'NO_CAP' | 'WITHIN_CAP' | 'NEAR_CAP' | 'OVER_CAP';

export type StatementPaymentRiskZone =
  | 'FULL_ZERO_INTEREST'
  | 'PARTIAL_LOW_RISK'
  | 'PARTIAL_HIGH_INTEREST'
  | 'MINIMUM_DANGER';

export interface SimulateStatementPaymentRequest {
  proposed_payment_cents: number;
  monthly_revolving_rate_bps?: number;
}

export interface SimulateStatementPaymentResponse {
  card_id: string;
  statement_id: string;
  currency: string;
  statement_total_cents: number;
  already_paid_cents: number;
  remaining_due_cents: number;
  minimum_payment_cents: number;
  proposed_payment_cents: number;
  unpaid_balance_cents: number;
  payment_ratio_bps: number;
  monthly_revolving_rate_bps: number;
  next_cycle_revolving_interest_cents: number;
  interest_avoided_vs_minimum_cents: number;
  full_payoff_additional_savings_cents: number;
  containment_cap_cents: number | null;
  containment_status: StatementContainmentStatus;
  estimated_exit_months_delta: number;
  risk_zone: StatementPaymentRiskZone;
}

// ============================================================================
// PHASE 7A (STAGE 12A): LIVING FINANCIAL NOTES & FAMILY COLLABORATIVE INBOX
// ============================================================================

export type NoteMetricTargetType = 'account' | 'bucket' | 'goal' | 'card' | 'networth';
export type ResolvedNoteMetricStatus = 'RESOLVED' | 'RESTRICTED';
export type ResolvedNoteMetricHealth = 'OK' | 'WARNING' | 'CRITICAL' | 'NEUTRAL';
export type NoteDriftAlertCode =
  | 'BUCKET_NEGATIVE_DRIFT'
  | 'CARD_CEILING_PRESSURE'
  | 'GOAL_BEHIND_PACE';
export type NoteDriftAlertSeverity = 'WARNING' | 'CRITICAL';

export interface NoteMetricCatalogItem {
  token: string;
  target_type: NoteMetricTargetType;
  target_id: string | null;
  label: string;
  subtitle: string | null;
  currency: string;
  primary_cents: number;
  ratio_bps: number | null;
  visibility: Visibility;
}

export interface GetNoteMetricCatalogResponse {
  workspace_id: string;
  currency: string;
  scope: NoteScope;
  networth: NoteMetricCatalogItem;
  accounts: NoteMetricCatalogItem[];
  buckets: NoteMetricCatalogItem[];
  goals: NoteMetricCatalogItem[];
  cards: NoteMetricCatalogItem[];
}

export interface ResolvedNoteMetric {
  token: string;
  target_type: NoteMetricTargetType;
  target_id: string | null;
  status: ResolvedNoteMetricStatus;
  label: string | null;
  currency: string | null;
  primary_cents: number | null;
  secondary_cents: number | null;
  ratio_bps: number | null;
  target_bps: number | null;
  drift_bps: number | null;
  health: ResolvedNoteMetricHealth;
  subtitle: string | null;
}

export interface NoteDriftAlert {
  code: NoteDriftAlertCode;
  severity: NoteDriftAlertSeverity;
  token: string;
  target_type: NoteMetricTargetType;
  target_id: string | null;
  label: string;
  metric_bps: number;
  amount_cents: number | null;
  currency: string | null;
}

export interface ResolveNoteMetricsRequest {
  workspace_id: string;
  scope?: NoteScope;
  content: string;
}

export interface ResolveNoteMetricsResponse {
  workspace_id: string;
  currency: string;
  metrics: ResolvedNoteMetric[];
  stale_alerts: NoteDriftAlert[];
}

export interface NoteBacklinkItem {
  id: string;
  workspace_id: string;
  title: string;
  scope: NoteScope;
  source_type: NoteSourceType;
  horizon: NoteHorizon | null;
  note_date: string;
  author_display_name: string;
  updated_at: string;
}

export interface ListNoteBacklinksResponse {
  workspace_id: string;
  target_type: NoteMetricTargetType;
  target_id: string | null;
  backlinks: NoteBacklinkItem[];
}

export type TransactionReviewStatus = 'NEEDS_REVIEW' | 'REVIEWED' | 'FLAGGED';
export type TransactionReactionTag =
  | 'CONFIRMED'
  | 'QUESTION'
  | 'SPLIT_50_50'
  | 'PERSONAL_EXPENSE'
  | 'HOUSEHOLD_EXPENSE';
export type OwnershipFilter = 'all' | 'mine' | 'partner' | 'shared';

export interface WorkspaceMemberPreview {
  user_id: string;
  display_name: string;
  role: WorkspaceRole;
}

export interface ReviewInboxSummary {
  needs_review_count: number;
  flagged_count: number;
  reviewed_count: number;
  commented_count: number;
}

export interface ReviewInboxItem {
  transaction_id: string;
  workspace_id: string;
  owner_user_id: string;
  owner_display_name: string;
  visibility: Visibility;
  currency: string;
  effective_date: string;
  description: string;
  custom_description: string | null;
  category: string | null;
  counterparty: string | null;
  direction: LedgerDirection;
  amount_cents: number;
  review_status: TransactionReviewStatus;
  assigned_to_user_id: string | null;
  assigned_to_display_name: string | null;
  reviewed_by_user_id: string | null;
  reviewed_by_display_name: string | null;
  reviewed_at: string | null;
  note_hint: string | null;
  comments_count: number;
  latest_reaction_tag: TransactionReactionTag | null;
}

export interface ListReviewInboxResponse {
  workspace_id: string;
  summary: ReviewInboxSummary;
  members: WorkspaceMemberPreview[];
  items: ReviewInboxItem[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
    has_more: boolean;
  };
}

export interface TransactionReview {
  transaction_id: string;
  workspace_id: string;
  review_status: TransactionReviewStatus;
  assigned_to_user_id: string | null;
  assigned_to_display_name: string | null;
  reviewed_by_user_id: string | null;
  reviewed_by_display_name: string | null;
  reviewed_at: string | null;
  note_hint: string | null;
  updated_at: string;
}

export interface UpsertTransactionReviewRequest {
  workspace_id: string;
  review_status: TransactionReviewStatus;
  assigned_to_user_id?: string | null;
  note_hint?: string | null;
}

export interface UpsertTransactionReviewResponse {
  review: TransactionReview;
}

export interface BulkUpdateTransactionReviewsRequest {
  workspace_id: string;
  transaction_ids: string[];
  review_status: TransactionReviewStatus;
}

export interface BulkUpdateTransactionReviewsResponse {
  workspace_id: string;
  review_status: TransactionReviewStatus;
  updated_count: number;
  transaction_ids: string[];
}

export interface TransactionComment {
  id: string;
  transaction_id: string;
  workspace_id: string;
  author_user_id: string;
  author_display_name: string;
  body: string;
  reaction_tag: TransactionReactionTag | null;
  created_at: string;
  updated_at: string;
  can_delete: boolean;
}

export interface ListTransactionCommentsResponse {
  transaction_id: string;
  workspace_id: string;
  review: TransactionReview;
  comments: TransactionComment[];
}

export interface CreateTransactionCommentRequest {
  workspace_id: string;
  body: string;
  reaction_tag?: TransactionReactionTag | null;
  auto_flag_on_question?: boolean;
}

export interface CreateTransactionCommentResponse {
  comment: TransactionComment;
  review: TransactionReview;
}

export interface DeleteTransactionCommentResponse {
  deleted: true;
  comment_id: string;
  transaction_id: string;
}
