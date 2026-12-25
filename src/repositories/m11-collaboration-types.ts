import type {
  OwnershipFilter,
  ReviewInboxSummary,
  TransactionReactionTag,
  TransactionReviewStatus,
} from '../domain/family-collaboration';
import type {
  NoteDriftAlert,
  NoteMetricTargetType,
  ResolvedNoteMetric,
} from '../domain/living-notes';
import type {
  LedgerDirection,
  NoteHorizon,
  NoteScope,
  NoteSourceType,
} from '../domain/notes-facets';
import type { Visibility, WorkspaceRole } from './types';

// ============================================================================
// Pillar A — Living Financial Notes (Metric Catalog, Resolver & Backlinks)
// ============================================================================

export interface NoteMetricCatalogItem {
  readonly token: string;
  readonly target_type: NoteMetricTargetType;
  readonly target_id: string | null;
  readonly label: string;
  readonly subtitle: string | null;
  readonly currency: string;
  readonly primary_cents: number;
  readonly ratio_bps: number | null;
  readonly visibility: Visibility;
}

export interface GetNoteMetricCatalogInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly scope: NoteScope;
}

export interface GetNoteMetricCatalogResult {
  readonly workspace_id: string;
  readonly currency: string;
  readonly scope: NoteScope;
  readonly networth: NoteMetricCatalogItem;
  readonly accounts: readonly NoteMetricCatalogItem[];
  readonly buckets: readonly NoteMetricCatalogItem[];
  readonly goals: readonly NoteMetricCatalogItem[];
  readonly cards: readonly NoteMetricCatalogItem[];
}

export interface ResolveNoteMetricsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly scope: NoteScope;
  readonly content: string;
}

export interface ResolveNoteMetricsResult {
  readonly workspace_id: string;
  readonly currency: string;
  readonly metrics: readonly ResolvedNoteMetric[];
  readonly stale_alerts: readonly NoteDriftAlert[];
}

export interface NoteBacklinkRecord {
  readonly id: string;
  readonly workspace_id: string;
  readonly title: string;
  readonly scope: NoteScope;
  readonly source_type: NoteSourceType;
  readonly horizon: NoteHorizon | null;
  readonly note_date: string;
  readonly author_display_name: string;
  readonly updated_at: string;
}

export interface ListNoteBacklinksInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly targetType: NoteMetricTargetType;
  readonly targetId: string | null;
}

export interface ListNoteBacklinksResult {
  readonly workspace_id: string;
  readonly target_type: NoteMetricTargetType;
  readonly target_id: string | null;
  readonly backlinks: readonly NoteBacklinkRecord[];
}

// ============================================================================
// Pillar B — Family Collaborative Review Inbox & Transaction Comments
// ============================================================================

export interface WorkspaceMemberPreview {
  readonly user_id: string;
  readonly display_name: string;
  readonly role: WorkspaceRole;
}

export interface ReviewInboxItemRecord {
  readonly transaction_id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly owner_display_name: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly effective_date: string;
  readonly description: string;
  readonly custom_description: string | null;
  readonly category: string | null;
  readonly counterparty: string | null;
  readonly direction: LedgerDirection;
  readonly amount_cents: number;
  readonly review_status: TransactionReviewStatus;
  readonly assigned_to_user_id: string | null;
  readonly assigned_to_display_name: string | null;
  readonly reviewed_by_user_id: string | null;
  readonly reviewed_by_display_name: string | null;
  readonly reviewed_at: string | null;
  readonly note_hint: string | null;
  readonly comments_count: number;
  readonly latest_reaction_tag: TransactionReactionTag | null;
}

export interface ListReviewInboxInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly status?: TransactionReviewStatus | 'ALL';
  readonly ownership?: OwnershipFilter;
  readonly limit: number;
  readonly offset: number;
}

export interface ListReviewInboxResult {
  readonly workspace_id: string;
  readonly summary: ReviewInboxSummary;
  readonly members: readonly WorkspaceMemberPreview[];
  readonly items: readonly ReviewInboxItemRecord[];
  readonly pagination: {
    readonly limit: number;
    readonly offset: number;
    readonly total: number;
    readonly has_more: boolean;
  };
}

export interface UpsertTransactionReviewInput {
  readonly workspaceId: string;
  readonly transactionId: string;
  readonly userId: string;
  readonly reviewStatus: TransactionReviewStatus;
  readonly assignedToUserId?: string | null;
  readonly noteHint?: string | null;
  readonly ipHash: string | null;
}

export interface TransactionReviewRecord {
  readonly transaction_id: string;
  readonly workspace_id: string;
  readonly review_status: TransactionReviewStatus;
  readonly assigned_to_user_id: string | null;
  readonly assigned_to_display_name: string | null;
  readonly reviewed_by_user_id: string | null;
  readonly reviewed_by_display_name: string | null;
  readonly reviewed_at: string | null;
  readonly note_hint: string | null;
  readonly updated_at: string;
}

export interface BulkUpdateTransactionReviewsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly transactionIds: readonly string[];
  readonly reviewStatus: TransactionReviewStatus;
  readonly ipHash: string | null;
}

export interface BulkUpdateTransactionReviewsResult {
  readonly workspace_id: string;
  readonly review_status: TransactionReviewStatus;
  readonly updated_count: number;
  readonly transaction_ids: readonly string[];
}

export interface TransactionCommentRecord {
  readonly id: string;
  readonly transaction_id: string;
  readonly workspace_id: string;
  readonly author_user_id: string;
  readonly author_display_name: string;
  readonly body: string;
  readonly reaction_tag: TransactionReactionTag | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly can_delete: boolean;
}

export interface ListTransactionCommentsInput {
  readonly transactionId: string;
  readonly userId: string;
}

export interface ListTransactionCommentsResult {
  readonly transaction_id: string;
  readonly workspace_id: string;
  readonly review: TransactionReviewRecord;
  readonly comments: readonly TransactionCommentRecord[];
}

export interface CreateTransactionCommentInput {
  readonly workspaceId: string;
  readonly transactionId: string;
  readonly authorUserId: string;
  readonly body: string;
  readonly reactionTag: TransactionReactionTag | null;
  readonly autoFlagOnQuestion: boolean;
  readonly ipHash: string | null;
}

export interface CreateTransactionCommentResult {
  readonly comment: TransactionCommentRecord;
  readonly review: TransactionReviewRecord;
}

export interface DeleteTransactionCommentInput {
  readonly transactionId: string;
  readonly commentId: string;
  readonly userId: string;
  readonly ipHash: string | null;
}

export interface DeleteTransactionCommentResult {
  readonly deleted: true;
  readonly comment_id: string;
  readonly transaction_id: string;
}

export interface CollaborationRepository {
  getNoteMetricCatalog(input: GetNoteMetricCatalogInput): Promise<GetNoteMetricCatalogResult>;
  resolveNoteMetrics(input: ResolveNoteMetricsInput): Promise<ResolveNoteMetricsResult>;
  listNoteBacklinks(input: ListNoteBacklinksInput): Promise<ListNoteBacklinksResult>;

  listReviewInbox(input: ListReviewInboxInput): Promise<ListReviewInboxResult>;
  upsertTransactionReview(input: UpsertTransactionReviewInput): Promise<TransactionReviewRecord>;
  bulkUpdateTransactionReviews(
    input: BulkUpdateTransactionReviewsInput,
  ): Promise<BulkUpdateTransactionReviewsResult>;
  listTransactionComments(
    input: ListTransactionCommentsInput,
  ): Promise<ListTransactionCommentsResult>;
  createTransactionComment(
    input: CreateTransactionCommentInput,
  ): Promise<CreateTransactionCommentResult>;
  deleteTransactionComment(
    input: DeleteTransactionCommentInput,
  ): Promise<DeleteTransactionCommentResult>;
}
