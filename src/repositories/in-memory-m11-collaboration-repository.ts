import crypto from 'node:crypto';
import {
  COLLABORATION_ERROR_CODES,
  matchesOwnershipFilter,
  summarizeReviewInbox,
  type OwnershipFilter,
  type TransactionReactionTag,
  type TransactionReviewStatus,
} from '../domain/family-collaboration';
import type { NoteMetricTargetType } from '../domain/living-notes';
import { deriveTransactionDirection } from '../domain/notes-facets';
import { HttpError } from '../http/errors';
import type {
  InMemoryM4Membership,
  InMemoryM4MutableUser,
  InMemoryM4Workspace,
} from './in-memory-m4-repository';
import type { SecurityAuditAction } from './m4-types';
import {
  sanitizeMetadataString,
  sanitizeNoteContent,
  type FinancialNoteRecord,
  type TransactionMetadataRecord,
} from './m6-types';
import {
  buildWorkspaceMetricCatalog,
  resolveWorkspaceNoteMetrics,
  type LiveMetricsResolverDeps,
} from './m11-living-metrics-helper';
import type {
  BulkUpdateTransactionReviewsInput,
  BulkUpdateTransactionReviewsResult,
  CollaborationRepository,
  CreateTransactionCommentInput,
  CreateTransactionCommentResult,
  DeleteTransactionCommentInput,
  DeleteTransactionCommentResult,
  GetNoteMetricCatalogInput,
  GetNoteMetricCatalogResult,
  ListNoteBacklinksInput,
  ListNoteBacklinksResult,
  ListReviewInboxInput,
  ListReviewInboxResult,
  ListTransactionCommentsInput,
  ListTransactionCommentsResult,
  NoteBacklinkRecord,
  ResolveNoteMetricsInput,
  ResolveNoteMetricsResult,
  ReviewInboxItemRecord,
  TransactionCommentRecord,
  TransactionReviewRecord,
  UpsertTransactionReviewInput,
  WorkspaceMemberPreview,
} from './m11-collaboration-types';
import {
  parseSafeBigIntCents,
  type AccountRecord,
  type LedgerTransactionRecord,
  type WorkspaceMembership,
  type WorkspaceRole,
} from './types';

export interface InMemoryM11SharedState {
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
  readonly getTransactionMetadata: (txId: string) => TransactionMetadataRecord | null;
  readonly listVisibleNoteBacklinks: (input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly targetType: NoteMetricTargetType;
    readonly targetId: string | null;
  }) => FinancialNoteRecord[];
  readonly appendAuditLog: (
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ) => void;
  readonly metricsDeps: LiveMetricsResolverDeps;
}

interface StoredTransactionReview {
  readonly transactionId: string;
  readonly workspaceId: string;
  reviewStatus: TransactionReviewStatus;
  assignedToUserId: string | null;
  reviewedByUserId: string | null;
  reviewedAt: string | null;
  noteHint: string | null;
  readonly createdAt: string;
  updatedAt: string;
}

interface StoredTransactionComment {
  readonly id: string;
  readonly transactionId: string;
  readonly workspaceId: string;
  readonly authorUserId: string;
  readonly body: string;
  readonly reactionTag: TransactionReactionTag | null;
  isActive: boolean;
  readonly createdAt: string;
  updatedAt: string;
}

function assertWriteRole(role: WorkspaceRole, message: string): void {
  if (role === 'VIEWER') {
    throw new HttpError(403, 'INSUFFICIENT_ROLE', message);
  }
}

function computeHeadlineAmountCents(
  entries: ReadonlyArray<{ readonly amountCents: number }>,
  direction: 'inflow' | 'outflow' | 'transfer',
): number {
  let debitBig = 0n;
  for (const e of entries) {
    if (e.amountCents > 0) {
      debitBig += BigInt(e.amountCents);
    }
  }
  const abs = parseSafeBigIntCents(debitBig, 'amount_cents');
  return direction === 'outflow' ? -abs : abs;
}

export function createInMemoryM11CollaborationRepository(
  state: InMemoryM11SharedState,
): CollaborationRepository {
  const reviewsByTxId = new Map<string, StoredTransactionReview>();
  const commentsById = new Map<string, StoredTransactionComment>();

  function requireWorkspace(workspaceId: string, userId: string): {
    readonly ws: InMemoryM4Workspace;
    readonly membership: WorkspaceMembership;
  } {
    const ws = state.workspacesById.get(workspaceId);
    const membership = state.getActiveMembershipSync(workspaceId, userId);
    if (ws === undefined || membership === null) {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    }
    return { ws, membership };
  }

  function displayNameOf(userId: string | null): string | null {
    if (userId === null) {
      return null;
    }
    return state.usersById.get(userId)?.displayName ?? 'Member';
  }

  function hydrateReview(
    txId: string,
    workspaceId: string,
    fallbackIso: string,
  ): TransactionReviewRecord {
    const rev = reviewsByTxId.get(txId);
    if (rev === undefined || rev.workspaceId !== workspaceId) {
      return {
        transaction_id: txId,
        workspace_id: workspaceId,
        review_status: 'NEEDS_REVIEW',
        assigned_to_user_id: null,
        assigned_to_display_name: null,
        reviewed_by_user_id: null,
        reviewed_by_display_name: null,
        reviewed_at: null,
        note_hint: null,
        updated_at: fallbackIso,
      };
    }
    return {
      transaction_id: rev.transactionId,
      workspace_id: rev.workspaceId,
      review_status: rev.reviewStatus,
      assigned_to_user_id: rev.assignedToUserId,
      assigned_to_display_name: displayNameOf(rev.assignedToUserId),
      reviewed_by_user_id: rev.reviewedByUserId,
      reviewed_by_display_name: displayNameOf(rev.reviewedByUserId),
      reviewed_at: rev.reviewedAt,
      note_hint: rev.noteHint,
      updated_at: rev.updatedAt,
    };
  }

  function getActiveCommentsForTx(workspaceId: string, txId: string): StoredTransactionComment[] {
    const list: StoredTransactionComment[] = [];
    for (const c of commentsById.values()) {
      if (c.isActive && c.workspaceId === workspaceId && c.transactionId === txId) {
        list.push(c);
      }
    }
    list.sort((a, b) => {
      if (a.createdAt !== b.createdAt) {
        return a.createdAt.localeCompare(b.createdAt);
      }
      return a.id.localeCompare(b.id);
    });
    return list;
  }

  return {
    async getNoteMetricCatalog(
      input: GetNoteMetricCatalogInput,
    ): Promise<GetNoteMetricCatalogResult> {
      const { ws } = requireWorkspace(input.workspaceId, input.userId);
      if (input.scope === 'family' && ws.type !== 'FAMILY') {
        throw new HttpError(
          422,
          'INVALID_NOTE_SCOPE',
          'Family metric catalog requires a FAMILY workspace',
        );
      }
      return buildWorkspaceMetricCatalog({
        workspaceId: ws.id,
        userId: input.userId,
        scope: input.scope,
        defaultCurrency: ws.defaultCurrency,
        deps: state.metricsDeps,
      });
    },

    async resolveNoteMetrics(
      input: ResolveNoteMetricsInput,
    ): Promise<ResolveNoteMetricsResult> {
      const { ws } = requireWorkspace(input.workspaceId, input.userId);
      if (input.scope === 'family' && ws.type !== 'FAMILY') {
        throw new HttpError(
          422,
          'INVALID_NOTE_SCOPE',
          'Family scope resolution requires a FAMILY workspace',
        );
      }
      return resolveWorkspaceNoteMetrics({
        workspaceId: ws.id,
        userId: input.userId,
        scope: input.scope,
        defaultCurrency: ws.defaultCurrency,
        content: input.content,
        deps: state.metricsDeps,
      });
    },

    async listNoteBacklinks(
      input: ListNoteBacklinksInput,
    ): Promise<ListNoteBacklinksResult> {
      const { ws } = requireWorkspace(input.workspaceId, input.userId);
      const visibleNotes = state.listVisibleNoteBacklinks({
        workspaceId: ws.id,
        userId: input.userId,
        targetType: input.targetType,
        targetId: input.targetId,
      });

      const backlinks: NoteBacklinkRecord[] = visibleNotes.map((n) => ({
        id: n.id,
        workspace_id: n.workspaceId,
        title: n.title,
        scope: n.scope,
        source_type: n.sourceType,
        horizon: n.horizon,
        note_date: n.noteDate,
        author_display_name: n.authorDisplayName,
        updated_at: n.updatedAt,
      }));

      return {
        workspace_id: ws.id,
        target_type: input.targetType,
        target_id: input.targetType === 'networth' ? null : (input.targetId?.toLowerCase() ?? null),
        backlinks,
      };
    },

    async listReviewInbox(input: ListReviewInboxInput): Promise<ListReviewInboxResult> {
      const { ws } = requireWorkspace(input.workspaceId, input.userId);
      const ownership: OwnershipFilter = input.ownership ?? 'all';
      const statusFilter = input.status ?? 'ALL';

      const roleRank: Record<WorkspaceRole, number> = { OWNER: 0, PARTNER: 1, VIEWER: 2 };
      const members: WorkspaceMemberPreview[] = [];
      for (const m of state.membershipsByKey.values()) {
        if (m.workspaceId === ws.id && m.status === 'ACTIVE') {
          members.push({
            user_id: m.userId,
            display_name: displayNameOf(m.userId) ?? 'Member',
            role: m.role,
          });
        }
      }
      members.sort((a, b) => {
        const rDiff = roleRank[a.role] - roleRank[b.role];
        if (rDiff !== 0) return rDiff;
        return a.display_name.localeCompare(b.display_name);
      });

      const statusRank: Record<TransactionReviewStatus, number> = {
        FLAGGED: 0,
        NEEDS_REVIEW: 1,
        REVIEWED: 2,
      };

      const allItems: Array<{ readonly tx: LedgerTransactionRecord; readonly item: ReviewInboxItemRecord }> = [];
      for (const stored of state.transactionsById.values()) {
        const tx = stored.record;
        if (tx.workspaceId !== ws.id) {
          continue;
        }
        if (
          !matchesOwnershipFilter(
            { ownerUserId: tx.ownerUserId, visibility: tx.visibility },
            input.userId,
            ownership,
          )
        ) {
          continue;
        }

        const review = hydrateReview(tx.id, ws.id, tx.createdAt);
        const activeComments = getActiveCommentsForTx(ws.id, tx.id);
        let latestReaction: TransactionReactionTag | null = null;
        for (let i = activeComments.length - 1; i >= 0; i -= 1) {
          const tag = activeComments[i]?.reactionTag ?? null;
          if (tag !== null) {
            latestReaction = tag;
            break;
          }
        }

        const dirEntries = tx.entries
          .map((entry) => {
            const acct = state.accountsById.get(entry.accountId);
            if (acct === undefined) return null;
            return { accountType: acct.type, amountCents: entry.amountCents };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);
        const direction = deriveTransactionDirection(dirEntries);
        const meta = state.getTransactionMetadata(tx.id);

        allItems.push({
          tx,
          item: {
            transaction_id: tx.id,
            workspace_id: tx.workspaceId,
            owner_user_id: tx.ownerUserId,
            owner_display_name: displayNameOf(tx.ownerUserId) ?? 'Member',
            visibility: tx.visibility,
            currency: tx.currency,
            effective_date: tx.effectiveDate,
            description: tx.description,
            custom_description: meta?.customDescription ?? null,
            category: meta?.category ?? null,
            counterparty: meta?.counterparty ?? null,
            direction,
            amount_cents: computeHeadlineAmountCents(dirEntries, direction),
            review_status: review.review_status,
            assigned_to_user_id: review.assigned_to_user_id,
            assigned_to_display_name: review.assigned_to_display_name,
            reviewed_by_user_id: review.reviewed_by_user_id,
            reviewed_by_display_name: review.reviewed_by_display_name,
            reviewed_at: review.reviewed_at,
            note_hint: review.note_hint,
            comments_count: activeComments.length,
            latest_reaction_tag: latestReaction,
          },
        });
      }

      allItems.sort((a, b) => {
        const sDiff = statusRank[a.item.review_status] - statusRank[b.item.review_status];
        if (sDiff !== 0) return sDiff;
        if (a.tx.effectiveDate !== b.tx.effectiveDate) {
          return b.tx.effectiveDate.localeCompare(a.tx.effectiveDate);
        }
        if (a.tx.createdAt !== b.tx.createdAt) {
          return b.tx.createdAt.localeCompare(a.tx.createdAt);
        }
        return b.tx.id.localeCompare(a.tx.id);
      });

      const summary = summarizeReviewInbox(
        allItems.map((entry) => ({
          reviewStatus: entry.item.review_status,
          commentsCount: entry.item.comments_count,
        })),
      );

      const filtered =
        statusFilter === 'ALL'
          ? allItems
          : allItems.filter((entry) => entry.item.review_status === statusFilter);

      const total = filtered.length;
      const page = filtered
        .slice(input.offset, input.offset + input.limit)
        .map((entry) => entry.item);

      return {
        workspace_id: ws.id,
        summary,
        members,
        items: page,
        pagination: {
          limit: input.limit,
          offset: input.offset,
          total,
          has_more: input.offset + page.length < total,
        },
      };
    },

    async upsertTransactionReview(
      input: UpsertTransactionReviewInput,
    ): Promise<TransactionReviewRecord> {
      const { ws, membership } = requireWorkspace(input.workspaceId, input.userId);
      assertWriteRole(membership.role, 'VIEWER members cannot update transaction review status');

      const tx = state.transactionsById.get(input.transactionId)?.record;
      if (
        tx === undefined ||
        tx.workspaceId !== ws.id ||
        (tx.visibility === 'PRIVATE' && tx.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
          'Transaction not found',
        );
      }

      if (input.assignedToUserId !== undefined && input.assignedToUserId !== null) {
        if (tx.visibility === 'PRIVATE' && input.assignedToUserId !== tx.ownerUserId) {
          throw new HttpError(
            422,
            COLLABORATION_ERROR_CODES.VISIBILITY_MISMATCH,
            'Cannot assign a PRIVATE transaction to another workspace member',
          );
        }
        const assigneeMembership = state.getActiveMembershipSync(ws.id, input.assignedToUserId);
        if (assigneeMembership === null) {
          throw new HttpError(
            422,
            COLLABORATION_ERROR_CODES.ASSIGNEE_NOT_FOUND,
            'Assigned user is not an active member of this workspace',
          );
        }
      }

      let cleanHint: string | null | undefined;
      if (input.noteHint !== undefined) {
        if (input.noteHint === null) {
          cleanHint = null;
        } else {
          const sanitized = sanitizeMetadataString(input.noteHint, 200);
          if (sanitized.length === 0) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'note_hint must contain valid non-formula characters',
            );
          }
          cleanHint = sanitized;
        }
      }

      const now = new Date().toISOString();
      const existing = reviewsByTxId.get(tx.id);
      const isReviewed = input.reviewStatus === 'REVIEWED';

      const next: StoredTransactionReview = {
        transactionId: tx.id,
        workspaceId: ws.id,
        reviewStatus: input.reviewStatus,
        assignedToUserId:
          input.assignedToUserId !== undefined
            ? input.assignedToUserId
            : (existing?.assignedToUserId ?? null),
        reviewedByUserId: isReviewed ? input.userId : null,
        reviewedAt: isReviewed ? now : null,
        noteHint: cleanHint !== undefined ? cleanHint : (existing?.noteHint ?? null),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      reviewsByTxId.set(tx.id, next);
      state.appendAuditLog(input.userId, 'TRANSACTION_REVIEW_UPDATED', input.ipHash);

      return hydrateReview(tx.id, ws.id, tx.createdAt);
    },

    async bulkUpdateTransactionReviews(
      input: BulkUpdateTransactionReviewsInput,
    ): Promise<BulkUpdateTransactionReviewsResult> {
      const { ws, membership } = requireWorkspace(input.workspaceId, input.userId);
      assertWriteRole(membership.role, 'VIEWER members cannot bulk-update transaction review status');

      const uniqueTxIds = [...new Set(input.transactionIds)];
      for (const txId of uniqueTxIds) {
        const tx = state.transactionsById.get(txId)?.record;
        if (
          tx === undefined ||
          tx.workspaceId !== ws.id ||
          (tx.visibility === 'PRIVATE' && tx.ownerUserId !== input.userId)
        ) {
          throw new HttpError(
            404,
            COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
            'One or more transactions were not found',
          );
        }
      }

      const now = new Date().toISOString();
      const isReviewed = input.reviewStatus === 'REVIEWED';
      for (const txId of uniqueTxIds) {
        const existing = reviewsByTxId.get(txId);
        reviewsByTxId.set(txId, {
          transactionId: txId,
          workspaceId: ws.id,
          reviewStatus: input.reviewStatus,
          assignedToUserId: existing?.assignedToUserId ?? null,
          reviewedByUserId: isReviewed ? input.userId : null,
          reviewedAt: isReviewed ? now : null,
          noteHint: existing?.noteHint ?? null,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
      }

      state.appendAuditLog(input.userId, 'TRANSACTION_REVIEW_UPDATED', input.ipHash);

      return {
        workspace_id: ws.id,
        review_status: input.reviewStatus,
        updated_count: uniqueTxIds.length,
        transaction_ids: uniqueTxIds,
      };
    },

    async listTransactionComments(
      input: ListTransactionCommentsInput,
    ): Promise<ListTransactionCommentsResult> {
      const tx = state.transactionsById.get(input.transactionId)?.record;
      if (tx === undefined) {
        throw new HttpError(
          404,
          COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
          'Transaction not found',
        );
      }
      const membership = state.getActiveMembershipSync(tx.workspaceId, input.userId);
      if (
        membership === null ||
        (tx.visibility === 'PRIVATE' && tx.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
          'Transaction not found',
        );
      }

      const review = hydrateReview(tx.id, tx.workspaceId, tx.createdAt);
      const comments: TransactionCommentRecord[] = getActiveCommentsForTx(
        tx.workspaceId,
        tx.id,
      ).map((c) => ({
        id: c.id,
        transaction_id: c.transactionId,
        workspace_id: c.workspaceId,
        author_user_id: c.authorUserId,
        author_display_name: displayNameOf(c.authorUserId) ?? 'Member',
        body: c.body,
        reaction_tag: c.reactionTag,
        created_at: c.createdAt,
        updated_at: c.updatedAt,
        can_delete:
          membership.role !== 'VIEWER' &&
          (c.authorUserId === input.userId || membership.role === 'OWNER'),
      }));

      return {
        transaction_id: tx.id,
        workspace_id: tx.workspaceId,
        review,
        comments,
      };
    },

    async createTransactionComment(
      input: CreateTransactionCommentInput,
    ): Promise<CreateTransactionCommentResult> {
      const { ws, membership } = requireWorkspace(input.workspaceId, input.authorUserId);
      assertWriteRole(membership.role, 'VIEWER members cannot post transaction comments');

      const tx = state.transactionsById.get(input.transactionId)?.record;
      if (
        tx === undefined ||
        tx.workspaceId !== ws.id ||
        (tx.visibility === 'PRIVATE' && tx.ownerUserId !== input.authorUserId)
      ) {
        throw new HttpError(
          404,
          COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
          'Transaction not found',
        );
      }

      const cleanBody = sanitizeMetadataString(sanitizeNoteContent(input.body, 500), 500);
      if (cleanBody.length === 0) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Comment body must contain valid non-formula characters',
        );
      }

      const now = new Date().toISOString();
      const stored: StoredTransactionComment = {
        id: crypto.randomUUID(),
        transactionId: tx.id,
        workspaceId: ws.id,
        authorUserId: input.authorUserId,
        body: cleanBody,
        reactionTag: input.reactionTag,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      };
      commentsById.set(stored.id, stored);

      if (input.reactionTag === 'QUESTION' && input.autoFlagOnQuestion) {
        const existingRev = reviewsByTxId.get(tx.id);
        reviewsByTxId.set(tx.id, {
          transactionId: tx.id,
          workspaceId: ws.id,
          reviewStatus: 'FLAGGED',
          assignedToUserId: existingRev?.assignedToUserId ?? null,
          reviewedByUserId: null,
          reviewedAt: null,
          noteHint: existingRev?.noteHint ?? null,
          createdAt: existingRev?.createdAt ?? now,
          updatedAt: now,
        });
      }

      state.appendAuditLog(input.authorUserId, 'TRANSACTION_COMMENT_CREATED', input.ipHash);

      return {
        comment: {
          id: stored.id,
          transaction_id: stored.transactionId,
          workspace_id: stored.workspaceId,
          author_user_id: stored.authorUserId,
          author_display_name: displayNameOf(stored.authorUserId) ?? 'Member',
          body: stored.body,
          reaction_tag: stored.reactionTag,
          created_at: stored.createdAt,
          updated_at: stored.updatedAt,
          can_delete: true,
        },
        review: hydrateReview(tx.id, ws.id, tx.createdAt),
      };
    },

    async deleteTransactionComment(
      input: DeleteTransactionCommentInput,
    ): Promise<DeleteTransactionCommentResult> {
      const comment = commentsById.get(input.commentId);
      if (
        comment === undefined ||
        !comment.isActive ||
        comment.transactionId !== input.transactionId
      ) {
        throw new HttpError(
          404,
          COLLABORATION_ERROR_CODES.COMMENT_NOT_FOUND,
          'Transaction comment not found',
        );
      }

      const tx = state.transactionsById.get(comment.transactionId)?.record;
      const membership = state.getActiveMembershipSync(comment.workspaceId, input.userId);
      if (
        tx === undefined ||
        membership === null ||
        (tx.visibility === 'PRIVATE' && tx.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          COLLABORATION_ERROR_CODES.COMMENT_NOT_FOUND,
          'Transaction comment not found',
        );
      }

      if (membership.role === 'VIEWER') {
        throw new HttpError(403, 'INSUFFICIENT_ROLE', 'VIEWER members cannot delete comments');
      }
      if (comment.authorUserId !== input.userId && membership.role !== 'OWNER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'Only the comment author or workspace OWNER can delete this comment',
        );
      }

      comment.isActive = false;
      comment.updatedAt = new Date().toISOString();
      state.appendAuditLog(input.userId, 'TRANSACTION_COMMENT_DELETED', input.ipHash);

      return {
        deleted: true,
        comment_id: comment.id,
        transaction_id: comment.transactionId,
      };
    },
  };
}
