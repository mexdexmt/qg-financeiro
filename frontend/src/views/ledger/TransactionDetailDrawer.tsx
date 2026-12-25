import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  NotebookPen,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type {
  Account,
  LedgerDirection,
  LedgerTransaction,
  NoteItem,
  TransactionMetadataResponse,
  Workspace,
} from '../../api/types';
import { Badge, VisibilityBadge } from '../../components/Badge';
import { ConfirmDeleteModal } from '../../components/ConfirmDeleteModal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { useI18n } from '../../i18n/I18nContext';
import { LEDGER_CATEGORIES, getCategoryLabel } from '../../lib/categories';
import { TransactionCollaborationSection } from './FamilyReviewInboxPanel';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function deriveClientDirection(
  tx: LedgerTransaction,
  accountById: Map<string, Account>,
): LedgerDirection {
  if (tx.direction === 'inflow' || tx.direction === 'outflow' || tx.direction === 'transfer') {
    return tx.direction;
  }

  let hasIncome = false;
  let incomeSum = 0;
  let hasExpense = false;
  let expenseSum = 0;
  let hasLiability = false;
  let assetPos = 0;
  let assetNeg = 0;

  for (const entry of tx.entries) {
    const type = accountById.get(entry.account_id)?.type;
    if (type === 'INCOME') {
      hasIncome = true;
      incomeSum += entry.amount_cents;
    } else if (type === 'EXPENSE') {
      hasExpense = true;
      expenseSum += entry.amount_cents;
    } else if (type === 'LIABILITY') {
      hasLiability = true;
    } else if (type === 'ASSET') {
      if (entry.amount_cents > 0) assetPos += entry.amount_cents;
      if (entry.amount_cents < 0) assetNeg += entry.amount_cents;
    }
  }

  if (hasIncome && !hasExpense) {
    return incomeSum < 0 ? 'inflow' : 'outflow';
  }
  if (hasExpense && !hasIncome) {
    return expenseSum > 0 ? 'outflow' : 'inflow';
  }
  if (hasLiability && (assetPos > 0 || assetNeg < 0)) {
    return 'transfer';
  }
  if (assetPos > 0 && assetNeg === 0) {
    return 'inflow';
  }
  if (assetNeg < 0 && assetPos === 0) {
    return 'outflow';
  }
  return 'transfer';
}

export function deriveHeadlineAmountCents(
  tx: LedgerTransaction,
  direction: LedgerDirection,
): number {
  let debitTotal = 0;
  for (const entry of tx.entries) {
    if (entry.amount_cents > 0) {
      debitTotal += entry.amount_cents;
    }
  }
  if (direction === 'outflow') {
    return -debitTotal;
  }
  return debitTotal;
}

export interface TransactionDetailDrawerProps {
  transaction: LedgerTransaction | null;
  onClose: () => void;
  workspace: Workspace;
  canWrite: boolean;
  alreadyReversed: boolean;
  accountById: Map<string, Account>;
  onMetadataUpdated: (meta: TransactionMetadataResponse) => void;
  onNotesCountChanged: (transactionId: string, count: number) => void;
  onRequestReversal: (tx: LedgerTransaction) => void;
  onCollaborationChanged?: () => void;
}

export function TransactionDetailDrawer({
  transaction,
  onClose,
  workspace,
  canWrite,
  alreadyReversed,
  accountById,
  onMetadataUpdated,
  onNotesCountChanged,
  onRequestReversal,
  onCollaborationChanged,
}: TransactionDetailDrawerProps) {
  const { locale, t, formatDate, formatApiError } = useI18n();
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  // Metadata form state
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [categoryDraft, setCategoryDraft] = useState('');
  const [counterpartyDraft, setCounterpartyDraft] = useState('');
  const [dateDraft, setDateDraft] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaFeedback, setMetaFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Synced notes state
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [loadingNotes, setLoadingNotes] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);

  // New note form
  const [newNoteTitle, setNewNoteTitle] = useState('');
  const [newNoteContent, setNewNoteContent] = useState('');
  const [addingNote, setAddingNote] = useState(false);

  // Inline note editing
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editNoteTitle, setEditNoteTitle] = useState('');
  const [editNoteContent, setEditNoteContent] = useState('');
  const [savingEditNote, setSavingEditNote] = useState(false);

  // Delete note confirmation via ConfirmDeleteModal
  const [deleteNoteTarget, setDeleteNoteTarget] = useState<NoteItem | null>(null);
  const [deletingNote, setDeletingNote] = useState(false);
  const [deleteNoteError, setDeleteNoteError] = useState<string | null>(null);

  const loadTransactionNotes = useCallback(
    async (txId: string) => {
      setLoadingNotes(true);
      setNotesError(null);
      try {
        const res = await api.listNotes({
          workspace_id: workspace.id,
          source_type: 'transaction',
          source_id: txId,
          limit: 50,
        });
        setNotes(res.items);
        onNotesCountChanged(txId, res.total);
      } catch (err) {
        setNotesError(formatApiError(err));
      } finally {
        setLoadingNotes(false);
      }
    },
    [workspace.id, formatApiError, onNotesCountChanged],
  );

  useEffect(() => {
    if (!transaction) {
      setDeleteNoteTarget(null);
      setEditingNoteId(null);
      return;
    }
    setDescriptionDraft(transaction.custom_description ?? transaction.description);
    setCategoryDraft(transaction.category ?? '');
    setCounterpartyDraft(transaction.counterparty ?? '');
    setDateDraft(transaction.custom_date ?? transaction.effective_date);
    setMetaFeedback(null);
    setNewNoteTitle('');
    setNewNoteContent('');
    setEditingNoteId(null);
    setDeleteNoteTarget(null);
    setDeleteNoteError(null);

    void loadTransactionNotes(transaction.id);

    const frame = requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [transaction, loadTransactionNotes]);

  // Escape & Focus trap
  useEffect(() => {
    if (!transaction) {
      return undefined;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (deleteNoteTarget) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab' && drawerRef.current) {
        const focusables = Array.from(
          drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey) {
          if (
            document.activeElement === first ||
            !drawerRef.current.contains(document.activeElement)
          ) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [transaction, deleteNoteTarget, onClose]);

  const direction = useMemo(
    () => (transaction ? deriveClientDirection(transaction, accountById) : 'transfer'),
    [transaction, accountById],
  );

  const flowInfo = useMemo(() => {
    if (!transaction) {
      return { origin: '—', destination: '—', primaryAccountId: null as string | null };
    }
    const creditEntries = transaction.entries.filter((e) => e.amount_cents < 0);
    const debitEntries = transaction.entries.filter((e) => e.amount_cents > 0);

    const originNames = creditEntries
      .map((e) => accountById.get(e.account_id)?.name ?? e.account_id.slice(0, 8))
      .join(', ');
    const destNames = debitEntries
      .map((e) => accountById.get(e.account_id)?.name ?? e.account_id.slice(0, 8))
      .join(', ');

    const primaryAsset = transaction.entries
      .map((e) => accountById.get(e.account_id))
      .find((a) => a && (a.type === 'ASSET' || a.type === 'LIABILITY'));

    return {
      origin: originNames || '—',
      destination: transaction.counterparty?.trim() || destNames || '—',
      primaryAccountId: primaryAsset?.id ?? transaction.entries[0]?.account_id ?? null,
    };
  }, [transaction, accountById]);

  if (!transaction) {
    return null;
  }

  const displayDescription = transaction.custom_description ?? transaction.description;
  const displayDate = transaction.custom_date ?? transaction.effective_date;
  const headlineCents = deriveHeadlineAmountCents(transaction, direction);
  const isReversal = Boolean(transaction.reversal_of_transaction_id);

  const handleSaveMetadata = async (e: FormEvent) => {
    e.preventDefault();
    setMetaFeedback(null);
    setSavingMeta(true);

    const trimmedDesc = descriptionDraft.trim();
    const trimmedCounterparty = counterpartyDraft.trim();

    try {
      const updated = await api.updateTransactionMetadata(transaction.id, {
        description: trimmedDesc && trimmedDesc !== transaction.description ? trimmedDesc : trimmedDesc || null,
        category: categoryDraft || null,
        counterparty: trimmedCounterparty || null,
        effective_date: dateDraft || null,
      });
      onMetadataUpdated(updated);
      setMetaFeedback({ tone: 'ok', text: t.ledgerInteractive.metadataSavedToast });
    } catch (err) {
      setMetaFeedback({ tone: 'err', text: formatApiError(err) });
    } finally {
      setSavingMeta(false);
    }
  };

  const handleAddNote = async (e: FormEvent) => {
    e.preventDefault();
    setNotesError(null);
    const titleTrim = newNoteTitle.trim();
    const contentTrim = newNoteContent.trim();

    if (!titleTrim) {
      setNotesError(t.ledgerInteractive.errNoteTitleRequired);
      return;
    }
    if (!contentTrim) {
      setNotesError(t.ledgerInteractive.errNoteContentRequired);
      return;
    }

    setAddingNote(true);
    try {
      const noteScope =
        workspace.type === 'FAMILY' && transaction.visibility === 'SHARED'
          ? 'family'
          : 'personal';

      const primaryAcct = flowInfo.primaryAccountId
        ? accountById.get(flowInfo.primaryAccountId)
        : null;
      const safeAccountId =
        primaryAcct &&
        !(noteScope === 'family' && primaryAcct.visibility === 'PRIVATE')
          ? primaryAcct.id
          : null;

      const created = await api.createNote({
        workspace_id: workspace.id,
        scope: noteScope,
        source_type: 'transaction',
        source_id: transaction.id,
        account_id: safeAccountId,
        category: categoryDraft || transaction.category || null,
        note_date: displayDate,
        title: titleTrim,
        content: contentTrim,
      });
      setNotes((prev) => {
        const next = [created, ...prev];
        onNotesCountChanged(transaction.id, next.length);
        return next;
      });
      setNewNoteTitle('');
      setNewNoteContent('');
    } catch (err) {
      setNotesError(formatApiError(err));
    } finally {
      setAddingNote(false);
    }
  };

  const handleSaveNoteEdit = async (noteId: string) => {
    setNotesError(null);
    const titleTrim = editNoteTitle.trim();
    const contentTrim = editNoteContent.trim();
    if (!titleTrim || !contentTrim) {
      setNotesError(t.ledgerInteractive.errNoteContentRequired);
      return;
    }
    setSavingEditNote(true);
    try {
      const updated = await api.updateNote(noteId, {
        title: titleTrim,
        content: contentTrim,
      });
      setNotes((prev) => prev.map((n) => (n.id === noteId ? updated : n)));
      setEditingNoteId(null);
    } catch (err) {
      setNotesError(formatApiError(err));
    } finally {
      setSavingEditNote(false);
    }
  };

  const handleConfirmDeleteNote = async () => {
    if (!deleteNoteTarget) {
      return;
    }
    setDeleteNoteError(null);
    setDeletingNote(true);
    try {
      await api.deleteNote(deleteNoteTarget.id);
      const removedId = deleteNoteTarget.id;
      setDeleteNoteTarget(null);
      setNotes((prev) => {
        const next = prev.filter((n) => n.id !== removedId);
        onNotesCountChanged(transaction.id, next.length);
        return next;
      });
    } catch (err) {
      setDeleteNoteError(formatApiError(err));
    } finally {
      setDeletingNote(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[#111317]/30 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tx-detail-drawer-title"
        className="qg-drawer-enter flex h-full w-full flex-col border-l border-[#E2E8F0] bg-white shadow-2xl sm:max-w-[460px]"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] px-5 py-4">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
              {t.ledgerInteractive.drawerTitle}
            </p>
            <div className="mt-1 flex items-center gap-2">
              {direction === 'inflow' ? (
                <span
                  aria-label={t.ledgerInteractive.directionInflow}
                  className="text-sm leading-none text-[#16A34A]"
                >
                  ▲
                </span>
              ) : direction === 'outflow' ? (
                <span
                  aria-label={t.ledgerInteractive.directionOutflow}
                  className="text-sm leading-none text-[#DC2626]"
                >
                  ▼
                </span>
              ) : (
                <ArrowLeftRight
                  aria-label={t.ledgerInteractive.directionTransfer}
                  className="h-3.5 w-3.5 text-[#64748B]"
                />
              )}
              <h2
                id="tx-detail-drawer-title"
                className="truncate font-display text-sm font-bold text-[#111317]"
              >
                {displayDescription}
              </h2>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label={t.ledgerInteractive.closeDrawerAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5">
          {/* Headline Amount & Flow Summary */}
          <div className="qg-well space-y-3 rounded-2xl p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="font-display text-xl font-bold text-[#111317]">
                <MoneyAmount
                  cents={headlineCents}
                  currency={transaction.currency}
                  showSign={direction !== 'transfer'}
                />
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-num text-xs text-[#64748B]">
                  {formatDate(displayDate)}
                </span>
                <VisibilityBadge visibility={transaction.visibility} />
                {isReversal ? <Badge tone="amber">{t.overview.reversalBadge}</Badge> : null}
              </div>
            </div>

            <div className="grid gap-2.5 border-t border-[#E2E8F0] pt-3 sm:grid-cols-2">
              <div className="min-w-0">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                  {t.ledgerInteractive.originLabel}
                </p>
                <p className="mt-0.5 truncate text-xs font-semibold text-[#111317]">
                  {flowInfo.origin}
                </p>
              </div>
              <div className="min-w-0">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                  {t.ledgerInteractive.destinationLabel}
                </p>
                <p className="mt-0.5 truncate text-xs font-semibold text-[#111317]">
                  {flowInfo.destination}
                </p>
              </div>
            </div>

            {/* Accounting Legs Breakdown */}
            <div className="space-y-1 border-t border-[#E2E8F0] pt-2.5">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                {t.ledgerInteractive.entriesBreakdownTitle}
              </p>
              {transaction.entries.map((entry) => {
                const acct = accountById.get(entry.account_id);
                const isDebit = entry.amount_cents > 0;
                return (
                  <div
                    key={entry.id}
                    className="flex items-center justify-between gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`font-num rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          isDebit
                            ? 'bg-[#FFF0E6] text-[#D9480F]'
                            : 'bg-[#F1F5F9] text-[#475569]'
                        }`}
                      >
                        {isDebit ? t.ledger.debitShort : t.ledger.creditShort}
                      </span>
                      <span className="truncate font-medium text-[#111317]">
                        {acct?.name ?? entry.account_id.slice(0, 8)}
                      </span>
                    </div>
                    <MoneyAmount
                      cents={entry.amount_cents}
                      currency={transaction.currency}
                      showSign
                      className="font-semibold text-[#111317]"
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {/* Editable Metadata Form */}
          <section className="space-y-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
              {t.ledgerInteractive.metadataSectionTitle}
            </h3>

            {metaFeedback ? (
              <div
                role={metaFeedback.tone === 'err' ? 'alert' : 'status'}
                className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                  metaFeedback.tone === 'ok'
                    ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                    : 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
                }`}
              >
                {metaFeedback.tone === 'ok' ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>{metaFeedback.text}</span>
              </div>
            ) : null}

            <form onSubmit={(e) => void handleSaveMetadata(e)} className="space-y-3">
              <div>
                <label
                  htmlFor="tx-meta-desc"
                  className="mb-1 block text-[11px] font-medium text-[#64748B]"
                >
                  {t.ledgerInteractive.editDescriptionLabel}
                </label>
                <input
                  id="tx-meta-desc"
                  type="text"
                  maxLength={200}
                  disabled={!canWrite}
                  value={descriptionDraft}
                  onChange={(e) => setDescriptionDraft(e.target.value)}
                  className="qg-input w-full rounded-xl px-3 py-2 text-xs disabled:opacity-60"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="tx-meta-category"
                    className="mb-1 block text-[11px] font-medium text-[#64748B]"
                  >
                    {t.ledgerInteractive.editCategoryLabel}
                  </label>
                  <select
                    id="tx-meta-category"
                    disabled={!canWrite}
                    value={categoryDraft}
                    onChange={(e) => setCategoryDraft(e.target.value)}
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs disabled:opacity-60"
                  >
                    <option value="">{t.ledgerInteractive.uncategorizedOption}</option>
                    {LEDGER_CATEGORIES.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {getCategoryLabel(cat.id, locale)}
                      </option>
                    ))}
                    {categoryDraft &&
                    !LEDGER_CATEGORIES.some(
                      (c) => c.id.toLowerCase() === categoryDraft.toLowerCase(),
                    ) ? (
                      <option value={categoryDraft}>{categoryDraft}</option>
                    ) : null}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="tx-meta-date"
                    className="mb-1 block text-[11px] font-medium text-[#64748B]"
                  >
                    {t.ledgerInteractive.editDateLabel}
                  </label>
                  <input
                    id="tx-meta-date"
                    type="date"
                    disabled={!canWrite}
                    value={dateDraft}
                    onChange={(e) => setDateDraft(e.target.value)}
                    className="qg-input font-num w-full rounded-xl px-3 py-2 text-xs disabled:opacity-60"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="tx-meta-counterparty"
                  className="mb-1 block text-[11px] font-medium text-[#64748B]"
                >
                  {t.ledgerInteractive.editCounterpartyLabel}
                </label>
                <input
                  id="tx-meta-counterparty"
                  type="text"
                  maxLength={120}
                  disabled={!canWrite}
                  value={counterpartyDraft}
                  onChange={(e) => setCounterpartyDraft(e.target.value)}
                  placeholder={t.ledgerInteractive.editCounterpartyPlaceholder}
                  className="qg-input w-full rounded-xl px-3 py-2 text-xs disabled:opacity-60"
                />
              </div>

              {canWrite ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="submit"
                    disabled={savingMeta}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>
                      {savingMeta
                        ? t.ledgerInteractive.savingMetadataCta
                        : t.ledgerInteractive.saveMetadataCta}
                    </span>
                  </button>

                  {!isReversal && !alreadyReversed ? (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onRequestReversal(transaction);
                      }}
                      className="inline-flex items-center gap-1 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-[11px] font-medium text-[#475569] hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>{t.ledgerInteractive.createReversalShortcutCta}</span>
                    </button>
                  ) : null}
                </div>
              ) : null}

              <p className="text-[11px] text-[#64748B]">
                {t.ledgerInteractive.immutabilityNote}
              </p>
            </form>
          </section>

          <hr className="border-[#E2E8F0]" />

          {/* Phase 12A: Collaborative Family Review & Inline Transaction Comments */}
          <TransactionCollaborationSection
            transaction={transaction}
            workspace={workspace}
            canWrite={canWrite}
            onReviewUpdated={onCollaborationChanged}
          />

          <hr className="border-[#E2E8F0]" />

          {/* Synced Transaction Notes */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <NotebookPen className="h-4 w-4 text-[#FF5500]" />
                <h3 className="text-xs font-semibold text-[#111317]">
                  {t.ledgerInteractive.notesSectionTitle(notes.length)}
                </h3>
              </div>
              <span className="text-[10px] text-[#64748B]">
                {t.ledgerInteractive.notesSyncHint}
              </span>
            </div>

            {notesError ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2 text-xs text-[#DC2626]"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{notesError}</span>
              </div>
            ) : null}

            {canWrite ? (
              <form
                onSubmit={(e) => void handleAddNote(e)}
                className="qg-well space-y-2.5 rounded-xl p-3"
              >
                <input
                  type="text"
                  maxLength={140}
                  value={newNoteTitle}
                  onChange={(e) => setNewNoteTitle(e.target.value)}
                  placeholder={t.ledgerInteractive.newNoteTitlePlaceholder}
                  aria-label={t.ledgerInteractive.newNoteTitleLabel}
                  className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                />
                <textarea
                  rows={2}
                  maxLength={20000}
                  value={newNoteContent}
                  onChange={(e) => setNewNoteContent(e.target.value)}
                  placeholder={t.ledgerInteractive.newNoteContentPlaceholder}
                  aria-label={t.ledgerInteractive.newNoteContentLabel}
                  className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                />
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={addingNote}
                    className="inline-flex items-center gap-1 rounded-lg bg-[#FF5500] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                  >
                    <Plus className="h-3 w-3" />
                    <span>
                      {addingNote
                        ? t.ledgerInteractive.addingNoteCta
                        : t.ledgerInteractive.addNoteCta}
                    </span>
                  </button>
                </div>
              </form>
            ) : null}

            {loadingNotes && notes.length === 0 ? (
              <p className="py-4 text-center text-xs text-[#64748B]">{t.common.loading}</p>
            ) : notes.length === 0 ? (
              <div className="qg-well rounded-xl px-4 py-5 text-center text-xs text-[#64748B]">
                {t.ledgerInteractive.noTransactionNotes}
              </div>
            ) : (
              <div className="space-y-2">
                {notes.map((note) => {
                  const isEditing = editingNoteId === note.id;
                  return (
                    <div
                      key={note.id}
                      className="rounded-xl border border-[#E2E8F0] bg-white p-3"
                    >
                      {isEditing ? (
                        <div className="space-y-2">
                          <input
                            type="text"
                            maxLength={140}
                            value={editNoteTitle}
                            onChange={(e) => setEditNoteTitle(e.target.value)}
                            className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                          />
                          <textarea
                            rows={2}
                            maxLength={20000}
                            value={editNoteContent}
                            onChange={(e) => setEditNoteContent(e.target.value)}
                            className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                          />
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingNoteId(null)}
                              className="rounded-lg border border-[#E2E8F0] px-2.5 py-1 text-[11px] font-medium text-[#475569]"
                            >
                              {t.common.cancel}
                            </button>
                            <button
                              type="button"
                              disabled={savingEditNote}
                              onClick={() => void handleSaveNoteEdit(note.id)}
                              className="rounded-lg bg-[#FF5500] px-2.5 py-1 text-[11px] font-semibold text-white"
                            >
                              {t.common.save}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-[#111317]">
                                {note.title}
                              </p>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <Badge tone={note.scope === 'family' ? 'orange' : 'neutral'}>
                                  {t.enums.noteScope[note.scope]}
                                </Badge>
                                <span className="font-num text-[10px] text-[#64748B]">
                                  {formatDate(note.note_date)} · {note.author_display_name}
                                </span>
                              </div>
                            </div>
                            {canWrite ? (
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingNoteId(note.id);
                                    setEditNoteTitle(note.title);
                                    setEditNoteContent(note.content);
                                  }}
                                  aria-label={t.ledgerInteractive.editNoteCta}
                                  className="rounded-lg p-1 text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#111317]"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDeleteNoteError(null);
                                    setDeleteNoteTarget(note);
                                  }}
                                  aria-label={t.ledgerInteractive.deleteNoteAria(note.title)}
                                  className="rounded-lg p-1 text-[#64748B] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ) : null}
                          </div>
                          <p className="mt-2 whitespace-pre-line text-xs leading-relaxed text-[#475569]">
                            {note.content}
                          </p>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      <ConfirmDeleteModal
        isOpen={Boolean(deleteNoteTarget)}
        onClose={() => {
          setDeleteNoteTarget(null);
          setDeleteNoteError(null);
        }}
        onConfirm={handleConfirmDeleteNote}
        title={t.confirmDelete.noteTitle}
        itemSummary={deleteNoteTarget ? deleteNoteTarget.title : null}
        impactWarning={t.confirmDelete.noteImpact}
        errorMessage={deleteNoteError}
        isBusy={deletingNote}
      />
    </div>
  );
}
