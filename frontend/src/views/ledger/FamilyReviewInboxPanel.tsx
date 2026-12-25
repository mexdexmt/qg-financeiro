import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Flag,
  MessageSquare,
  RotateCcw,
  Send,
  Trash2,
  Users,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type {
  LedgerTransaction,
  ListReviewInboxResponse,
  OwnershipFilter,
  ReviewInboxItem,
  TransactionComment,
  TransactionReactionTag,
  TransactionReview,
  TransactionReviewStatus,
  Workspace,
  WorkspaceMemberPreview,
} from '../../api/types';
import { Badge, type BadgeTone } from '../../components/Badge';
import { ConfirmDeleteModal } from '../../components/ConfirmDeleteModal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { useI18n } from '../../i18n/I18nContext';
import { getCategoryLabel } from '../../lib/categories';

const OWNERSHIP_OPTIONS: readonly OwnershipFilter[] = ['all', 'mine', 'partner', 'shared'];
const REACTION_OPTIONS: readonly TransactionReactionTag[] = [
  'CONFIRMED',
  'QUESTION',
  'SPLIT_50_50',
  'PERSONAL_EXPENSE',
  'HOUSEHOLD_EXPENSE',
];

function reviewStatusTone(status: TransactionReviewStatus): BadgeTone {
  switch (status) {
    case 'FLAGGED':
      return 'danger';
    case 'NEEDS_REVIEW':
      return 'warm';
    case 'REVIEWED':
      return 'neutral';
  }
}

function reactionTone(tag: TransactionReactionTag): BadgeTone {
  switch (tag) {
    case 'QUESTION':
      return 'danger';
    case 'SPLIT_50_50':
    case 'HOUSEHOLD_EXPENSE':
      return 'orange';
    case 'CONFIRMED':
    case 'PERSONAL_EXPENSE':
      return 'neutral';
  }
}

export interface OwnershipFilterPillsProps {
  value: OwnershipFilter;
  onChange: (next: OwnershipFilter) => void;
}

export function OwnershipFilterPills({ value, onChange }: OwnershipFilterPillsProps) {
  const { t } = useI18n();
  return (
    <div
      role="group"
      aria-label={t.familyInbox.ownershipLabel}
      className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1"
    >
      <span className="inline-flex items-center gap-1 px-2 text-[11px] font-semibold text-[var(--text-secondary)]">
        <Users className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
        {t.familyInbox.ownershipLabel}:
      </span>
      {OWNERSHIP_OPTIONS.map((opt) => (
        <button
          key={opt}
          type="button"
          onClick={() => onChange(opt)}
          className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${
            value === opt
              ? 'bg-[#FF5500] text-white shadow-xs'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
          }`}
        >
          {t.familyInbox.ownershipOptions[opt]}
        </button>
      ))}
    </div>
  );
}

export interface FamilyReviewInboxPanelProps {
  workspaceId: string;
  canWrite: boolean;
  ownership: OwnershipFilter;
  refreshTick?: number;
  onSelectTransaction: (transactionId: string) => void;
  onReviewChanged?: () => void;
}

export function FamilyReviewInboxPanel({
  workspaceId,
  canWrite,
  ownership,
  refreshTick = 0,
  onSelectTransaction,
  onReviewChanged,
}: FamilyReviewInboxPanelProps) {
  const { locale, t, formatDate, formatApiError } = useI18n();

  const [statusFilter, setStatusFilter] = useState<'ALL' | TransactionReviewStatus>('NEEDS_REVIEW');
  const [data, setData] = useState<ListReviewInboxResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busyTxId, setBusyTxId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const loadInbox = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.listReviewInbox({
        workspace_id: workspaceId,
        status: statusFilter,
        ownership,
        limit: 50,
        offset: 0,
      });
      setData(res);
      setSelectedIds(new Set());
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, [workspaceId, statusFilter, ownership, formatApiError]);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox, refreshTick]);

  const handleQuickStatus = async (item: ReviewInboxItem, nextStatus: TransactionReviewStatus) => {
    if (!canWrite || busyTxId !== null) {
      return;
    }
    setBusyTxId(item.transaction_id);
    setErrorMsg(null);
    try {
      await api.upsertTransactionReview(item.transaction_id, {
        workspace_id: workspaceId,
        review_status: nextStatus,
      });
      setToast(t.familyInbox.reviewUpdatedToast);
      await loadInbox();
      onReviewChanged?.();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setBusyTxId(null);
    }
  };

  const pendingVisibleIds = useMemo(
    () =>
      (data?.items ?? [])
        .filter((item) => item.review_status !== 'REVIEWED')
        .map((item) => item.transaction_id),
    [data],
  );

  const toggleSelect = (txId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(txId)) {
        next.delete(txId);
      } else {
        next.add(txId);
      }
      return next;
    });
  };

  const handleSelectAllPending = () => {
    if (selectedIds.size === pendingVisibleIds.length && pendingVisibleIds.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(pendingVisibleIds));
    }
  };

  const handleBulkConfirm = async () => {
    if (!canWrite || selectedIds.size === 0 || bulkBusy) {
      return;
    }
    setBulkBusy(true);
    setErrorMsg(null);
    try {
      const res = await api.bulkUpdateTransactionReviews({
        workspace_id: workspaceId,
        transaction_ids: [...selectedIds],
        review_status: 'REVIEWED',
      });
      setToast(t.familyInbox.bulkUpdatedToast(res.updated_count));
      await loadInbox();
      onReviewChanged?.();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setBulkBusy(false);
    }
  };

  const summary = data?.summary;

  return (
    <section className="qg-card space-y-4 rounded-2xl p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-display text-base font-bold text-[var(--text-primary)]">
            {t.familyInbox.inboxTitle}
          </h3>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            {t.familyInbox.inboxSubtitle}
          </p>
        </div>

        {summary ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="danger">
              {t.familyInbox.summaryFlagged}: {summary.flagged_count}
            </Badge>
            <Badge tone="warm">
              {t.familyInbox.summaryNeedsReview}: {summary.needs_review_count}
            </Badge>
            <Badge tone="neutral">
              {t.familyInbox.summaryReviewed}: {summary.reviewed_count}
            </Badge>
            <Badge tone="orange">
              {t.familyInbox.summaryCommented}: {summary.commented_count}
            </Badge>
          </div>
        ) : null}
      </div>

      {/* Status filter tabs & bulk actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'FLAGGED', label: t.familyInbox.statusLabels.FLAGGED },
              { id: 'NEEDS_REVIEW', label: t.familyInbox.statusLabels.NEEDS_REVIEW },
              { id: 'REVIEWED', label: t.familyInbox.statusLabels.REVIEWED },
              { id: 'ALL', label: t.familyInbox.statusAll },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors ${
                statusFilter === tab.id
                  ? 'bg-[#111317] text-white dark:bg-[#FF5500]'
                  : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {canWrite && pendingVisibleIds.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleSelectAllPending}
              className="text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {t.familyInbox.selectAllVisible}
            </button>
            {selectedIds.size > 0 ? (
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => void handleBulkConfirm()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#E04B00] disabled:opacity-60"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {bulkBusy
                  ? t.familyInbox.bulkConfirmingCta
                  : t.familyInbox.bulkConfirmCta(selectedIds.size)}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {toast ? (
        <div className="rounded-xl border border-[#FFD8BF] bg-[var(--accent-soft)] px-3 py-2 text-xs font-medium text-[var(--accent-burnt)]">
          {toast}
        </div>
      ) : null}

      {errorMsg ? (
        <div className="flex items-center gap-2 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-xs text-[#B91C1C]">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {loading ? (
        <div className="space-y-2">
          <div className="h-14 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
          <div className="h-14 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
        </div>
      ) : !data || data.items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-6 text-center">
          <CheckCircle2 className="mx-auto h-7 w-7 text-[var(--accent-primary)]" />
          <p className="mt-2 font-display text-sm font-bold text-[var(--text-primary)]">
            {t.familyInbox.emptyInboxTitle}
          </p>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {t.familyInbox.emptyInboxBody}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {data.items.map((item) => {
            const isChecked = selectedIds.has(item.transaction_id);
            const isBusy = busyTxId === item.transaction_id;
            const label = item.custom_description ?? item.description;

            return (
              <div
                key={item.transaction_id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3 transition-colors hover:border-[#FFD8BF]"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  {canWrite && item.review_status !== 'REVIEWED' ? (
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => toggleSelect(item.transaction_id)}
                      aria-label={label}
                      className="mt-1 h-4 w-4 rounded border-[var(--border-strong)] accent-[#FF5500]"
                    />
                  ) : null}

                  <button
                    type="button"
                    onClick={() => onSelectTransaction(item.transaction_id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                        {label}
                      </span>
                      <Badge tone={reviewStatusTone(item.review_status)}>
                        {t.familyInbox.statusLabels[item.review_status]}
                      </Badge>
                      {item.latest_reaction_tag ? (
                        <Badge tone={reactionTone(item.latest_reaction_tag)}>
                          {t.familyInbox.reactionTags[item.latest_reaction_tag]}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                      <span>{formatDate(item.effective_date)}</span>
                      <span>· {t.familyInbox.ownerBadge(item.owner_display_name)}</span>
                      {item.category ? (
                        <span>· {getCategoryLabel(item.category, locale)}</span>
                      ) : null}
                      {item.comments_count > 0 ? (
                        <span className="inline-flex items-center gap-1 font-semibold text-[var(--accent-burnt)]">
                          <MessageSquare className="h-3 w-3" />
                          {item.comments_count}
                        </span>
                      ) : null}
                    </div>
                  </button>
                </div>

                <div className="flex shrink-0 items-center gap-2.5">
                  <span
                    className={`font-num text-sm font-bold ${
                      item.amount_cents < 0
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--accent-burnt)]'
                    }`}
                  >
                    <MoneyAmount cents={item.amount_cents} currency={item.currency} showSign />
                  </span>

                  {canWrite ? (
                    <div className="flex items-center gap-1">
                      {item.review_status !== 'REVIEWED' ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleQuickStatus(item, 'REVIEWED')}
                          className="inline-flex items-center gap-1 rounded-lg bg-[#FF5500] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#E04B00] disabled:opacity-60"
                        >
                          <Check className="h-3 w-3" />
                          {t.familyInbox.quickConfirmCta}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleQuickStatus(item, 'NEEDS_REVIEW')}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-60"
                        >
                          <RotateCcw className="h-3 w-3" />
                          {t.familyInbox.quickReopenCta}
                        </button>
                      )}
                      {item.review_status !== 'FLAGGED' ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleQuickStatus(item, 'FLAGGED')}
                          title={t.familyInbox.quickFlagCta}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[#FECACA] hover:text-[#DC2626] disabled:opacity-60"
                        >
                          <Flag className="h-3 w-3" />
                          {t.familyInbox.quickFlagCta}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export interface TransactionCollaborationSectionProps {
  transaction: LedgerTransaction;
  workspace: Workspace;
  canWrite: boolean;
  onReviewUpdated?: () => void;
}

/**
 * Collaborative Review & Inline Comments section embedded inside TransactionDetailDrawer.
 */
export function TransactionCollaborationSection({
  transaction,
  workspace,
  canWrite,
  onReviewUpdated,
}: TransactionCollaborationSectionProps) {
  const { t, formatDate, formatApiError } = useI18n();

  const [review, setReview] = useState<TransactionReview | null>(null);
  const [comments, setComments] = useState<TransactionComment[]>([]);
  const [members, setMembers] = useState<WorkspaceMemberPreview[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [savingReview, setSavingReview] = useState(false);
  const [commentBody, setCommentBody] = useState('');
  const [reactionTag, setReactionTag] = useState<TransactionReactionTag | ''>('');
  const [autoFlagOnQuestion, setAutoFlagOnQuestion] = useState(true);
  const [postingComment, setPostingComment] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<TransactionComment | null>(null);
  const [deletingComment, setDeletingComment] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const loadThread = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [threadRes, inboxRes] = await Promise.all([
        api.listTransactionComments(transaction.id),
        workspace.type === 'FAMILY'
          ? api.listReviewInbox({
              workspace_id: workspace.id,
              status: 'ALL',
              limit: 1,
              offset: 0,
            })
          : Promise.resolve(null),
      ]);
      setReview(threadRes.review);
      setComments(threadRes.comments);
      if (inboxRes) {
        setMembers(inboxRes.members);
      } else {
        setMembers([]);
      }
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, [transaction.id, workspace.id, workspace.type, formatApiError]);

  useEffect(() => {
    setFeedback(null);
    setCommentBody('');
    setReactionTag('');
    setDeleteTarget(null);
    void loadThread();
  }, [loadThread]);

  const handleChangeReview = async (
    nextStatus: TransactionReviewStatus,
    nextAssignee?: string | null,
  ) => {
    if (!canWrite || savingReview) {
      return;
    }
    setSavingReview(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await api.upsertTransactionReview(transaction.id, {
        workspace_id: workspace.id,
        review_status: nextStatus,
        ...(nextAssignee !== undefined ? { assigned_to_user_id: nextAssignee } : {}),
      });
      setReview(res.review);
      setFeedback(t.familyInbox.reviewUpdatedToast);
      onReviewUpdated?.();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSavingReview(false);
    }
  };

  const handlePostComment = async (e: FormEvent) => {
    e.preventDefault();
    if (!canWrite || postingComment) {
      return;
    }
    const trimmed = commentBody.trim();
    if (!trimmed) {
      return;
    }
    setPostingComment(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await api.createTransactionComment(transaction.id, {
        workspace_id: workspace.id,
        body: trimmed,
        reaction_tag: reactionTag || null,
        auto_flag_on_question: reactionTag === 'QUESTION' ? autoFlagOnQuestion : false,
      });
      setComments((prev) => [...prev, res.comment]);
      setReview(res.review);
      setCommentBody('');
      setReactionTag('');
      setFeedback(t.familyInbox.commentPostedToast);
      onReviewUpdated?.();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setPostingComment(false);
    }
  };

  const handleConfirmDeleteComment = async () => {
    if (!deleteTarget || deletingComment) {
      return;
    }
    setDeletingComment(true);
    setDeleteError(null);
    try {
      await api.deleteTransactionComment(transaction.id, deleteTarget.id);
      setComments((prev) => prev.filter((c) => c.id !== deleteTarget.id));
      setDeleteTarget(null);
      setFeedback(t.familyInbox.commentDeletedToast);
      onReviewUpdated?.();
    } catch (err) {
      setDeleteError(formatApiError(err));
    } finally {
      setDeletingComment(false);
    }
  };

  return (
    <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/45 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <MessageSquare className="h-4 w-4 text-[var(--accent-primary)]" />
          <h4 className="font-display text-sm font-bold text-[var(--text-primary)]">
            {t.familyInbox.drawerSectionTitle}
          </h4>
        </div>
        {review ? (
          <Badge tone={reviewStatusTone(review.review_status)}>
            {t.familyInbox.statusLabels[review.review_status]}
          </Badge>
        ) : null}
      </div>

      {loading ? (
        <div className="h-16 animate-pulse rounded-xl bg-[var(--bg-surface)]" />
      ) : (
        <>
          {/* Review Status Switcher */}
          <div className="space-y-2">
            <p className="text-[11px] font-semibold text-[var(--text-secondary)]">
              {t.familyInbox.drawerStatusLabel}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {(['NEEDS_REVIEW', 'REVIEWED', 'FLAGGED'] as const).map((st) => {
                const active = review?.review_status === st;
                return (
                  <button
                    key={st}
                    type="button"
                    disabled={!canWrite || savingReview}
                    onClick={() => void handleChangeReview(st)}
                    className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-60 ${
                      active
                        ? st === 'FLAGGED'
                          ? 'bg-[#DC2626] text-white'
                          : 'bg-[#FF5500] text-white'
                        : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t.familyInbox.statusLabels[st]}
                  </button>
                );
              })}
            </div>

            {workspace.type === 'FAMILY' &&
            transaction.visibility === 'SHARED' &&
            members.length > 1 ? (
              <div className="pt-1">
                <label className="block text-[11px] font-semibold text-[var(--text-secondary)]">
                  {t.familyInbox.drawerAssigneeLabel}
                </label>
                <select
                  value={review?.assigned_to_user_id ?? ''}
                  disabled={!canWrite || savingReview}
                  onChange={(e) =>
                    void handleChangeReview(
                      review?.review_status ?? 'NEEDS_REVIEW',
                      e.target.value || null,
                    )
                  }
                  className="qg-input mt-1 w-full text-xs"
                >
                  <option value="">{t.familyInbox.drawerAssigneeNone}</option>
                  {members.map((m) => (
                    <option key={m.user_id} value={m.user_id}>
                      {m.display_name} ({m.role})
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {review?.reviewed_by_display_name && review.reviewed_at ? (
              <p className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                <Clock className="h-3 w-3" />
                {t.familyInbox.drawerReviewedBy(
                  review.reviewed_by_display_name,
                  formatDate(review.reviewed_at.slice(0, 10)),
                )}
              </p>
            ) : null}
          </div>

          {feedback ? (
            <div className="rounded-xl border border-[#FFD8BF] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent-burnt)]">
              {feedback}
            </div>
          ) : null}

          {errorMsg ? (
            <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-1.5 text-xs text-[#B91C1C]">
              {errorMsg}
            </div>
          ) : null}

          {/* Comments Thread */}
          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <p className="text-xs font-bold text-[var(--text-primary)]">
              {t.familyInbox.commentsHeading(comments.length)}
            </p>

            {comments.length === 0 ? (
              <p className="text-xs text-[var(--text-secondary)]">
                {t.familyInbox.commentsEmpty}
              </p>
            ) : (
              <div className="space-y-2">
                {comments.map((comment) => (
                  <div
                    key={comment.id}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-bold text-[var(--text-primary)]">
                          {comment.author_display_name}
                        </span>
                        {comment.reaction_tag ? (
                          <Badge tone={reactionTone(comment.reaction_tag)}>
                            {t.familyInbox.reactionTags[comment.reaction_tag]}
                          </Badge>
                        ) : null}
                        <span className="text-[10px] text-[var(--text-secondary)]">
                          {formatDate(comment.created_at.slice(0, 10))}
                        </span>
                      </div>
                      {comment.can_delete ? (
                        <button
                          type="button"
                          onClick={() => {
                            setDeleteError(null);
                            setDeleteTarget(comment);
                          }}
                          aria-label={t.familyInbox.deleteCommentCta}
                          className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      ) : null}
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-primary)]">
                      {comment.body}
                    </p>
                  </div>
                ))}
              </div>
            )}

            {canWrite ? (
              <form onSubmit={(e) => void handlePostComment(e)} className="space-y-2 pt-1">
                <textarea
                  rows={2}
                  maxLength={500}
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                  placeholder={t.familyInbox.commentPlaceholder}
                  className="qg-input w-full resize-none text-xs"
                />

                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    {t.familyInbox.reactionLabel}:
                  </span>
                  <button
                    type="button"
                    onClick={() => setReactionTag('')}
                    className={`rounded-lg px-2 py-0.5 text-[11px] font-medium ${
                      reactionTag === ''
                        ? 'bg-[#111317] text-white dark:bg-[#FF5500]'
                        : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {t.familyInbox.reactionNone}
                  </button>
                  {REACTION_OPTIONS.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setReactionTag(tag)}
                      className={`rounded-lg px-2 py-0.5 text-[11px] font-semibold ${
                        reactionTag === tag
                          ? 'bg-[#FF5500] text-white'
                          : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {t.familyInbox.reactionTags[tag]}
                    </button>
                  ))}
                </div>

                {reactionTag === 'QUESTION' ? (
                  <label className="flex items-center gap-2 text-xs text-[var(--text-primary)]">
                    <input
                      type="checkbox"
                      checked={autoFlagOnQuestion}
                      onChange={(e) => setAutoFlagOnQuestion(e.target.checked)}
                      className="h-3.5 w-3.5 rounded accent-[#FF5500]"
                    />
                    <span>{t.familyInbox.autoFlagLabel}</span>
                  </label>
                ) : null}

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={postingComment || commentBody.trim().length === 0}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#E04B00] disabled:opacity-50"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {postingComment
                      ? t.familyInbox.postingCommentCta
                      : t.familyInbox.postCommentCta}
                  </button>
                </div>
              </form>
            ) : null}
          </div>
        </>
      )}

      <ConfirmDeleteModal
        isOpen={deleteTarget !== null}
        title={t.familyInbox.deleteCommentTitle}
        itemSummary={deleteTarget ? deleteTarget.body.slice(0, 80) : null}
        impactWarning={t.familyInbox.deleteCommentBody}
        isBusy={deletingComment}
        errorMessage={deleteError}
        onClose={() => {
          if (!deletingComment) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={() => void handleConfirmDeleteComment()}
      />
    </section>
  );
}
