import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, generateIdempotencyKey } from '../../api/client';
import type {
  Account,
  AccountBalanceResponse,
  CardStatement,
  CreditCardSummary,
} from '../../api/types';
import { Modal } from '../../components/Modal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';
import { getTodayIsoDate } from '../../lib/dates';
import { StatementPaymentWheel } from './StatementPaymentWheel';

interface PayStatementModalProps {
  isOpen: boolean;
  onClose: () => void;
  card: CreditCardSummary | null;
  statement: CardStatement | null;
  assetAccounts: Account[];
  balancesByAccountId: Record<string, AccountBalanceResponse>;
  onPaid: () => void;
}

export function PayStatementModal({
  isOpen,
  onClose,
  card,
  statement,
  assetAccounts,
  balancesByAccountId,
  onPaid,
}: PayStatementModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { t, formatCurrency, formatMonthLabel, formatApiError } = useI18n();

  const [sourceAccountId, setSourceAccountId] = useState('');
  const [payFull, setPayFull] = useState(true);
  const [amountCents, setAmountCents] = useState(0);
  const [effectiveDate, setEffectiveDate] = useState(getTodayIsoDate());
  const [memo, setMemo] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const compatibleAssets = useMemo(() => {
    if (!card) {
      return [];
    }
    return assetAccounts.filter(
      (a) => a.type === 'ASSET' && !a.is_archived && a.currency === card.currency,
    );
  }, [assetAccounts, card]);

  useEffect(() => {
    if (isOpen && statement) {
      setPayFull(true);
      setAmountCents(0);
      setEffectiveDate(getTodayIsoDate());
      setMemo('');
      setIdempotencyKey(generateIdempotencyKey());
      setErrorMsg(null);
      setSourceAccountId(compatibleAssets[0]?.id ?? '');
    }
  }, [isOpen, statement, compatibleAssets]);

  if (!card || !statement) {
    return null;
  }

  const resolvedPayCents = payFull ? statement.remaining_cents : amountCents;

  const handleWheelChangeCents = (nextCents: number) => {
    setErrorMsg(null);
    const clamped = Math.max(0, Math.min(statement.remaining_cents, Math.trunc(nextCents)));
    if (clamped >= statement.remaining_cents) {
      setPayFull(true);
      setAmountCents(0);
    } else {
      setPayFull(false);
      setAmountCents(clamped);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!sourceAccountId) {
      setErrorMsg(t.cards.errSelectSourceAsset(card.currency));
      return;
    }

    if (!payFull) {
      if (amountCents <= 0) {
        setErrorMsg(t.cards.errPartialPositive);
        return;
      }
      if (amountCents > statement.remaining_cents) {
        setErrorMsg(t.cards.errPartialExceeds);
        return;
      }
    }

    setSubmitting(true);
    try {
      await api.payCardStatement(
        card.id,
        statement.id,
        {
          source_account_id: sourceAccountId,
          ...(payFull ? {} : { amount_cents: amountCents }),
          effective_date: effectiveDate,
          ...(memo.trim().length > 0 ? { memo: memo.trim() } : {}),
        },
        idempotencyKey || generateIdempotencyKey(),
      );
      onPaid();
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.cards.payModalTitle(formatMonthLabel(statement.statement_month))}
      subtitle={t.cards.payModalSubtitle(card.name)}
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

        {/* Statement Summary Strip */}
        <div className="qg-well grid grid-cols-3 gap-3 rounded-xl p-3.5 text-xs">
          <div>
            <span className="text-[11px] text-[#64748B]">{t.cards.statementTotalLabel}</span>
            <div className="mt-0.5 font-semibold text-[#111317]">
              <MoneyAmount cents={statement.total_cents} currency={card.currency} />
            </div>
          </div>
          <div>
            <span className="text-[11px] text-[#64748B]">{t.cards.alreadyPaidLabel}</span>
            <div className="mt-0.5 font-semibold text-[#475569]">
              <MoneyAmount cents={statement.paid_cents} currency={card.currency} />
            </div>
          </div>
          <div>
            <span className="text-[11px] text-[#64748B]">{t.cards.remainingDueLabel}</span>
            <div className="mt-0.5 font-semibold text-[#D9480F]">
              <MoneyAmount cents={statement.remaining_cents} currency={card.currency} />
            </div>
          </div>
        </div>

        {/* Source Account */}
        <div>
          <label
            htmlFor="pay-source-account"
            className="mb-1.5 block text-xs font-medium text-[#475569]"
          >
            {t.cards.payFromLabel} <span className="text-[#DC2626]">*</span>
          </label>
          {compatibleAssets.length === 0 ? (
            <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              {t.cards.noAssetForPayment(card.currency)}
            </p>
          ) : (
            <select
              id="pay-source-account"
              value={sourceAccountId}
              onChange={(e) => setSourceAccountId(e.target.value)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
            >
              {compatibleAssets.map((acct) => {
                const bal = balancesByAccountId[acct.id];
                const balText = bal
                  ? formatCurrency(bal.balance_cents, acct.currency, {
                      masked: isPrivacyMasked,
                    })
                  : '';
                return (
                  <option key={acct.id} value={acct.id}>
                    {acct.name} ({t.enums.accountSubtype[acct.subtype]})
                    {balText ? ` — ${balText}` : ''}
                  </option>
                );
              })}
            </select>
          )}
        </div>

        {/* Phase 6B: Interactive Card Payment Wheel (270° Arc Dial + Live Revolving Interest) */}
        <StatementPaymentWheel
          cardId={card.id}
          statementId={statement.id}
          currency={card.currency}
          statementTotalCents={statement.total_cents}
          alreadyPaidCents={statement.paid_cents}
          remainingDueCents={statement.remaining_cents}
          proposedPaymentCents={resolvedPayCents}
          onChangeProposedCents={handleWheelChangeCents}
        />

        {/* Full vs Partial */}
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                setPayFull(true);
                setAmountCents(0);
              }}
              className={`rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                payFull
                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                  : 'border-[#E2E8F0] bg-white text-[#64748B] hover:text-[#111317]'
              }`}
            >
              {t.cards.payFullCta}
            </button>
            <button
              type="button"
              onClick={() => {
                if (isPrivacyMasked) {
                  setAmountCents(0);
                } else if (amountCents === 0) {
                  setAmountCents(statement.remaining_cents);
                }
                setPayFull(false);
              }}
              className={`rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                !payFull
                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                  : 'border-[#E2E8F0] bg-white text-[#64748B] hover:text-[#111317]'
              }`}
            >
              {t.cards.payPartialCta}
            </button>
          </div>

          {!payFull ? (
            <MoneyInput
              id="pay-partial-amount"
              label={t.cards.partialAmountLabel}
              valueCents={amountCents}
              onChangeCents={(nextCents) => {
                setErrorMsg(null);
                if (nextCents >= statement.remaining_cents && statement.remaining_cents > 0) {
                  setPayFull(true);
                  setAmountCents(0);
                } else {
                  setAmountCents(nextCents);
                }
              }}
              currency={card.currency}
              masked={isPrivacyMasked}
              required
              helperText={t.cards.maxRemainingHelper(
                formatCurrency(statement.remaining_cents, card.currency, {
                  masked: isPrivacyMasked,
                }),
              )}
            />
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="pay-effective-date"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.effectiveDateLabel}
            </label>
            <input
              id="pay-effective-date"
              type="date"
              value={effectiveDate}
              onChange={(e) => setEffectiveDate(e.target.value)}
              className="qg-input font-num w-full rounded-xl px-3 py-2.5 text-sm"
            />
          </div>

          <div>
            <label
              htmlFor="pay-memo"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.memoLabel}
            </label>
            <input
              id="pay-memo"
              type="text"
              maxLength={255}
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              placeholder={t.cards.memoPlaceholder(formatMonthLabel(statement.statement_month))}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
            />
          </div>
        </div>

        {/* Settlement Preview */}
        <div className="qg-well rounded-xl px-3.5 py-2.5 text-[11px] text-[#64748B]">
          <p className="font-medium text-[#111317]">{t.cards.settlementSummaryLabel}</p>
          <p className="font-num mt-1">
            {card.name}{' '}
            <MoneyAmount
              cents={resolvedPayCents}
              currency={card.currency}
              showSign
              className="font-semibold text-[#D9480F]"
            />{' '}
            · {t.cards.payFromLabel}{' '}
            <MoneyAmount
              cents={-resolvedPayCents}
              currency={card.currency}
              showSign
              className="font-semibold text-[#475569]"
            />
          </p>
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
              disabled={submitting || compatibleAssets.length === 0}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>{submitting ? t.cards.settlingPaymentCta : t.cards.confirmPaymentCta}</span>
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
