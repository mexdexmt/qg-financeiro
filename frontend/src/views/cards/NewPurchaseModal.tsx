import { AlertTriangle, Calendar, ShoppingBag, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, generateIdempotencyKey } from '../../api/client';
import type { Account, CreditCardSummary, RemainderStrategy } from '../../api/types';
import { Modal } from '../../components/Modal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';
import { getTodayIsoDate, previewFirstBillingCycle } from '../../lib/dates';
import { MAX_INSTALLMENT_COUNT, previewInstallmentSplit } from '../../lib/money';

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
  const { t, formatCurrency, formatDate, formatMonthLabel, formatApiError } = useI18n();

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
      setErrorMsg(t.cards.errSelectCard);
      return;
    }
    if (!description.trim()) {
      setErrorMsg(t.cards.errDescription);
      return;
    }
    if (totalCents <= 0) {
      setErrorMsg(t.cards.errPurchaseAmount);
      return;
    }
    if (installmentCount < 1 || installmentCount > MAX_INSTALLMENT_COUNT) {
      setErrorMsg(t.cards.errInstallmentsRange(MAX_INSTALLMENT_COUNT));
      return;
    }
    if (!expenseAccountId) {
      setErrorMsg(t.cards.errNoExpenseAccount(selectedCard.currency));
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
      title={t.cards.newPurchaseModalTitle}
      subtitle={t.cards.newPurchaseModalSubtitle}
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

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="purchase-card"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.selectCardLabel} <span className="text-[#DC2626]">*</span>
            </label>
            <select
              id="purchase-card"
              value={selectedCard?.id ?? ''}
              onChange={(e) => {
                setCardId(e.target.value);
                setIdempotencyKey(generateIdempotencyKey());
              }}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
            >
              {cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} {c.last_four ? `(•••• ${c.last_four})` : ''} · {c.currency}
                </option>
              ))}
            </select>
            {selectedCard ? (
              <p className="mt-1 text-[11px] text-[#64748B]">
                {t.cards.availableLimitInline}{' '}
                <MoneyAmount
                  cents={selectedCard.available_limit_cents}
                  currency={currency}
                  className="font-semibold text-[#111317]"
                />
              </p>
            ) : null}
          </div>

          <div>
            <label
              htmlFor="purchase-expense-account"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.expenseCategoryLabel} <span className="text-[#DC2626]">*</span>
            </label>
            {eligibleExpenseAccounts.length === 0 ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                {t.cards.noExpenseAccountHint(
                  selectedCard?.visibility === 'SHARED'
                    ? `${t.enums.visibility.SHARED} `
                    : '',
                  currency,
                )}
              </div>
            ) : (
              <select
                id="purchase-expense-account"
                value={expenseAccountId}
                onChange={(e) => setExpenseAccountId(e.target.value)}
                className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
              >
                {eligibleExpenseAccounts.map((acct) => (
                  <option key={acct.id} value={acct.id}>
                    {acct.name} ({t.enums.visibility[acct.visibility]})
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
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.descriptionLabel} <span className="text-[#DC2626]">*</span>
            </label>
            <input
              id="purchase-description"
              type="text"
              required
              maxLength={255}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t.cards.descriptionPlaceholder}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
            />
          </div>

          <div>
            <label
              htmlFor="purchase-date"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.purchaseDateLabel} <span className="text-[#DC2626]">*</span>
            </label>
            <input
              id="purchase-date"
              type="date"
              required
              value={purchaseDate}
              onChange={(e) => setPurchaseDate(e.target.value)}
              className="qg-input font-num w-full rounded-xl px-3 py-2.5 text-sm"
            />
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <MoneyInput
            id="purchase-total"
            label={t.cards.totalPurchaseLabel}
            valueCents={totalCents}
            onChangeCents={setTotalCents}
            currency={currency}
            required
          />

          <div>
            <label
              htmlFor="purchase-installments"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.installmentsLabel}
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
                className="qg-input font-num w-20 rounded-xl px-3 py-2.5 text-sm font-semibold"
              />
              <div className="flex flex-wrap gap-1">
                {INSTALLMENT_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setInstallmentCount(n)}
                    className={`font-num rounded-lg border px-2 py-1 text-xs font-semibold transition-colors ${
                      installmentCount === n
                        ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                        : 'border-[#E2E8F0] bg-white text-[#64748B] hover:text-[#111317]'
                    }`}
                  >
                    {n}x
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Live Installment Preview */}
        <div className="qg-well space-y-2.5 rounded-xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111317]">
              <Sparkles className="h-3.5 w-3.5 text-[#FF5500]" />
              <span>{t.cards.livePreviewTitle}</span>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-[#64748B]">
              <span>{t.cards.remainderLabel}</span>
              <select
                aria-label={t.cards.remainderLabel}
                value={remainderStrategy}
                onChange={(e) => setRemainderStrategy(e.target.value as RemainderStrategy)}
                className="rounded-lg border border-[#E2E8F0] bg-white px-2 py-0.5 text-[11px] text-[#111317] outline-none"
              >
                <option value="FIRST">{t.cards.remainderFirst}</option>
                <option value="LAST">{t.cards.remainderLast}</option>
              </select>
            </div>
          </div>

          {totalCents > 0 && splitPreview.length > 0 ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm font-semibold text-[#D9480F]">
                  <span className="font-num">{t.cards.installmentsOf(installmentCount)}</span>{' '}
                  <MoneyAmount cents={firstAmount} currency={currency} />
                  {hasPennyRemainder ? (
                    <span className="ml-1.5 text-xs font-normal text-[#64748B]">
                      {t.cards.exactSplitNote(
                        formatCurrency(firstAmount, currency, { masked: isPrivacyMasked }),
                        formatCurrency(lastAmount, currency, { masked: isPrivacyMasked }),
                      )}
                    </span>
                  ) : null}
                </p>
                <span className="font-num text-xs text-[#64748B]">
                  {t.cards.totalLabel}: <MoneyAmount cents={totalCents} currency={currency} />
                </span>
              </div>

              {splitPreview.length <= 12 ? (
                <div className="flex flex-wrap gap-1.5">
                  {splitPreview.map((amt, idx) => (
                    <span
                      key={idx}
                      className="font-num rounded-lg border border-[#E2E8F0] bg-white px-2 py-1 text-[11px] text-[#475569]"
                    >
                      {idx + 1}/{splitPreview.length}:{' '}
                      <MoneyAmount cents={amt} currency={currency} />
                    </span>
                  ))}
                </div>
              ) : null}

              {cyclePreview ? (
                <div className="flex flex-wrap items-center gap-2 border-t border-[#E2E8F0] pt-2 text-[11px] text-[#64748B]">
                  <Calendar className="h-3.5 w-3.5 text-[#FF5500]" />
                  <span>
                    {t.cards.firstInstallmentInfo(
                      formatMonthLabel(cyclePreview.statementMonth),
                      formatDate(cyclePreview.dueDate),
                    )}
                  </span>
                  {cyclePreview.rolledToNextCycle ? (
                    <span className="rounded-full border border-[#FFD8BF] bg-[#FFF0E6] px-2 py-0.5 text-[10px] font-semibold text-[#D9480F]">
                      {t.cards.bestPurchaseDayBadge}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-[#64748B]">{t.cards.previewEmptyHint}</p>
          )}
        </div>

        {/* Credit Limit Guard */}
        {isOverLimit ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
            <p className="font-semibold">{t.cards.overLimitTitle}</p>
            <p className="mt-0.5 text-amber-800">{t.cards.overLimitBody}</p>
            <label className="mt-2.5 flex items-center gap-2 text-xs font-semibold text-amber-900">
              <input
                type="checkbox"
                checked={allowOverLimit}
                onChange={(e) => setAllowOverLimit(e.target.checked)}
                className="h-4 w-4 rounded accent-[#FF5500]"
              />
              <span>{t.cards.allowOverLimitLabel}</span>
            </label>
          </div>
        ) : null}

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
              disabled={submitting || eligibleExpenseAccounts.length === 0}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-50"
            >
              <ShoppingBag className="h-3.5 w-3.5" />
              <span>{submitting ? t.cards.postingPurchaseCta : t.cards.postPurchaseCta}</span>
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
