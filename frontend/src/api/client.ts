import type {
  AcceptWorkspaceInviteRequest,
  AcceptWorkspaceInviteResponse,
  Account,
  AccountBalanceResponse,
  AccountType,
  ApiErrorDetail,
  ApiErrorEnvelope,
  ApplySplitRequest,
  ApplySplitResponse,
  CardPurchaseResponse,
  CashflowForecastResponse,
  ChangePasswordRequest,
  ChangePasswordResponse,
  CommitStatementImportRequest,
  CommitStatementImportResponse,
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
  CreateTransactionRequest,
  CreateWorkspaceInviteRequest,
  CreateWorkspaceInviteResponse,
  CreditExitPlanResponse,
  DeleteGoalResponse,
  DeleteNoteResponse,
  DeleteRecurringCashflowResponse,
  GetCardInvoicesResponse,
  GetMeResponse,
  HealthResponse,
  InstallmentPlanStatus,
  JoinFamilyRequest,
  JoinFamilyResponse,
  LeaveFamilyResponse,
  LedgerDirection,
  LedgerTransaction,
  ListAccountsResponse,
  ListBucketsResponse,
  ListCardInstallmentsResponse,
  ListCardsResponse,
  ListCardStatementsResponse,
  ListGoalsResponse,
  ListImportBatchesResponse,
  ListNotesParams,
  ListNotesResponse,
  ListRecurringCashflowsResponse,
  ListTransactionsResponse,
  ListWorkspaceInvitesResponse,
  ListWorkspaceMembersResponse,
  LoginRequest,
  LoginResponse,
  LogoutResponse,
  NoteItem,
  PayStatementRequest,
  PayStatementResponse,
  PreviewSplitRequest,
  PreviewSplitResponse,
  PreviewStatementImportRequest,
  PreviewStatementImportResponse,
  PutContainmentPlanRequest,
  PutCreditExitPlanRequest,
  RecurringCashflowItem,
  RegisterRequest,
  RegisterResponse,
  ReplaceBucketsRequest,
  RevokeWorkspaceInviteResponse,
  RevokeWorkspaceMemberResponse,
  SavingsGoalItem,
  SimulateYieldRequest,
  SimulateYieldResponse,
  StatementStatus,
  TransactionMetadataResponse,
  UpdateAccountRequest,
  UpdateCardAppearanceRequest,
  UpdateCardAppearanceResponse,
  UpdateGoalRequest,
  UpdateMeRequest,
  UpdateMeResponse,
  UpdateNoteRequest,
  UpdatePreferencesRequest,
  UpdateTransactionMetadataRequest,
  UpdateWorkspaceMemberRoleRequest,
  UpdateWorkspaceMemberRoleResponse,
  UserPreferencesResponse,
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

export function setApiAccessToken(token: string | null): void {
  activeAccessToken = token;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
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
}

async function request<T>(options: InternalRequestOptions): Promise<RequestResult<T>> {
  const { method, path, body, auth = true, idempotencyKey } = options;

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
      credentials: 'omit',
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

    if (response.status === 401 && auth && unauthorizedHandler && code !== 'INVALID_CREDENTIALS') {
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
};
