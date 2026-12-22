import {
  AlertTriangle,
  ArrowLeftRight,
  BookOpenCheck,
  ChevronLeft,
  ChevronRight,
  Filter,
  Landmark,
  Plus,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  Account,
  AccountBalanceResponse,
  AccountType,
  LedgerTransaction,
  Visibility,
} from '../api/types';
import { AccountTypeBadge, Badge, VisibilityBadge } from '../components/Badge';
import { MoneyAmount } from '../components/MoneyAmount';
import { useAuth } from '../context/AuthContext';
import { formatApiError } from '../lib/errors';
import { NewAccountModal } from './ledger/NewAccountModal';
import { PostTransactionModal } from './ledger/PostTransactionModal';

const ACCOUNT_TYPE_ORDER: readonly AccountType[] = [
  'ASSET',
  'LIABILITY',
  'INCOME',
  'EXPENSE',
  'EQUITY',
];

const ACCOUNT_TYPE_DESCRIPTIONS: Record<AccountType, string> = {
  ASSET: 'Checking, savings, cash & liquid holdings (Debit-normal)',
  LIABILITY: 'Credit cards, loans & obligations (Credit-normal)',
  INCOME: 'Salary, dividends & inflows (Credit-normal)',
  EXPENSE: 'Living expenses, bills & categories (Debit-normal)',
  EQUITY: 'Opening balances & retained net worth (Credit-normal)',
};

const PAGE_LIMIT = 20;

export function AccountsLedgerView() {
  const { activeWorkspace, canWrite } = useAuth();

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
  const [accountFilterId, setAccountFilterId] = useState<string>('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [offset, setOffset] = useState(0);

  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [loadingLedger, setLoadingLedger] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Modals
  const [showNewAccountModal, setShowNewAccountModal] = useState(false);
  const [showPostTxModal, setShowPostTxModal] = useState(false);
  const [reversalTarget, setReversalTarget] = useState<LedgerTransaction | null>(null);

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
  }, [activeWorkspace, visibilityFilter]);

  const loadTransactions = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    if (fromDate && toDate && fromDate > toDate) {
      setErrorMsg('From Date must be on or before To Date.');
      return;
    }
    setLoadingLedger(true);
    setErrorMsg(null);
    try {
      const res = await api.listTransactions({
        workspace_id: activeWorkspace.id,
        account_id: accountFilterId || undefined,
        visibility: visibilityFilter === 'ALL' ? undefined : visibilityFilter,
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
  }, [activeWorkspace, accountFilterId, visibilityFilter, fromDate, toDate, offset]);

  useEffect(() => {
    void loadAccountsAndBalances();
  }, [loadAccountsAndBalances]);

  useEffect(() => {
    void loadTransactions();
  }, [loadTransactions]);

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
    await Promise.all([loadAccountsAndBalances(), loadTransactions()]);
  };

  if (!activeWorkspace) {
    return null;
  }

  return (
    <div className="space-y-6">
      {/* Header & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Accounts &amp; Ledger
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Chart of Accounts with server-computed ledger balances and immutable double-entry
            journal.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Filter visibility"
            className="inline-flex rounded-lg border border-slate-700/80 bg-[#111827] p-0.5 text-xs"
          >
            {(['ALL', 'PRIVATE', 'SHARED'] as const).map((vis) => (
              <button
                key={vis}
                type="button"
                onClick={() => {
                  setVisibilityFilter(vis);
                  setOffset(0);
                }}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                  visibilityFilter === vis
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {vis}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={loadingAccounts || loadingLedger}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800/80 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingAccounts || loadingLedger ? 'animate-spin' : ''}`}
            />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            disabled={!canWrite}
            onClick={() => setShowNewAccountModal(true)}
            title={canWrite ? 'Create a new account' : 'VIEWER role is read-only'}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#151e31] px-3.5 py-2 text-xs font-semibold text-slate-100 transition-colors hover:border-emerald-500/50 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5 text-emerald-400" />
            <span>+ New Account</span>
          </button>

          <button
            type="button"
            disabled={!canWrite || accounts.length < 2}
            onClick={() => {
              setReversalTarget(null);
              setShowPostTxModal(true);
            }}
            title={
              !canWrite
                ? 'VIEWER role is read-only'
                : accounts.length < 2
                  ? 'Create at least 2 accounts first'
                  : 'Post a balanced double-entry transaction'
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
            <span>+ Post Transaction</span>
          </button>
        </div>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {/* Chart of Accounts Grouped by Type */}
      <section className="space-y-4">
        <div className="flex items-center gap-2">
          <Landmark className="h-4 w-4 text-emerald-400" />
          <h2 className="text-sm font-semibold text-slate-100">
            Chart of Accounts ({accounts.length})
          </h2>
        </div>

        {loadingAccounts && accounts.length === 0 ? (
          <div className="bank-surface flex h-36 items-center justify-center rounded-2xl text-xs text-slate-400">
            Loading accounts and ledger balances...
          </div>
        ) : accounts.length === 0 ? (
          <div className="bank-surface flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
            <Landmark className="mb-2 h-6 w-6 text-slate-500" />
            <p className="text-sm font-medium text-slate-200">No accounts found</p>
            <p className="mt-1 text-xs text-slate-400">
              Create your ASSET, EXPENSE, INCOME, and LIABILITY accounts to start posting ledger
              entries.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {ACCOUNT_TYPE_ORDER.map((type) => {
              const items = groupedAccounts[type];
              if (items.length === 0) {
                return null;
              }
              return (
                <div key={type} className="bank-surface rounded-2xl p-4">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <AccountTypeBadge type={type} />
                      <span className="text-xs text-slate-400">
                        {ACCOUNT_TYPE_DESCRIPTIONS[type]}
                      </span>
                    </div>
                    <span className="font-num text-[11px] text-slate-500">
                      {items.length} {items.length === 1 ? 'account' : 'accounts'}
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
                            ? 'Owed'
                            : balanceCents < 0
                              ? 'Credit in favor'
                              : 'Settled'
                          : acct.subtype;

                      return (
                        <div
                          key={acct.id}
                          className={`bank-well flex flex-col justify-between rounded-xl p-3.5 transition-colors ${
                            isFiltered ? 'border-emerald-500/60 ring-1 ring-emerald-500/30' : ''
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="truncate text-xs font-semibold text-slate-100">
                                {acct.name}
                              </p>
                              <p className="mt-0.5 text-[11px] text-slate-400">
                                {normalLabel} · {acct.currency}
                              </p>
                            </div>
                            <VisibilityBadge visibility={acct.visibility} />
                          </div>

                          <div className="mt-3 flex items-end justify-between gap-2 border-t border-slate-800/80 pt-2.5">
                            <div>
                              <div className="text-sm font-semibold text-slate-100">
                                <MoneyAmount
                                  cents={balanceCents}
                                  currency={acct.currency}
                                  colorize={acct.type === 'ASSET' && balanceCents < 0}
                                />
                              </div>
                              <p className="font-num text-[10px] text-slate-500">
                                {bal?.entry_count ?? 0}{' '}
                                {(bal?.entry_count ?? 0) === 1 ? 'entry' : 'entries'}
                              </p>
                            </div>

                            <button
                              type="button"
                              onClick={() => {
                                setAccountFilterId(isFiltered ? '' : acct.id);
                                setOffset(0);
                              }}
                              className={`rounded-md border px-2 py-1 text-[10px] font-medium transition-colors ${
                                isFiltered
                                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                  : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {isFiltered ? 'Filtered' : 'Filter Ledger'}
                            </button>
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

      {/* Immutable Double-Entry Ledger */}
      <section className="bank-surface rounded-2xl p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <BookOpenCheck className="h-4 w-4 text-teal-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Immutable Double-Entry Ledger
              </h2>
              <p className="text-xs text-slate-400">
                Append-only journal ({pagination.total} posted{' '}
                {pagination.total === 1 ? 'transaction' : 'transactions'}).
              </p>
            </div>
          </div>

          {/* Ledger Filters */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 py-1.5">
              <Filter className="h-3.5 w-3.5 text-slate-400" />
              <select
                aria-label="Filter by account"
                value={accountFilterId}
                onChange={(e) => {
                  setAccountFilterId(e.target.value);
                  setOffset(0);
                }}
                className="bg-transparent text-xs text-slate-200 outline-none"
              >
                <option value="" className="bg-[#111827]">
                  All Accounts
                </option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id} className="bg-[#111827]">
                    [{a.type}] {a.name}
                  </option>
                ))}
              </select>
            </div>

            <input
              type="date"
              aria-label="From date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setOffset(0);
              }}
              className="font-num rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 py-1.5 text-xs text-slate-200 outline-none focus:border-emerald-500/70"
            />
            <span className="text-slate-500">to</span>
            <input
              type="date"
              aria-label="To date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setOffset(0);
              }}
              className="font-num rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 py-1.5 text-xs text-slate-200 outline-none focus:border-emerald-500/70"
            />

            {accountFilterId || fromDate || toDate ? (
              <button
                type="button"
                onClick={() => {
                  setAccountFilterId('');
                  setFromDate('');
                  setToDate('');
                  setOffset(0);
                }}
                className="rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                Clear
              </button>
            ) : null}
          </div>
        </div>

        {loadingLedger && transactions.length === 0 ? (
          <div className="bank-well flex h-44 items-center justify-center rounded-xl text-xs text-slate-400">
            Loading double-entry transactions...
          </div>
        ) : transactions.length === 0 ? (
          <div className="bank-well flex h-44 flex-col items-center justify-center rounded-xl px-4 text-center text-xs text-slate-400">
            <BookOpenCheck className="mb-2 h-5 w-5 text-slate-500" />
            <p>No ledger transactions match the current filters.</p>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto rounded-xl border border-slate-800/80 bg-[#0c1322]">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800/90 text-[11px] uppercase tracking-wider text-slate-400">
                    <th className="px-3.5 py-2.5 font-medium">Date</th>
                    <th className="px-3.5 py-2.5 font-medium">Description</th>
                    <th className="px-3.5 py-2.5 font-medium">Double-Entry Legs</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {transactions.map((tx) => {
                    const isReversal = Boolean(tx.reversal_of_transaction_id);
                    const alreadyReversed = reversedTxIds.has(tx.id);
                    return (
                      <tr key={tx.id} className="align-top hover:bg-slate-800/30">
                        <td className="font-num whitespace-nowrap px-3.5 py-3 text-slate-300">
                          {tx.effective_date}
                        </td>
                        <td className="px-3.5 py-3">
                          <p className="font-medium text-slate-100">{tx.description}</p>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            <VisibilityBadge visibility={tx.visibility} />
                            {isReversal ? <Badge tone="amber">REVERSAL</Badge> : null}
                            {alreadyReversed ? <Badge tone="slate">REVERSED</Badge> : null}
                          </div>
                        </td>
                        <td className="px-3.5 py-3">
                          <div className="space-y-1">
                            {tx.entries.map((entry) => {
                              const acct = accountById.get(entry.account_id);
                              const isDebit = entry.amount_cents > 0;
                              return (
                                <div
                                  key={entry.id}
                                  className="flex items-center justify-between gap-3 rounded border border-slate-800/70 bg-[#0a101d] px-2.5 py-1 text-[11px]"
                                >
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <span
                                      className={`font-num rounded px-1 py-0.5 text-[10px] font-bold ${
                                        isDebit
                                          ? 'bg-emerald-500/15 text-emerald-300'
                                          : 'bg-rose-500/15 text-rose-300'
                                      }`}
                                    >
                                      {isDebit ? 'DR' : 'CR'}
                                    </span>
                                    <span className="truncate font-medium text-slate-200">
                                      {acct?.name ?? entry.account_id.slice(0, 8)}
                                    </span>
                                    {entry.memo ? (
                                      <span className="truncate text-slate-500">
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
                        <td className="whitespace-nowrap px-3.5 py-3 text-right">
                          {canWrite && !isReversal && !alreadyReversed ? (
                            <button
                              type="button"
                              onClick={() => {
                                setReversalTarget(tx);
                                setShowPostTxModal(true);
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-[#0b1120] px-2 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:border-amber-500/50 hover:text-amber-200"
                              title="Post an explicit compensating reversal transaction"
                            >
                              <RotateCcw className="h-3 w-3" />
                              <span>Reverse</span>
                            </button>
                          ) : (
                            <span className="text-[11px] text-slate-600">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className="mt-3 flex items-center justify-between text-xs text-slate-400">
              <span className="font-num">
                Showing {pagination.offset + 1}–
                {Math.min(pagination.offset + transactions.length, pagination.total)} of{' '}
                {pagination.total}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={offset === 0}
                  onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>Prev</span>
                </button>
                <button
                  type="button"
                  disabled={!pagination.has_more}
                  onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                >
                  <span>Next</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </>
        )}
      </section>

      {/* Modals */}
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
    </div>
  );
}
