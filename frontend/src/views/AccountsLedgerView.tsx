import {
  AlertTriangle,
  ArrowLeftRight,
  BookOpenCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  Filter,
  GripVertical,
  Inbox,
  Landmark,
  Layers,
  NotebookPen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Tag,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  Account,
  AccountBalanceResponse,
  AccountType,
  LedgerTransaction,
  OwnershipFilter,
  StatementImportBatchSummary,
  TransactionMetadataResponse,
  Visibility,
} from '../api/types';
import { AccountTypeBadge, Badge, VisibilityBadge } from '../components/Badge';
import { MoneyAmount } from '../components/MoneyAmount';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import { LEDGER_CATEGORIES, getCategoryLabel } from '../lib/categories';
import { computePercentInt } from '../lib/money';
import { AccountEditOverlay } from './ledger/AccountEditOverlay';
import {
  FamilyReviewInboxPanel,
  OwnershipFilterPills,
} from './ledger/FamilyReviewInboxPanel';
import { ImportStatementModal } from './ledger/ImportStatementModal';
import { NewAccountModal } from './ledger/NewAccountModal';
import { PostTransactionModal } from './ledger/PostTransactionModal';
import {
  TransactionDetailDrawer,
  deriveClientDirection,
  deriveHeadlineAmountCents,
} from './ledger/TransactionDetailDrawer';

const ACCOUNT_TYPE_ORDER: readonly AccountType[] = [
  'ASSET',
  'LIABILITY',
  'INCOME',
  'EXPENSE',
  'EQUITY',
];

const PAGE_LIMIT = 20;

export function AccountsLedgerView() {
  const { activeWorkspace, canWrite } = useAuth();
  const { locale, t, formatDate, formatApiError } = useI18n();

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balancesByAccountId, setBalancesByAccountId] = useState<
    Record<string, AccountBalanceResponse>
  >({});
  const [transactions, setTransactions] = useState<LedgerTransaction[]>([]);
  const [pagination, setPagination] = useState({
    limit: PAGE_LIMIT,
    offset: 0,
    total: 0,
    has_more: false,
  });

  // Filters
  const [visibilityFilter, setVisibilityFilter] = useState<'ALL' | Visibility>('ALL');
  const [ownershipFilter, setOwnershipFilter] = useState<OwnershipFilter>('all');
  const [directionFilter, setDirectionFilter] = useState<'ALL' | 'inflow' | 'outflow'>('ALL');
  const [accountFilterId, setAccountFilterId] = useState<string>('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [offset, setOffset] = useState(0);
  const [showReviewInbox, setShowReviewInbox] = useState(false);
  const [inboxPendingCount, setInboxPendingCount] = useState(0);
  const [inboxRefreshTick, setInboxRefreshTick] = useState(0);

  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [loadingLedger, setLoadingLedger] = useState(true);
  const [loadingBatches, setLoadingBatches] = useState(false);
  const [importBatches, setImportBatches] = useState<StatementImportBatchSummary[]>([]);
  const [batchesExpanded, setBatchesExpanded] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Modals & Interactive Detail Drawer / Drag-and-Drop
  const [showNewAccountModal, setShowNewAccountModal] = useState(false);
  const [showPostTxModal, setShowPostTxModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [reversalTarget, setReversalTarget] = useState<LedgerTransaction | null>(null);
  const [selectedTxId, setSelectedTxId] = useState<string | null>(null);
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
  const [accountSavedToast, setAccountSavedToast] = useState<string | null>(null);
  const [draggingTxId, setDraggingTxId] = useState<string | null>(null);
  const [dragOverCategory, setDragOverCategory] = useState<string | null>(null);
  const [categoryToast, setCategoryToast] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  const loadAccountsAndBalances = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoadingAccounts(true);
    setErrorMsg(null);
    try {
      const res = await api.listAccounts({
        workspace_id: activeWorkspace.id,
        visibility: visibilityFilter === 'ALL' ? undefined : visibilityFilter,
      });
      setAccounts(res.accounts);

      const pairs = await Promise.all(
        res.accounts.map(async (acct) => {
          const bal = await api.getAccountBalance(acct.id);
          return [acct.id, bal] as const;
        }),
      );
      setBalancesByAccountId(Object.fromEntries(pairs));
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingAccounts(false);
    }
  }, [activeWorkspace, visibilityFilter, formatApiError]);

  const loadTransactions = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    if (fromDate && toDate && fromDate > toDate) {
      setErrorMsg(t.ledger.errDateRange);
      return;
    }
    setLoadingLedger(true);
    setErrorMsg(null);
    try {
      const res = await api.listTransactions({
        workspace_id: activeWorkspace.id,
        account_id: accountFilterId || undefined,
        visibility: visibilityFilter === 'ALL' ? undefined : visibilityFilter,
        ownership: ownershipFilter === 'all' ? undefined : ownershipFilter,
        direction: directionFilter === 'ALL' ? undefined : directionFilter,
        from_date: fromDate || undefined,
        to_date: toDate || undefined,
        limit: PAGE_LIMIT,
        offset,
      });
      setTransactions(res.transactions);
      setPagination(res.pagination);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingLedger(false);
    }
  }, [
    activeWorkspace,
    accountFilterId,
    visibilityFilter,
    ownershipFilter,
    directionFilter,
    fromDate,
    toDate,
    offset,
    formatApiError,
    t.ledger.errDateRange,
  ]);

  const loadInboxCount = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    try {
      const res = await api.listReviewInbox({
        workspace_id: activeWorkspace.id,
        status: 'ALL',
        ownership: ownershipFilter,
        limit: 1,
        offset: 0,
      });
      setInboxPendingCount(res.summary.needs_review_count + res.summary.flagged_count);
    } catch {
      // Keep inbox counter quiet on transient failure
    }
  }, [activeWorkspace, ownershipFilter]);

  useEffect(() => {
    void loadInboxCount();
  }, [loadInboxCount, inboxRefreshTick]);

  useEffect(() => {
    if (activeWorkspace?.type !== 'FAMILY' && ownershipFilter !== 'all') {
      setOwnershipFilter('all');
    }
  }, [activeWorkspace?.type, ownershipFilter]);

  const loadImportBatches = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoadingBatches(true);
    try {
      const res = await api.listImportBatches({
        workspace_id: activeWorkspace.id,
        limit: 10,
      });
      setImportBatches(res.batches);
    } catch {
      // Keep batches silent if unavailable; main accounts/ledger errors surface normally
    } finally {
      setLoadingBatches(false);
    }
  }, [activeWorkspace]);

  useEffect(() => {
    void loadAccountsAndBalances();
  }, [loadAccountsAndBalances]);

  useEffect(() => {
    void loadTransactions();
  }, [loadTransactions]);

  useEffect(() => {
    void loadImportBatches();
  }, [loadImportBatches]);

  const accountById = useMemo(() => {
    const map = new Map<string, Account>();
    for (const a of accounts) {
      map.set(a.id, a);
    }
    return map;
  }, [accounts]);

  const groupedAccounts = useMemo(() => {
    const groups: Record<AccountType, Account[]> = {
      ASSET: [],
      LIABILITY: [],
      INCOME: [],
      EXPENSE: [],
      EQUITY: [],
    };
    for (const acct of accounts) {
      groups[acct.type].push(acct);
    }
    return groups;
  }, [accounts]);

  const reversedTxIds = useMemo(() => {
    const set = new Set<string>();
    for (const tx of transactions) {
      if (tx.reversal_of_transaction_id) {
        set.add(tx.reversal_of_transaction_id);
      }
    }
    return set;
  }, [transactions]);

  const handleRefreshAll = async () => {
    await Promise.all([
      loadAccountsAndBalances(),
      loadTransactions(),
      loadImportBatches(),
    ]);
  };

  const selectedTransaction = useMemo(
    () => transactions.find((tx) => tx.id === selectedTxId) ?? null,
    [transactions, selectedTxId],
  );

  const editingAccount = useMemo(
    () => accounts.find((acct) => acct.id === editingAccountId) ?? null,
    [accounts, editingAccountId],
  );

  const handleAccountUpdated = useCallback(
    (updated: Account) => {
      setAccounts((prev) =>
        prev.map((acct) => (acct.id === updated.id ? updated : acct)),
      );
      setEditingAccountId(null);
      setAccountSavedToast(t.accountEdit.savedToast);
    },
    [t.accountEdit.savedToast],
  );

  // Optimistic category assignment used by both Drag-and-Drop and mobile/keyboard <select> fallback
  const handleAssignCategory = useCallback(
    async (tx: LedgerTransaction, nextCategory: string | null) => {
      const normalized = nextCategory?.trim() ? nextCategory.trim() : null;
      if ((tx.category ?? null) === normalized) {
        return;
      }

      const prevCategory = tx.category ?? null;
      setCategoryToast(null);

      // Optimistic update
      setTransactions((prev) =>
        prev.map((item) => (item.id === tx.id ? { ...item, category: normalized } : item)),
      );

      try {
        const updated = await api.updateTransactionMetadata(tx.id, { category: normalized });
        setTransactions((prev) =>
          prev.map((item) =>
            item.id === tx.id
              ? {
                  ...item,
                  custom_description: updated.custom_description,
                  category: updated.category,
                  counterparty: updated.counterparty,
                  custom_date: updated.custom_date,
                }
              : item,
          ),
        );
        if (normalized) {
          setCategoryToast({
            tone: 'ok',
            text: t.ledgerInteractive.categoryUpdatedToast(
              getCategoryLabel(normalized, locale),
            ),
          });
        }
      } catch {
        // Revert optimistic update cleanly
        setTransactions((prev) =>
          prev.map((item) =>
            item.id === tx.id ? { ...item, category: prevCategory } : item,
          ),
        );
        setCategoryToast({
          tone: 'err',
          text: t.ledgerInteractive.categoryRevertToast,
        });
      }
    },
    [locale, t.ledgerInteractive],
  );

  const handleMetadataUpdated = useCallback((meta: TransactionMetadataResponse) => {
    setTransactions((prev) =>
      prev.map((item) =>
        item.id === meta.transaction_id
          ? {
              ...item,
              custom_description: meta.custom_description,
              category: meta.category,
              counterparty: meta.counterparty,
              custom_date: meta.custom_date,
            }
          : item,
      ),
    );
  }, []);

  const handleNotesCountChanged = useCallback((transactionId: string, count: number) => {
    setTransactions((prev) =>
      prev.map((item) =>
        item.id === transactionId ? { ...item, notes_count: count } : item,
      ),
    );
  }, []);

  if (!activeWorkspace) {
    return null;
  }

  return (
    <div className="space-y-6">
      {/* Header & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
            {t.ledger.title}
          </h1>
          <p className="mt-0.5 text-xs text-[#64748B]">{t.ledger.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t.ledger.filterVisibilityAria}
            className="inline-flex rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-0.5 text-xs"
          >
            {(['ALL', 'PRIVATE', 'SHARED'] as const).map((vis) => (
              <button
                key={vis}
                type="button"
                onClick={() => {
                  setVisibilityFilter(vis);
                  setOffset(0);
                }}
                className={`rounded-lg px-2.5 py-1 font-medium transition-colors ${
                  visibilityFilter === vis
                    ? 'bg-white text-[#111317] shadow-xs'
                    : 'text-[#64748B] hover:text-[#111317]'
                }`}
              >
                {vis === 'ALL' ? t.common.all : t.enums.visibility[vis]}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={loadingAccounts || loadingLedger}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] hover:text-[#111317] disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                loadingAccounts || loadingLedger ? 'animate-spin text-[#FF5500]' : ''
              }`}
            />
            <span>{t.common.refresh}</span>
          </button>

          {canWrite ? (
            <button
              type="button"
              disabled={groupedAccounts.ASSET.length === 0}
              onClick={() => setShowImportModal(true)}
              title={t.imports.importStatementCta}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-white px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>{t.imports.importStatementCta}</span>
            </button>
          ) : null}

          <button
            type="button"
            disabled={!canWrite}
            onClick={() => setShowNewAccountModal(true)}
            title={canWrite ? t.ledger.newAccountCta : t.common.readOnlyHint}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-white px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t.ledger.newAccountCta.replace(/^\+\s*/, '')}</span>
          </button>

          <button
            type="button"
            disabled={!canWrite || accounts.length < 2}
            onClick={() => {
              setReversalTarget(null);
              setShowPostTxModal(true);
            }}
            title={!canWrite ? t.common.readOnlyHint : t.ledger.postTransactionCta}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
            <span>{t.ledger.postTransactionCta.replace(/^\+\s*/, '')}</span>
          </button>
        </div>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-[#FEF2F2] px-4 py-3 text-xs text-[#DC2626]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {accountSavedToast ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-4 py-2.5 text-xs text-[#D9480F]"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span className="font-medium">{accountSavedToast}</span>
          </div>
          <button
            type="button"
            onClick={() => setAccountSavedToast(null)}
            className="text-[11px] font-semibold underline-offset-2 hover:underline"
          >
            {t.common.done}
          </button>
        </div>
      ) : null}

      {/* Chart of Accounts Grouped by Humanized Category */}
      <section className="space-y-4">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#FFF0E6] text-[#FF5500]">
            <Landmark className="h-4 w-4" />
          </div>
          <h2 className="font-display text-sm font-semibold text-[#111317]">
            {t.ledger.chartOfAccountsTitle(accounts.length)}
          </h2>
        </div>

        {loadingAccounts && accounts.length === 0 ? (
          <div className="qg-card flex h-36 items-center justify-center rounded-2xl text-xs text-[#64748B]">
            {t.ledger.loadingAccounts}
          </div>
        ) : accounts.length === 0 ? (
          <div className="qg-card flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
            <Landmark className="mb-2 h-6 w-6 text-[#94A3B8]" />
            <p className="text-sm font-semibold text-[#111317]">{t.ledger.emptyAccountsTitle}</p>
            <p className="mt-1 text-xs text-[#64748B]">{t.ledger.emptyAccountsBody}</p>
          </div>
        ) : (
          <div className="space-y-4">
            {ACCOUNT_TYPE_ORDER.map((type) => {
              const items = groupedAccounts[type];
              if (items.length === 0) {
                return null;
              }
              return (
                <div key={type} className="qg-card rounded-2xl p-4">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <AccountTypeBadge type={type} />
                      <span className="text-xs text-[#64748B]">
                        {t.enums.accountTypeDescription[type]}
                      </span>
                    </div>
                    <span className="font-num text-[11px] text-[#64748B]">
                      {t.ledger.accountsCount(items.length)}
                    </span>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {items.map((acct) => {
                      const bal = balancesByAccountId[acct.id];
                      const isFiltered = accountFilterId === acct.id;
                      const balanceCents = bal?.balance_cents ?? 0;

                      const normalLabel =
                        acct.type === 'LIABILITY'
                          ? balanceCents > 0
                            ? t.overview.owedLabel
                            : balanceCents < 0
                              ? t.overview.creditFavorLabel
                              : t.ledger.settledLabel
                          : t.enums.accountSubtype[acct.subtype];

                      const pockets = acct.pockets ?? [];

                      return (
                        <div
                          key={acct.id}
                          className={`qg-well flex flex-col justify-between rounded-xl p-3.5 transition-all ${
                            isFiltered
                              ? 'border-[#FF5500] bg-[#FFF0E6]/35 ring-1 ring-[#FF5500]/25'
                              : ''
                          }`}
                        >
                          <div>
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="truncate text-xs font-semibold text-[#111317]">
                                  {acct.name}
                                </p>
                                <p className="mt-0.5 text-[11px] text-[#64748B]">
                                  {normalLabel} · {acct.currency}
                                </p>
                              </div>
                              <VisibilityBadge visibility={acct.visibility} />
                            </div>

                            {/* Read-Only Sub-Account Balloons Summary (editable ONLY inside Focused Edit Mode) */}
                            {pockets.length > 0 ? (
                              <div className="mt-2.5 space-y-1.5 border-t border-[#E2E8F0] pt-2.5">
                                <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                                  <Layers className="h-3 w-3 text-[#FF5500]" />
                                  <span>{t.accountEdit.pocketsCardSummary(pockets.length)}</span>
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                  {pockets.slice(0, 4).map((pocket) => {
                                    const pct =
                                      pocket.target_cents && pocket.target_cents > 0
                                        ? Math.min(
                                            100,
                                            computePercentInt(
                                              pocket.allocated_cents,
                                              pocket.target_cents,
                                            ),
                                          )
                                        : null;
                                    return (
                                      <span
                                        key={pocket.id}
                                        className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[#E2E8F0] bg-white px-2 py-1 text-[10px]"
                                      >
                                        <span className="truncate font-semibold text-[#111317]">
                                          {pocket.name}
                                        </span>
                                        <MoneyAmount
                                          cents={pocket.allocated_cents}
                                          currency={acct.currency}
                                          className="font-semibold text-[#D9480F]"
                                        />
                                        {pct !== null ? (
                                          <span className="font-num text-[9px] text-[#64748B]">
                                            ({pct}%)
                                          </span>
                                        ) : null}
                                      </span>
                                    );
                                  })}
                                  {pockets.length > 4 ? (
                                    <span className="font-num inline-flex items-center rounded-lg border border-[#E2E8F0] bg-white px-2 py-1 text-[10px] font-semibold text-[#64748B]">
                                      +{pockets.length - 4}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            ) : null}
                          </div>

                          <div className="mt-3 flex flex-wrap items-end justify-between gap-2 border-t border-[#E2E8F0] pt-2.5">
                            <div>
                              <div className="text-sm font-bold text-[#111317]">
                                <MoneyAmount
                                  cents={balanceCents}
                                  currency={acct.currency}
                                  colorize={acct.type === 'ASSET' && balanceCents < 0}
                                />
                              </div>
                              <p className="font-num text-[10px] text-[#64748B]">
                                {t.ledger.entriesCount(bal?.entry_count ?? 0)}
                              </p>
                            </div>

                            <div className="flex items-center gap-1.5">
                              {canWrite && !acct.is_archived ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAccountSavedToast(null);
                                    setEditingAccountId(acct.id);
                                  }}
                                  aria-label={t.accountEdit.editAria(acct.name)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-[#FFD8BF] bg-[#FFF8F3] px-2 py-1 text-[10px] font-semibold text-[#D9480F] transition-colors hover:border-[#FF5500] hover:bg-[#FFF0E6]"
                                >
                                  <Pencil className="h-2.5 w-2.5" />
                                  <span>{t.accountEdit.editCta}</span>
                                </button>
                              ) : null}

                              <button
                                type="button"
                                onClick={() => {
                                  setAccountFilterId(isFiltered ? '' : acct.id);
                                  setOffset(0);
                                }}
                                className={`rounded-lg border px-2 py-1 text-[10px] font-semibold transition-colors ${
                                  isFiltered
                                    ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                                    : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#CBD5E1] hover:text-[#111317]'
                                }`}
                              >
                                {isFiltered ? t.ledger.filteredBadge : t.ledger.filterLedgerCta}
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Phase 12A: Collaborative Review Inbox & Family Perspective Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {activeWorkspace.type === 'FAMILY' ? (
          <OwnershipFilterPills
            value={ownershipFilter}
            onChange={(next) => {
              setOwnershipFilter(next);
              setOffset(0);
            }}
          />
        ) : (
          <div />
        )}

        <button
          type="button"
          onClick={() => setShowReviewInbox((v) => !v)}
          aria-pressed={showReviewInbox}
          className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-semibold transition-colors ${
            showReviewInbox
              ? 'border-[#FF5500] bg-[#FF5500] text-white shadow-xs'
              : 'border-[#FFD8BF] bg-[#FFF8F3] text-[#D9480F] hover:bg-[#FFF0E6]'
          }`}
        >
          <Inbox className="h-3.5 w-3.5" />
          <span>{t.familyInbox.inboxToggleLabel}</span>
          {inboxPendingCount > 0 ? (
            <span
              className={`font-num rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                showReviewInbox ? 'bg-white/20 text-white' : 'bg-[#FF5500] text-white'
              }`}
            >
              {t.familyInbox.inboxBadgeCount(inboxPendingCount)}
            </span>
          ) : null}
        </button>
      </div>

      {showReviewInbox ? (
        <FamilyReviewInboxPanel
          workspaceId={activeWorkspace.id}
          canWrite={canWrite}
          ownership={ownershipFilter}
          refreshTick={inboxRefreshTick}
          onSelectTransaction={(txId) => setSelectedTxId(txId)}
          onReviewChanged={() => setInboxRefreshTick((v) => v + 1)}
        />
      ) : null}

      {/* Activity History Table */}
      <section className="qg-card rounded-2xl p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <BookOpenCheck className="h-4 w-4" />
            </div>
            <div>
              <h2 className="font-display text-sm font-semibold text-[#111317]">
                {t.ledger.journalTitle}
              </h2>
              <p className="text-xs text-[#64748B]">
                {t.ledger.journalSubtitle(pagination.total)}
              </p>
            </div>
          </div>

          {/* Ledger Filters */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div
              role="group"
              aria-label={t.ledger.filterDirectionAria}
              className="inline-flex rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-0.5 text-xs"
            >
              {(['ALL', 'inflow', 'outflow'] as const).map((dir) => {
                const active = directionFilter === dir;
                return (
                  <button
                    key={dir}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setDirectionFilter(dir);
                      setOffset(0);
                    }}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors ${
                      active
                        ? 'bg-white text-[#111317] shadow-xs'
                        : 'text-[#64748B] hover:text-[#111317]'
                    }`}
                  >
                    {dir === 'inflow' ? (
                      <span aria-hidden="true" className="text-[10px] leading-none text-[#16A34A]">
                        ▲
                      </span>
                    ) : dir === 'outflow' ? (
                      <span aria-hidden="true" className="text-[10px] leading-none text-[#DC2626]">
                        ▼
                      </span>
                    ) : null}
                    <span>
                      {dir === 'ALL'
                        ? t.ledger.allDirections
                        : dir === 'inflow'
                          ? t.ledger.inflowsOnly
                          : t.ledger.outflowsOnly}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5 rounded-xl border border-[#CBD5E1] bg-white px-2.5 py-1.5">
              <Filter className="h-3.5 w-3.5 text-[#64748B]" />
              <select
                aria-label={t.ledger.filterAccountAria}
                value={accountFilterId}
                onChange={(e) => {
                  setAccountFilterId(e.target.value);
                  setOffset(0);
                }}
                className="bg-transparent text-xs text-[#111317] outline-none"
              >
                <option value="">{t.ledger.allAccountsOption}</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({t.enums.accountType[a.type]})
                  </option>
                ))}
              </select>
            </div>

            <input
              type="date"
              aria-label={t.ledger.fromDateAria}
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setOffset(0);
              }}
              className="qg-input font-num rounded-xl px-2.5 py-1.5 text-xs"
            />
            <span className="text-[#64748B]">{t.common.to}</span>
            <input
              type="date"
              aria-label={t.ledger.toDateAria}
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setOffset(0);
              }}
              className="qg-input font-num rounded-xl px-2.5 py-1.5 text-xs"
            />

            {accountFilterId || directionFilter !== 'ALL' || fromDate || toDate ? (
              <button
                type="button"
                onClick={() => {
                  setAccountFilterId('');
                  setDirectionFilter('ALL');
                  setFromDate('');
                  setToDate('');
                  setOffset(0);
                }}
                className="rounded-xl border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC]"
              >
                {t.common.clear}
              </button>
            ) : null}
          </div>
        </div>

        {categoryToast ? (
          <div
            role={categoryToast.tone === 'err' ? 'alert' : 'status'}
            className={`mb-4 flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs ${
              categoryToast.tone === 'ok'
                ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                : 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
            }`}
          >
            <div className="flex items-center gap-2">
              {categoryToast.tone === 'ok' ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{categoryToast.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setCategoryToast(null)}
              className="text-[11px] font-semibold underline-offset-2 hover:underline"
            >
              {t.common.done}
            </button>
          </div>
        ) : null}

        {/* Phase 3A: Interactive Category Dropzones Strip */}
        {canWrite && transactions.length > 0 ? (
          <div className="mb-4 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111317]">
                <Tag className="h-3.5 w-3.5 text-[#FF5500]" />
                <span>{t.ledgerInteractive.dropzonesTitle}</span>
              </div>
              <span className="text-[11px] text-[#64748B]">
                {t.ledgerInteractive.dropzonesHint}
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {LEDGER_CATEGORIES.map((cat) => {
                const isOver = dragOverCategory === cat.id;
                return (
                  <div
                    key={cat.id}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverCategory !== cat.id) {
                        setDragOverCategory(cat.id);
                      }
                    }}
                    onDragLeave={() => {
                      if (dragOverCategory === cat.id) {
                        setDragOverCategory(null);
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const droppedTxId =
                        e.dataTransfer.getData('text/plain') || draggingTxId;
                      setDragOverCategory(null);
                      setDraggingTxId(null);
                      const tx = transactions.find((item) => item.id === droppedTxId);
                      if (tx) {
                        void handleAssignCategory(tx, cat.id);
                      }
                    }}
                    className={`rounded-xl border px-3 py-1.5 text-[11px] font-semibold transition-all ${
                      isOver
                        ? 'scale-[1.03] border-dashed border-[#FF5500] bg-[#FFF0E6] text-[#D9480F] shadow-xs'
                        : draggingTxId
                          ? 'border-dashed border-[#FFD8BF] bg-white text-[#475569]'
                          : 'border-[#E2E8F0] bg-white text-[#475569]'
                    }`}
                  >
                    <span>{getCategoryLabel(cat.id, locale)}</span>
                    {isOver ? (
                      <span className="ml-1.5 text-[10px] font-bold text-[#FF5500]">
                        · {t.ledgerInteractive.dropHereHint}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {loadingLedger && transactions.length === 0 ? (
          <div className="qg-well flex h-44 items-center justify-center rounded-xl text-xs text-[#64748B]">
            {t.ledger.loadingTransactions}
          </div>
        ) : transactions.length === 0 ? (
          <div className="qg-well flex h-44 flex-col items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
            <BookOpenCheck className="mb-2 h-5 w-5 text-[#94A3B8]" />
            <p>{t.ledger.emptyTransactions}</p>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto rounded-xl border border-[#E2E8F0] bg-white">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F9FAFC] text-[11px] font-semibold text-[#64748B]">
                    <th className="px-3.5 py-2.5">{t.ledger.colDate}</th>
                    <th className="px-3.5 py-2.5">{t.ledger.colDescription}</th>
                    <th className="px-3.5 py-2.5">{t.ledger.colMovements}</th>
                    <th className="px-3.5 py-2.5 text-right">{t.ledger.colAction}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {transactions.map((tx) => {
                    const isReversal = Boolean(tx.reversal_of_transaction_id);
                    const alreadyReversed = reversedTxIds.has(tx.id);
                    const direction = deriveClientDirection(tx, accountById);
                    const headlineCents = deriveHeadlineAmountCents(tx, direction);
                    const displayDesc = tx.custom_description ?? tx.description;
                    const displayDate = tx.custom_date ?? tx.effective_date;
                    const notesCount = tx.notes_count ?? 0;
                    const isDragging = draggingTxId === tx.id;

                    return (
                      <tr
                        key={tx.id}
                        draggable={canWrite}
                        onDragStart={(e) => {
                          if (!canWrite) return;
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', tx.id);
                          setDraggingTxId(tx.id);
                        }}
                        onDragEnd={() => {
                          setDraggingTxId(null);
                          setDragOverCategory(null);
                        }}
                        onClick={() => setSelectedTxId(tx.id)}
                        className={`cursor-pointer align-top transition-colors ${
                          isDragging
                            ? 'bg-[#FFF0E6]/60 opacity-60'
                            : 'hover:bg-[#FFF8F3]/60'
                        }`}
                      >
                        <td className="font-num whitespace-nowrap px-3.5 py-3 text-[#475569]">
                          <div className="flex items-center gap-2">
                            {canWrite ? (
                              <span
                                aria-label={t.ledgerInteractive.dragToCategoryAria(displayDesc)}
                                title={t.ledgerInteractive.dragToCategoryAria(displayDesc)}
                                className="cursor-grab text-[#CBD5E1] active:cursor-grabbing"
                              >
                                <GripVertical className="h-3.5 w-3.5" />
                              </span>
                            ) : null}
                            {direction === 'inflow' ? (
                              <span
                                title={t.ledgerInteractive.directionInflow}
                                aria-label={t.ledgerInteractive.directionInflow}
                                className="text-xs leading-none text-[#16A34A]"
                              >
                                ▲
                              </span>
                            ) : direction === 'outflow' ? (
                              <span
                                title={t.ledgerInteractive.directionOutflow}
                                aria-label={t.ledgerInteractive.directionOutflow}
                                className="text-xs leading-none text-[#DC2626]"
                              >
                                ▼
                              </span>
                            ) : (
                              <ArrowLeftRight
                                aria-label={t.ledgerInteractive.directionTransfer}
                                className="h-3 w-3 shrink-0 text-[#64748B]"
                              />
                            )}
                            <span>{formatDate(displayDate)}</span>
                          </div>
                        </td>
                        <td className="px-3.5 py-3">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <p className="font-semibold text-[#111317]">{displayDesc}</p>
                            <MoneyAmount
                              cents={headlineCents}
                              currency={tx.currency}
                              showSign={direction !== 'transfer'}
                              className="text-xs font-bold text-[#111317] sm:hidden"
                            />
                          </div>
                          {tx.counterparty ? (
                            <p className="mt-0.5 text-[11px] text-[#64748B]">
                              {tx.counterparty}
                            </p>
                          ) : null}
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <VisibilityBadge visibility={tx.visibility} />
                            {tx.category ? (
                              <Badge tone="warm">
                                {getCategoryLabel(tx.category, locale)}
                              </Badge>
                            ) : null}
                            {notesCount > 0 ? (
                              <Badge tone="orange">
                                <NotebookPen className="h-2.5 w-2.5" />
                                {t.ledgerInteractive.notesCountBadge(notesCount)}
                              </Badge>
                            ) : null}
                            {isReversal ? (
                              <Badge tone="amber">{t.overview.reversalBadge}</Badge>
                            ) : null}
                            {alreadyReversed ? (
                              <Badge tone="neutral">{t.ledger.reversedBadge}</Badge>
                            ) : null}
                          </div>

                          {/* Accessible Quick Category Fallback (Mobile & Keyboard) */}
                          {canWrite ? (
                            <div
                              className="mt-2"
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              <select
                                aria-label={t.ledgerInteractive.quickCategoryAria(displayDesc)}
                                value={tx.category ?? ''}
                                onChange={(e) =>
                                  void handleAssignCategory(tx, e.target.value || null)
                                }
                                className="rounded-lg border border-[#E2E8F0] bg-[#F9FAFC] px-2 py-1 text-[11px] font-medium text-[#475569] outline-none hover:border-[#CBD5E1] focus:border-[#FF5500]"
                              >
                                <option value="">
                                  {t.ledgerInteractive.uncategorizedOption}
                                </option>
                                {LEDGER_CATEGORIES.map((cat) => (
                                  <option key={cat.id} value={cat.id}>
                                    {getCategoryLabel(cat.id, locale)}
                                  </option>
                                ))}
                                {tx.category &&
                                !LEDGER_CATEGORIES.some(
                                  (c) =>
                                    c.id.toLowerCase() === tx.category?.toLowerCase(),
                                ) ? (
                                  <option value={tx.category}>{tx.category}</option>
                                ) : null}
                              </select>
                            </div>
                          ) : null}
                        </td>
                        <td className="px-3.5 py-3">
                          <div className="space-y-1">
                            {tx.entries.map((entry) => {
                              const acct = accountById.get(entry.account_id);
                              const isDebit = entry.amount_cents > 0;
                              return (
                                <div
                                  key={entry.id}
                                  className="flex items-center justify-between gap-3 rounded-lg border border-[#F1F5F9] bg-[#F9FAFC] px-2.5 py-1 text-[11px]"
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
                                    {entry.memo ? (
                                      <span className="truncate text-[#64748B]">
                                        · {entry.memo}
                                      </span>
                                    ) : null}
                                  </div>
                                  <MoneyAmount
                                    cents={entry.amount_cents}
                                    currency={tx.currency}
                                    showSign
                                    colorize
                                    className="font-semibold"
                                  />
                                </div>
                              );
                            })}
                          </div>
                        </td>
                        <td
                          className="whitespace-nowrap px-3.5 py-3 text-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex flex-col items-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setSelectedTxId(tx.id)}
                              aria-label={t.ledgerInteractive.openDetailsAria(displayDesc)}
                              className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-medium text-[#475569] transition-colors hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
                            >
                              <NotebookPen className="h-3 w-3" />
                              <span>{t.ledgerInteractive.editNoteCta}</span>
                            </button>

                            {canWrite && !isReversal && !alreadyReversed ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setReversalTarget(tx);
                                  setShowPostTxModal(true);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-medium text-[#475569] transition-colors hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
                                title={t.ledger.reverseTooltip}
                              >
                                <RotateCcw className="h-3 w-3" />
                                <span>{t.ledger.reverseCta}</span>
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className="mt-3 flex items-center justify-between text-xs text-[#64748B]">
              <span className="font-num">
                {t.ledger.showingRange(
                  pagination.offset + 1,
                  Math.min(pagination.offset + transactions.length, pagination.total),
                  pagination.total,
                )}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={offset === 0}
                  onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
                  className="inline-flex items-center gap-1 rounded-xl border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] disabled:opacity-40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>{t.common.prev}</span>
                </button>
                <button
                  type="button"
                  disabled={!pagination.has_more}
                  onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
                  className="inline-flex items-center gap-1 rounded-xl border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] disabled:opacity-40"
                >
                  <span>{t.common.next}</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </>
        )}
      </section>

      {/* Phase 2: Collapsible Recent Statement Import Batches */}
      <section className="qg-card overflow-hidden rounded-2xl">
        <button
          type="button"
          onClick={() => setBatchesExpanded((prev) => !prev)}
          aria-expanded={batchesExpanded}
          className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-[#F9FAFC]"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <FileSpreadsheet className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="font-display text-sm font-semibold text-[#111317]">
                {t.imports.recentBatchesTitle(importBatches.length)}
              </h2>
              <p className="truncate text-xs text-[#64748B]">
                {t.imports.recentBatchesSubtitle}
              </p>
            </div>
          </div>
          {batchesExpanded ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-[#64748B]" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-[#64748B]" />
          )}
        </button>

        {batchesExpanded ? (
          <div className="border-t border-[#E2E8F0] px-5 py-4">
            {loadingBatches && importBatches.length === 0 ? (
              <div className="qg-well flex h-20 items-center justify-center rounded-xl text-xs text-[#64748B]">
                {t.imports.loadingBatches}
              </div>
            ) : importBatches.length === 0 ? (
              <div className="qg-well flex h-20 items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
                {t.imports.noBatchesYet}
              </div>
            ) : (
              <div className="space-y-2">
                {importBatches.map((batch) => {
                  const targetAcct = accountById.get(batch.target_account_id);
                  const batchCurrency =
                    targetAcct?.currency ?? activeWorkspace.default_currency;
                  const batchDate =
                    batch.created_at.length >= 10
                      ? batch.created_at.slice(0, 10)
                      : batch.created_at;

                  return (
                    <div
                      key={batch.batch_id}
                      className="qg-well flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="truncate text-xs font-semibold text-[#111317]">
                            {batch.filename}
                          </p>
                          <Badge tone="orange">{batch.format}</Badge>
                          <VisibilityBadge visibility={batch.visibility} />
                        </div>
                        <p className="font-num mt-0.5 text-[11px] text-[#64748B]">
                          {formatDate(batchDate)} ·{' '}
                          {targetAcct?.name ?? batch.target_account_id.slice(0, 8)} ·{' '}
                          {t.imports.importedCountShort(batch.imported_count)}
                          {batch.skipped_duplicates_count > 0
                            ? ` · ${t.imports.duplicatesSkippedShort(
                                batch.skipped_duplicates_count,
                              )}`
                            : ''}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-4 text-xs">
                        <div className="text-right">
                          <p className="text-[10px] text-[#64748B]">{t.imports.inflowShort}</p>
                          <MoneyAmount
                            cents={batch.total_inflow_cents}
                            currency={batchCurrency}
                            className="font-semibold text-[#D9480F]"
                          />
                        </div>
                        <div className="text-right">
                          <p className="text-[10px] text-[#64748B]">{t.imports.outflowShort}</p>
                          <MoneyAmount
                            cents={batch.total_outflow_cents}
                            currency={batchCurrency}
                            className="font-semibold text-[#111317]"
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
      </section>

      {/* Modals */}
      <ImportStatementModal
        isOpen={showImportModal}
        onClose={() => setShowImportModal(false)}
        workspaceId={activeWorkspace.id}
        accounts={accounts}
        onImported={() => {
          setBatchesExpanded(true);
          void handleRefreshAll();
        }}
      />

      <NewAccountModal
        isOpen={showNewAccountModal}
        onClose={() => setShowNewAccountModal(false)}
        workspaceId={activeWorkspace.id}
        defaultCurrency={activeWorkspace.default_currency}
        onCreated={() => void loadAccountsAndBalances()}
      />

      <PostTransactionModal
        isOpen={showPostTxModal}
        onClose={() => {
          setShowPostTxModal(false);
          setReversalTarget(null);
        }}
        workspaceId={activeWorkspace.id}
        accounts={accounts}
        reversalTarget={reversalTarget}
        onPosted={() => void handleRefreshAll()}
      />

      <TransactionDetailDrawer
        transaction={selectedTransaction}
        onClose={() => setSelectedTxId(null)}
        workspace={activeWorkspace}
        canWrite={canWrite}
        alreadyReversed={selectedTransaction ? reversedTxIds.has(selectedTransaction.id) : false}
        accountById={accountById}
        onMetadataUpdated={handleMetadataUpdated}
        onNotesCountChanged={handleNotesCountChanged}
        onCollaborationChanged={() => setInboxRefreshTick((v) => v + 1)}
        onRequestReversal={(tx) => {
          setReversalTarget(tx);
          setShowPostTxModal(true);
        }}
      />

      {/* Phase 3C: Focused Blurred-Backdrop Account & Sub-Balloons Edit Mode */}
      <AccountEditOverlay
        account={editingAccount}
        balance={editingAccount ? balancesByAccountId[editingAccount.id] : undefined}
        isFamilyWorkspace={activeWorkspace.type === 'FAMILY'}
        onDiscardAndClose={() => setEditingAccountId(null)}
        onSaved={handleAccountUpdated}
      />
    </div>
  );
}
