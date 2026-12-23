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
import { useI18n } from '../../i18n/I18nContext';
import { getTodayIsoDate } from '../../lib/dates';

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
  const { t, formatApiError } = useI18n();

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

  // Multi-leg Journal Entry state (2..50 entries)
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
      setDescription(`${t.overview.reversalBadge}: ${reversalTarget.description}`.slice(0, 255));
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
  }, [
    isOpen,
    reversalTarget,
    activeAccounts,
    assetAccounts,
    expenseAccounts,
    t.overview.reversalBadge,
  ]);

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
    () => builtEntries.some((e) => accountById.get(e.account_id)?.visibility === 'PRIVATE'),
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
      setErrorMsg(t.ledger.errTxDescription);
      return;
    }
    if (hasCurrencyMismatch) {
      setErrorMsg(t.ledger.errTxCurrencyMismatch);
      return;
    }
    if (!allEntriesPositiveAndValid) {
      setErrorMsg(t.ledger.errTxEntriesValid);
      return;
    }
    if (netSumCents !== 0) {
      setErrorMsg(t.ledger.errTxUnbalanced);
      return;
    }
    if (mode === 'quick' && quickPrimaryAccountId === quickCounterAccountId) {
      setErrorMsg(t.ledger.errTxSameAccount);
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
      ? t.ledger.primaryExpenseLabel
      : quickKind === 'income'
        ? t.ledger.primaryIncomeLabel
        : t.ledger.primaryTransferLabel;

  const counterLabel =
    quickKind === 'expense'
      ? t.ledger.counterExpenseLabel
      : quickKind === 'income'
        ? t.ledger.counterIncomeLabel
        : t.ledger.counterTransferLabel;

  const kindLabels: Record<QuickKind, string> = {
    expense: t.ledger.kindExpense,
    income: t.ledger.kindIncome,
    transfer: t.ledger.kindTransfer,
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={reversalTarget ? t.ledger.txModalReversalTitle : t.ledger.txModalTitle}
      subtitle={reversalTarget ? t.ledger.txModalReversalSubtitle : t.ledger.txModalSubtitle}
      maxWidthClass="max-w-2xl"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#DC2626]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {!reversalTarget ? (
          <div className="grid grid-cols-2 rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-1">
            <button
              type="button"
              onClick={() => setMode('quick')}
              className={`rounded-lg py-1.5 text-xs font-semibold transition-colors ${
                mode === 'quick'
                  ? 'bg-white text-[#111317] shadow-xs'
                  : 'text-[#64748B] hover:text-[#111317]'
              }`}
            >
              {t.ledger.modeQuick}
            </button>
            <button
              type="button"
              onClick={() => setMode('journal')}
              className={`rounded-lg py-1.5 text-xs font-semibold transition-colors ${
                mode === 'journal'
                  ? 'bg-white text-[#111317] shadow-xs'
                  : 'text-[#64748B] hover:text-[#111317]'
              }`}
            >
              {t.ledger.modeMultiLeg}
            </button>
          </div>
        ) : null}

        {/* Common Header Fields */}
        <div className="grid gap-4 sm:grid-cols-4">
          <div className="sm:col-span-2">
            <label
              htmlFor="tx-description"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.ledger.descriptionLabel} <span className="text-[#DC2626]">*</span>
            </label>
            <input
              id="tx-description"
              type="text"
              required
              maxLength={255}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t.ledger.descriptionPlaceholder}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
            />
          </div>

          <div>
            <label
              htmlFor="tx-date"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.ledger.effectiveDateLabel}
            </label>
            <input
              id="tx-date"
              type="date"
              required
              value={effectiveDate}
              onChange={(e) => setEffectiveDate(e.target.value)}
              className="qg-input font-num w-full rounded-xl px-3 py-2.5 text-sm"
            />
          </div>

          <div>
            <label
              htmlFor="tx-visibility"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.ledger.visibilityLabelTx}
            </label>
            <select
              id="tx-visibility"
              disabled={Boolean(reversalTarget) || touchedPrivateAccount}
              value={effectiveVisibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm disabled:opacity-60"
            >
              <option value="PRIVATE">{t.enums.visibility.PRIVATE}</option>
              <option value="SHARED">{t.enums.visibility.SHARED}</option>
            </select>
          </div>
        </div>

        {touchedPrivateAccount && !reversalTarget ? (
          <p className="text-[11px] text-[#64748B]">{t.ledger.visibilityLockedNote}</p>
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
                  className={`rounded-xl border py-2 text-xs font-semibold transition-colors ${
                    quickKind === kind
                      ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                      : 'border-[#E2E8F0] bg-white text-[#64748B] hover:text-[#111317]'
                  }`}
                >
                  {kindLabels[kind]}
                </button>
              ))}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="tx-quick-primary"
                  className="mb-1.5 block text-xs font-medium text-[#475569]"
                >
                  {primaryLabel}
                </label>
                <select
                  id="tx-quick-primary"
                  value={quickPrimaryAccountId}
                  onChange={(e) => setQuickPrimaryAccountId(e.target.value)}
                  className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
                >
                  {activeAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({t.enums.accountType[a.type]} · {a.currency})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="tx-quick-counter"
                  className="mb-1.5 block text-xs font-medium text-[#475569]"
                >
                  {counterLabel}
                </label>
                <select
                  id="tx-quick-counter"
                  value={quickCounterAccountId}
                  onChange={(e) => setQuickCounterAccountId(e.target.value)}
                  className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
                >
                  {activeAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({t.enums.accountType[a.type]} · {a.currency})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <MoneyInput
                id="tx-quick-amount"
                label={t.ledger.amountLabel}
                valueCents={quickAmountCents}
                onChangeCents={setQuickAmountCents}
                currency={currency}
                required
              />

              <div>
                <label
                  htmlFor="tx-quick-memo"
                  className="mb-1.5 block text-xs font-medium text-[#475569]"
                >
                  {t.ledger.memoLabel}
                </label>
                <input
                  id="tx-quick-memo"
                  type="text"
                  maxLength={255}
                  value={quickMemo}
                  onChange={(e) => setQuickMemo(e.target.value)}
                  placeholder={t.ledger.memoPlaceholder}
                  className="qg-input w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#475569]">
                {t.ledger.journalEntriesLabel(journalRows.length)}
              </span>
              {!reversalTarget ? (
                <button
                  type="button"
                  onClick={addJournalRow}
                  disabled={journalRows.length >= 50}
                  className="inline-flex items-center gap-1 rounded-lg border border-[#FFD8BF] bg-[#FFF0E6] px-2.5 py-1 text-xs font-semibold text-[#D9480F] hover:bg-[#FFE3D1] disabled:opacity-50"
                >
                  <Plus className="h-3 w-3" />
                  <span>{t.ledger.addEntryCta}</span>
                </button>
              ) : null}
            </div>

            <div className="space-y-2.5">
              {journalRows.map((row, idx) => (
                <div
                  key={row.rowKey}
                  className="qg-well grid items-end gap-2.5 rounded-xl p-3 sm:grid-cols-12"
                >
                  <div className="sm:col-span-5">
                    <label className="mb-1 block text-[11px] font-medium text-[#64748B]">
                      {t.ledger.accountNumberLabel(idx + 1)}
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
                      className="qg-input w-full rounded-xl px-2.5 py-2 text-xs disabled:opacity-60"
                    >
                      {activeAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.currency})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[11px] font-medium text-[#64748B]">
                      {t.ledger.sideLabel}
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
                      className="qg-input w-full rounded-xl px-2 py-2 text-xs font-semibold disabled:opacity-60"
                    >
                      <option value="DEBIT">{t.ledger.debitOption}</option>
                      <option value="CREDIT">{t.ledger.creditOption}</option>
                    </select>
                  </div>

                  <div className="sm:col-span-4">
                    <MoneyInput
                      id={`journal-amt-${row.rowKey}`}
                      label={t.ledger.amountLabel}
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
                        aria-label={t.ledger.removeEntryAria}
                        className="mb-1 rounded-lg p-2 text-[#94A3B8] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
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

        {/* Live Zero-Sum Balance Bar (Zero Green!) */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs ${
            isBalanced
              ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#9A3412]'
              : 'border-amber-200 bg-amber-50 text-amber-900'
          }`}
        >
          <div className="flex items-center gap-2">
            {isBalanced ? (
              <CheckCircle2 className="h-4 w-4 text-[#D9480F]" />
            ) : (
              <Scale className="h-4 w-4 text-amber-600" />
            )}
            <span className="font-semibold">
              {hasCurrencyMismatch
                ? t.ledger.currencyMismatchWarn
                : isBalanced
                  ? t.ledger.balancedLabel
                  : builtEntries.length < 2
                    ? t.ledger.enterAtLeastTwoLabel
                    : t.ledger.imbalancedLabel}
            </span>
          </div>
          <div className="font-num font-semibold">
            {t.ledger.netDifferenceLabel}{' '}
            <MoneyAmount cents={netSumCents} currency={currency} showSign />
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-4">
          <span className="font-num truncate text-[10px] text-[#94A3B8]">
            {t.common.idempotencyRef}: {idempotencyKey.slice(0, 8)}...
          </span>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC]"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={submitting || !isBalanced}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span>
                {submitting
                  ? t.ledger.postingTxCta
                  : reversalTarget
                    ? t.ledger.postReversalCta
                    : t.ledger.postTxCta}
              </span>
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
