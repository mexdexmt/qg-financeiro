import { AlertTriangle, Calendar, ShoppingBag, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, generateIdempotencyKey } from '../../api/client';
import type { Account, CreditCardSummary, RemainderStrategy } from '../../api/types';
import { Modal } from '../../components/Modal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import {
  formatIsoDateShort,
  formatYearMonthLabel,
  getTodayIsoDate,
  previewFirstBillingCycle,
} from '../../lib/dates';
import { formatApiError } from '../../lib/errors';
import {
  MAX_INSTALLMENT_COUNT,
  formatCents,
  previewInstallmentSplit,
} from '../../lib/money';

interface NewPurchaseModalProps {
  isOpen: boolean;
  onClose: () => void;
  cards: CreditCardSummary[];
  initialCardId: string | null;
  accounts: Account[];
  onPurchased: (cardId: string) => void;
}

const INSTALLMENT_PRESETS = [1, 2, 3, 6, 10, 12] as const;

export function NewPurchaseModal({
  isOpen,
  onClose,
  cards,
  initialCardId,
  accounts,
  onPurchased,
}: NewPurchaseModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const [cardId, setCardId] = useState('');
  const [description, setDescription] = useState('');
  const [purchaseDate, setPurchaseDate] = useState(getTodayIsoDate());
  const [totalCents, setTotalCents] = useState(0);
  const [installmentCount, setInstallmentCount] = useState(1);
  const [expenseAccountId, setExpenseAccountId] = useState('');
  const [remainderStrategy, setRemainderStrategy] = useState<RemainderStrategy>('FIRST');
  const [allowOverLimit, setAllowOverLimit] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const selectedCard = useMemo(
    () => cards.find((c) => c.id === cardId) ?? cards[0] ?? null,
    [cards, cardId],
  );

  const eligibleExpenseAccounts = useMemo(() => {
    if (!selectedCard) {
      return [];
    }
    return accounts.filter(
      (a) =>
        a.type === 'EXPENSE' &&
        !a.is_archived &&
        a.currency === selectedCard.currency &&
        (selectedCard.visibility === 'PRIVATE' || a.visibility === 'SHARED'),
    );
  }, [accounts, selectedCard]);

  useEffect(() => {
    if (isOpen) {
      const targetCard = initialCardId ?? cards[0]?.id ?? '';
      setCardId(targetCard);
      setDescription('');
      setPurchaseDate(getTodayIsoDate());
      setTotalCents(0);
      setInstallmentCount(3);
      setRemainderStrategy('FIRST');
      setAllowOverLimit(false);
      setIdempotencyKey(generateIdempotencyKey());
      setErrorMsg(null);
    }
  }, [isOpen, initialCardId, cards]);

  useEffect(() => {
    if (!eligibleExpenseAccounts.some((a) => a.id === expenseAccountId)) {
      setExpenseAccountId(eligibleExpenseAccounts[0]?.id ?? '');
    }
  }, [eligibleExpenseAccounts, expenseAccountId]);

  const splitPreview = useMemo(
    () => previewInstallmentSplit(totalCents, installmentCount, remainderStrategy),
    [totalCents, installmentCount, remainderStrategy],
  );

  const cyclePreview = useMemo(() => {
    if (!selectedCard) {
      return null;
    }
    return previewFirstBillingCycle(
      purchaseDate,
      selectedCard.closing_day,
      selectedCard.due_day,
    );
  }, [purchaseDate, selectedCard]);

  const isOverLimit =
    selectedCard !== null && totalCents > selectedCard.available_limit_cents;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!selectedCard) {
      setErrorMsg('Please select a credit card.');
      return;
    }
    if (!description.trim()) {
      setErrorMsg('Purchase description is required.');
      return;
    }
    if (totalCents <= 0) {
      setErrorMsg('Purchase amount must be greater than zero.');
      return;
    }
    if (installmentCount < 1 || installmentCount > MAX_INSTALLMENT_COUNT) {
      setErrorMsg(`Installments must be between 1 and ${MAX_INSTALLMENT_COUNT}.`);
      return;
    }
    if (!expenseAccountId) {
      setErrorMsg(
        `No compatible ${selectedCard.currency} EXPENSE account found. Create one in Accounts & Ledger first.`,
      );
      return;
    }

    setSubmitting(true);
    try {
      await api.createCardPurchase(
        selectedCard.id,
        {
          description: description.trim(),
          purchase_date: purchaseDate,
          total_cents: totalCents,
          installment_count: installmentCount,
          expense_account_id: expenseAccountId,
          remainder_strategy: remainderStrategy,
          allow_over_limit: allowOverLimit,
        },
        idempotencyKey || generateIdempotencyKey(),
      );
      onPurchased(selectedCard.id);
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const currency = selectedCard?.currency ?? 'BRL';

  const firstAmount = splitPreview[0] ?? 0;
  const lastAmount = splitPreview[splitPreview.length - 1] ?? 0;
  const hasPennyRemainder = splitPreview.length > 1 && firstAmount !== lastAmount;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Log Credit Card Purchase"
      subtitle="Posts a balanced double-entry accrual transaction and schedules exact cent parcelas."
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

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="purchase-card"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Credit Card <span className="text-rose-400">*</span>
            </label>
            <select
              id="purchase-card"
              value={selectedCard?.id ?? ''}
              onChange={(e) => {
                setCardId(e.target.value);
                setIdempotencyKey(generateIdempotencyKey());
              }}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            >
              {cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} {c.last_four ? `(•••• ${c.last_four})` : ''} · {c.currency}
                </option>
              ))}
            </select>
            {selectedCard ? (
              <p className="mt-1 text-[11px] text-slate-400">
                Available limit:{' '}
                <MoneyAmount
                  cents={selectedCard.available_limit_cents}
                  currency={currency}
                  className="font-semibold text-slate-200"
                />
              </p>
            ) : null}
          </div>

          <div>
            <label
              htmlFor="purchase-expense-account"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Expense Category Account <span className="text-rose-400">*</span>
            </label>
            {eligibleExpenseAccounts.length === 0 ? (
              <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                Create an active {selectedCard?.visibility === 'SHARED' ? 'SHARED ' : ''}
                {currency} EXPENSE account in Accounts &amp; Ledger first.
              </div>
            ) : (
              <select
                id="purchase-expense-account"
                value={expenseAccountId}
                onChange={(e) => setExpenseAccountId(e.target.value)}
                className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
              >
                {eligibleExpenseAccounts.map((acct) => (
                  <option key={acct.id} value={acct.id}>
                    {acct.name} ({acct.visibility})
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label
              htmlFor="purchase-description"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Merchant / Description <span className="text-rose-400">*</span>
            </label>
            <input
              id="purchase-description"
              type="text"
              required
              maxLength={255}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Notebook Workstation"
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
            />
          </div>

          <div>
            <label
              htmlFor="purchase-date"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Purchase Date <span className="text-rose-400">*</span>
            </label>
            <input
              id="purchase-date"
              type="date"
              required
              value={purchaseDate}
              onChange={(e) => setPurchaseDate(e.target.value)}
              className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            />
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <MoneyInput
            id="purchase-total"
            label="Total Purchase Amount"
            valueCents={totalCents}
            onChangeCents={setTotalCents}
            currency={currency}
            required
          />

          <div>
            <label
              htmlFor="purchase-installments"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Installments (Parcelas: 1–120)
            </label>
            <div className="flex items-center gap-2">
              <input
                id="purchase-installments"
                type="number"
                min={1}
                max={MAX_INSTALLMENT_COUNT}
                value={installmentCount}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    setInstallmentCount(Math.max(1, Math.min(MAX_INSTALLMENT_COUNT, val)));
                  }
                }}
                className="font-num w-24 rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm font-semibold text-slate-100 outline-none focus:border-emerald-500/70"
              />
              <div className="flex flex-wrap gap-1">
                {INSTALLMENT_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setInstallmentCount(n)}
                    className={`font-num rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
                      installmentCount === n
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {n}x
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Live R$ total / N Installment Preview */}
        <div className="bank-well space-y-2.5 rounded-xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
              <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
              <span>Live Parcelas Preview</span>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-slate-400">
              <span>Cent remainder:</span>
              <select
                aria-label="Remainder strategy"
                value={remainderStrategy}
                onChange={(e) => setRemainderStrategy(e.target.value as RemainderStrategy)}
                className="rounded border border-slate-700 bg-[#0b1120] px-2 py-0.5 text-[11px] text-slate-200 outline-none"
              >
                <option value="FIRST">First installments</option>
                <option value="LAST">Last installments</option>
              </select>
            </div>
          </div>

          {totalCents > 0 && splitPreview.length > 0 ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm font-semibold text-emerald-300">
                  <span className="font-num">{installmentCount}x</span> of{' '}
                  <MoneyAmount cents={firstAmount} currency={currency} />
                  {hasPennyRemainder ? (
                    <span className="ml-1.5 text-xs font-normal text-slate-400">
                      (exact split: {formatCents(firstAmount, currency, { masked: isPrivacyMasked })} /{' '}
                      {formatCents(lastAmount, currency, { masked: isPrivacyMasked })})
                    </span>
                  ) : null}
                </p>
                <span className="font-num text-xs text-slate-400">
                  Total: <MoneyAmount cents={totalCents} currency={currency} />
                </span>
              </div>

              {splitPreview.length <= 12 ? (
                <div className="flex flex-wrap gap-1.5">
                  {splitPreview.map((amt, idx) => (
                    <span
                      key={idx}
                      className="font-num rounded-md border border-slate-800 bg-[#0b1120] px-2 py-1 text-[11px] text-slate-300"
                    >
                      {idx + 1}/{splitPreview.length}:{' '}
                      <MoneyAmount cents={amt} currency={currency} />
                    </span>
                  ))}
                </div>
              ) : null}

              {cyclePreview ? (
                <div className="flex flex-wrap items-center gap-2 border-t border-slate-800/80 pt-2 text-[11px] text-slate-400">
                  <Calendar className="h-3.5 w-3.5 text-sky-400" />
                  <span>
                    1st installment bills on{' '}
                    <strong className="text-slate-200">
                      {formatYearMonthLabel(cyclePreview.statementMonth)}
                    </strong>{' '}
                    (due{' '}
                    <span className="font-num text-slate-200">
                      {formatIsoDateShort(cyclePreview.dueDate)}
                    </span>
                    )
                  </span>
                  {cyclePreview.rolledToNextCycle ? (
                    <span className="rounded-full border border-teal-500/30 bg-teal-500/10 px-2 py-0.5 text-[10px] font-medium text-teal-300">
                      Melhor dia · next billing cycle
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-slate-500">
              Enter a purchase amount above to preview exact cent-level installment scheduling.
            </p>
          )}
        </div>

        {/* Credit Limit Guard */}
        {isOverLimit ? (
          <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-amber-200">
            <p className="font-semibold text-amber-100">
              Amount exceeds available credit limit
            </p>
            <p className="mt-0.5 text-amber-200/85">
              This purchase will be rejected with <code className="font-num">422 CREDIT_LIMIT_EXCEEDED</code>{' '}
              unless you explicitly authorize an over-limit charge below.
            </p>
            <label className="mt-2.5 flex items-center gap-2 text-xs font-medium text-amber-100">
              <input
                type="checkbox"
                checked={allowOverLimit}
                onChange={(e) => setAllowOverLimit(e.target.checked)}
                className="h-4 w-4 rounded border-amber-500/50 bg-[#0b1120] accent-amber-500"
              />
              <span>Allow over-limit purchase (`allow_over_limit: true`)</span>
            </label>
          </div>
        ) : null}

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
              disabled={submitting || eligibleExpenseAccounts.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
            >
              <ShoppingBag className="h-3.5 w-3.5" />
              <span>{submitting ? 'Posting Purchase...' : 'Post Card Purchase'}</span>
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
