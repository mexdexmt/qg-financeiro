import crypto from 'node:crypto';
import { assertBalancedEntries, DomainMathError } from '../domain/money';
import { HttpError } from '../http/errors';
import { createInMemoryM2Repositories } from './in-memory-m2-repository';
import { createInMemoryM3Repositories } from './in-memory-m3-repository';
import { createInMemoryM4Repositories } from './in-memory-m4-repository';
import { createInMemoryM5Repositories } from './in-memory-m5-repository';
import {
  computeNormalSideBalance,
  isExactNegationMultiset,
  parseSafeBigIntCents,
  type AccountBalanceResult,
  type AccountRecord,
  type CreateAccountInput,
  type CreateLedgerTransactionInput,
  type CreateLedgerTransactionResult,
  type LedgerEntryRecord,
  type LedgerTransactionRecord,
  type ListVisibleAccountsInput,
  type ListVisibleTransactionsInput,
  type ListVisibleTransactionsResult,
  type M1Repositories,
  type MembershipStatus,
  type RegisterUserInput,
  type RegisterUserResult,
  type SecurityAuditLogRecord,
  type UserAuthState,
  type UserRecord,
  type WorkspaceMembership,
  type WorkspaceRole,
  type WorkspaceSummary,
  type WorkspaceType,
} from './types';

interface StoredWorkspace {
  readonly id: string;
  readonly name: string;
  readonly type: WorkspaceType;
  readonly defaultCurrency: string;
  readonly createdByUserId: string;
  readonly createdAt: string;
}

interface StoredMembership {
  readonly workspaceId: string;
  readonly userId: string;
  role: WorkspaceRole;
  status: MembershipStatus;
  readonly joinedAt: string;
}

interface MutableUser extends UserRecord {
  passwordHash: string;
  displayName: string;
  tokenVersion: number;
}

interface MutableAccount extends AccountRecord {
  isArchived: boolean;
}

interface StoredTransaction {
  readonly record: LedgerTransactionRecord;
  readonly requestHash: string;
}

export interface InMemoryM1Repositories extends M1Repositories {
  /** Test helper: creates a FAMILY (or PERSONAL) workspace owned by `ownerUserId`. */
  createWorkspace(input: {
    readonly name: string;
    readonly type: WorkspaceType;
    readonly ownerUserId: string;
    readonly defaultCurrency?: string;
  }): { readonly id: string; readonly name: string; readonly type: WorkspaceType };
  /** Test helper: adds or updates a member's role/status inside a workspace. */
  setWorkspaceMember(input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly role: WorkspaceRole;
    readonly status?: MembershipStatus;
  }): void;
  /** Test helper: increments `users.token_version` to simulate token revocation / password rotation. */
  incrementUserTokenVersion(userId: string): number;
  /** Test helper: archives or unarchives an account. */
  setAccountArchived(accountId: string, isArchived: boolean): void;
  /** Test helper: archives or unarchives a credit card. */
  setCardArchived(cardId: string, isArchived: boolean): void;
  /** Test helper: returns recorded security audit log entries. */
  getSecurityAuditLogs(userId?: string): readonly SecurityAuditLogRecord[];
  /** Test helper: overrides a workspace invitation expiration timestamp. */
  setInviteExpiresAt(inviteId: string, isoTimestamp: string): void;
}

/**
 * In-memory implementation of `M1Repositories` mirroring every PostgreSQL constraint,
 * visibility boundary, RBAC check, idempotency hash rule, and reversal invariant so
 * HTTP/Auth/BOLA/Ledger suites can run deterministically without Docker.
 */
export function createInMemoryM1Repositories(): InMemoryM1Repositories {
  const usersById = new Map<string, MutableUser>();
  const userIdsByLowerEmail = new Map<string, string>();
  const workspacesById = new Map<string, StoredWorkspace>();
  const membershipsByKey = new Map<string, StoredMembership>();
  const accountsById = new Map<string, MutableAccount>();
  const transactionsById = new Map<string, StoredTransaction>();
  const transactionIdByIdempotency = new Map<string, string>();
  const reversedTargetIds = new Set<string>();

  const membershipKey = (workspaceId: string, userId: string): string =>
    `${workspaceId}:${userId}`;

  const idempotencyScopeKey = (
    workspaceId: string,
    ownerUserId: string,
    idempotencyKey: string,
  ): string => `${workspaceId}:${ownerUserId}:${idempotencyKey}`;

  function getActiveMembershipSync(
    workspaceId: string,
    userId: string,
  ): WorkspaceMembership | null {
    const member = membershipsByKey.get(membershipKey(workspaceId, userId));
    if (member === undefined || member.status !== 'ACTIVE') {
      return null;
    }
    return {
      workspaceId: member.workspaceId,
      userId: member.userId,
      role: member.role,
    };
  }

  const sharedState = {
    workspacesById,
    accountsById,
    transactionsById,
    transactionIdByIdempotency,
    getActiveMembershipSync,
  };
  const m2 = createInMemoryM2Repositories(sharedState);
  const m3 = createInMemoryM3Repositories(sharedState);
  const m4 = createInMemoryM4Repositories({
    usersById,
    workspacesById,
    membershipsByKey,
  });
  const m5 = createInMemoryM5Repositories({
    usersById,
    workspacesById,
    membershipsByKey,
    accountsById,
    transactionsById,
    transactionIdByIdempotency,
    getActiveMembershipSync,
    appendAuditLog: m4.appendAuditLog,
  });

  return {
    cards: m2.cards,
    forecast: m2.forecast,
    buckets: m3.buckets,
    goals: m3.goals,
    profile: m4.profile,
    family: m5.family,
    imports: m5.imports,
    setCardArchived: m2.setCardArchived,
    getSecurityAuditLogs: m4.getSecurityAuditLogs,
    setInviteExpiresAt: m5.setInviteExpiresAt,
    createWorkspace(input) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const ws: StoredWorkspace = {
        id,
        name: input.name,
        type: input.type,
        defaultCurrency: input.defaultCurrency ?? 'BRL',
        createdByUserId: input.ownerUserId,
        createdAt: now,
      };
      workspacesById.set(id, ws);
      membershipsByKey.set(membershipKey(id, input.ownerUserId), {
        workspaceId: id,
        userId: input.ownerUserId,
        role: 'OWNER',
        status: 'ACTIVE',
        joinedAt: now,
      });
      return { id: ws.id, name: ws.name, type: ws.type };
    },

    setWorkspaceMember(input) {
      const key = membershipKey(input.workspaceId, input.userId);
      const existing = membershipsByKey.get(key);
      if (existing !== undefined) {
        existing.role = input.role;
        existing.status = input.status ?? existing.status;
        return;
      }
      membershipsByKey.set(key, {
        workspaceId: input.workspaceId,
        userId: input.userId,
        role: input.role,
        status: input.status ?? 'ACTIVE',
        joinedAt: new Date().toISOString(),
      });
    },

    incrementUserTokenVersion(userId: string): number {
      const user = usersById.get(userId);
      if (user === undefined) {
        throw new Error(`User ${userId} not found in memory repository`);
      }
      user.tokenVersion += 1;
      return user.tokenVersion;
    },

    setAccountArchived(accountId: string, isArchived: boolean): void {
      const acct = accountsById.get(accountId);
      if (acct === undefined) {
        throw new Error(`Account ${accountId} not found in memory repository`);
      }
      acct.isArchived = isArchived;
    },

    auth: {
      async hasAnyUser(): Promise<boolean> {
        return usersById.size > 0;
      },

      async registerUserWithPersonalWorkspace(
        input: RegisterUserInput,
      ): Promise<RegisterUserResult> {
        if (!input.allowPublicRegistration && usersById.size > 0) {
          throw new HttpError(
            403,
            'REGISTRATION_DISABLED',
            'Public registration is disabled on this instance',
          );
        }

        const lowerEmail = input.email.trim().toLowerCase();
        if (userIdsByLowerEmail.has(lowerEmail)) {
          throw new HttpError(
            409,
            'EMAIL_ALREADY_REGISTERED',
            'An account with this email already exists',
          );
        }

        const now = new Date().toISOString();
        const userId = crypto.randomUUID();
        const workspaceId = crypto.randomUUID();

        const user: MutableUser = {
          id: userId,
          email: lowerEmail,
          passwordHash: input.passwordHash,
          displayName: input.displayName,
          tokenVersion: 1,
          createdAt: now,
        };
        usersById.set(userId, user);
        userIdsByLowerEmail.set(lowerEmail, userId);

        workspacesById.set(workspaceId, {
          id: workspaceId,
          name: 'Personal HQ',
          type: 'PERSONAL',
          defaultCurrency: 'BRL',
          createdByUserId: userId,
          createdAt: now,
        });

        membershipsByKey.set(membershipKey(workspaceId, userId), {
          workspaceId,
          userId,
          role: 'OWNER',
          status: 'ACTIVE',
          joinedAt: now,
        });

        return {
          user: {
            id: user.id,
            email: user.email,
            displayName: user.displayName,
            tokenVersion: user.tokenVersion,
            createdAt: user.createdAt,
          },
          defaultWorkspace: {
            id: workspaceId,
            name: 'Personal HQ',
            type: 'PERSONAL',
            defaultCurrency: 'BRL',
            role: 'OWNER',
          },
        };
      },

      async findUserByEmail(normalizedEmail: string): Promise<UserRecord | null> {
        const id = userIdsByLowerEmail.get(normalizedEmail.trim().toLowerCase());
        if (id === undefined) {
          return null;
        }
        const user = usersById.get(id);
        return user ? { ...user } : null;
      },

      async findUserAuthStateById(userId: string): Promise<UserAuthState | null> {
        const user = usersById.get(userId);
        if (user === undefined) {
          return null;
        }
        return {
          id: user.id,
          tokenVersion: user.tokenVersion,
        };
      },
    },

    workspaces: {
      async listUserWorkspaces(userId: string): Promise<WorkspaceSummary[]> {
        const items: WorkspaceSummary[] = [];
        for (const member of membershipsByKey.values()) {
          if (member.userId !== userId || member.status !== 'ACTIVE') {
            continue;
          }
          const ws = workspacesById.get(member.workspaceId);
          if (ws === undefined) {
            continue;
          }
          items.push({
            id: ws.id,
            name: ws.name,
            type: ws.type,
            defaultCurrency: ws.defaultCurrency,
            role: member.role,
            joinedAt: member.joinedAt,
          });
        }

        items.sort((a, b) => {
          const rankA = a.type === 'PERSONAL' ? 0 : 1;
          const rankB = b.type === 'PERSONAL' ? 0 : 1;
          if (rankA !== rankB) {
            return rankA - rankB;
          }
          if (a.joinedAt !== b.joinedAt) {
            return a.joinedAt.localeCompare(b.joinedAt);
          }
          return a.id.localeCompare(b.id);
        });

        return items;
      },

      async getActiveMembership(
        workspaceId: string,
        userId: string,
      ): Promise<WorkspaceMembership | null> {
        return getActiveMembershipSync(workspaceId, userId);
      },
    },

    accounts: {
      async createAccount(input: CreateAccountInput): Promise<AccountRecord> {
        const membership = getActiveMembershipSync(input.workspaceId, input.ownerUserId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot create accounts',
          );
        }

        const normalizedName = input.name.trim().toLowerCase();
        for (const existing of accountsById.values()) {
          if (existing.workspaceId !== input.workspaceId || existing.isArchived) {
            continue;
          }
          if (existing.visibility !== input.visibility) {
            continue;
          }
          if (
            input.visibility === 'PRIVATE' &&
            existing.ownerUserId !== input.ownerUserId
          ) {
            continue;
          }
          if (existing.name.trim().toLowerCase() === normalizedName) {
            throw new HttpError(
              409,
              'ACCOUNT_NAME_CONFLICT',
              'An active account with this name already exists in the selected visibility scope',
            );
          }
        }

        const record: MutableAccount = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          name: input.name,
          type: input.type,
          subtype: input.subtype,
          currency: input.currency,
          visibility: input.visibility,
          isArchived: false,
          createdAt: new Date().toISOString(),
        };

        accountsById.set(record.id, record);
        return { ...record };
      },

      async listVisibleAccounts(input: ListVisibleAccountsInput): Promise<AccountRecord[]> {
        const membership = getActiveMembershipSync(input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const results: AccountRecord[] = [];
        for (const acct of accountsById.values()) {
          if (acct.workspaceId !== input.workspaceId) {
            continue;
          }
          if (!input.includeArchived && acct.isArchived) {
            continue;
          }
          if (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.userId) {
            continue;
          }
          if (input.type !== undefined && acct.type !== input.type) {
            continue;
          }
          if (input.visibility !== undefined && acct.visibility !== input.visibility) {
            continue;
          }
          results.push({ ...acct });
        }

        results.sort((a, b) => {
          if (a.type !== b.type) return a.type.localeCompare(b.type);
          if (a.name !== b.name) return a.name.localeCompare(b.name);
          return a.id.localeCompare(b.id);
        });

        return results;
      },

      async getAccountBalance(input: {
        readonly accountId: string;
        readonly userId: string;
        readonly asOf: string | null;
      }): Promise<AccountBalanceResult> {
        const acct = accountsById.get(input.accountId);
        if (acct === undefined) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
        }

        const membership = getActiveMembershipSync(acct.workspaceId, input.userId);
        if (
          membership === null ||
          (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.userId)
        ) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
        }

        let signedSum = 0n;
        let entryCount = 0;

        for (const stored of transactionsById.values()) {
          if (stored.record.workspaceId !== acct.workspaceId) {
            continue;
          }
          if (input.asOf !== null && stored.record.effectiveDate > input.asOf) {
            continue;
          }
          for (const entry of stored.record.entries) {
            if (entry.accountId === acct.id) {
              signedSum += BigInt(entry.amountCents);
              entryCount += 1;
            }
          }
        }

        const signedBalanceCents = parseSafeBigIntCents(signedSum, 'signed_balance_cents');
        const { normalSide, balanceCents } = computeNormalSideBalance(acct.type, signedBalanceCents);

        return {
          accountId: acct.id,
          workspaceId: acct.workspaceId,
          name: acct.name,
          type: acct.type,
          currency: acct.currency,
          normalSide,
          balanceCents,
          signedBalanceCents,
          entryCount,
          asOf: input.asOf,
          computedAt: new Date().toISOString(),
        };
      },
    },

    ledger: {
      async createLedgerTransaction(
        input: CreateLedgerTransactionInput,
      ): Promise<CreateLedgerTransactionResult> {
        try {
          assertBalancedEntries(
            input.entries.map((entry) => ({
              accountId: entry.accountId,
              amountCents: entry.amountCents,
            })),
          );
        } catch (err) {
          if (err instanceof DomainMathError) {
            if (err.code === 'UNBALANCED_LEDGER_ENTRIES') {
              throw new HttpError(422, 'UNBALANCED_LEDGER_ENTRIES', err.message);
            }
            throw new HttpError(400, 'VALIDATION_ERROR', err.message);
          }
          throw err;
        }

        const membership = getActiveMembershipSync(input.workspaceId, input.ownerUserId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot post ledger transactions',
          );
        }

        // User-scoped idempotency lookup (QG-SEC-004)
        const idemKey = idempotencyScopeKey(
          input.workspaceId,
          input.ownerUserId,
          input.idempotencyKey,
        );
        const existingTxId = transactionIdByIdempotency.get(idemKey);
        if (existingTxId !== undefined) {
          const existing = transactionsById.get(existingTxId);
          if (existing !== undefined) {
            if (existing.requestHash !== input.requestHash) {
              throw new HttpError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with a different transaction payload',
              );
            }
            return { transaction: existing.record, replayed: true };
          }
        }

        const currencies = new Set<string>();
        const uniqueAccountIds = [...new Set(input.entries.map((e) => e.accountId))];

        for (const accountId of uniqueAccountIds) {
          const acct = accountsById.get(accountId);
          if (
            acct === undefined ||
            acct.workspaceId !== input.workspaceId ||
            (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
          }

          if (acct.isArchived) {
            throw new HttpError(
              422,
              'ARCHIVED_ACCOUNT',
              'Cannot post ledger entry to an archived account',
            );
          }

          if (input.visibility === 'SHARED' && acct.visibility === 'PRIVATE') {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'SHARED transaction cannot reference a PRIVATE account',
            );
          }

          currencies.add(acct.currency);
        }

        if (currencies.size !== 1) {
          throw new HttpError(
            422,
            'CURRENCY_MISMATCH',
            'All accounts in a ledger transaction must share the same currency',
          );
        }
        const [txCurrency] = currencies;
        if (txCurrency === undefined) {
          throw new HttpError(422, 'CURRENCY_MISMATCH', 'Unable to determine transaction currency');
        }

        if (input.reversalOfTransactionId !== null) {
          const storedTarget = transactionsById.get(input.reversalOfTransactionId);
          if (
            storedTarget === undefined ||
            storedTarget.record.workspaceId !== input.workspaceId ||
            (storedTarget.record.visibility === 'PRIVATE' &&
              storedTarget.record.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Target transaction not found');
          }

          if (storedTarget.record.reversalOfTransactionId !== null) {
            throw new HttpError(
              422,
              'REVERSAL_OF_REVERSAL_FORBIDDEN',
              'Cannot reverse a transaction that is already a reversal',
            );
          }

          if (reversedTargetIds.has(storedTarget.record.id)) {
            throw new HttpError(
              409,
              'TRANSACTION_ALREADY_REVERSED',
              'Target transaction has already been reversed',
            );
          }

          if (input.visibility !== storedTarget.record.visibility) {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'Reversal visibility must exactly match the target transaction visibility',
            );
          }

          if (txCurrency !== storedTarget.record.currency) {
            throw new HttpError(
              422,
              'CURRENCY_MISMATCH',
              'Reversal currency must match the target transaction currency',
            );
          }

          if (!isExactNegationMultiset(storedTarget.record.entries, input.entries)) {
            throw new HttpError(
              422,
              'INVALID_REVERSAL_ENTRIES',
              'Reversal entries must exactly negate the target transaction entries',
            );
          }
        }

        const txId = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        const entries: LedgerEntryRecord[] = input.entries.map((entry) => ({
          id: crypto.randomUUID(),
          accountId: entry.accountId,
          amountCents: entry.amountCents,
          memo: entry.memo,
        }));

        const record: LedgerTransactionRecord = {
          id: txId,
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          idempotencyKey: input.idempotencyKey,
          currency: txCurrency,
          effectiveDate: input.effectiveDate,
          description: input.description,
          visibility: input.visibility,
          reversalOfTransactionId: input.reversalOfTransactionId,
          createdAt,
          entries,
        };

        transactionsById.set(txId, { record, requestHash: input.requestHash });
        transactionIdByIdempotency.set(idemKey, txId);
        if (input.reversalOfTransactionId !== null) {
          reversedTargetIds.add(input.reversalOfTransactionId);
        }

        return { transaction: record, replayed: false };
      },

      async listVisibleTransactions(
        input: ListVisibleTransactionsInput,
      ): Promise<ListVisibleTransactionsResult> {
        const membership = getActiveMembershipSync(input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        if (input.accountId !== undefined) {
          const acct = accountsById.get(input.accountId);
          if (
            acct === undefined ||
            acct.workspaceId !== input.workspaceId ||
            (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.userId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
          }
        }

        const matched: LedgerTransactionRecord[] = [];
        for (const stored of transactionsById.values()) {
          const tx = stored.record;
          if (tx.workspaceId !== input.workspaceId) {
            continue;
          }
          if (tx.visibility === 'PRIVATE' && tx.ownerUserId !== input.userId) {
            continue;
          }
          if (input.visibility !== undefined && tx.visibility !== input.visibility) {
            continue;
          }
          if (input.fromDate !== undefined && tx.effectiveDate < input.fromDate) {
            continue;
          }
          if (input.toDate !== undefined && tx.effectiveDate > input.toDate) {
            continue;
          }
          if (
            input.accountId !== undefined &&
            !tx.entries.some((entry) => entry.accountId === input.accountId)
          ) {
            continue;
          }
          matched.push(tx);
        }

        matched.sort((a, b) => {
          if (a.effectiveDate !== b.effectiveDate) {
            return b.effectiveDate.localeCompare(a.effectiveDate);
          }
          if (a.createdAt !== b.createdAt) {
            return b.createdAt.localeCompare(a.createdAt);
          }
          return b.id.localeCompare(a.id);
        });

        const total = matched.length;
        const page = matched.slice(input.offset, input.offset + input.limit).map((tx) => ({
          ...tx,
          entries: [...tx.entries].sort((a, b) => a.id.localeCompare(b.id)),
        }));

        return {
          workspaceId: input.workspaceId,
          transactions: page,
          pagination: {
            limit: input.limit,
            offset: input.offset,
            total,
            hasMore: input.offset + page.length < total,
          },
        };
      },
    },
  };
}
