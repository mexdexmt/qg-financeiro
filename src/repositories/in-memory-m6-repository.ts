import crypto from 'node:crypto';
import {
  parseLiveMetricTokens,
  type NoteMetricTargetType,
  type ParsedNoteMetricToken,
} from '../domain/living-notes';
import { BASIS_POINTS_TOTAL } from '../domain/money';
import {
  FAMILY_PRESET_50_20_22_8,
  filterAndComputeNoteFacets,
  type FilteredNotesResult,
  type NoteHorizon,
  type NoteScope,
  type NoteSourceType,
} from '../domain/notes-facets';
import { HttpError } from '../http/errors';
import type {
  InMemoryM4Membership,
  InMemoryM4MutableUser,
  InMemoryM4Workspace,
} from './in-memory-m4-repository';
import type { BucketRepository, GoalRepository } from './m3-types';
import type { SecurityAuditAction } from './m4-types';
import type { CreateWorkspaceInviteResult, InviteRole } from './m5-types';
import {
  currentUtcIsoDate,
  MAX_NOTE_CONTENT_LENGTH,
  resolveDefaultNoteFormat,
  sanitizeMetadataString,
  sanitizeNoteContent,
  type CreateFamilyWizardInput,
  type CreateFamilyWizardResult,
  type CreateNoteInput,
  type DeleteNoteInput,
  type FamilyWorkspaceSettingsRecord,
  type FinancialNoteRecord,
  type LeaveFamilyInput,
  type LeaveFamilyResult,
  type ListNotesInput,
  type NoteFormat,
  type Phase3aRepositories,
  type TransactionMetadataRecord,
  type UpdateNoteInput,
  type UpsertTransactionMetadataInput,
} from './m6-types';
import type {
  AccountRecord,
  LedgerTransactionRecord,
  Visibility,
  WorkspaceMembership,
} from './types';

export interface InMemoryM6SharedState {
  readonly usersById: Map<string, InMemoryM4MutableUser>;
  readonly workspacesById: Map<string, InMemoryM4Workspace>;
  readonly membershipsByKey: Map<string, InMemoryM4Membership>;
  readonly accountsById: Map<string, AccountRecord & { isArchived: boolean }>;
  readonly transactionsById: Map<
    string,
    { readonly record: LedgerTransactionRecord; readonly requestHash: string }
  >;
  readonly getActiveMembershipSync: (
    workspaceId: string,
    userId: string,
  ) => WorkspaceMembership | null;
  readonly getCardVisibility: (
    cardId: string,
    workspaceId: string,
  ) => { readonly visibility: Visibility; readonly ownerUserId: string } | null;
  readonly buckets: BucketRepository;
  readonly goals: GoalRepository;
  readonly insertPendingInvite: (input: {
    readonly workspaceId: string;
    readonly invitedByUserId: string;
    readonly inviteeEmail: string;
    readonly role: InviteRole;
    readonly expiresInHours: number;
  }) => CreateWorkspaceInviteResult;
  readonly revokeAllPendingInvitesForWorkspace: (workspaceId: string) => void;
  readonly appendAuditLog: (
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ) => void;
}

interface StoredFinancialNote {
  readonly id: string;
  readonly workspaceId: string;
  readonly authorUserId: string;
  readonly scope: NoteScope;
  readonly sourceType: NoteSourceType;
  format: NoteFormat;
  horizon: NoteHorizon | null;
  readonly sourceId: string | null;
  readonly accountId: string | null;
  category: string | null;
  noteDate: string;
  title: string;
  content: string;
  isActive: boolean;
  readonly createdAt: string;
  updatedAt: string;
}

export interface InMemoryM6Bundle {
  readonly phase3a: Phase3aRepositories;
  readonly getTransactionMetadata: (txId: string) => TransactionMetadataRecord | null;
  readonly countVisibleTransactionNotes: (
    workspaceId: string,
    txId: string,
    userId: string,
  ) => number;
  readonly hasConflictingNoteLinksForAccount: (
    accountId: string,
    workspaceId: string,
    accountOwnerUserId: string,
  ) => boolean;
  readonly listVisibleNoteBacklinks: (input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly targetType: NoteMetricTargetType;
    readonly targetId: string | null;
  }) => FinancialNoteRecord[];
}

export function createInMemoryM6Repositories(state: InMemoryM6SharedState): InMemoryM6Bundle {
  const familySettingsByWorkspaceId = new Map<string, FamilyWorkspaceSettingsRecord>();
  const metadataByTransactionId = new Map<string, TransactionMetadataRecord>();
  const notesById = new Map<string, StoredFinancialNote>();
  const noteReferencesByNoteId = new Map<string, readonly ParsedNoteMetricToken[]>();

  const membershipKey = (workspaceId: string, userId: string): string =>
    `${workspaceId}:${userId}`;

  function getActiveMembersForWorkspace(workspaceId: string): InMemoryM4Membership[] {
    const list: InMemoryM4Membership[] = [];
    for (const member of state.membershipsByKey.values()) {
      if (member.workspaceId === workspaceId && member.status === 'ACTIVE') {
        list.push(member);
      }
    }
    return list;
  }

  function isNoteVisibleToUser(note: StoredFinancialNote, userId: string): boolean {
    if (!note.isActive) {
      return false;
    }
    const membership = state.getActiveMembershipSync(note.workspaceId, userId);
    if (membership === null) {
      return false;
    }
    const ws = state.workspacesById.get(note.workspaceId);
    if (ws === undefined) {
      return false;
    }

    if (note.scope === 'personal') {
      if (note.authorUserId !== userId) {
        return false;
      }
    } else {
      if (ws.type !== 'FAMILY') {
        return false;
      }
      const settings = familySettingsByWorkspaceId.get(note.workspaceId);
      if (settings !== undefined && !settings.shareNotes && note.authorUserId !== userId) {
        return false;
      }
    }

    if (note.accountId !== null) {
      const acct = state.accountsById.get(note.accountId);
      if (
        acct === undefined ||
        acct.workspaceId !== note.workspaceId ||
        (acct.visibility === 'PRIVATE' && acct.ownerUserId !== userId)
      ) {
        return false;
      }
    }

    if (note.sourceType === 'transaction') {
      if (note.sourceId === null) {
        return false;
      }
      const tx = state.transactionsById.get(note.sourceId)?.record;
      if (
        tx === undefined ||
        tx.workspaceId !== note.workspaceId ||
        (tx.visibility === 'PRIVATE' && tx.ownerUserId !== userId)
      ) {
        return false;
      }
    } else if (note.sourceType === 'card') {
      if (note.sourceId === null) {
        return false;
      }
      const card = state.getCardVisibility(note.sourceId, note.workspaceId);
      if (card === null || (card.visibility === 'PRIVATE' && card.ownerUserId !== userId)) {
        return false;
      }
    }

    return true;
  }

  function hydrateNote(note: StoredFinancialNote): FinancialNoteRecord {
    const author = state.usersById.get(note.authorUserId);
    const acct = note.accountId !== null ? state.accountsById.get(note.accountId) : undefined;
    return {
      id: note.id,
      workspaceId: note.workspaceId,
      authorUserId: note.authorUserId,
      authorDisplayName: author?.displayName ?? 'Unknown User',
      scope: note.scope,
      sourceType: note.sourceType,
      format: note.format,
      horizon: note.horizon,
      sourceId: note.sourceId,
      accountId: note.accountId,
      accountName: acct !== undefined && acct.workspaceId === note.workspaceId ? acct.name : null,
      category: note.category,
      noteDate: note.noteDate,
      title: note.title,
      content: note.content,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    };
  }

  return {
    getTransactionMetadata(txId: string): TransactionMetadataRecord | null {
      return metadataByTransactionId.get(txId) ?? null;
    },

    countVisibleTransactionNotes(workspaceId: string, txId: string, userId: string): number {
      let count = 0;
      for (const note of notesById.values()) {
        if (
          note.workspaceId === workspaceId &&
          note.sourceType === 'transaction' &&
          note.sourceId === txId &&
          isNoteVisibleToUser(note, userId)
        ) {
          count += 1;
        }
      }
      return count;
    },

    hasConflictingNoteLinksForAccount(
      accountId: string,
      workspaceId: string,
      accountOwnerUserId: string,
    ): boolean {
      for (const note of notesById.values()) {
        if (
          note.isActive &&
          note.workspaceId === workspaceId &&
          note.accountId === accountId &&
          (note.scope === 'family' || note.authorUserId !== accountOwnerUserId)
        ) {
          return true;
        }
      }
      return false;
    },

    listVisibleNoteBacklinks(input: {
      readonly workspaceId: string;
      readonly userId: string;
      readonly targetType: NoteMetricTargetType;
      readonly targetId: string | null;
    }): FinancialNoteRecord[] {
      const normalizedTargetKey =
        input.targetType === 'networth' ? 'networth' : (input.targetId ?? '').toLowerCase();
      const matched: FinancialNoteRecord[] = [];
      for (const note of notesById.values()) {
        if (note.workspaceId !== input.workspaceId || !isNoteVisibleToUser(note, input.userId)) {
          continue;
        }
        const refs = noteReferencesByNoteId.get(note.id) ?? [];
        const hasMatch = refs.some(
          (ref) => ref.targetType === input.targetType && ref.targetKey === normalizedTargetKey,
        );
        if (hasMatch) {
          matched.push(hydrateNote(note));
        }
      }
      matched.sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) {
          return b.updatedAt.localeCompare(a.updatedAt);
        }
        return b.id.localeCompare(a.id);
      });
      return matched;
    },

    phase3a: {
      families: {
        async createFamilyWizard(
          input: CreateFamilyWizardInput,
        ): Promise<CreateFamilyWizardResult> {
          // Validate everything BEFORE mutating any map for atomic rollback parity (INV-601)
          const creator = state.usersById.get(input.ownerUserId);
          if (creator === undefined) {
            throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
          }
          const creatorEmailLower = creator.email.trim().toLowerCase();

          const seenInviteEmails = new Set<string>();
          for (const inv of input.initialInvites) {
            const normalized = inv.email.trim().toLowerCase();
            if (seenInviteEmails.has(normalized)) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                `Duplicate invitation email "${normalized}" in initial_invites`,
              );
            }
            seenInviteEmails.add(normalized);
            if (normalized === creatorEmailLower) {
              throw new HttpError(
                422,
                'SELF_INVITE_FORBIDDEN',
                'Cannot invite your own email address when creating a family workspace',
              );
            }
          }

          if (input.initialSetup.bucketPreset === 'custom') {
            const custom = input.initialSetup.customBuckets;
            if (custom.length < 1 || custom.length > 20) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                'custom_buckets must contain between 1 and 20 items when bucket_preset is "custom"',
              );
            }
            const seenNames = new Set<string>();
            let sumBps = 0;
            for (const b of custom) {
              const lowerName = b.name.trim().toLowerCase();
              if (seenNames.has(lowerName)) {
                throw new HttpError(
                  422,
                  'DUPLICATE_BUCKET_NAME',
                  `Duplicate allocation bucket name "${b.name.trim()}"`,
                );
              }
              seenNames.add(lowerName);
              sumBps += b.targetBps;
            }
            if (sumBps !== BASIS_POINTS_TOTAL) {
              throw new HttpError(
                422,
                'INVALID_BASIS_POINTS_SUM',
                `Custom allocation buckets must sum to exactly ${BASIS_POINTS_TOTAL} bps (got ${sumBps})`,
              );
            }
          }

          let planTitle = '';
          let planContent = '';
          let planCategory: string | null = null;
          if (input.initialSetup.initialPlanNote !== null) {
            planTitle = sanitizeNoteContent(input.initialSetup.initialPlanNote.title, 140);
            planContent = sanitizeNoteContent(
              input.initialSetup.initialPlanNote.content,
              MAX_NOTE_CONTENT_LENGTH,
            );
            planCategory =
              input.initialSetup.initialPlanNote.category !== null
                ? sanitizeMetadataString(input.initialSetup.initialPlanNote.category, 64) || null
                : null;
            if (planTitle.length === 0 || planContent.length === 0) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                'initial_plan_note title and content cannot be empty',
              );
            }
          }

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

          const settings: FamilyWorkspaceSettingsRecord = {
            shareAccounts: input.settings.shareAccounts,
            shareGoals: input.settings.shareGoals,
            shareNotes: input.settings.shareNotes,
            shareCards: input.settings.shareCards,
            membersCanEditPlans: input.settings.membersCanEditPlans,
            updatedAt: now,
          };
          familySettingsByWorkspaceId.set(wsId, settings);

          let accountsCreated = 0;
          if (input.initialSetup.createSharedAccounts) {
            const starterAccounts: ReadonlyArray<{
              readonly name: string;
              readonly type: 'ASSET' | 'INCOME' | 'EXPENSE';
              readonly subtype: 'CHECKING' | 'SALARY' | 'OPERATING_EXPENSE';
            }> = [
              { name: 'Conta Conjunta', type: 'ASSET', subtype: 'CHECKING' },
              { name: 'Receitas da Família', type: 'INCOME', subtype: 'SALARY' },
              { name: 'Despesas da Família', type: 'EXPENSE', subtype: 'OPERATING_EXPENSE' },
            ];
            for (const acct of starterAccounts) {
              const acctId = crypto.randomUUID();
              state.accountsById.set(acctId, {
                id: acctId,
                workspaceId: wsId,
                ownerUserId: input.ownerUserId,
                name: acct.name,
                type: acct.type,
                subtype: acct.subtype,
                currency: input.defaultCurrency,
                visibility: 'SHARED',
                isArchived: false,
                createdAt: now,
                pockets: [],
              });
              accountsCreated += 1;
            }
          }

          let bucketsCreated = 0;
          if (input.initialSetup.bucketPreset === '50_20_22_8') {
            await state.buckets.replaceBuckets({
              workspaceId: wsId,
              ownerUserId: input.ownerUserId,
              visibility: 'SHARED',
              currency: input.defaultCurrency,
              buckets: FAMILY_PRESET_50_20_22_8.map((b) => ({
                name: b.name,
                category: b.category,
                targetBps: b.targetBps,
                linkedAccountId: null,
                sortOrder: b.sortOrder,
              })),
            });
            bucketsCreated = FAMILY_PRESET_50_20_22_8.length;
          } else if (input.initialSetup.bucketPreset === 'custom') {
            await state.buckets.replaceBuckets({
              workspaceId: wsId,
              ownerUserId: input.ownerUserId,
              visibility: 'SHARED',
              currency: input.defaultCurrency,
              buckets: input.initialSetup.customBuckets.map((b, idx) => ({
                name: b.name.trim(),
                category: 'CUSTOM',
                targetBps: b.targetBps,
                linkedAccountId: null,
                sortOrder: idx,
              })),
            });
            bucketsCreated = input.initialSetup.customBuckets.length;
          }

          let goalsCreated = 0;
          if (input.initialSetup.initialGoal !== null) {
            const g = input.initialSetup.initialGoal;
            await state.goals.createGoal({
              workspaceId: wsId,
              ownerUserId: input.ownerUserId,
              name: g.name.trim(),
              currency: input.defaultCurrency,
              targetCents: g.targetCents,
              targetDate: g.targetDate,
              manualCurrentCents: 0,
              monthlyContributionCents: g.monthlyContributionCents,
              allocationBucketId: null,
              linkedAccountId: null,
              visibility: 'SHARED',
              currentMonth: currentUtcIsoDate().slice(0, 7),
            });
            goalsCreated = 1;
          }

          let planNotesCreated = 0;
          if (input.initialSetup.initialPlanNote !== null) {
            const noteId = crypto.randomUUID();
            notesById.set(noteId, {
              id: noteId,
              workspaceId: wsId,
              authorUserId: input.ownerUserId,
              scope: 'family',
              sourceType: 'plan',
              format: 'document',
              horizon: input.initialSetup.initialPlanNote.horizon,
              sourceId: null,
              accountId: null,
              category: planCategory,
              noteDate: currentUtcIsoDate(),
              title: planTitle,
              content: planContent,
              isActive: true,
              createdAt: now,
              updatedAt: now,
            });
            planNotesCreated = 1;
          }

          const invites: CreateWorkspaceInviteResult[] = input.initialInvites.map((inv) =>
            state.insertPendingInvite({
              workspaceId: wsId,
              invitedByUserId: input.ownerUserId,
              inviteeEmail: inv.email,
              role: inv.role,
              expiresInHours: inv.expiresInHours,
            }),
          );

          state.appendAuditLog(input.ownerUserId, 'FAMILY_WIZARD_CREATED', input.ipHash);

          return {
            workspace: {
              id: wsId,
              name: input.name,
              type: 'FAMILY',
              defaultCurrency: input.defaultCurrency,
              role: 'OWNER',
              joinedAt: now,
            },
            settings,
            invites,
            starterSummary: {
              accountsCreated,
              bucketsCreated,
              goalsCreated,
              planNotesCreated,
            },
          };
        },

        async leaveFamily(input: LeaveFamilyInput): Promise<LeaveFamilyResult> {
          const ws = state.workspacesById.get(input.workspaceId);
          const caller = state.getActiveMembershipSync(input.workspaceId, input.userId);
          if (ws === undefined || caller === null) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }

          if (ws.type === 'PERSONAL') {
            throw new HttpError(
              422,
              'PERSONAL_WORKSPACE_PROTECTED',
              'Cannot leave a PERSONAL workspace',
            );
          }

          const activeMembers = getActiveMembersForWorkspace(input.workspaceId);
          const activeTotalMembers = activeMembers.length;
          const activeOwnerCount = activeMembers.filter((m) => m.role === 'OWNER').length;

          if (caller.role === 'OWNER' && activeOwnerCount === 1 && activeTotalMembers > 1) {
            throw new HttpError(
              422,
              'LAST_OWNER_PROTECTED',
              'Cannot leave while other active members remain; transfer ownership or remove members first',
            );
          }

          const memberRecord = state.membershipsByKey.get(
            membershipKey(input.workspaceId, input.userId),
          );
          if (memberRecord !== undefined) {
            memberRecord.status = 'REVOKED';
          }

          if (caller.role === 'OWNER' && activeOwnerCount === 1 && activeTotalMembers === 1) {
            state.revokeAllPendingInvitesForWorkspace(input.workspaceId);
          }

          state.appendAuditLog(input.userId, 'WORKSPACE_MEMBER_REVOKED', input.ipHash);

          return {
            workspaceId: input.workspaceId,
            userId: input.userId,
            status: 'REVOKED',
          };
        },
      },

      ledgerMetadata: {
        async upsertMetadata(
          input: UpsertTransactionMetadataInput,
        ): Promise<TransactionMetadataRecord> {
          const storedTx = state.transactionsById.get(input.transactionId)?.record;
          if (storedTx === undefined) {
            throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found');
          }

          const membership = state.getActiveMembershipSync(storedTx.workspaceId, input.userId);
          if (
            membership === null ||
            (storedTx.visibility === 'PRIVATE' && storedTx.ownerUserId !== input.userId)
          ) {
            throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found');
          }

          if (membership.role === 'VIEWER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'VIEWER members cannot update transaction metadata',
            );
          }

          const existing = metadataByTransactionId.get(storedTx.id);
          const now = new Date().toISOString();
          const next: TransactionMetadataRecord = {
            transactionId: storedTx.id,
            workspaceId: storedTx.workspaceId,
            customDescription:
              input.customDescription !== undefined
                ? input.customDescription
                : (existing?.customDescription ?? null),
            category: input.category !== undefined ? input.category : (existing?.category ?? null),
            counterparty:
              input.counterparty !== undefined
                ? input.counterparty
                : (existing?.counterparty ?? null),
            customDate:
              input.customDate !== undefined ? input.customDate : (existing?.customDate ?? null),
            updatedByUserId: input.userId,
            updatedAt: now,
          };

          metadataByTransactionId.set(storedTx.id, next);
          state.appendAuditLog(input.userId, 'LEDGER_METADATA_UPDATED', input.ipHash);
          return next;
        },
      },

      notes: {
        async listNotesWithFacets(
          input: ListNotesInput,
        ): Promise<FilteredNotesResult<FinancialNoteRecord>> {
          if (input.workspaceId !== undefined) {
            const membership = state.getActiveMembershipSync(input.workspaceId, input.userId);
            if (membership === null) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }
          }

          const visibleNotes: FinancialNoteRecord[] = [];
          for (const note of notesById.values()) {
            if (input.workspaceId !== undefined && note.workspaceId !== input.workspaceId) {
              continue;
            }
            if (!isNoteVisibleToUser(note, input.userId)) {
              continue;
            }
            visibleNotes.push(hydrateNote(note));
          }

          return filterAndComputeNoteFacets(visibleNotes, input);
        },

        async createNote(input: CreateNoteInput): Promise<FinancialNoteRecord> {
          const ws = state.workspacesById.get(input.workspaceId);
          const membership = state.getActiveMembershipSync(input.workspaceId, input.authorUserId);
          if (ws === undefined || membership === null) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }
          if (membership.role === 'VIEWER') {
            throw new HttpError(403, 'INSUFFICIENT_ROLE', 'VIEWER members cannot create notes');
          }
          if (input.scope === 'family' && ws.type !== 'FAMILY') {
            throw new HttpError(
              422,
              'INVALID_NOTE_SCOPE',
              'Family-scoped notes can only be created inside a FAMILY workspace',
            );
          }

          const settings = familySettingsByWorkspaceId.get(input.workspaceId);
          if (
            input.scope === 'family' &&
            input.sourceType === 'plan' &&
            membership.role === 'PARTNER' &&
            settings !== undefined &&
            !settings.membersCanEditPlans
          ) {
            throw new HttpError(
              403,
              'PLAN_EDITING_RESTRICTED',
              'Editing family plans is restricted to workspace owners by family settings',
            );
          }

          if (input.accountId !== null) {
            const acct = state.accountsById.get(input.accountId);
            if (
              acct === undefined ||
              acct.workspaceId !== input.workspaceId ||
              (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.authorUserId)
            ) {
              throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
            }
            if (input.scope === 'family' && acct.visibility === 'PRIVATE') {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'Family-scoped note cannot reference a PRIVATE account',
              );
            }
          }

          if (input.sourceType === 'transaction') {
            const tx =
              input.sourceId !== null ? state.transactionsById.get(input.sourceId)?.record : undefined;
            if (
              tx === undefined ||
              tx.workspaceId !== input.workspaceId ||
              (tx.visibility === 'PRIVATE' && tx.ownerUserId !== input.authorUserId)
            ) {
              throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found');
            }
            if (input.scope === 'family' && tx.visibility === 'PRIVATE') {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'Family-scoped note cannot reference a PRIVATE transaction',
              );
            }
          } else if (input.sourceType === 'card') {
            const card =
              input.sourceId !== null
                ? state.getCardVisibility(input.sourceId, input.workspaceId)
                : null;
            if (
              card === null ||
              (card.visibility === 'PRIVATE' && card.ownerUserId !== input.authorUserId)
            ) {
              throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
            }
            if (input.scope === 'family' && card.visibility === 'PRIVATE') {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'Family-scoped note cannot reference a PRIVATE credit card',
              );
            }
          }

          const now = new Date().toISOString();
          const stored: StoredFinancialNote = {
            id: crypto.randomUUID(),
            workspaceId: input.workspaceId,
            authorUserId: input.authorUserId,
            scope: input.scope,
            sourceType: input.sourceType,
            format: resolveDefaultNoteFormat(input.sourceType, input.format),
            horizon: input.horizon,
            sourceId: input.sourceId,
            accountId: input.accountId,
            category: input.category,
            noteDate: input.noteDate,
            title: input.title,
            content: input.content,
            isActive: true,
            createdAt: now,
            updatedAt: now,
          };

          notesById.set(stored.id, stored);
          noteReferencesByNoteId.set(stored.id, parseLiveMetricTokens(stored.content));
          state.appendAuditLog(input.authorUserId, 'NOTE_CREATED', input.ipHash);
          return hydrateNote(stored);
        },

        async updateNote(input: UpdateNoteInput): Promise<FinancialNoteRecord> {
          const note = notesById.get(input.noteId);
          if (note === undefined || !isNoteVisibleToUser(note, input.userId)) {
            throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found');
          }

          const membership = state.getActiveMembershipSync(note.workspaceId, input.userId);
          if (membership === null) {
            throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found');
          }
          if (membership.role === 'VIEWER') {
            throw new HttpError(403, 'INSUFFICIENT_ROLE', 'VIEWER members cannot edit notes');
          }

          const settings = familySettingsByWorkspaceId.get(note.workspaceId);
          if (note.scope === 'family' && note.sourceType === 'plan') {
            if (
              membership.role === 'PARTNER' &&
              settings !== undefined &&
              !settings.membersCanEditPlans
            ) {
              throw new HttpError(
                403,
                'PLAN_EDITING_RESTRICTED',
                'Editing family plans is restricted to workspace owners by family settings',
              );
            }
          } else if (note.authorUserId !== input.userId && membership.role !== 'OWNER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'Only the note author or workspace OWNER can edit this note',
            );
          }

          if (input.horizon !== undefined) {
            if (note.sourceType !== 'plan' && input.horizon !== null) {
              throw new HttpError(
                422,
                'INVALID_NOTE_HORIZON',
                'horizon can only be set on plan notes',
              );
            }
            if (note.sourceType === 'plan' && input.horizon === null) {
              throw new HttpError(
                422,
                'INVALID_NOTE_HORIZON',
                'plan notes require a valid horizon (1y, 5y, or 10y)',
              );
            }
          }

          if (input.title !== undefined) {
            note.title = input.title;
          }
          if (input.content !== undefined) {
            note.content = input.content;
            noteReferencesByNoteId.set(note.id, parseLiveMetricTokens(note.content));
          }
          if (input.format !== undefined) {
            note.format = input.format;
          }
          if (input.category !== undefined) {
            note.category = input.category;
          }
          if (input.noteDate !== undefined) {
            note.noteDate = input.noteDate;
          }
          if (input.horizon !== undefined) {
            note.horizon = input.horizon;
          }
          note.updatedAt = new Date().toISOString();

          return hydrateNote(note);
        },

        async deleteNote(
          input: DeleteNoteInput,
        ): Promise<{ readonly id: string; readonly isActive: false }> {
          const note = notesById.get(input.noteId);
          if (note === undefined || !isNoteVisibleToUser(note, input.userId)) {
            throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found');
          }

          const membership = state.getActiveMembershipSync(note.workspaceId, input.userId);
          if (membership === null) {
            throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found');
          }
          if (membership.role === 'VIEWER') {
            throw new HttpError(403, 'INSUFFICIENT_ROLE', 'VIEWER members cannot delete notes');
          }

          const settings = familySettingsByWorkspaceId.get(note.workspaceId);
          if (
            note.scope === 'family' &&
            note.sourceType === 'plan' &&
            membership.role === 'PARTNER' &&
            settings !== undefined &&
            !settings.membersCanEditPlans
          ) {
            throw new HttpError(
              403,
              'PLAN_EDITING_RESTRICTED',
              'Deleting family plans is restricted to workspace owners by family settings',
            );
          }

          if (note.authorUserId !== input.userId && membership.role !== 'OWNER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'Only the note author or workspace OWNER can delete this note',
            );
          }

          note.isActive = false;
          note.updatedAt = new Date().toISOString();
          noteReferencesByNoteId.delete(note.id);
          state.appendAuditLog(input.userId, 'NOTE_DELETED', input.ipHash);

          return { id: note.id, isActive: false };
        },
      },
    },
  };
}
