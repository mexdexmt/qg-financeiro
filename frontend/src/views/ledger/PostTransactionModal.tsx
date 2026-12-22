import { AlertTriangle, CheckCircle2, Plus, Scale, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, generateIdempotencyKey } from '../../api/client';
import type {
  Account,
  CreateTransactionEntryInput,
  LedgerTransaction,
  Visibility,
} from '../../api/types';
import { Modal } from '../../components/Modal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { getTodayIsoDate } from '../../lib/dates';
import { formatApiError } from '../../lib/errors';

interface PostTransactionModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  accounts: Account[];
  reversalTarget: LedgerTransaction | null;
  onPosted: () => void;
}

type FormMode = 'quick' | 'journal';
type QuickKind = 'expense' | 'income' | 'transfer';

interface JournalRow {
  rowKey: string;
  account_id: string;
  side: 'DEBIT' | 'CREDIT';
  amount_cents: number;
  memo: string;
}

export function PostTransactionModal({
  isOpen,
  onClose,
  workspaceId,
  accounts,
  reversalTarget,
  onPosted,
}: PostTransactionModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const activeAccounts = useMemo(
    () => accounts.filter((a) => !a.is_archived),
    [accounts],
  );

  const [mode, setMode] = useState<FormMode>('quick');
  const [quickKind, setQuickKind] = useState<QuickKind>('expense');
  const [effectiveDate, setEffectiveDate] = useState(getTodayIsoDate());
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('PRIVATE');
  const [idempotencyKey, setIdempotencyKey] = useState('');

  // Quick Entry state
  const [quickAmountCents, setQuickAmountCents] = useState(0);
  const [quickPrimaryAccountId, setQuickPrimaryAccountId] = useState('');
  const [quickCounterAccountId, setQuickCounterAccountId] = useState('');
  const [quickMemo, setQuickMemo] = useState('');

  // Journal Entry state (2..50 entries)
  const [journalRows, setJournalRows] = useState<JournalRow[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const accountById = useMemo(() => {
    const map = new Map<string, Account>();
    for (const a of activeAccounts) {
      map.set(a.id, a);
    }
    return map;
  }, [activeAccounts]);

  const assetAccounts = useMemo(
    () => activeAccounts.filter((a) => a.type === 'ASSET'),
    [activeAccounts],
  );
  const expenseAccounts = useMemo(
    () => activeAccounts.filter((a) => a.type === 'EXPENSE'),
    [activeAccounts],
  );
  const incomeAccounts = useMemo(
    () => activeAccounts.filter((a) => a.type === 'INCOME'),
    [activeAccounts],
  );

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setIdempotencyKey(generateIdempotencyKey());
    setErrorMsg(null);

    if (reversalTarget) {
      setMode('journal');
      setEffectiveDate(getTodayIsoDate());
      setDescription(`Reversal: ${reversalTarget.description}`.slice(0, 255));
      setVisibility(reversalTarget.visibility);
      setJournalRows(
        reversalTarget.entries.map((entry, idx) => {
          const negated = -entry.amount_cents;
          return {
            rowKey: `rev-${idx}-${entry.id}`,
            account_id: entry.account_id,
            side: negated > 0 ? 'DEBIT' : 'CREDIT',
            amount_cents: Math.abs(negated),
            memo: entry.memo ?? '',
          };
        }),
      );
      return;
    }

    setMode('quick');
    setQuickKind('expense');
    setEffectiveDate(getTodayIsoDate());
    setDescription('');
    setVisibility('PRIVATE');
    setQuickAmountCents(0);
    setQuickMemo('');

    const defaultAsset = assetAccounts[0]?.id ?? activeAccounts[0]?.id ?? '';
    const defaultExpense =
      expenseAccounts[0]?.id ?? activeAccounts[1]?.id ?? activeAccounts[0]?.id ?? '';
    setQuickPrimaryAccountId(defaultExpense);
    setQuickCounterAccountId(defaultAsset);

    setJournalRows([
      {
        rowKey: 'row-1',
        account_id: defaultExpense,
        side: 'DEBIT',
        amount_cents: 0,
        memo: '',
      },
      {
        rowKey: 'row-2',
        account_id: defaultAsset,
        side: 'CREDIT',
        amount_cents: 0,
        memo: '',
      },
    ]);
  }, [isOpen, reversalTarget, activeAccounts, assetAccounts, expenseAccounts]);

  const handleQuickKindChange = (nextKind: QuickKind) => {
    setQuickKind(nextKind);
    const firstAsset = assetAccounts[0]?.id ?? activeAccounts[0]?.id ?? '';
    if (nextKind === 'expense') {
      setQuickPrimaryAccountId(expenseAccounts[0]?.id ?? activeAccounts[0]?.id ?? '');
      setQuickCounterAccountId(firstAsset);
    } else if (nextKind === 'income') {
      setQuickPrimaryAccountId(firstAsset);
      setQuickCounterAccountId(incomeAccounts[0]?.id ?? activeAccounts[0]?.id ?? '');
    } else {
      const secondAsset =
        assetAccounts[1]?.id ?? activeAccounts.find((a) => a.id !== firstAsset)?.id ?? firstAsset;
      setQuickPrimaryAccountId(secondAsset);
      setQuickCounterAccountId(firstAsset);
    }
  };

  // Derive normalized entries array from active mode
  const builtEntries: CreateTransactionEntryInput[] = useMemo(() => {
    if (mode === 'quick') {
      if (!quickPrimaryAccountId || !quickCounterAccountId || quickAmountCents <= 0) {
        return [];
      }
      const memoVal = quickMemo.trim() || null;
      return [
        {
          account_id: quickPrimaryAccountId,
          amount_cents: quickAmountCents,
          memo: memoVal,
        },
        {
          account_id: quickCounterAccountId,
          amount_cents: -quickAmountCents,
          memo: memoVal,
        },
      ];
    }

    return journalRows.map((row) => ({
      account_id: row.account_id,
      amount_cents: row.side === 'DEBIT' ? row.amount_cents : -row.amount_cents,
      memo: row.memo.trim() || null,
    }));
  }, [
    mode,
    quickPrimaryAccountId,
    quickCounterAccountId,
    quickAmountCents,
    quickMemo,
    journalRows,
  ]);

  const touchedPrivateAccount = useMemo(
    () =>
      builtEntries.some((e) => accountById.get(e.account_id)?.visibility === 'PRIVATE'),
    [builtEntries, accountById],
  );

  const effectiveVisibility: Visibility = reversalTarget
    ? reversalTarget.visibility
    : touchedPrivateAccount
      ? 'PRIVATE'
      : visibility;

  const currenciesUsed = useMemo(() => {
    const set = new Set<string>();
    for (const entry of builtEntries) {
      const acct = accountById.get(entry.account_id);
      if (acct) {
        set.add(acct.currency);
      }
    }
    return Array.from(set);
  }, [builtEntries, accountById]);

  const currency = currenciesUsed[0] ?? activeAccounts[0]?.currency ?? 'BRL';
  const hasCurrencyMismatch = currenciesUsed.length > 1;

  const netSumCents = useMemo(
    () => builtEntries.reduce((acc, e) => acc + e.amount_cents, 0),
    [builtEntries],
  );

  const allEntriesPositiveAndValid =
    builtEntries.length >= 2 &&
    builtEntries.length <= 50 &&
    builtEntries.every((e) => e.account_id.length > 0 && e.amount_cents !== 0);

  const isBalanced = allEntriesPositiveAndValid && netSumCents === 0 && !hasCurrencyMismatch;

  const addJournalRow = () => {
    if (journalRows.length >= 50) {
      return;
    }
    setJournalRows((prev) => [
      ...prev,
      {
        rowKey: `row-${Date.now()}-${prev.length}`,
        account_id: activeAccounts[0]?.id ?? '',
        side: netSumCents > 0 ? 'CREDIT' : 'DEBIT',
        amount_cents: Math.abs(netSumCents),
        memo: '',
      },
    ]);
  };

  const removeJournalRow = (rowKey: string) => {
    if (journalRows.length <= 2) {
      return;
    }
    setJournalRows((prev) => prev.filter((r) => r.rowKey !== rowKey));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!description.trim()) {
      setErrorMsg('Transaction description is required.');
      return;
    }
    if (hasCurrencyMismatch) {
      setErrorMsg('All entries in a single transaction must share the exact same currency.');
      return;
    }
    if (!allEntriesPositiveAndValid) {
      setErrorMsg('Provide at least 2 non-zero entries with valid accounts.');
      return;
    }
    if (netSumCents !== 0) {
      setErrorMsg('Double-entry transaction must sum to exactly 0 (debits must equal credits).');
      return;
    }
    if (mode === 'quick' && quickPrimaryAccountId === quickCounterAccountId) {
      setErrorMsg('Debit and Credit accounts must be different in Quick Entry mode.');
      return;
    }

    setSubmitting(true);
    try {
      await api.createTransaction(
        {
          workspace_id: workspaceId,
          effective_date: effectiveDate,
          description: description.trim(),
          visibility: effectiveVisibility,
          reversal_of_transaction_id: reversalTarget?.id ?? null,
          entries: builtEntries,
        },
        idempotencyKey || generateIdempotencyKey(),
      );
      onPosted();
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const primaryLabel =
    quickKind === 'expense'
      ? 'Expense Category (Debit +)'
      : quickKind === 'income'
        ? 'Destination Account (Debit +)'
        : 'Destination Account (Debit +)';

  const counterLabel =
    quickKind === 'expense'
      ? 'Paid From Account (Credit -)'
      : quickKind === 'income'
        ? 'Income Source Account (Credit -)'
        : 'Source Account (Credit -)';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={reversalTarget ? 'Post Compensating Reversal' : 'Post Double-Entry Transaction'}
      subtitle={
        reversalTarget
          ? 'Immutable ledger correction: entries exactly negate the original transaction.'
          : 'Every posting requires >= 2 entries summing to exactly R$ 0,00.'
      }
      maxWidthClass="max-w-2xl"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {!reversalTarget ? (
          <div className="grid grid-cols-2 rounded-xl border border-slate-800 bg-[#0b1120] p-1">
            <button
              type="button"
              onClick={() => setMode('quick')}
              className={`rounded-lg py-1.5 text-xs font-semibold transition-colors ${
                mode === 'quick'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Quick Income / Expense
            </button>
            <button
              type="button"
              onClick={() => setMode('journal')}
              className={`rounded-lg py-1.5 text-xs font-semibold transition-colors ${
                mode === 'journal'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Multi-Leg Double-Entry
            </button>
          </div>
        ) : null}

        {/* Common Header Fields */}
        <div className="grid gap-4 sm:grid-cols-4">
          <div className="sm:col-span-2">
            <label
              htmlFor="tx-description"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Description <span className="text-rose-400">*</span>
            </label>
            <input
              id="tx-description"
              type="text"
              required
              maxLength={255}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Supermercado mensal"
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
            />
          </div>

          <div>
            <label
              htmlFor="tx-date"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Effective Date
            </label>
            <input
              id="tx-date"
              type="date"
              required
              value={effectiveDate}
              onChange={(e) => setEffectiveDate(e.target.value)}
              className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            />
          </div>

          <div>
            <label
              htmlFor="tx-visibility"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Visibility
            </label>
            <select
              id="tx-visibility"
              disabled={Boolean(reversalTarget) || touchedPrivateAccount}
              value={effectiveVisibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70 disabled:opacity-60"
            >
              <option value="PRIVATE">PRIVATE</option>
              <option value="SHARED">SHARED</option>
            </select>
          </div>
        </div>

        {touchedPrivateAccount && !reversalTarget ? (
          <p className="text-[11px] text-slate-400">
            Visibility locked to <strong>PRIVATE</strong> because one or more selected accounts are
            PRIVATE.
          </p>
        ) : null}

        {/* Mode-specific Entry Builder */}
        {mode === 'quick' ? (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-2">
              {(['expense', 'income', 'transfer'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => handleQuickKindChange(kind)}
                  className={`rounded-lg border py-2 text-xs font-semibold capitalize transition-colors ${
                    quickKind === kind
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                      : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {kind}
                </button>
              ))}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="tx-quick-primary"
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
                >
                  {primaryLabel}
                </label>
                <select
                  id="tx-quick-primary"
                  value={quickPrimaryAccountId}
                  onChange={(e) => setQuickPrimaryAccountId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
                >
                  {activeAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      [{a.type}] {a.name} ({a.currency} · {a.visibility})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="tx-quick-counter"
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
                >
                  {counterLabel}
                </label>
                <select
                  id="tx-quick-counter"
                  value={quickCounterAccountId}
                  onChange={(e) => setQuickCounterAccountId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
                >
                  {activeAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      [{a.type}] {a.name} ({a.currency} · {a.visibility})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <MoneyInput
                id="tx-quick-amount"
                label="Amount"
                valueCents={quickAmountCents}
                onChangeCents={setQuickAmountCents}
                currency={currency}
                required
              />

              <div>
                <label
                  htmlFor="tx-quick-memo"
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
                >
                  Entry Memo (Optional)
                </label>
                <input
                  id="tx-quick-memo"
                  type="text"
                  maxLength={255}
                  value={quickMemo}
                  onChange={(e) => setQuickMemo(e.target.value)}
                  placeholder="Pix / Bank transfer"
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Journal Entries ({journalRows.length}/50)
              </span>
              {!reversalTarget ? (
                <button
                  type="button"
                  onClick={addJournalRow}
                  disabled={journalRows.length >= 50}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-[#0b1120] px-2.5 py-1 text-xs font-medium text-emerald-300 hover:border-emerald-500/50 disabled:opacity-50"
                >
                  <Plus className="h-3 w-3" />
                  <span>Add Entry</span>
                </button>
              ) : null}
            </div>

            <div className="space-y-2.5">
              {journalRows.map((row, idx) => (
                <div
                  key={row.rowKey}
                  className="bank-well grid items-end gap-2.5 rounded-xl p-3 sm:grid-cols-12"
                >
                  <div className="sm:col-span-5">
                    <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider text-slate-400">
                      Account #{idx + 1}
                    </label>
                    <select
                      disabled={Boolean(reversalTarget)}
                      value={row.account_id}
                      onChange={(e) =>
                        setJournalRows((prev) =>
                          prev.map((r) =>
                            r.rowKey === row.rowKey ? { ...r, account_id: e.target.value } : r,
                          ),
                        )
                      }
                      className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 py-2 text-xs text-slate-100 outline-none focus:border-emerald-500/70 disabled:opacity-60"
                    >
                      {activeAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          [{a.type}] {a.name} ({a.currency})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider text-slate-400">
                      Side
                    </label>
                    <select
                      disabled={Boolean(reversalTarget)}
                      value={row.side}
                      onChange={(e) =>
                        setJournalRows((prev) =>
                          prev.map((r) =>
                            r.rowKey === row.rowKey
                              ? { ...r, side: e.target.value as 'DEBIT' | 'CREDIT' }
                              : r,
                          ),
                        )
                      }
                      className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-2 py-2 text-xs font-semibold text-slate-100 outline-none focus:border-emerald-500/70 disabled:opacity-60"
                    >
                      <option value="DEBIT">DR (+)</option>
                      <option value="CREDIT">CR (-)</option>
                    </select>
                  </div>

                  <div className="sm:col-span-4">
                    <MoneyInput
                      id={`journal-amt-${row.rowKey}`}
                      label="Amount"
                      valueCents={row.amount_cents}
                      onChangeCents={(cents) =>
                        setJournalRows((prev) =>
                          prev.map((r) =>
                            r.rowKey === row.rowKey ? { ...r, amount_cents: cents } : r,
                          ),
                        )
                      }
                      currency={currency}
                      disabled={Boolean(reversalTarget)}
                      masked={isPrivacyMasked && Boolean(reversalTarget)}
                    />
                  </div>

                  <div className="flex justify-end sm:col-span-1">
                    {!reversalTarget && journalRows.length > 2 ? (
                      <button
                        type="button"
                        onClick={() => removeJournalRow(row.rowKey)}
                        aria-label="Remove entry row"
                        className="mb-1 rounded-lg p-2 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Live Double-Entry Zero-Sum Bar */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs ${
            isBalanced
              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
              : 'border-amber-500/35 bg-amber-500/10 text-amber-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {isBalanced ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            ) : (
              <Scale className="h-4 w-4 text-amber-400" />
            )}
            <span className="font-semibold">
              {hasCurrencyMismatch
                ? 'Currency mismatch across entries'
                : isBalanced
                  ? 'Double-Entry Balanced (SUM = 0)'
                  : builtEntries.length < 2
                    ? 'Enter non-zero amounts across >= 2 accounts'
                    : 'Imbalanced Entries'}
            </span>
          </div>
          <div className="font-num font-semibold">
            Net Sum: <MoneyAmount cents={netSumCents} currency={currency} showSign />
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-slate-800 pt-4">
          <span className="font-num truncate text-[10px] text-slate-500">
            Idempotency-Key: {idempotencyKey.slice(0, 8)}...
          </span>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || !isBalanced}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span>
                {submitting
                  ? 'Posting...'
                  : reversalTarget
                    ? 'Post Reversal'
                    : 'Post Transaction'}
              </span>
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
