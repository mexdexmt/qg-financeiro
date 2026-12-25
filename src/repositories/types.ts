import crypto from 'node:crypto';
import type { LedgerDirection } from '../domain/notes-facets';
import { HttpError } from '../http/errors';
import type { CardRepository, ForecastRepository } from './m2-types';
import type { BucketRepository, GoalRepository } from './m3-types';
import type { ProfileRepository } from './m4-types';
import type { FamilyRepository, ImportRepository } from './m5-types';
import type { Phase3aRepositories } from './m6-types';
import type { Phase3bRepositories } from './m7-types';
import type { IamRepository } from './m8-iam-types';
import type { OpenFinanceRepository } from './m9-open-finance-types';
import type { OwnershipFilter } from '../domain/family-collaboration';
import type { ReconciliationRepository } from './m10-reconciliation-types';
import type { CollaborationRepository } from './m11-collaboration-types';

export * from './m2-types';
export * from './m3-types';
export * from './m4-types';
export * from './m5-types';
export * from './m6-types';
export * from './m7-types';
export * from './m8-iam-types';
export * from './m9-open-finance-types';
export * from './m10-reconciliation-types';

export type WorkspaceType = 'PERSONAL' | 'FAMILY';
export type WorkspaceRole = 'OWNER' | 'PARTNER' | 'VIEWER';
export type MembershipStatus = 'ACTIVE' | 'INVITED' | 'REVOKED';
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
export type NormalSide = 'DEBIT' | 'CREDIT';

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string | null;
  readonly displayName: string;
  readonly tokenVersion: number;
  readonly createdAt: string;
}

export interface UserAuthState {
  readonly id: string;
  readonly tokenVersion: number;
}

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly type: WorkspaceType;
  readonly defaultCurrency: string;
  readonly role: WorkspaceRole;
  readonly joinedAt: string;
}

export interface RegisterUserInput {
  readonly email: string;
  readonly passwordHash: string;
  readonly displayName: string;
  readonly allowPublicRegistration: boolean;
}

export interface RegisterUserResult {
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly displayName: string;
    readonly tokenVersion: number;
    readonly createdAt: string;
  };
  readonly defaultWorkspace: {
    readonly id: string;
    readonly name: string;
    readonly type: WorkspaceType;
    readonly defaultCurrency: string;
    readonly role: WorkspaceRole;
  };
}

export interface WorkspaceMembership {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;
}

export interface AccountPocketRecord {
  readonly id: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly allocatedCents: number;
  readonly targetCents: number | null;
  readonly note: string | null;
  readonly sortOrder: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertAccountPocketInput {
  readonly id?: string;
  readonly name: string;
  readonly allocatedCents: number;
  readonly targetCents: number | null;
  readonly note: string | null;
  readonly sortOrder: number;
}

export interface AccountRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly type: AccountType;
  readonly subtype: AccountSubtype;
  readonly currency: string;
  readonly visibility: Visibility;
  readonly isArchived: boolean;
  readonly createdAt: string;
  readonly pockets: readonly AccountPocketRecord[];
}

export interface CreateAccountInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly type: AccountType;
  readonly subtype: AccountSubtype;
  readonly currency: string;
  readonly visibility: Visibility;
}

export interface UpdateAccountInput {
  readonly accountId: string;
  readonly userId: string;
  readonly name?: string;
  readonly subtype?: AccountSubtype;
  readonly visibility?: Visibility;
  readonly pockets?: readonly UpsertAccountPocketInput[];
  readonly ipHash: string | null;
}

export interface ListVisibleAccountsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly type?: AccountType;
  readonly visibility?: Visibility;
  readonly includeArchived: boolean;
}

export interface AccountBalanceResult {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly type: AccountType;
  readonly currency: string;
  readonly normalSide: NormalSide;
  readonly balanceCents: number;
  readonly signedBalanceCents: number;
  readonly entryCount: number;
  readonly asOf: string | null;
  readonly computedAt: string;
}

export interface LedgerEntryRecord {
  readonly id: string;
  readonly accountId: string;
  readonly amountCents: number;
  readonly memo: string | null;
}

export interface LedgerTransactionRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly idempotencyKey: string;
  readonly currency: string;
  readonly effectiveDate: string;
  readonly description: string;
  readonly visibility: Visibility;
  readonly reversalOfTransactionId: string | null;
  readonly createdAt: string;
  readonly entries: readonly LedgerEntryRecord[];
  readonly customDescription?: string | null;
  readonly category?: string | null;
  readonly counterparty?: string | null;
  readonly customDate?: string | null;
  readonly notesCount?: number;
  readonly direction?: LedgerDirection;
}

export interface CreateLedgerEntryInput {
  readonly accountId: string;
  readonly amountCents: number;
  readonly memo: string | null;
}

export interface CreateLedgerTransactionInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly effectiveDate: string;
  readonly description: string;
  readonly visibility: Visibility;
  readonly reversalOfTransactionId: string | null;
  readonly entries: readonly CreateLedgerEntryInput[];
}

export interface CreateLedgerTransactionResult {
  readonly transaction: LedgerTransactionRecord;
  readonly replayed: boolean;
}

export interface ListVisibleTransactionsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly accountId?: string;
  readonly fromDate?: string;
  readonly toDate?: string;
  readonly visibility?: Visibility;
  readonly ownership?: OwnershipFilter;
  readonly direction?: LedgerDirection;
  readonly limit: number;
  readonly offset: number;
}

export interface ListVisibleTransactionsResult {
  readonly workspaceId: string;
  readonly transactions: readonly LedgerTransactionRecord[];
  readonly pagination: {
    readonly limit: number;
    readonly offset: number;
    readonly total: number;
    readonly hasMore: boolean;
  };
}

export interface AuthRepository {
  hasAnyUser(): Promise<boolean>;
  registerUserWithPersonalWorkspace(input: RegisterUserInput): Promise<RegisterUserResult>;
  findUserByEmail(normalizedEmail: string): Promise<UserRecord | null>;
  findUserAuthStateById(userId: string): Promise<UserAuthState | null>;
}

export interface WorkspaceRepository {
  listUserWorkspaces(userId: string): Promise<WorkspaceSummary[]>;
  getActiveMembership(workspaceId: string, userId: string): Promise<WorkspaceMembership | null>;
}

export interface AccountRepository {
  createAccount(input: CreateAccountInput): Promise<AccountRecord>;
  listVisibleAccounts(input: ListVisibleAccountsInput): Promise<AccountRecord[]>;
  updateAccount(input: UpdateAccountInput): Promise<AccountRecord>;
  getAccountBalance(input: {
    readonly accountId: string;
    readonly userId: string;
    readonly asOf: string | null;
  }): Promise<AccountBalanceResult>;
}

export interface LedgerRepository {
  createLedgerTransaction(
    input: CreateLedgerTransactionInput,
  ): Promise<CreateLedgerTransactionResult>;
  listVisibleTransactions(
    input: ListVisibleTransactionsInput,
  ): Promise<ListVisibleTransactionsResult>;
}

export interface M1Repositories {
  readonly auth: AuthRepository;
  readonly workspaces: WorkspaceRepository;
  readonly accounts: AccountRepository;
  readonly ledger: LedgerRepository;
  readonly cards: CardRepository;
  readonly forecast: ForecastRepository;
  readonly buckets: BucketRepository;
  readonly goals: GoalRepository;
  readonly profile: ProfileRepository;
  readonly family: FamilyRepository;
  readonly imports: ImportRepository;
  readonly phase3a: Phase3aRepositories;
  readonly phase3b: Phase3bRepositories;
  readonly iam: IamRepository;
  readonly openFinance: OpenFinanceRepository;
  readonly reconciliation: ReconciliationRepository;
  readonly collaboration: CollaborationRepository;
}

// ============================================================================
// Shared Deterministic Helpers (Canonical Hash, Safe BigInt, Balance, Reversal)
// ============================================================================

export function computeTransactionRequestHash(payload: {
  readonly workspaceId: string;
  readonly effectiveDate: string;
  readonly description: string;
  readonly visibility: Visibility;
  readonly reversalOfTransactionId: string | null;
  readonly entries: readonly CreateLedgerEntryInput[];
}): string {
  const canonical = JSON.stringify({
    workspace_id: payload.workspaceId,
    effective_date: payload.effectiveDate,
    description: payload.description,
    visibility: payload.visibility,
    reversal_of_transaction_id: payload.reversalOfTransactionId,
    entries: payload.entries.map((entry) => ({
      account_id: entry.accountId,
      amount_cents: entry.amountCents,
      memo: entry.memo,
    })),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function parseSafeBigIntCents(
  raw: string | number | bigint,
  fieldName: string,
): number {
  const value = typeof raw === 'bigint' ? raw : BigInt(raw);
  if (value < MIN_SAFE_BIGINT || value > MAX_SAFE_BIGINT) {
    throw new HttpError(
      500,
      'INTERNAL_SERVER_ERROR',
      `Monetary field "${fieldName}" exceeds JavaScript safe integer bounds`,
    );
  }
  const num = Number(value);
  return num === 0 ? 0 : num;
}

export function computeNormalSideBalance(
  accountType: AccountType,
  signedBalanceCents: number,
): { readonly normalSide: NormalSide; readonly balanceCents: number } {
  const isDebitNormal = accountType === 'ASSET' || accountType === 'EXPENSE';
  const rawBalance = isDebitNormal ? signedBalanceCents : -signedBalanceCents;
  return {
    normalSide: isDebitNormal ? 'DEBIT' : 'CREDIT',
    balanceCents: rawBalance === 0 ? 0 : rawBalance,
  };
}

/**
 * Verifies that `candidateEntries` is the exact multiset negation `(accountId, -amountCents)`
 * of `originalEntries` (BR-113 item 4).
 */
export function isExactNegationMultiset(
  originalEntries: ReadonlyArray<{ readonly accountId: string; readonly amountCents: number }>,
  candidateEntries: ReadonlyArray<{ readonly accountId: string; readonly amountCents: number }>,
): boolean {
  if (originalEntries.length !== candidateEntries.length) {
    return false;
  }

  const expectedCounts = new Map<string, number>();
  for (const entry of originalEntries) {
    const key = `${entry.accountId}:${(-entry.amountCents).toString()}`;
    expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
  }

  for (const candidate of candidateEntries) {
    const key = `${candidate.accountId}:${candidate.amountCents.toString()}`;
    const remaining = expectedCounts.get(key);
    if (remaining === undefined || remaining <= 0) {
      return false;
    }
    if (remaining === 1) {
      expectedCounts.delete(key);
    } else {
      expectedCounts.set(key, remaining - 1);
    }
  }

  return expectedCounts.size === 0;
}
