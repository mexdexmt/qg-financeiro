import type {
  AcceptWorkspaceInviteRequest,
  AcceptWorkspaceInviteResponse,
  Account,
  AccountBalanceResponse,
  AccountType,
  ApiErrorDetail,
  ApiErrorEnvelope,
  ApplyPaydaySuggestionRequest,
  ApplyPaydaySuggestionResponse,
  ApplySplitRequest,
  ApplySplitResponse,
  ApplyTransactionRulesRequest,
  ApplyTransactionRulesResponse,
  BulkUpdateTransactionReviewsRequest,
  BulkUpdateTransactionReviewsResponse,
  CardPurchaseResponse,
  CashflowForecastResponse,
  CashFlowSankeyResponse,
  CategoryBudgetResponse,
  ChangePasswordRequest,
  ChangePasswordResponse,
  CommitStatementImportRequest,
  CommitStatementImportResponse,
  CompleteOpenFinanceConnectRequest,
  CompleteOpenFinanceConnectResponse,
  ConfirmInternalTransferRequest,
  ConfirmInternalTransferResponse,
  ContainmentPlanResponse,
  CreateAccountRequest,
  CreateCardPurchaseRequest,
  CreateCardRequest,
  CreateCardResponse,
  CreateFamilyWizardRequest,
  CreateFamilyWizardResponse,
  CreateFamilyWorkspaceRequest,
  CreateFamilyWorkspaceResponse,
  CreateGoalRequest,
  CreateNoteRequest,
  CreateRecurringCashflowRequest,
  CreateTransactionCommentRequest,
  CreateTransactionCommentResponse,
  CreateTransactionRequest,
  CreateTransactionRuleRequest,
  CreateWorkspaceInviteRequest,
  CreateWorkspaceInviteResponse,
  CreditExitPlanResponse,
  DeleteGoalResponse,
  DeleteNoteResponse,
  DeletePasskeyResponse,
  DeleteRecurringCashflowResponse,
  DeleteTransactionCommentResponse,
  DeleteTransactionRuleResponse,
  DisableEmailMfaResponse,
  DisableTotpResponse,
  DismissPaydaySuggestionResponse,
  GetCardInvoicesResponse,
  GetMeResponse,
  GetNoteMetricCatalogResponse,
  HealthResponse,
  InstallmentPlanStatus,
  JoinFamilyRequest,
  JoinFamilyResponse,
  LeaveFamilyResponse,
  LedgerDirection,
  LedgerTransaction,
  LinkOAuthProviderRequest,
  LinkOAuthProviderResponse,
  ListAccountsResponse,
  ListBucketsResponse,
  ListCardInstallmentsResponse,
  ListCardsResponse,
  ListCardStatementsResponse,
  ListCategoryBudgetsResponse,
  ListGoalsResponse,
  ListImportBatchesResponse,
  ListInternalTransfersResponse,
  ListNoteBacklinksResponse,
  ListNotesParams,
  ListNotesResponse,
  ListOAuthIdentitiesResponse,
  ListOpenFinanceConnectionsResponse,
  ListOpenFinanceEventsResponse,
  ListOpenFinanceInstitutionsResponse,
  ListPasskeysResponse,
  ListPaydaySuggestionsResponse,
  ListRecurringCashflowsResponse,
  ListReviewInboxResponse,
  ListTransactionCommentsResponse,
  ListSessionsResponse,
  ListSubscriptionsResponse,
  ListTransactionRulesResponse,
  ListTransactionsResponse,
  ListWorkspaceInvitesResponse,
  ListWorkspaceMembersResponse,
  LoginRequest,
  LoginResponse,
  LogoutAllSessionsRequest,
  LogoutAllSessionsResponse,
  LogoutResponse,
  MfaChallengeRequest,
  MfaChallengeResponse,
  MfaStatusResponse,
  NoteItem,
  OAuthCallbackRequest,
  OAuthCallbackResponse,
  OAuthProvider,
  OAuthStartResponse,
  PasskeyLoginOptionsRequest,
  PasskeyLoginOptionsResponse,
  PasskeyLoginVerifyRequest,
  PasskeyLoginVerifyResponse,
  PasskeyRegisterOptionsResponse,
  PasskeyRegisterVerifyRequest,
  PasskeyRegisterVerifyResponse,
  PayStatementRequest,
  PayStatementResponse,
  PreviewSplitRequest,
  PreviewSplitResponse,
  PreviewStatementImportRequest,
  PreviewStatementImportResponse,
  PutContainmentPlanRequest,
  PutCreditExitPlanRequest,
  ReconciliationOverviewResponse,
  RecurringCashflowItem,
  RefreshSessionResponse,
  RegenerateBackupCodesResponse,
  RegisterRequest,
  RegisterResponse,
  RenewOpenFinanceConnectionRequest,
  RenewOpenFinanceConnectionResponse,
  ReplaceBucketsRequest,
  RevokeOpenFinanceConnectionResponse,
  RevokeSessionResponse,
  RevokeWorkspaceInviteResponse,
  RevokeWorkspaceMemberResponse,
  SavingsGoalItem,
  SendEmailMfaCodeRequest,
  SendEmailMfaCodeResponse,
  SimulateStatementPaymentRequest,
  SimulateStatementPaymentResponse,
  SimulateYieldRequest,
  SimulateYieldResponse,
  StartOpenFinanceConnectRequest,
  StartOpenFinanceConnectResponse,
  StatementStatus,
  StepUpRequest,
  StepUpResponse,
  SubscriptionResponse,
  SyncOpenFinanceConnectionResponse,
  TotpSetupResponse,
  TotpVerifySetupRequest,
  TotpVerifySetupResponse,
  TransactionMetadataResponse,
  TransactionRuleResponse,
  UnlinkOAuthProviderResponse,
  UpdateAccountRequest,
  UpdateCardAppearanceRequest,
  UpdateCardAppearanceResponse,
  UpdateGoalRequest,
  UpdateMeRequest,
  UpdateMeResponse,
  UpdateNoteRequest,
  UpdateOpenFinanceLinkedAccountMappingRequest,
  UpdateOpenFinanceLinkedAccountMappingResponse,
  UpdatePreferencesRequest,
  UpdateSubscriptionRequest,
  UpdateTransactionMetadataRequest,
  UpdateTransactionRuleRequest,
  UpdateWorkspaceMemberRoleRequest,
  UpdateWorkspaceMemberRoleResponse,
  UpsertCategoryBudgetRequest,
  UpsertPaydayRuleRequest,
  UpsertPaydayRuleResponse,
  UserPreferencesResponse,
  VerifyEmailMfaCodeRequest,
  VerifyEmailMfaCodeResponse,
  NoteMetricTargetType,
  NoteScope,
  OwnershipFilter,
  ResolveNoteMetricsRequest,
  ResolveNoteMetricsResponse,
  TransactionReviewStatus,
  UpsertTransactionReviewRequest,
  UpsertTransactionReviewResponse,
  Visibility,
  WorkspacesMeResponse,
} from './types';

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: ApiErrorDetail[];
  public readonly retryAfterSeconds?: number;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    details?: ApiErrorDetail[];
    retryAfterSeconds?: number;
  }) {
    super(params.message);
    this.name = 'ApiClientError';
    this.status = params.status;
    this.code = params.code;
    this.details = params.details;
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export interface RequestResult<T> {
  data: T;
  replayed: boolean;
}

const rawBaseUrl = (import.meta.env.VITE_API_BASE_URL ?? '').trim();
const API_BASE_URL = rawBaseUrl.replace(/\/+$/, '');

let activeAccessToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;
let stepUpHandler: (() => Promise<string | null>) | null = null;
let tokenUpdatedHandler: ((token: string) => void) | null = null;

let refreshInFlight: Promise<string | null> | null = null;
let stepUpInFlight: Promise<string | null> | null = null;

export function setApiAccessToken(token: string | null): void {
  activeAccessToken = token;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function setStepUpHandler(handler: (() => Promise<string | null>) | null): void {
  stepUpHandler = handler;
}

export function setTokenUpdatedHandler(handler: ((token: string) => void) | null): void {
  tokenUpdatedHandler = handler;
}

const NON_LOGOUT_401_CODES = new Set<string>([
  'INVALID_CREDENTIALS',
  'INVALID_MFA_CODE',
  'MFA_CHALLENGE_EXPIRED',
  'PASSKEY_VERIFICATION_FAILED',
  'PASSKEY_CHALLENGE_EXPIRED',
]);

function isExcludedFromSilentRefresh(path: string): boolean {
  const pathname = path.split('?')[0] ?? path;
  return (
    pathname === '/api/v1/auth/login' ||
    pathname === '/api/v1/auth/register' ||
    pathname === '/api/v1/auth/refresh' ||
    pathname === '/api/v1/auth/step-up' ||
    pathname.startsWith('/api/v1/auth/mfa/') ||
    pathname.startsWith('/api/v1/auth/oauth/') ||
    pathname.startsWith('/api/v1/auth/passkeys/login/')
  );
}

async function performSingleFlightRefresh(): Promise<string | null> {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = (async (): Promise<string | null> => {
    try {
      const res = await fetch(`${API_BASE_URL}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
        credentials: 'include',
        cache: 'no-store',
      });

      if (!res.ok) {
        return null;
      }

      const contentType = res.headers.get('Content-Type') ?? '';
      if (!contentType.includes('application/json')) {
        return null;
      }

      const data = (await res.json()) as Partial<RefreshSessionResponse>;
      if (typeof data.access_token === 'string' && data.access_token.length > 0) {
        setApiAccessToken(data.access_token);
        tokenUpdatedHandler?.(data.access_token);
        return data.access_token;
      }
      return null;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

async function performSingleFlightStepUp(): Promise<string | null> {
  if (!stepUpHandler) {
    return null;
  }
  if (stepUpInFlight) {
    return stepUpInFlight;
  }

  const handler = stepUpHandler;
  stepUpInFlight = (async (): Promise<string | null> => {
    try {
      const freshToken = await handler();
      if (typeof freshToken === 'string' && freshToken.length > 0) {
        setApiAccessToken(freshToken);
        tokenUpdatedHandler?.(freshToken);
        return freshToken;
      }
      return null;
    } catch {
      return null;
    } finally {
      stepUpInFlight = null;
    }
  })();

  return stepUpInFlight;
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== '') {
      sp.set(key, String(val));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

interface InternalRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  auth?: boolean;
  idempotencyKey?: string;
  retriedRefresh?: boolean;
  retriedStepUp?: boolean;
}

async function request<T>(options: InternalRequestOptions): Promise<RequestResult<T>> {
  const {
    method,
    path,
    body,
    auth = true,
    idempotencyKey,
    retriedRefresh = false,
    retriedStepUp = false,
  } = options;

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (auth && activeAccessToken) {
    headers['Authorization'] = `Bearer ${activeAccessToken}`;
  }

  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'include',
      cache: 'no-store',
    });
  } catch {
    throw new ApiClientError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: 'Unable to reach the QG Bank API server.',
    });
  }

  const replayed = response.headers.get('Idempotency-Replayed') === 'true';
  const retryAfterRaw = response.headers.get('Retry-After');
  const retryAfterParsed = retryAfterRaw ? Number.parseInt(retryAfterRaw, 10) : NaN;
  const retryAfterSeconds =
    Number.isFinite(retryAfterParsed) && retryAfterParsed > 0 ? retryAfterParsed : undefined;

  let parsedBody: unknown = null;
  const contentType = response.headers.get('Content-Type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
  }

  if (!response.ok) {
    const envelope =
      parsedBody && typeof parsedBody === 'object' ? (parsedBody as Partial<ApiErrorEnvelope>) : {};
    const code = typeof envelope.error === 'string' ? envelope.error : `HTTP_${response.status}`;

    // Single-flight silent refresh on 401 UNAUTHORIZED (excluding auth challenge/login paths)
    if (
      response.status === 401 &&
      auth &&
      !retriedRefresh &&
      code === 'UNAUTHORIZED' &&
      !isExcludedFromSilentRefresh(path)
    ) {
      const refreshedToken = await performSingleFlightRefresh();
      if (refreshedToken) {
        return request<T>({
          ...options,
          retriedRefresh: true,
        });
      }
    }

    // Automatic 403 STEP_UP_REQUIRED interceptor: prompt Step-Up modal & transparently replay once
    if (
      response.status === 403 &&
      code === 'STEP_UP_REQUIRED' &&
      auth &&
      !retriedStepUp &&
      stepUpHandler
    ) {
      const freshToken = await performSingleFlightStepUp();
      if (freshToken) {
        return request<T>({
          ...options,
          retriedStepUp: true,
        });
      }
    }

    if (
      response.status === 401 &&
      auth &&
      unauthorizedHandler &&
      !NON_LOGOUT_401_CODES.has(code)
    ) {
      unauthorizedHandler();
    }

    throw new ApiClientError({
      status: response.status,
      code,
      message:
        typeof envelope.message === 'string'
          ? envelope.message
          : response.status === 502 || response.status === 503 || response.status === 504
            ? 'QG Bank API service is currently unavailable.'
            : `Request failed with status ${response.status}.`,
      details: Array.isArray(envelope.details) ? envelope.details : undefined,
      retryAfterSeconds,
    });
  }

  return {
    data: parsedBody as T,
    replayed,
  };
}

export const api = {
  // Health
  getHealth: async (): Promise<HealthResponse> => {
    const res = await request<HealthResponse>({
      method: 'GET',
      path: '/health',
      auth: false,
    });
    return res.data;
  },

  // Auth
  login: async (payload: LoginRequest): Promise<LoginResponse> => {
    const res = await request<LoginResponse>({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: payload,
      auth: false,
    });
    return res.data;
  },

  register: async (payload: RegisterRequest): Promise<RegisterResponse> => {
    const res = await request<RegisterResponse>({
      method: 'POST',
      path: '/api/v1/auth/register',
      body: payload,
      auth: false,
    });
    return res.data;
  },

  // Workspaces
  getWorkspacesMe: async (): Promise<WorkspacesMeResponse> => {
    const res = await request<WorkspacesMeResponse>({
      method: 'GET',
      path: '/api/v1/workspaces/me',
    });
    return res.data;
  },

  // Accounts & Balances
  listAccounts: async (params: {
    workspace_id: string;
    type?: AccountType;
    visibility?: Visibility;
    include_archived?: boolean;
  }): Promise<ListAccountsResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      type: params.type,
      visibility: params.visibility,
      include_archived: params.include_archived ? 'true' : undefined,
    });
    const res = await request<ListAccountsResponse>({
      method: 'GET',
      path: `/api/v1/accounts${qs}`,
    });
    return res.data;
  },

  createAccount: async (payload: CreateAccountRequest): Promise<Account> => {
    const res = await request<Account>({
      method: 'POST',
      path: '/api/v1/accounts',
      body: payload,
    });
    return res.data;
  },

  updateAccount: async (accountId: string, payload: UpdateAccountRequest): Promise<Account> => {
    const res = await request<Account>({
      method: 'PATCH',
      path: `/api/v1/accounts/${encodeURIComponent(accountId)}`,
      body: payload,
    });
    return res.data;
  },

  getAccountBalance: async (
    accountId: string,
    asOf?: string,
  ): Promise<AccountBalanceResponse> => {
    const qs = buildQuery({ as_of: asOf });
    const res = await request<AccountBalanceResponse>({
      method: 'GET',
      path: `/api/v1/accounts/${encodeURIComponent(accountId)}/balance${qs}`,
    });
    return res.data;
  },

  // Ledger Transactions
  listTransactions: async (params: {
    workspace_id: string;
    account_id?: string;
    from_date?: string;
    to_date?: string;
    visibility?: Visibility;
    ownership?: OwnershipFilter;
    direction?: LedgerDirection;
    limit?: number;
    offset?: number;
  }): Promise<ListTransactionsResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      account_id: params.account_id,
      from_date: params.from_date,
      to_date: params.to_date,
      visibility: params.visibility,
      ownership: params.ownership,
      direction: params.direction,
      limit: params.limit,
      offset: params.offset,
    });
    const res = await request<ListTransactionsResponse>({
      method: 'GET',
      path: `/api/v1/transactions${qs}`,
    });
    return res.data;
  },

  createTransaction: async (
    payload: CreateTransactionRequest,
    idempotencyKey: string,
  ): Promise<RequestResult<LedgerTransaction>> => {
    return request<LedgerTransaction>({
      method: 'POST',
      path: '/api/v1/transactions',
      body: payload,
      idempotencyKey,
    });
  },

  // Credit Cards & Parcelas
  listCards: async (params: {
    workspace_id: string;
    include_archived?: boolean;
  }): Promise<ListCardsResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      include_archived: params.include_archived ? 'true' : undefined,
    });
    const res = await request<ListCardsResponse>({
      method: 'GET',
      path: `/api/v1/cards${qs}`,
    });
    return res.data;
  },

  createCard: async (payload: CreateCardRequest): Promise<CreateCardResponse> => {
    const res = await request<CreateCardResponse>({
      method: 'POST',
      path: '/api/v1/cards',
      body: payload,
    });
    return res.data;
  },

  createCardPurchase: async (
    cardId: string,
    payload: CreateCardPurchaseRequest,
    idempotencyKey: string,
  ): Promise<RequestResult<CardPurchaseResponse>> => {
    return request<CardPurchaseResponse>({
      method: 'POST',
      path: `/api/v1/cards/${encodeURIComponent(cardId)}/purchases`,
      body: payload,
      idempotencyKey,
    });
  },

  listCardStatements: async (
    cardId: string,
    params?: {
      status?: StatementStatus;
      from_month?: string;
      to_month?: string;
    },
  ): Promise<ListCardStatementsResponse> => {
    const qs = buildQuery({
      status: params?.status,
      from_month: params?.from_month,
      to_month: params?.to_month,
    });
    const res = await request<ListCardStatementsResponse>({
      method: 'GET',
      path: `/api/v1/cards/${encodeURIComponent(cardId)}/statements${qs}`,
    });
    return res.data;
  },

  payCardStatement: async (
    cardId: string,
    statementId: string,
    payload: PayStatementRequest,
    idempotencyKey: string,
  ): Promise<RequestResult<PayStatementResponse>> => {
    return request<PayStatementResponse>({
      method: 'POST',
      path: `/api/v1/cards/${encodeURIComponent(cardId)}/statements/${encodeURIComponent(statementId)}/pay`,
      body: payload,
      idempotencyKey,
    });
  },

  listCardInstallments: async (
    cardId: string,
    status: InstallmentPlanStatus | 'ALL' = 'ACTIVE',
  ): Promise<ListCardInstallmentsResponse> => {
    const qs = buildQuery({ status });
    const res = await request<ListCardInstallmentsResponse>({
      method: 'GET',
      path: `/api/v1/cards/${encodeURIComponent(cardId)}/installments${qs}`,
    });
    return res.data;
  },

  // Cash-Flow Forecast & Recurring Cashflows
  getCashflowForecast: async (params: {
    workspace_id: string;
    months?: number;
    from_month?: string;
    currency?: string;
    expected_monthly_income_cents?: number;
    expected_monthly_fixed_expenses_cents?: number;
  }): Promise<CashflowForecastResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      months: params.months,
      from_month: params.from_month,
      currency: params.currency,
      expected_monthly_income_cents: params.expected_monthly_income_cents,
      expected_monthly_fixed_expenses_cents: params.expected_monthly_fixed_expenses_cents,
    });
    const res = await request<CashflowForecastResponse>({
      method: 'GET',
      path: `/api/v1/forecast/cashflow${qs}`,
    });
    return res.data;
  },

  listRecurringCashflows: async (params: {
    workspace_id: string;
    currency?: string;
  }): Promise<ListRecurringCashflowsResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      currency: params.currency,
    });
    const res = await request<ListRecurringCashflowsResponse>({
      method: 'GET',
      path: `/api/v1/forecast/recurring${qs}`,
    });
    return res.data;
  },

  createRecurringCashflow: async (
    payload: CreateRecurringCashflowRequest,
  ): Promise<RecurringCashflowItem> => {
    const res = await request<RecurringCashflowItem>({
      method: 'POST',
      path: '/api/v1/forecast/recurring',
      body: payload,
    });
    return res.data;
  },

  deleteRecurringCashflow: async (
    recurringId: string,
  ): Promise<DeleteRecurringCashflowResponse> => {
    const res = await request<DeleteRecurringCashflowResponse>({
      method: 'DELETE',
      path: `/api/v1/forecast/recurring/${encodeURIComponent(recurringId)}`,
    });
    return res.data;
  },

  // M3: Allocation Buckets (10_000 bps)
  listBuckets: async (params: {
    workspace_id: string;
    currency?: string;
    visibility?: Visibility;
  }): Promise<ListBucketsResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      currency: params.currency,
      visibility: params.visibility,
    });
    const res = await request<ListBucketsResponse>({
      method: 'GET',
      path: `/api/v1/buckets${qs}`,
    });
    return res.data;
  },

  replaceBuckets: async (payload: ReplaceBucketsRequest): Promise<ListBucketsResponse> => {
    const res = await request<ListBucketsResponse>({
      method: 'PUT',
      path: '/api/v1/buckets',
      body: payload,
    });
    return res.data;
  },

  previewBucketSplit: async (payload: PreviewSplitRequest): Promise<PreviewSplitResponse> => {
    const res = await request<PreviewSplitResponse>({
      method: 'POST',
      path: '/api/v1/buckets/preview-split',
      body: payload,
    });
    return res.data;
  },

  applyBucketSplit: async (
    payload: ApplySplitRequest,
    idempotencyKey: string,
  ): Promise<RequestResult<ApplySplitResponse>> => {
    return request<ApplySplitResponse>({
      method: 'POST',
      path: '/api/v1/buckets/apply-split',
      body: payload,
      idempotencyKey,
    });
  },

  // M3: Savings Goals
  listGoals: async (params: {
    workspace_id: string;
    currency?: string;
    include_inactive?: boolean;
  }): Promise<ListGoalsResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      currency: params.currency,
      include_inactive: params.include_inactive ? 'true' : undefined,
    });
    const res = await request<ListGoalsResponse>({
      method: 'GET',
      path: `/api/v1/goals${qs}`,
    });
    return res.data;
  },

  createGoal: async (payload: CreateGoalRequest): Promise<SavingsGoalItem> => {
    const res = await request<SavingsGoalItem>({
      method: 'POST',
      path: '/api/v1/goals',
      body: payload,
    });
    return res.data;
  },

  updateGoal: async (goalId: string, payload: UpdateGoalRequest): Promise<SavingsGoalItem> => {
    const res = await request<SavingsGoalItem>({
      method: 'PATCH',
      path: `/api/v1/goals/${encodeURIComponent(goalId)}`,
      body: payload,
    });
    return res.data;
  },

  deleteGoal: async (goalId: string): Promise<DeleteGoalResponse> => {
    const res = await request<DeleteGoalResponse>({
      method: 'DELETE',
      path: `/api/v1/goals/${encodeURIComponent(goalId)}`,
    });
    return res.data;
  },

  // Wave 2: Profile, Preferences, Password Rotation, Server-Side Logout & Yield Simulator
  getMe: async (): Promise<GetMeResponse> => {
    const res = await request<GetMeResponse>({
      method: 'GET',
      path: '/api/v1/me',
    });
    return res.data;
  },

  updateMe: async (payload: UpdateMeRequest): Promise<UpdateMeResponse> => {
    const res = await request<UpdateMeResponse>({
      method: 'PATCH',
      path: '/api/v1/me',
      body: payload,
    });
    return res.data;
  },

  getPreferences: async (): Promise<UserPreferencesResponse> => {
    const res = await request<UserPreferencesResponse>({
      method: 'GET',
      path: '/api/v1/me/preferences',
    });
    return res.data;
  },

  updatePreferences: async (
    payload: UpdatePreferencesRequest,
  ): Promise<UserPreferencesResponse> => {
    const res = await request<UserPreferencesResponse>({
      method: 'PATCH',
      path: '/api/v1/me/preferences',
      body: payload,
    });
    return res.data;
  },

  changePassword: async (payload: ChangePasswordRequest): Promise<ChangePasswordResponse> => {
    const res = await request<ChangePasswordResponse>({
      method: 'PATCH',
      path: '/api/v1/auth/password',
      body: payload,
    });
    return res.data;
  },

  logoutServer: async (): Promise<LogoutResponse> => {
    const res = await request<LogoutResponse>({
      method: 'POST',
      path: '/api/v1/auth/logout',
      body: {},
    });
    return res.data;
  },

  simulateYield: async (payload: SimulateYieldRequest): Promise<SimulateYieldResponse> => {
    const res = await request<SimulateYieldResponse>({
      method: 'POST',
      path: '/api/v1/control/simulator',
      body: payload,
    });
    return res.data;
  },

  // Phase 2: Shared Family Workspaces, Invites & Members
  createFamilyWorkspace: async (
    payload: CreateFamilyWorkspaceRequest,
  ): Promise<CreateFamilyWorkspaceResponse> => {
    const res = await request<CreateFamilyWorkspaceResponse>({
      method: 'POST',
      path: '/api/v1/workspaces',
      body: payload,
    });
    return res.data;
  },

  createWorkspaceInvite: async (
    workspaceId: string,
    payload: CreateWorkspaceInviteRequest,
  ): Promise<CreateWorkspaceInviteResponse> => {
    const res = await request<CreateWorkspaceInviteResponse>({
      method: 'POST',
      path: `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invites`,
      body: payload,
    });
    return res.data;
  },

  listWorkspaceInvites: async (workspaceId: string): Promise<ListWorkspaceInvitesResponse> => {
    const res = await request<ListWorkspaceInvitesResponse>({
      method: 'GET',
      path: `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invites`,
    });
    return res.data;
  },

  revokeWorkspaceInvite: async (
    workspaceId: string,
    inviteId: string,
  ): Promise<RevokeWorkspaceInviteResponse> => {
    const res = await request<RevokeWorkspaceInviteResponse>({
      method: 'DELETE',
      path: `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invites/${encodeURIComponent(inviteId)}`,
    });
    return res.data;
  },

  acceptWorkspaceInvite: async (
    payload: AcceptWorkspaceInviteRequest,
  ): Promise<AcceptWorkspaceInviteResponse> => {
    const res = await request<AcceptWorkspaceInviteResponse>({
      method: 'POST',
      path: '/api/v1/workspaces/invites/accept',
      body: payload,
    });
    return res.data;
  },

  listWorkspaceMembers: async (workspaceId: string): Promise<ListWorkspaceMembersResponse> => {
    const res = await request<ListWorkspaceMembersResponse>({
      method: 'GET',
      path: `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`,
    });
    return res.data;
  },

  updateWorkspaceMemberRole: async (
    workspaceId: string,
    userId: string,
    payload: UpdateWorkspaceMemberRoleRequest,
  ): Promise<UpdateWorkspaceMemberRoleResponse> => {
    const res = await request<UpdateWorkspaceMemberRoleResponse>({
      method: 'PATCH',
      path: `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      body: payload,
    });
    return res.data;
  },

  revokeWorkspaceMember: async (
    workspaceId: string,
    userId: string,
  ): Promise<RevokeWorkspaceMemberResponse> => {
    const res = await request<RevokeWorkspaceMemberResponse>({
      method: 'DELETE',
      path: `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    });
    return res.data;
  },

  // Phase 2: Hardened CSV / OFX Bank Statement Imports
  previewStatementImport: async (
    payload: PreviewStatementImportRequest,
  ): Promise<PreviewStatementImportResponse> => {
    const res = await request<PreviewStatementImportResponse>({
      method: 'POST',
      path: '/api/v1/imports/preview',
      body: payload,
    });
    return res.data;
  },

  commitStatementImport: async (
    payload: CommitStatementImportRequest,
    idempotencyKey: string,
  ): Promise<RequestResult<CommitStatementImportResponse>> => {
    return request<CommitStatementImportResponse>({
      method: 'POST',
      path: '/api/v1/imports/commit',
      body: payload,
      idempotencyKey,
    });
  },

  listImportBatches: async (params: {
    workspace_id: string;
    limit?: number;
  }): Promise<ListImportBatchesResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      limit: params.limit,
    });
    const res = await request<ListImportBatchesResponse>({
      method: 'GET',
      path: `/api/v1/imports/batches${qs}`,
    });
    return res.data;
  },

  // Phase 3A: 4-Step Family Onboarding Wizard, Join & Safe Leave
  createFamilyWizard: async (
    payload: CreateFamilyWizardRequest,
  ): Promise<CreateFamilyWizardResponse> => {
    const res = await request<CreateFamilyWizardResponse>({
      method: 'POST',
      path: '/api/v1/families',
      body: payload,
    });
    return res.data;
  },

  joinFamily: async (payload: JoinFamilyRequest): Promise<JoinFamilyResponse> => {
    const res = await request<JoinFamilyResponse>({
      method: 'POST',
      path: '/api/v1/families/join',
      body: payload,
    });
    return res.data;
  },

  leaveFamily: async (workspaceId: string): Promise<LeaveFamilyResponse> => {
    const res = await request<LeaveFamilyResponse>({
      method: 'DELETE',
      path: `/api/v1/families/${encodeURIComponent(workspaceId)}/leave`,
    });
    return res.data;
  },

  // Phase 3A: Interactive Ledger Metadata (preserves ledger immutability)
  updateTransactionMetadata: async (
    transactionId: string,
    payload: UpdateTransactionMetadataRequest,
  ): Promise<TransactionMetadataResponse> => {
    const res = await request<TransactionMetadataResponse>({
      method: 'PATCH',
      path: `/api/v1/control/ledger/${encodeURIComponent(transactionId)}/metadata`,
      body: payload,
    });
    return res.data;
  },

  // Phase 3A: Unified Notes & 1/5/10-Year Plans + Faceted Search
  listNotes: async (params: ListNotesParams = {}): Promise<ListNotesResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      scope: params.scope,
      account_id: params.account_id,
      year: params.year,
      month: params.month,
      category: params.category,
      source_type: params.source_type,
      horizon: params.horizon,
      source_id: params.source_id,
      q: params.q,
      limit: params.limit,
      offset: params.offset,
    });
    const res = await request<ListNotesResponse>({
      method: 'GET',
      path: `/api/v1/notes${qs}`,
    });
    return res.data;
  },

  createNote: async (payload: CreateNoteRequest): Promise<NoteItem> => {
    const res = await request<NoteItem>({
      method: 'POST',
      path: '/api/v1/notes',
      body: payload,
    });
    return res.data;
  },

  updateNote: async (noteId: string, payload: UpdateNoteRequest): Promise<NoteItem> => {
    const res = await request<NoteItem>({
      method: 'PATCH',
      path: `/api/v1/notes/${encodeURIComponent(noteId)}`,
      body: payload,
    });
    return res.data;
  },

  deleteNote: async (noteId: string): Promise<DeleteNoteResponse> => {
    const res = await request<DeleteNoteResponse>({
      method: 'DELETE',
      path: `/api/v1/notes/${encodeURIComponent(noteId)}`,
    });
    return res.data;
  },

  // Phase 3B: Graphical Card Skins, Horizontal Monthly Invoices, Containment & Exit Plans
  updateCardAppearance: async (
    cardId: string,
    payload: UpdateCardAppearanceRequest,
  ): Promise<UpdateCardAppearanceResponse> => {
    const res = await request<UpdateCardAppearanceResponse>({
      method: 'PATCH',
      path: `/api/v1/cards/${encodeURIComponent(cardId)}/appearance`,
      body: payload,
    });
    return res.data;
  },

  getCardInvoices: async (params: {
    workspace_id: string;
    card_id?: string;
    month?: string;
    from_month?: string;
    months?: number;
    currency?: string;
  }): Promise<GetCardInvoicesResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      card_id: params.card_id,
      month: params.month,
      from_month: params.from_month,
      months: params.months,
      currency: params.currency,
    });
    const res = await request<GetCardInvoicesResponse>({
      method: 'GET',
      path: `/api/v1/cards/invoices${qs}`,
    });
    return res.data;
  },

  getContainmentPlan: async (params: {
    workspace_id: string;
    month?: string;
    visibility?: Visibility;
    currency?: string;
  }): Promise<ContainmentPlanResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      month: params.month,
      visibility: params.visibility,
      currency: params.currency,
    });
    const res = await request<ContainmentPlanResponse>({
      method: 'GET',
      path: `/api/v1/cards/containment-plan${qs}`,
    });
    return res.data;
  },

  putContainmentPlan: async (
    payload: PutContainmentPlanRequest,
  ): Promise<ContainmentPlanResponse> => {
    const res = await request<ContainmentPlanResponse>({
      method: 'PUT',
      path: '/api/v1/cards/containment-plan',
      body: payload,
    });
    return res.data;
  },

  getCreditExitPlan: async (params: {
    workspace_id: string;
    visibility?: Visibility;
    currency?: string;
  }): Promise<CreditExitPlanResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      visibility: params.visibility,
      currency: params.currency,
    });
    const res = await request<CreditExitPlanResponse>({
      method: 'GET',
      path: `/api/v1/cards/credit-exit-plan${qs}`,
    });
    return res.data;
  },

  putCreditExitPlan: async (
    payload: PutCreditExitPlanRequest,
  ): Promise<CreditExitPlanResponse> => {
    const res = await request<CreditExitPlanResponse>({
      method: 'PUT',
      path: '/api/v1/cards/credit-exit-plan',
      body: payload,
    });
    return res.data;
  },

  // ============================================================================
  // PHASE 4 (STAGE 9): IAM — SESSIONS, STEP-UP, OAUTH, 2FA (TOTP/EMAIL) & PASSKEYS
  // ============================================================================

  // Stage 9.2: Sessions & Step-Up
  refreshSession: async (): Promise<RefreshSessionResponse> => {
    const res = await request<RefreshSessionResponse>({
      method: 'POST',
      path: '/api/v1/auth/refresh',
      body: {},
      auth: false,
    });
    return res.data;
  },

  listSessions: async (): Promise<ListSessionsResponse> => {
    const res = await request<ListSessionsResponse>({
      method: 'GET',
      path: '/api/v1/auth/sessions',
    });
    return res.data;
  },

  revokeSession: async (sessionId: string): Promise<RevokeSessionResponse> => {
    const res = await request<RevokeSessionResponse>({
      method: 'DELETE',
      path: `/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`,
    });
    return res.data;
  },

  logoutAllSessions: async (
    payload: LogoutAllSessionsRequest = {},
  ): Promise<LogoutAllSessionsResponse> => {
    const res = await request<LogoutAllSessionsResponse>({
      method: 'POST',
      path: '/api/v1/auth/logout-all',
      body: payload,
    });
    return res.data;
  },

  verifyStepUp: async (payload: StepUpRequest): Promise<StepUpResponse> => {
    const res = await request<StepUpResponse>({
      method: 'POST',
      path: '/api/v1/auth/step-up',
      body: payload,
    });
    return res.data;
  },

  // Stage 9.3: OAuth 2.0 / OIDC (Google & Apple)
  startOAuth: async (
    provider: OAuthProvider,
    params: { mode?: 'login' | 'link'; redirect_uri?: string } = {},
  ): Promise<OAuthStartResponse> => {
    const mode = params.mode ?? 'login';
    const qs = buildQuery({
      mode,
      redirect_uri: params.redirect_uri,
    });
    const res = await request<OAuthStartResponse>({
      method: 'GET',
      path: `/api/v1/auth/oauth/${encodeURIComponent(provider)}/start${qs}`,
      auth: mode === 'link',
    });
    return res.data;
  },

  oauthCallback: async (
    provider: OAuthProvider,
    payload: OAuthCallbackRequest,
  ): Promise<OAuthCallbackResponse> => {
    const res = await request<OAuthCallbackResponse>({
      method: 'POST',
      path: `/api/v1/auth/oauth/${encodeURIComponent(provider)}/callback`,
      body: payload,
      auth: false,
    });
    return res.data;
  },

  listOAuthIdentities: async (): Promise<ListOAuthIdentitiesResponse> => {
    const res = await request<ListOAuthIdentitiesResponse>({
      method: 'GET',
      path: '/api/v1/auth/oauth/identities',
    });
    return res.data;
  },

  linkOAuthProvider: async (
    provider: OAuthProvider,
    payload: LinkOAuthProviderRequest,
  ): Promise<LinkOAuthProviderResponse> => {
    const res = await request<LinkOAuthProviderResponse>({
      method: 'POST',
      path: `/api/v1/auth/oauth/${encodeURIComponent(provider)}/link`,
      body: payload,
    });
    return res.data;
  },

  unlinkOAuthProvider: async (provider: OAuthProvider): Promise<UnlinkOAuthProviderResponse> => {
    const res = await request<UnlinkOAuthProviderResponse>({
      method: 'DELETE',
      path: `/api/v1/auth/oauth/${encodeURIComponent(provider)}/unlink`,
    });
    return res.data;
  },

  // Stage 9.4: MFA (TOTP, Backup Codes, Email Magic Code)
  getMfaStatus: async (): Promise<MfaStatusResponse> => {
    const res = await request<MfaStatusResponse>({
      method: 'GET',
      path: '/api/v1/auth/mfa/status',
    });
    return res.data;
  },

  setupTotp: async (): Promise<TotpSetupResponse> => {
    const res = await request<TotpSetupResponse>({
      method: 'POST',
      path: '/api/v1/auth/mfa/totp/setup',
      body: {},
    });
    return res.data;
  },

  verifyTotpSetup: async (payload: TotpVerifySetupRequest): Promise<TotpVerifySetupResponse> => {
    const res = await request<TotpVerifySetupResponse>({
      method: 'POST',
      path: '/api/v1/auth/mfa/totp/verify',
      body: payload,
    });
    return res.data;
  },

  disableTotp: async (): Promise<DisableTotpResponse> => {
    const res = await request<DisableTotpResponse>({
      method: 'DELETE',
      path: '/api/v1/auth/mfa/totp',
    });
    return res.data;
  },

  regenerateBackupCodes: async (): Promise<RegenerateBackupCodesResponse> => {
    const res = await request<RegenerateBackupCodesResponse>({
      method: 'POST',
      path: '/api/v1/auth/mfa/backup-codes/regenerate',
      body: {},
    });
    return res.data;
  },

  verifyMfaChallenge: async (payload: MfaChallengeRequest): Promise<MfaChallengeResponse> => {
    const isLoginChallenge =
      typeof payload.mfa_challenge_token === 'string' && payload.mfa_challenge_token.length > 0;
    const res = await request<MfaChallengeResponse>({
      method: 'POST',
      path: '/api/v1/auth/mfa/challenge',
      body: payload,
      auth: !isLoginChallenge,
    });
    return res.data;
  },

  sendEmailMfaCode: async (
    payload: SendEmailMfaCodeRequest = {},
  ): Promise<SendEmailMfaCodeResponse> => {
    const isLoginChallenge =
      typeof payload.mfa_challenge_token === 'string' && payload.mfa_challenge_token.length > 0;
    const res = await request<SendEmailMfaCodeResponse>({
      method: 'POST',
      path: '/api/v1/auth/mfa/email/send',
      body: payload,
      auth: !isLoginChallenge,
    });
    return res.data;
  },

  verifyEmailMfaCode: async (
    payload: VerifyEmailMfaCodeRequest,
  ): Promise<VerifyEmailMfaCodeResponse> => {
    const isLoginChallenge =
      typeof payload.mfa_challenge_token === 'string' && payload.mfa_challenge_token.length > 0;
    const res = await request<VerifyEmailMfaCodeResponse>({
      method: 'POST',
      path: '/api/v1/auth/mfa/email/verify',
      body: payload,
      auth: !isLoginChallenge,
    });
    return res.data;
  },

  disableEmailMfa: async (): Promise<DisableEmailMfaResponse> => {
    const res = await request<DisableEmailMfaResponse>({
      method: 'DELETE',
      path: '/api/v1/auth/mfa/email',
    });
    return res.data;
  },

  // Stage 9.4: Passkeys (WebAuthn / FIDO2)
  getPasskeyRegisterOptions: async (): Promise<PasskeyRegisterOptionsResponse> => {
    const res = await request<PasskeyRegisterOptionsResponse>({
      method: 'POST',
      path: '/api/v1/auth/passkeys/register/options',
      body: {},
    });
    return res.data;
  },

  verifyPasskeyRegister: async (
    payload: PasskeyRegisterVerifyRequest,
  ): Promise<PasskeyRegisterVerifyResponse> => {
    const res = await request<PasskeyRegisterVerifyResponse>({
      method: 'POST',
      path: '/api/v1/auth/passkeys/register/verify',
      body: payload,
    });
    return res.data;
  },

  getPasskeyLoginOptions: async (
    payload: PasskeyLoginOptionsRequest = {},
  ): Promise<PasskeyLoginOptionsResponse> => {
    const isStepUp = payload.mode === 'step_up';
    const res = await request<PasskeyLoginOptionsResponse>({
      method: 'POST',
      path: '/api/v1/auth/passkeys/login/options',
      body: payload,
      auth: isStepUp,
    });
    return res.data;
  },

  verifyPasskeyLogin: async (
    payload: PasskeyLoginVerifyRequest,
  ): Promise<PasskeyLoginVerifyResponse> => {
    const isStepUp = payload.mode === 'step_up';
    const res = await request<PasskeyLoginVerifyResponse>({
      method: 'POST',
      path: '/api/v1/auth/passkeys/login/verify',
      body: payload,
      auth: isStepUp,
    });
    return res.data;
  },

  listPasskeys: async (): Promise<ListPasskeysResponse> => {
    const res = await request<ListPasskeysResponse>({
      method: 'GET',
      path: '/api/v1/auth/passkeys',
    });
    return res.data;
  },

  deletePasskey: async (passkeyId: string): Promise<DeletePasskeyResponse> => {
    const res = await request<DeletePasskeyResponse>({
      method: 'DELETE',
      path: `/api/v1/auth/passkeys/${encodeURIComponent(passkeyId)}`,
    });
    return res.data;
  },

  // ============================================================================
  // PHASE 5 (STAGE 10): OPEN FINANCE BRASIL & REGULATED BANK AGGREGATION
  // ============================================================================

  listOpenFinanceInstitutions: async (): Promise<ListOpenFinanceInstitutionsResponse> => {
    const res = await request<ListOpenFinanceInstitutionsResponse>({
      method: 'GET',
      path: '/api/v1/open-finance/institutions',
    });
    return res.data;
  },

  startOpenFinanceConnect: async (
    payload: StartOpenFinanceConnectRequest,
  ): Promise<StartOpenFinanceConnectResponse> => {
    const res = await request<StartOpenFinanceConnectResponse>({
      method: 'POST',
      path: '/api/v1/open-finance/connect/start',
      body: payload,
    });
    return res.data;
  },

  completeOpenFinanceConnect: async (
    connectionId: string,
    payload: CompleteOpenFinanceConnectRequest,
  ): Promise<CompleteOpenFinanceConnectResponse> => {
    const res = await request<CompleteOpenFinanceConnectResponse>({
      method: 'POST',
      path: `/api/v1/open-finance/connections/${encodeURIComponent(connectionId)}/complete`,
      body: payload,
    });
    return res.data;
  },

  listOpenFinanceConnections: async (params: {
    workspace_id: string;
    include_revoked?: boolean;
  }): Promise<ListOpenFinanceConnectionsResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      include_revoked: params.include_revoked ? 'true' : undefined,
    });
    const res = await request<ListOpenFinanceConnectionsResponse>({
      method: 'GET',
      path: `/api/v1/open-finance/connections${qs}`,
    });
    return res.data;
  },

  syncOpenFinanceConnection: async (
    connectionId: string,
  ): Promise<SyncOpenFinanceConnectionResponse> => {
    const res = await request<SyncOpenFinanceConnectionResponse>({
      method: 'POST',
      path: `/api/v1/open-finance/connections/${encodeURIComponent(connectionId)}/sync`,
      body: {},
    });
    return res.data;
  },

  updateOpenFinanceLinkedAccountMapping: async (
    linkedAccountId: string,
    payload: UpdateOpenFinanceLinkedAccountMappingRequest,
  ): Promise<UpdateOpenFinanceLinkedAccountMappingResponse> => {
    const res = await request<UpdateOpenFinanceLinkedAccountMappingResponse>({
      method: 'PATCH',
      path: `/api/v1/open-finance/linked-accounts/${encodeURIComponent(linkedAccountId)}/mapping`,
      body: payload,
    });
    return res.data;
  },

  renewOpenFinanceConnection: async (
    connectionId: string,
    payload: RenewOpenFinanceConnectionRequest = {},
  ): Promise<RenewOpenFinanceConnectionResponse> => {
    const res = await request<RenewOpenFinanceConnectionResponse>({
      method: 'POST',
      path: `/api/v1/open-finance/connections/${encodeURIComponent(connectionId)}/renew`,
      body: payload,
    });
    return res.data;
  },

  revokeOpenFinanceConnection: async (
    connectionId: string,
  ): Promise<RevokeOpenFinanceConnectionResponse> => {
    const res = await request<RevokeOpenFinanceConnectionResponse>({
      method: 'DELETE',
      path: `/api/v1/open-finance/connections/${encodeURIComponent(connectionId)}`,
    });
    return res.data;
  },

  listOpenFinanceEvents: async (params: {
    workspace_id: string;
    connection_id?: string;
    limit?: number;
  }): Promise<ListOpenFinanceEventsResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      connection_id: params.connection_id,
      limit: params.limit,
    });
    const res = await request<ListOpenFinanceEventsResponse>({
      method: 'GET',
      path: `/api/v1/open-finance/events${qs}`,
    });
    return res.data;
  },

  // ============================================================================
  // PHASE 6A (STAGE 11A): RECONCILIATION, RULES, PROFITABILITY, SUBSCRIPTIONS & BUDGETS
  // ============================================================================

  getReconciliationOverview: async (
    workspaceId: string,
    params?: { month?: string; months?: number },
  ): Promise<ReconciliationOverviewResponse> => {
    const qs = buildQuery({
      workspace_id: workspaceId,
      month: params?.month,
      months: params?.months,
    });
    const res = await request<ReconciliationOverviewResponse>({
      method: 'GET',
      path: `/api/v1/reconciliation/overview${qs}`,
    });
    return res.data;
  },

  listInternalTransfers: async (
    workspaceId: string,
    includeDismissed?: boolean,
  ): Promise<ListInternalTransfersResponse> => {
    const qs = buildQuery({
      workspace_id: workspaceId,
      include_dismissed: includeDismissed ? 'true' : undefined,
    });
    const res = await request<ListInternalTransfersResponse>({
      method: 'GET',
      path: `/api/v1/reconciliation/transfers${qs}`,
    });
    return res.data;
  },

  confirmInternalTransfer: async (
    payload: ConfirmInternalTransferRequest,
  ): Promise<ConfirmInternalTransferResponse> => {
    const res = await request<ConfirmInternalTransferResponse>({
      method: 'POST',
      path: '/api/v1/reconciliation/transfers/confirm',
      body: payload,
    });
    return res.data;
  },

  listTransactionRules: async (
    workspaceId: string,
  ): Promise<ListTransactionRulesResponse> => {
    const qs = buildQuery({
      workspace_id: workspaceId,
    });
    const res = await request<ListTransactionRulesResponse>({
      method: 'GET',
      path: `/api/v1/reconciliation/rules${qs}`,
    });
    return res.data;
  },

  createTransactionRule: async (
    payload: CreateTransactionRuleRequest,
  ): Promise<TransactionRuleResponse> => {
    const res = await request<TransactionRuleResponse>({
      method: 'POST',
      path: '/api/v1/reconciliation/rules',
      body: payload,
    });
    return res.data;
  },

  updateTransactionRule: async (
    ruleId: string,
    payload: UpdateTransactionRuleRequest,
  ): Promise<TransactionRuleResponse> => {
    const res = await request<TransactionRuleResponse>({
      method: 'PATCH',
      path: `/api/v1/reconciliation/rules/${encodeURIComponent(ruleId)}`,
      body: payload,
    });
    return res.data;
  },

  deleteTransactionRule: async (
    ruleId: string,
  ): Promise<DeleteTransactionRuleResponse> => {
    const res = await request<DeleteTransactionRuleResponse>({
      method: 'DELETE',
      path: `/api/v1/reconciliation/rules/${encodeURIComponent(ruleId)}`,
    });
    return res.data;
  },

  applyTransactionRules: async (
    payload: ApplyTransactionRulesRequest,
  ): Promise<ApplyTransactionRulesResponse> => {
    const res = await request<ApplyTransactionRulesResponse>({
      method: 'POST',
      path: '/api/v1/reconciliation/rules/apply',
      body: payload,
    });
    return res.data;
  },

  listSubscriptions: async (
    workspaceId: string,
    includeIgnored?: boolean,
  ): Promise<ListSubscriptionsResponse> => {
    const qs = buildQuery({
      workspace_id: workspaceId,
      include_ignored: includeIgnored ? 'true' : undefined,
    });
    const res = await request<ListSubscriptionsResponse>({
      method: 'GET',
      path: `/api/v1/reconciliation/subscriptions${qs}`,
    });
    return res.data;
  },

  updateSubscription: async (
    subscriptionId: string,
    payload: UpdateSubscriptionRequest,
  ): Promise<SubscriptionResponse> => {
    const res = await request<SubscriptionResponse>({
      method: 'PATCH',
      path: `/api/v1/reconciliation/subscriptions/${encodeURIComponent(subscriptionId)}`,
      body: payload,
    });
    return res.data;
  },

  listCategoryBudgets: async (
    workspaceId: string,
    month?: string,
  ): Promise<ListCategoryBudgetsResponse> => {
    const qs = buildQuery({
      workspace_id: workspaceId,
      month,
    });
    const res = await request<ListCategoryBudgetsResponse>({
      method: 'GET',
      path: `/api/v1/reconciliation/budgets${qs}`,
    });
    return res.data;
  },

  upsertCategoryBudget: async (
    payload: UpsertCategoryBudgetRequest,
  ): Promise<CategoryBudgetResponse> => {
    const res = await request<CategoryBudgetResponse>({
      method: 'PUT',
      path: '/api/v1/reconciliation/budgets',
      body: payload,
    });
    return res.data;
  },

  // ============================================================================
  // PHASE 6B (STAGE 11B): SALARY SORTER, CASH-FLOW SANKEY & CARD PAYMENT WHEEL
  // ============================================================================

  listPaydaySuggestions: async (
    workspaceId: string,
    includeHistory?: boolean,
  ): Promise<ListPaydaySuggestionsResponse> => {
    const qs = buildQuery({
      workspace_id: workspaceId,
      include_history: includeHistory ? 'true' : undefined,
    });
    const res = await request<ListPaydaySuggestionsResponse>({
      method: 'GET',
      path: `/api/v1/reconciliation/payday-suggestions${qs}`,
    });
    return res.data;
  },

  upsertPaydayRule: async (
    payload: UpsertPaydayRuleRequest,
  ): Promise<UpsertPaydayRuleResponse> => {
    const res = await request<UpsertPaydayRuleResponse>({
      method: 'PUT',
      path: '/api/v1/reconciliation/payday-rules',
      body: payload,
    });
    return res.data;
  },

  applyPaydaySuggestion: async (
    transactionId: string,
    payload: ApplyPaydaySuggestionRequest,
    idempotencyKey?: string,
  ): Promise<ApplyPaydaySuggestionResponse> => {
    const res = await request<ApplyPaydaySuggestionResponse>({
      method: 'POST',
      path: `/api/v1/reconciliation/payday-suggestions/${encodeURIComponent(transactionId)}/apply`,
      body: payload,
      idempotencyKey: idempotencyKey ?? generateIdempotencyKey(),
    });
    return {
      ...res.data,
      replayed: typeof res.data.replayed === 'boolean' ? res.data.replayed : res.replayed,
    };
  },

  dismissPaydaySuggestion: async (
    transactionId: string,
    workspaceId: string,
  ): Promise<DismissPaydaySuggestionResponse> => {
    const res = await request<DismissPaydaySuggestionResponse>({
      method: 'POST',
      path: `/api/v1/reconciliation/payday-suggestions/${encodeURIComponent(transactionId)}/dismiss`,
      body: { workspace_id: workspaceId },
    });
    return res.data;
  },

  getCashFlowSankey: async (
    workspaceId: string,
    params?: { from?: string; to?: string; months?: number },
  ): Promise<CashFlowSankeyResponse> => {
    const qs = buildQuery({
      workspace_id: workspaceId,
      from: params?.from,
      to: params?.to,
      months: params?.months,
    });
    const res = await request<CashFlowSankeyResponse>({
      method: 'GET',
      path: `/api/v1/reconciliation/sankey${qs}`,
    });
    return res.data;
  },

  simulateCardStatementPayment: async (
    cardId: string,
    statementId: string,
    payload: SimulateStatementPaymentRequest,
  ): Promise<SimulateStatementPaymentResponse> => {
    const res = await request<SimulateStatementPaymentResponse>({
      method: 'POST',
      path: `/api/v1/cards/${encodeURIComponent(cardId)}/statements/${encodeURIComponent(statementId)}/simulate-payment`,
      body: payload,
    });
    return res.data;
  },

  // ============================================================================
  // PHASE 7A (STAGE 12A): LIVING FINANCIAL NOTES & FAMILY COLLABORATIVE INBOX
  // ============================================================================

  getNoteMetricCatalog: async (params: {
    workspace_id: string;
    scope?: NoteScope;
  }): Promise<GetNoteMetricCatalogResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      scope: params.scope,
    });
    const res = await request<GetNoteMetricCatalogResponse>({
      method: 'GET',
      path: `/api/v1/notes/metric-catalog${qs}`,
    });
    return res.data;
  },

  resolveNoteMetrics: async (
    payload: ResolveNoteMetricsRequest,
  ): Promise<ResolveNoteMetricsResponse> => {
    const res = await request<ResolveNoteMetricsResponse>({
      method: 'POST',
      path: '/api/v1/notes/resolve-metrics',
      body: payload,
    });
    return res.data;
  },

  listNoteBacklinks: async (params: {
    workspace_id: string;
    target_type: NoteMetricTargetType;
    target_id?: string;
  }): Promise<ListNoteBacklinksResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      target_type: params.target_type,
      target_id: params.target_id,
    });
    const res = await request<ListNoteBacklinksResponse>({
      method: 'GET',
      path: `/api/v1/notes/backlinks${qs}`,
    });
    return res.data;
  },

  listReviewInbox: async (params: {
    workspace_id: string;
    status?: 'ALL' | TransactionReviewStatus;
    ownership?: OwnershipFilter;
    limit?: number;
    offset?: number;
  }): Promise<ListReviewInboxResponse> => {
    const qs = buildQuery({
      workspace_id: params.workspace_id,
      status: params.status,
      ownership: params.ownership,
      limit: params.limit,
      offset: params.offset,
    });
    const res = await request<ListReviewInboxResponse>({
      method: 'GET',
      path: `/api/v1/collaboration/review-inbox${qs}`,
    });
    return res.data;
  },

  upsertTransactionReview: async (
    transactionId: string,
    payload: UpsertTransactionReviewRequest,
  ): Promise<UpsertTransactionReviewResponse> => {
    const res = await request<UpsertTransactionReviewResponse>({
      method: 'PUT',
      path: `/api/v1/collaboration/transactions/${encodeURIComponent(transactionId)}/review`,
      body: payload,
    });
    return res.data;
  },

  bulkUpdateTransactionReviews: async (
    payload: BulkUpdateTransactionReviewsRequest,
  ): Promise<BulkUpdateTransactionReviewsResponse> => {
    const res = await request<BulkUpdateTransactionReviewsResponse>({
      method: 'POST',
      path: '/api/v1/collaboration/transactions/bulk-review',
      body: payload,
    });
    return res.data;
  },

  listTransactionComments: async (
    transactionId: string,
  ): Promise<ListTransactionCommentsResponse> => {
    const res = await request<ListTransactionCommentsResponse>({
      method: 'GET',
      path: `/api/v1/collaboration/transactions/${encodeURIComponent(transactionId)}/comments`,
    });
    return res.data;
  },

  createTransactionComment: async (
    transactionId: string,
    payload: CreateTransactionCommentRequest,
  ): Promise<CreateTransactionCommentResponse> => {
    const res = await request<CreateTransactionCommentResponse>({
      method: 'POST',
      path: `/api/v1/collaboration/transactions/${encodeURIComponent(transactionId)}/comments`,
      body: payload,
    });
    return res.data;
  },

  deleteTransactionComment: async (
    transactionId: string,
    commentId: string,
  ): Promise<DeleteTransactionCommentResponse> => {
    const res = await request<DeleteTransactionCommentResponse>({
      method: 'DELETE',
      path: `/api/v1/collaboration/transactions/${encodeURIComponent(transactionId)}/comments/${encodeURIComponent(commentId)}`,
    });
    return res.data;
  },
};
