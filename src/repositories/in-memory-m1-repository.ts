import crypto from 'node:crypto';
import { MAX_ACCOUNT_POCKETS } from '../domain/account-pockets';
import { matchesOwnershipFilter } from '../domain/family-collaboration';
import { assertBalancedEntries, DomainMathError } from '../domain/money';
import { deriveTransactionDirection } from '../domain/notes-facets';
import { HttpError } from '../http/errors';
import { createInMemoryM2Repositories } from './in-memory-m2-repository';
import { createInMemoryM3Repositories } from './in-memory-m3-repository';
import { createInMemoryM4Repositories } from './in-memory-m4-repository';
import { createInMemoryM5Repositories } from './in-memory-m5-repository';
import { createInMemoryM6Repositories } from './in-memory-m6-repository';
import { createInMemoryM7Repositories } from './in-memory-m7-repository';
import { createInMemoryM8IamRepository } from './in-memory-m8-iam-repository';
import { createInMemoryM9OpenFinanceRepository } from './in-memory-m9-open-finance-repository';
import { createInMemoryM10ReconciliationRepository } from './in-memory-m10-reconciliation-repository';
import { createInMemoryM11CollaborationRepository } from './in-memory-m11-collaboration-repository';
import {
  computeNormalSideBalance,
  isExactNegationMultiset,
  parseSafeBigIntCents,
  type AccountBalanceResult,
  type AccountPocketRecord,
  type AccountRecord,
  type AccountSubtype,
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
  type UpdateAccountInput,
  type UserAuthState,
  type UserRecord,
  type Visibility,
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
  passwordHash: string | null;
  displayName: string;
  tokenVersion: number;
}

interface MutableAccount extends AccountRecord {
  name: string;
  subtype: AccountSubtype;
  visibility: Visibility;
  isArchived: boolean;
}

interface MutableAccountPocket {
  readonly id: string;
  readonly accountId: string;
  readonly workspaceId: string;
  name: string;
  allocatedCents: number;
  targetCents: number | null;
  note: string | null;
  sortOrder: number;
  isActive: boolean;
  readonly createdAt: string;
  updatedAt: string;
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
  const pocketsById = new Map<string, MutableAccountPocket>();
  const transactionsById = new Map<string, StoredTransaction>();
  const transactionIdByIdempotency = new Map<string, string>();
  const reversedTargetIds = new Set<string>();

  function listActivePocketsForAccount(accountId: string): AccountPocketRecord[] {
    const active: AccountPocketRecord[] = [];
    for (const p of pocketsById.values()) {
      if (p.accountId === accountId && p.isActive) {
        active.push({
          id: p.id,
          accountId: p.accountId,
          workspaceId: p.workspaceId,
          name: p.name,
          allocatedCents: p.allocatedCents,
          targetCents: p.targetCents,
          note: p.note,
          sortOrder: p.sortOrder,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        });
      }
    }
    active.sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) {
        return a.sortOrder - b.sortOrder;
      }
      if (a.createdAt !== b.createdAt) {
        return a.createdAt.localeCompare(b.createdAt);
      }
      return a.id.localeCompare(b.id);
    });
    return active;
  }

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
  const m6 = createInMemoryM6Repositories({
    usersById,
    workspacesById,
    membershipsByKey,
    accountsById,
    transactionsById,
    getActiveMembershipSync,
    getCardVisibility: m2.getCardVisibility,
    buckets: m3.buckets,
    goals: m3.goals,
    insertPendingInvite: m5.insertPendingInvite,
    revokeAllPendingInvitesForWorkspace: m5.revokeAllPendingInvitesForWorkspace,
    appendAuditLog: m4.appendAuditLog,
  });

  const m7 = createInMemoryM7Repositories({
    workspacesById,
    getActiveMembershipSync,
    m2: m2.internalState,
    appendAuditLog: m4.appendAuditLog,
  });

  const m8 = createInMemoryM8IamRepository({
    usersById,
    userIdsByLowerEmail,
    workspacesById,
    membershipsByKey,
    appendAuditLog: m4.appendAuditLog,
  });

  const m9 = createInMemoryM9OpenFinanceRepository({
    workspacesById,
    accountsById,
    transactionsById,
    transactionIdByIdempotency,
    getActiveMembershipSync,
    buckets: m3.buckets,
    notes: m6.phase3a.notes,
    ledgerMetadata: m6.phase3a.ledgerMetadata,
    appendAuditLog: m4.appendAuditLog,
  });

  const m10 = createInMemoryM10ReconciliationRepository({
    workspacesById,
    accountsById,
    transactionsById,
    transactionIdByIdempotency,
    getActiveMembershipSync,
    m2Internal: m2.internalState,
    forecast: m2.forecast,
    buckets: m3.buckets,
    goals: m3.goals,
    getTransactionMetadata: m6.getTransactionMetadata,
    ledgerMetadata: m6.phase3a.ledgerMetadata,
    phase3b: m7,
    openFinance: m9,
    appendAuditLog: m4.appendAuditLog,
  });

  let bundle!: InMemoryM1Repositories;
  const m11 = createInMemoryM11CollaborationRepository({
    usersById,
    workspacesById,
    membershipsByKey,
    accountsById,
    transactionsById,
    getActiveMembershipSync,
    getTransactionMetadata: m6.getTransactionMetadata,
    listVisibleNoteBacklinks: m6.listVisibleNoteBacklinks,
    appendAuditLog: m4.appendAuditLog,
    metricsDeps: {
      accounts: {
        createAccount: (input) => bundle.accounts.createAccount(input),
        listVisibleAccounts: (input) => bundle.accounts.listVisibleAccounts(input),
        updateAccount: (input) => bundle.accounts.updateAccount(input),
        getAccountBalance: (input) => bundle.accounts.getAccountBalance(input),
      },
      buckets: m3.buckets,
      goals: m3.goals,
      cards: m2.cards,
    },
  });

  bundle = {
    cards: m2.cards,
    forecast: m2.forecast,
    buckets: m3.buckets,
    goals: m3.goals,
    profile: m4.profile,
    family: m5.family,
    imports: m5.imports,
    phase3a: m6.phase3a,
    phase3b: m7,
    iam: m8,
    openFinance: m9,
    reconciliation: m10,
    collaboration: m11,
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
          pockets: [],
        };

        accountsById.set(record.id, record);
        return { ...record, pockets: [] };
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
          results.push({ ...acct, pockets: listActivePocketsForAccount(acct.id) });
        }

        results.sort((a, b) => {
          if (a.type !== b.type) return a.type.localeCompare(b.type);
          if (a.name !== b.name) return a.name.localeCompare(b.name);
          return a.id.localeCompare(b.id);
        });

        return results;
      },

      async updateAccount(input: UpdateAccountInput): Promise<AccountRecord> {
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

        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot update accounts',
          );
        }

        if (acct.isArchived) {
          throw new HttpError(422, 'ARCHIVED_ACCOUNT', 'Cannot update an archived account');
        }

        // Validate pockets BEFORE mutating anything for atomic rollback parity
        if (input.pockets !== undefined) {
          if (input.pockets.length > MAX_ACCOUNT_POCKETS) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              `Account cannot have more than ${MAX_ACCOUNT_POCKETS} active pockets`,
            );
          }

          const seenIds = new Set<string>();
          const seenNames = new Set<string>();
          for (const pocket of input.pockets) {
            if (pocket.id !== undefined) {
              if (seenIds.has(pocket.id)) {
                throw new HttpError(
                  400,
                  'VALIDATION_ERROR',
                  `Duplicate pocket id "${pocket.id}" in request`,
                );
              }
              seenIds.add(pocket.id);

              const existingPocket = pocketsById.get(pocket.id);
              if (
                existingPocket === undefined ||
                existingPocket.accountId !== acct.id ||
                existingPocket.workspaceId !== acct.workspaceId
              ) {
                throw new HttpError(404, 'POCKET_NOT_FOUND', 'Account pocket not found');
              }
            }

            const normalizedName = pocket.name.trim().toLowerCase();
            if (seenNames.has(normalizedName)) {
              throw new HttpError(
                422,
                'DUPLICATE_POCKET_NAME',
                `Duplicate active pocket name "${pocket.name.trim()}"`,
              );
            }
            seenNames.add(normalizedName);
          }
        }

        const nextName = input.name ?? acct.name;
        const nextSubtype = input.subtype ?? acct.subtype;
        const nextVisibility = input.visibility ?? acct.visibility;

        // Visibility mutation guard (BR-806)
        if (nextVisibility !== acct.visibility) {
          for (const stored of transactionsById.values()) {
            if (stored.record.workspaceId !== acct.workspaceId) {
              continue;
            }
            if (stored.record.entries.some((entry) => entry.accountId === acct.id)) {
              throw new HttpError(
                422,
                'ACCOUNT_VISIBILITY_LOCKED',
                'Cannot change visibility of an account that already has ledger entries',
              );
            }
          }

          if (acct.visibility === 'SHARED' && nextVisibility === 'PRIVATE') {
            let hasConflictingCard = false;
            for (const card of m2.internalState.cardsById.values()) {
              if (
                card.liabilityAccountId === acct.id &&
                card.workspaceId === acct.workspaceId &&
                (card.visibility !== 'PRIVATE' || card.ownerUserId !== acct.ownerUserId)
              ) {
                hasConflictingCard = true;
                break;
              }
            }

            if (
              hasConflictingCard ||
              m3.hasSharedAccountLinks(acct.id, acct.workspaceId, acct.ownerUserId) ||
              m6.hasConflictingNoteLinksForAccount(acct.id, acct.workspaceId, acct.ownerUserId)
            ) {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'Cannot change account visibility to PRIVATE while linked to shared cards, buckets, goals, or family notes',
              );
            }
          }
        }

        // Duplicate active account name check in target visibility scope
        const normalizedNextName = nextName.trim().toLowerCase();
        for (const other of accountsById.values()) {
          if (other.id === acct.id || other.workspaceId !== acct.workspaceId || other.isArchived) {
            continue;
          }
          if (other.visibility !== nextVisibility) {
            continue;
          }
          if (nextVisibility === 'PRIVATE' && other.ownerUserId !== acct.ownerUserId) {
            continue;
          }
          if (other.name.trim().toLowerCase() === normalizedNextName) {
            throw new HttpError(
              409,
              'ACCOUNT_NAME_CONFLICT',
              'An active account with this name already exists in the selected visibility scope',
            );
          }
        }

        // All validations succeeded — apply mutations atomically
        acct.name = nextName;
        acct.subtype = nextSubtype;
        acct.visibility = nextVisibility;

        if (input.pockets !== undefined) {
          const now = new Date().toISOString();

          // Soft-deactivate all currently active pockets first (zero delete; collision-free swaps)
          for (const existingPocket of pocketsById.values()) {
            if (
              existingPocket.accountId === acct.id &&
              existingPocket.workspaceId === acct.workspaceId &&
              existingPocket.isActive
            ) {
              existingPocket.isActive = false;
              existingPocket.updatedAt = now;
            }
          }

          for (const pocket of input.pockets) {
            if (pocket.id !== undefined) {
              const target = pocketsById.get(pocket.id)!;
              target.name = pocket.name;
              target.allocatedCents = pocket.allocatedCents;
              target.targetCents = pocket.targetCents;
              target.note = pocket.note;
              target.sortOrder = pocket.sortOrder;
              target.isActive = true;
              target.updatedAt = now;
            } else {
              const createdPocket: MutableAccountPocket = {
                id: crypto.randomUUID(),
                accountId: acct.id,
                workspaceId: acct.workspaceId,
                name: pocket.name,
                allocatedCents: pocket.allocatedCents,
                targetCents: pocket.targetCents,
                note: pocket.note,
                sortOrder: pocket.sortOrder,
                isActive: true,
                createdAt: now,
                updatedAt: now,
              };
              pocketsById.set(createdPocket.id, createdPocket);
            }
          }
        }

        m4.appendAuditLog(input.userId, 'ACCOUNT_UPDATED', input.ipHash);
        return { ...acct, pockets: listActivePocketsForAccount(acct.id) };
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
          if (
            input.ownership !== undefined &&
            !matchesOwnershipFilter(
              { ownerUserId: tx.ownerUserId, visibility: tx.visibility },
              input.userId,
              input.ownership,
            )
          ) {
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
          if (input.direction !== undefined) {
            const dirEntries = tx.entries
              .map((entry) => {
                const acct = accountsById.get(entry.accountId);
                if (acct === undefined) {
                  return null;
                }
                return { accountType: acct.type, amountCents: entry.amountCents };
              })
              .filter((item): item is NonNullable<typeof item> => item !== null);
            if (deriveTransactionDirection(dirEntries) !== input.direction) {
              continue;
            }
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
        const page = matched.slice(input.offset, input.offset + input.limit).map((tx) => {
          const sortedEntries = [...tx.entries].sort((a, b) => a.id.localeCompare(b.id));
          const meta = m6.getTransactionMetadata(tx.id);
          const dirEntries = sortedEntries
            .map((entry) => {
              const acct = accountsById.get(entry.accountId);
              if (acct === undefined) {
                return null;
              }
              return { accountType: acct.type, amountCents: entry.amountCents };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null);

          return {
            ...tx,
            entries: sortedEntries,
            customDescription: meta?.customDescription ?? null,
            category: meta?.category ?? null,
            counterparty: meta?.counterparty ?? null,
            customDate: meta?.customDate ?? null,
            notesCount: m6.countVisibleTransactionNotes(input.workspaceId, tx.id, input.userId),
            direction: deriveTransactionDirection(dirEntries),
          };
        });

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
  return bundle;
}
