import crypto from 'node:crypto';
import {
  computeRowFingerprint,
  parseCsvStatement,
  parseOfxStatement,
  sanitizeImportDescription,
  StatementImportError,
  type ParsedStatementRow,
} from '../domain/statement-import';
import { HttpError } from '../http/errors';
import type {
  InMemoryM4Membership,
  InMemoryM4MutableUser,
  InMemoryM4Workspace,
} from './in-memory-m4-repository';
import type { SecurityAuditAction } from './m4-types';
import {
  deriveInternalImportLedgerKey,
  generateInviteToken,
  hashInviteToken,
  sanitizeImportFilename,
  type AcceptWorkspaceInviteInput,
  type CommitStatementInput,
  type CommitStatementResult,
  type CreateFamilyWorkspaceInput,
  type CreateWorkspaceInviteInput,
  type CreateWorkspaceInviteResult,
  type FamilyRepository,
  type ImportRepository,
  type InviteRole,
  type InviteStatus,
  type ListImportBatchesInput,
  type PreviewStatementInput,
  type PreviewStatementResult,
  type PreviewStatementRowItem,
  type RemoveWorkspaceMemberInput,
  type RevokeWorkspaceInviteInput,
  type StatementImportBatchRecord,
  type UpdateWorkspaceMemberRoleInput,
  type WorkspaceInviteRecord,
  type WorkspaceMemberDetail,
} from './m5-types';
import {
  computeTransactionRequestHash,
  parseSafeBigIntCents,
  type AccountRecord,
  type LedgerEntryRecord,
  type LedgerTransactionRecord,
  type WorkspaceMembership,
  type WorkspaceRole,
  type WorkspaceSummary,
} from './types';

export interface InMemoryM5SharedState {
  readonly usersById: Map<string, InMemoryM4MutableUser>;
  readonly workspacesById: Map<string, InMemoryM4Workspace>;
  readonly membershipsByKey: Map<string, InMemoryM4Membership>;
  readonly accountsById: Map<string, AccountRecord & { isArchived: boolean }>;
  readonly transactionsById: Map<
    string,
    { readonly record: LedgerTransactionRecord; readonly requestHash: string }
  >;
  readonly transactionIdByIdempotency: Map<string, string>;
  readonly getActiveMembershipSync: (
    workspaceId: string,
    userId: string,
  ) => WorkspaceMembership | null;
  readonly appendAuditLog: (
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ) => void;
}

interface StoredInvite {
  readonly id: string;
  readonly workspaceId: string;
  readonly invitedByUserId: string;
  readonly inviteeEmail: string;
  readonly role: InviteRole;
  readonly tokenHash: string;
  status: InviteStatus;
  expiresAt: string;
  acceptedByUserId: string | null;
  acceptedAt: string | null;
  revokedAt: string | null;
  readonly createdAt: string;
}

interface StoredBatch {
  readonly record: StatementImportBatchRecord;
  readonly ownerUserId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
}

function mapStatementImportError(err: StatementImportError): HttpError {
  if (err.code === 'PAYLOAD_TOO_LARGE') {
    return new HttpError(413, 'PAYLOAD_TOO_LARGE', err.message);
  }
  return new HttpError(422, err.code, err.message);
}

function toInviteRecord(inv: StoredInvite): WorkspaceInviteRecord {
  const effectiveStatus: InviteStatus =
    inv.status === 'PENDING' && Date.parse(inv.expiresAt) <= Date.now() ? 'EXPIRED' : inv.status;
  return {
    id: inv.id,
    workspaceId: inv.workspaceId,
    inviteeEmail: inv.inviteeEmail,
    role: inv.role,
    status: effectiveStatus,
    invitedByUserId: inv.invitedByUserId,
    expiresAt: inv.expiresAt,
    createdAt: inv.createdAt,
    acceptedAt: inv.acceptedAt,
    revokedAt: inv.revokedAt,
  };
}

export function createInMemoryM5Repositories(state: InMemoryM5SharedState): {
  readonly family: FamilyRepository;
  readonly imports: ImportRepository;
  readonly setInviteExpiresAt: (inviteId: string, isoTimestamp: string) => void;
  readonly insertPendingInvite: (input: {
    readonly workspaceId: string;
    readonly invitedByUserId: string;
    readonly inviteeEmail: string;
    readonly role: InviteRole;
    readonly expiresInHours: number;
  }) => CreateWorkspaceInviteResult;
  readonly revokeAllPendingInvitesForWorkspace: (workspaceId: string) => void;
} {
  const invitesById = new Map<string, StoredInvite>();
  const inviteIdByTokenHash = new Map<string, string>();
  const batchesById = new Map<string, StoredBatch>();
  const batchIdByIdempotency = new Map<string, string>();
  const importedFingerprints = new Set<string>(); // `${workspaceId}:${targetAccountId}:${fingerprint}`

  const membershipKey = (workspaceId: string, userId: string): string =>
    `${workspaceId}:${userId}`;

  const batchIdemKey = (
    workspaceId: string,
    ownerUserId: string,
    idempotencyKey: string,
  ): string => `${workspaceId}:${ownerUserId}:${idempotencyKey}`;

  const txIdemKey = (
    workspaceId: string,
    ownerUserId: string,
    idempotencyKey: string,
  ): string => `${workspaceId}:${ownerUserId}:${idempotencyKey}`;

  const fpKey = (workspaceId: string, targetAccountId: string, fingerprint: string): string =>
    `${workspaceId}:${targetAccountId}:${fingerprint}`;

  function getActiveMembersForWorkspace(workspaceId: string): InMemoryM4Membership[] {
    const list: InMemoryM4Membership[] = [];
    for (const member of state.membershipsByKey.values()) {
      if (member.workspaceId === workspaceId && member.status === 'ACTIVE') {
        list.push(member);
      }
    }
    return list;
  }

  return {
    setInviteExpiresAt(inviteId: string, isoTimestamp: string): void {
      const inv = invitesById.get(inviteId);
      if (inv === undefined) {
        throw new Error(`Invite ${inviteId} not found in memory repository`);
      }
      inv.expiresAt = isoTimestamp;
    },

    insertPendingInvite(input: {
      readonly workspaceId: string;
      readonly invitedByUserId: string;
      readonly inviteeEmail: string;
      readonly role: InviteRole;
      readonly expiresInHours: number;
    }): CreateWorkspaceInviteResult {
      const normalizedEmail = input.inviteeEmail.trim().toLowerCase();
      const rawToken = generateInviteToken();
      const tokenHash = hashInviteToken(rawToken);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + input.expiresInHours * 3_600_000).toISOString();

      const stored: StoredInvite = {
        id: crypto.randomUUID(),
        workspaceId: input.workspaceId,
        invitedByUserId: input.invitedByUserId,
        inviteeEmail: normalizedEmail,
        role: input.role,
        tokenHash,
        status: 'PENDING',
        expiresAt,
        acceptedByUserId: null,
        acceptedAt: null,
        revokedAt: null,
        createdAt: nowIso,
      };
      invitesById.set(stored.id, stored);
      inviteIdByTokenHash.set(tokenHash, stored.id);

      return {
        invite: toInviteRecord(stored),
        inviteToken: rawToken,
      };
    },

    revokeAllPendingInvitesForWorkspace(workspaceId: string): void {
      const nowIso = new Date().toISOString();
      for (const inv of invitesById.values()) {
        if (inv.workspaceId === workspaceId && inv.status === 'PENDING') {
          inv.status = 'REVOKED';
          inv.revokedAt = nowIso;
        }
      }
    },

    family: {
      async createFamilyWorkspace(input: CreateFamilyWorkspaceInput): Promise<WorkspaceSummary> {
        const wsId = crypto.randomUUID();
        const now = new Date().toISOString();

        state.workspacesById.set(wsId, {
          id: wsId,
          name: input.name,
          type: 'FAMILY',
          defaultCurrency: input.defaultCurrency,
          createdByUserId: input.ownerUserId,
          createdAt: now,
        });

        state.membershipsByKey.set(membershipKey(wsId, input.ownerUserId), {
          workspaceId: wsId,
          userId: input.ownerUserId,
          role: 'OWNER',
          status: 'ACTIVE',
          joinedAt: now,
        });

        state.appendAuditLog(input.ownerUserId, 'WORKSPACE_CREATED', input.ipHash);

        return {
          id: wsId,
          name: input.name,
          type: 'FAMILY',
          defaultCurrency: input.defaultCurrency,
          role: 'OWNER',
          joinedAt: now,
        };
      },

      async createInvite(input: CreateWorkspaceInviteInput): Promise<CreateWorkspaceInviteResult> {
        const ws = state.workspacesById.get(input.workspaceId);
        const actor = state.getActiveMembershipSync(input.workspaceId, input.invitedByUserId);
        if (ws === undefined || actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (actor.role !== 'OWNER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'Only workspace OWNER members can create invitations',
          );
        }
        if (ws.type !== 'FAMILY') {
          throw new HttpError(
            422,
            'PERSONAL_WORKSPACE_NO_INVITES',
            'Invitations are only allowed for FAMILY workspaces',
          );
        }

        const normalizedEmail = input.inviteeEmail.trim().toLowerCase();
        const nowMs = Date.now();

        // Expire stale pending invites for this email in this workspace
        for (const inv of invitesById.values()) {
          if (
            inv.workspaceId === input.workspaceId &&
            inv.inviteeEmail === normalizedEmail &&
            inv.status === 'PENDING' &&
            Date.parse(inv.expiresAt) <= nowMs
          ) {
            inv.status = 'EXPIRED';
          }
        }

        // Check active member with same email
        for (const member of getActiveMembersForWorkspace(input.workspaceId)) {
          const user = state.usersById.get(member.userId);
          if (user !== undefined && user.email.trim().toLowerCase() === normalizedEmail) {
            throw new HttpError(
              409,
              'MEMBER_ALREADY_EXISTS',
              'User with this email is already an active workspace member',
            );
          }
        }

        // Check unexpired pending invite
        for (const inv of invitesById.values()) {
          if (
            inv.workspaceId === input.workspaceId &&
            inv.inviteeEmail === normalizedEmail &&
            inv.status === 'PENDING'
          ) {
            throw new HttpError(
              409,
              'INVITE_ALREADY_PENDING',
              'An active pending invitation already exists for this email',
            );
          }
        }

        const rawToken = generateInviteToken();
        const tokenHash = hashInviteToken(rawToken);
        const nowIso = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + input.expiresInHours * 3_600_000).toISOString();

        const stored: StoredInvite = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          invitedByUserId: input.invitedByUserId,
          inviteeEmail: normalizedEmail,
          role: input.role,
          tokenHash,
          status: 'PENDING',
          expiresAt,
          acceptedByUserId: null,
          acceptedAt: null,
          revokedAt: null,
          createdAt: nowIso,
        };

        invitesById.set(stored.id, stored);
        inviteIdByTokenHash.set(tokenHash, stored.id);
        state.appendAuditLog(input.invitedByUserId, 'WORKSPACE_INVITE_CREATED', input.ipHash);

        return {
          invite: toInviteRecord(stored),
          inviteToken: rawToken,
        };
      },

      async listInvites(input: {
        readonly workspaceId: string;
        readonly userId: string;
      }): Promise<WorkspaceInviteRecord[]> {
        const actor = state.getActiveMembershipSync(input.workspaceId, input.userId);
        if (actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (actor.role !== 'OWNER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'Only workspace OWNER members can list invitations',
          );
        }

        const matched: WorkspaceInviteRecord[] = [];
        for (const inv of invitesById.values()) {
          if (inv.workspaceId === input.workspaceId) {
            matched.push(toInviteRecord(inv));
          }
        }

        matched.sort((a, b) => {
          if (a.createdAt !== b.createdAt) {
            return b.createdAt.localeCompare(a.createdAt);
          }
          return b.id.localeCompare(a.id);
        });

        return matched;
      },

      async revokeInvite(
        input: RevokeWorkspaceInviteInput,
      ): Promise<{ readonly id: string; readonly status: 'REVOKED' }> {
        const actor = state.getActiveMembershipSync(input.workspaceId, input.userId);
        if (actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (actor.role !== 'OWNER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'Only workspace OWNER members can revoke invitations',
          );
        }

        const inv = invitesById.get(input.inviteId);
        if (inv === undefined || inv.workspaceId !== input.workspaceId) {
          throw new HttpError(404, 'INVITE_NOT_FOUND', 'Invitation not found');
        }

        const isExpired =
          inv.status === 'EXPIRED' ||
          (inv.status === 'PENDING' && Date.parse(inv.expiresAt) <= Date.now());
        if (inv.status !== 'PENDING' || isExpired) {
          throw new HttpError(
            409,
            'INVITE_NOT_PENDING',
            'Only active pending invitations can be revoked',
          );
        }

        inv.status = 'REVOKED';
        inv.revokedAt = new Date().toISOString();
        state.appendAuditLog(input.userId, 'WORKSPACE_INVITE_REVOKED', input.ipHash);

        return { id: inv.id, status: 'REVOKED' };
      },

      async acceptInvite(input: AcceptWorkspaceInviteInput): Promise<WorkspaceSummary> {
        const tokenHash = hashInviteToken(input.token);
        const invId = inviteIdByTokenHash.get(tokenHash);
        const inv = invId !== undefined ? invitesById.get(invId) : undefined;

        if (inv === undefined || inv.status === 'REVOKED' || inv.status === 'ACCEPTED') {
          throw new HttpError(404, 'INVITE_NOT_FOUND', 'Invitation not found');
        }

        if (inv.status === 'EXPIRED' || Date.parse(inv.expiresAt) <= Date.now()) {
          inv.status = 'EXPIRED';
          throw new HttpError(410, 'INVITE_EXPIRED', 'Invitation has expired');
        }

        const user = state.usersById.get(input.userId);
        if (user === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        if (inv.inviteeEmail !== user.email.trim().toLowerCase()) {
          throw new HttpError(
            403,
            'INVITE_EMAIL_MISMATCH',
            'Authenticated account email does not match this invitation',
          );
        }

        const ws = state.workspacesById.get(inv.workspaceId);
        if (ws === undefined) {
          throw new HttpError(404, 'INVITE_NOT_FOUND', 'Invitation not found');
        }

        const now = new Date().toISOString();
        state.membershipsByKey.set(membershipKey(ws.id, input.userId), {
          workspaceId: ws.id,
          userId: input.userId,
          role: inv.role,
          status: 'ACTIVE',
          joinedAt: now,
        });

        inv.status = 'ACCEPTED';
        inv.acceptedByUserId = input.userId;
        inv.acceptedAt = now;
        state.appendAuditLog(input.userId, 'WORKSPACE_INVITE_ACCEPTED', input.ipHash);

        return {
          id: ws.id,
          name: ws.name,
          type: ws.type,
          defaultCurrency: ws.defaultCurrency,
          role: inv.role,
          joinedAt: now,
        };
      },

      async listMembers(input: {
        readonly workspaceId: string;
        readonly userId: string;
      }): Promise<WorkspaceMemberDetail[]> {
        const actor = state.getActiveMembershipSync(input.workspaceId, input.userId);
        if (actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const roleRank = (role: WorkspaceRole): number =>
          role === 'OWNER' ? 0 : role === 'PARTNER' ? 1 : 2;

        const details: WorkspaceMemberDetail[] = [];
        for (const member of getActiveMembersForWorkspace(input.workspaceId)) {
          const user = state.usersById.get(member.userId);
          if (user === undefined) {
            continue;
          }
          details.push({
            userId: member.userId,
            displayName: user.displayName,
            email: user.email,
            role: member.role,
            joinedAt: member.joinedAt,
          });
        }

        details.sort((a, b) => {
          const rankDiff = roleRank(a.role) - roleRank(b.role);
          if (rankDiff !== 0) {
            return rankDiff;
          }
          if (a.joinedAt !== b.joinedAt) {
            return a.joinedAt.localeCompare(b.joinedAt);
          }
          return a.userId.localeCompare(b.userId);
        });

        return details;
      },

      async updateMemberRole(
        input: UpdateWorkspaceMemberRoleInput,
      ): Promise<WorkspaceMemberDetail> {
        const actor = state.getActiveMembershipSync(input.workspaceId, input.actorUserId);
        if (actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (actor.role !== 'OWNER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'Only workspace OWNER members can update member roles',
          );
        }

        const activeMembers = getActiveMembersForWorkspace(input.workspaceId);
        const target = activeMembers.find((m) => m.userId === input.targetUserId);
        if (target === undefined) {
          throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Workspace member not found');
        }

        if (target.role === 'OWNER' && input.role !== 'OWNER') {
          const ownerCount = activeMembers.filter((m) => m.role === 'OWNER').length;
          if (ownerCount <= 1) {
            throw new HttpError(
              422,
              'LAST_OWNER_PROTECTED',
              'Cannot demote the last active OWNER of a workspace',
            );
          }
        }

        target.role = input.role;
        state.appendAuditLog(input.actorUserId, 'WORKSPACE_MEMBER_UPDATED', input.ipHash);

        const user = state.usersById.get(target.userId);
        if (user === undefined) {
          throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Workspace member not found');
        }

        return {
          userId: target.userId,
          displayName: user.displayName,
          email: user.email,
          role: target.role,
          joinedAt: target.joinedAt,
        };
      },

      async removeMember(
        input: RemoveWorkspaceMemberInput,
      ): Promise<{ readonly userId: string; readonly status: 'REVOKED' }> {
        const ws = state.workspacesById.get(input.workspaceId);
        const actor = state.getActiveMembershipSync(input.workspaceId, input.actorUserId);
        if (ws === undefined || actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const isSelfLeave = input.actorUserId === input.targetUserId;
        if (actor.role !== 'OWNER' && !isSelfLeave) {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'Only workspace OWNER members can remove other members',
          );
        }

        if (ws.type === 'PERSONAL') {
          throw new HttpError(
            422,
            'PERSONAL_WORKSPACE_PROTECTED',
            'Cannot remove members from a PERSONAL workspace',
          );
        }

        const activeMembers = getActiveMembersForWorkspace(input.workspaceId);
        const target = activeMembers.find((m) => m.userId === input.targetUserId);
        if (target === undefined) {
          throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Workspace member not found');
        }

        if (target.role === 'OWNER') {
          const ownerCount = activeMembers.filter((m) => m.role === 'OWNER').length;
          if (ownerCount <= 1) {
            throw new HttpError(
              422,
              'LAST_OWNER_PROTECTED',
              'Cannot remove the last active OWNER of a workspace',
            );
          }
        }

        target.status = 'REVOKED';
        state.appendAuditLog(input.actorUserId, 'WORKSPACE_MEMBER_REVOKED', input.ipHash);

        return {
          userId: input.targetUserId,
          status: 'REVOKED',
        };
      },
    },

    imports: {
      async previewStatement(input: PreviewStatementInput): Promise<PreviewStatementResult> {
        const actor = state.getActiveMembershipSync(input.workspaceId, input.userId);
        if (actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (actor.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot import bank statements',
          );
        }

        const acct = state.accountsById.get(input.targetAccountId);
        if (
          acct === undefined ||
          acct.workspaceId !== input.workspaceId ||
          (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.userId)
        ) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Target account not found');
        }
        if (acct.isArchived) {
          throw new HttpError(
            422,
            'ARCHIVED_ACCOUNT',
            'Cannot import bank statement into an archived account',
          );
        }
        if (acct.type !== 'ASSET') {
          throw new HttpError(
            422,
            'INVALID_ACCOUNT_TYPE',
            'target_account_id must reference an ASSET account',
          );
        }

        let parsedRows: ParsedStatementRow[];
        try {
          parsedRows =
            input.format === 'CSV'
              ? parseCsvStatement(input.content)
              : parseOfxStatement(input.content);
        } catch (err) {
          if (err instanceof StatementImportError) {
            throw mapStatementImportError(err);
          }
          throw err;
        }

        const occurrenceCounts = new Map<string, number>();
        const seenInFile = new Set<string>();
        let duplicateRows = 0;
        let totalInflowBig = 0n;
        let totalOutflowBig = 0n;
        const rows: PreviewStatementRowItem[] = [];

        for (const row of parsedRows) {
          const normalizedDesc = row.description.trim().toLowerCase().replace(/\s+/g, ' ');
          const occKey = `${row.effectiveDate}|${row.amountCents}|${normalizedDesc}`;
          const occIdx = occurrenceCounts.get(occKey) ?? 0;
          occurrenceCounts.set(occKey, occIdx + 1);

          const externalFingerprint = computeRowFingerprint(input.targetAccountId, row, occIdx);
          const isDuplicate =
            importedFingerprints.has(
              fpKey(input.workspaceId, input.targetAccountId, externalFingerprint),
            ) || seenInFile.has(externalFingerprint);
          seenInFile.add(externalFingerprint);

          if (isDuplicate) {
            duplicateRows += 1;
          }

          if (row.amountCents > 0) {
            totalInflowBig += BigInt(row.amountCents);
          } else {
            totalOutflowBig += BigInt(-row.amountCents);
          }

          rows.push({
            externalFingerprint,
            effectiveDate: row.effectiveDate,
            amountCents: row.amountCents,
            description: row.description,
            isDuplicate,
            fitid: row.fitid,
          });
        }

        return {
          format: input.format,
          targetAccountId: input.targetAccountId,
          totalRows: rows.length,
          duplicateRows,
          readyRows: rows.length - duplicateRows,
          totalInflowCents: parseSafeBigIntCents(totalInflowBig, 'total_inflow_cents'),
          totalOutflowCents: parseSafeBigIntCents(totalOutflowBig, 'total_outflow_cents'),
          rows,
        };
      },

      async commitStatement(input: CommitStatementInput): Promise<CommitStatementResult> {
        const actor = state.getActiveMembershipSync(input.workspaceId, input.ownerUserId);
        if (actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (actor.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot commit bank statement imports',
          );
        }

        // User-scoped idempotency lookup
        const scopedKey = batchIdemKey(input.workspaceId, input.ownerUserId, input.idempotencyKey);
        const existingBatchId = batchIdByIdempotency.get(scopedKey);
        if (existingBatchId !== undefined) {
          const existing = batchesById.get(existingBatchId);
          if (existing !== undefined) {
            if (existing.requestHash !== input.requestHash) {
              throw new HttpError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with a different import payload',
              );
            }
            return { batch: existing.record, replayed: true };
          }
        }

        const resolveVisibleAccount = (accountId: string, label: string) => {
          const acct = state.accountsById.get(accountId);
          if (
            acct === undefined ||
            acct.workspaceId !== input.workspaceId ||
            (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', `${label} account not found`);
          }
          if (acct.isArchived) {
            throw new HttpError(
              422,
              'ARCHIVED_ACCOUNT',
              `Cannot import using archived ${label.toLowerCase()} account`,
            );
          }
          return acct;
        };

        const targetAcct = resolveVisibleAccount(input.targetAccountId, 'Target');
        const incomeAcct = resolveVisibleAccount(input.defaultIncomeAccountId, 'Default income');
        const expenseAcct = resolveVisibleAccount(
          input.defaultExpenseAccountId,
          'Default expense',
        );

        if (targetAcct.type !== 'ASSET') {
          throw new HttpError(
            422,
            'INVALID_ACCOUNT_TYPE',
            'target_account_id must reference an ASSET account',
          );
        }
        if (incomeAcct.type !== 'INCOME') {
          throw new HttpError(
            422,
            'INVALID_ACCOUNT_TYPE',
            'default_income_account_id must reference an INCOME account',
          );
        }
        if (expenseAcct.type !== 'EXPENSE') {
          throw new HttpError(
            422,
            'INVALID_ACCOUNT_TYPE',
            'default_expense_account_id must reference an EXPENSE account',
          );
        }

        if (
          incomeAcct.currency !== targetAcct.currency ||
          expenseAcct.currency !== targetAcct.currency
        ) {
          throw new HttpError(
            422,
            'CURRENCY_MISMATCH',
            'Target, income, and expense accounts must share the exact same currency',
          );
        }

        if (
          input.visibility === 'SHARED' &&
          (targetAcct.visibility === 'PRIVATE' ||
            incomeAcct.visibility === 'PRIVATE' ||
            expenseAcct.visibility === 'PRIVATE')
        ) {
          throw new HttpError(
            422,
            'VISIBILITY_MISMATCH',
            'SHARED import batch cannot post to PRIVATE accounts',
          );
        }

        const safeFilename = sanitizeImportFilename(input.filename, input.format);
        const seenBatchFps = new Set<string>();
        const rowsToImport: Array<{
          readonly externalFingerprint: string;
          readonly effectiveDate: string;
          readonly amountCents: number;
          readonly description: string;
        }> = [];
        let skippedDuplicatesCount = 0;
        let totalInflowBig = 0n;
        let totalOutflowBig = 0n;

        for (const row of input.rows) {
          const dedupKey = fpKey(input.workspaceId, input.targetAccountId, row.externalFingerprint);
          if (importedFingerprints.has(dedupKey) || seenBatchFps.has(row.externalFingerprint)) {
            skippedDuplicatesCount += 1;
            continue;
          }
          seenBatchFps.add(row.externalFingerprint);

          const cleanDesc = sanitizeImportDescription(row.description) || 'Statement entry';
          rowsToImport.push({
            externalFingerprint: row.externalFingerprint,
            effectiveDate: row.effectiveDate,
            amountCents: row.amountCents,
            description: cleanDesc,
          });

          if (row.amountCents > 0) {
            totalInflowBig += BigInt(row.amountCents);
          } else {
            totalOutflowBig += BigInt(-row.amountCents);
          }
        }

        const batchId = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        const totalInflowCents = parseSafeBigIntCents(totalInflowBig, 'total_inflow_cents');
        const totalOutflowCents = parseSafeBigIntCents(totalOutflowBig, 'total_outflow_cents');

        for (const row of rowsToImport) {
          const entriesInput =
            row.amountCents > 0
              ? [
                  {
                    accountId: targetAcct.id,
                    amountCents: row.amountCents,
                    memo: row.description,
                  },
                  {
                    accountId: incomeAcct.id,
                    amountCents: -row.amountCents,
                    memo: row.description,
                  },
                ]
              : [
                  {
                    accountId: expenseAcct.id,
                    amountCents: -row.amountCents,
                    memo: row.description,
                  },
                  {
                    accountId: targetAcct.id,
                    amountCents: row.amountCents,
                    memo: row.description,
                  },
                ];

          const internalLedgerKey = deriveInternalImportLedgerKey(
            batchId,
            row.externalFingerprint,
          );
          const ledgerRequestHash = computeTransactionRequestHash({
            workspaceId: input.workspaceId,
            effectiveDate: row.effectiveDate,
            description: row.description,
            visibility: input.visibility,
            reversalOfTransactionId: null,
            entries: entriesInput,
          });

          const txId = crypto.randomUUID();
          const entries: LedgerEntryRecord[] = entriesInput.map((entry) => ({
            id: crypto.randomUUID(),
            accountId: entry.accountId,
            amountCents: entry.amountCents,
            memo: entry.memo,
          }));

          const txRecord: LedgerTransactionRecord = {
            id: txId,
            workspaceId: input.workspaceId,
            ownerUserId: input.ownerUserId,
            idempotencyKey: internalLedgerKey,
            currency: targetAcct.currency,
            effectiveDate: row.effectiveDate,
            description: row.description,
            visibility: input.visibility,
            reversalOfTransactionId: null,
            createdAt,
            entries,
          };

          state.transactionsById.set(txId, {
            record: txRecord,
            requestHash: ledgerRequestHash,
          });
          state.transactionIdByIdempotency.set(
            txIdemKey(input.workspaceId, input.ownerUserId, internalLedgerKey),
            txId,
          );
          importedFingerprints.add(
            fpKey(input.workspaceId, input.targetAccountId, row.externalFingerprint),
          );
        }

        const batchRecord: StatementImportBatchRecord = {
          batchId,
          workspaceId: input.workspaceId,
          targetAccountId: input.targetAccountId,
          format: input.format,
          filename: safeFilename,
          visibility: input.visibility,
          importedCount: rowsToImport.length,
          skippedDuplicatesCount,
          totalInflowCents,
          totalOutflowCents,
          createdAt,
        };

        batchesById.set(batchId, {
          record: batchRecord,
          ownerUserId: input.ownerUserId,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
        });
        batchIdByIdempotency.set(scopedKey, batchId);
        state.appendAuditLog(input.ownerUserId, 'STATEMENT_IMPORTED', input.ipHash);

        return { batch: batchRecord, replayed: false };
      },

      async listBatches(input: ListImportBatchesInput): Promise<StatementImportBatchRecord[]> {
        const actor = state.getActiveMembershipSync(input.workspaceId, input.userId);
        if (actor === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const matched: StatementImportBatchRecord[] = [];
        for (const stored of batchesById.values()) {
          const b = stored.record;
          if (b.workspaceId !== input.workspaceId) {
            continue;
          }
          if (b.visibility === 'PRIVATE' && stored.ownerUserId !== input.userId) {
            continue;
          }
          matched.push(b);
        }

        matched.sort((a, b) => {
          if (a.createdAt !== b.createdAt) {
            return b.createdAt.localeCompare(a.createdAt);
          }
          return b.batchId.localeCompare(a.batchId);
        });

        return matched.slice(0, input.limit);
      },
    },
  };
}
