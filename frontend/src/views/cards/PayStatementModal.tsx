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
import { formatYearMonthLabel, getTodayIsoDate } from '../../lib/dates';
import { formatApiError } from '../../lib/errors';
import { formatCents } from '../../lib/money';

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

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!sourceAccountId) {
      setErrorMsg(`Select a ${card.currency} ASSET account to pay from.`);
      return;
    }

    if (!payFull) {
      if (amountCents <= 0) {
        setErrorMsg('Partial payment amount must be greater than zero.');
        return;
      }
      if (amountCents > statement.remaining_cents) {
        setErrorMsg('Payment amount cannot exceed remaining unpaid statement balance.');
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
      title={`Pay Statement · ${formatYearMonthLabel(statement.statement_month)}`}
      subtitle={`${card.name} · Atomic double-entry settlement from checking/savings`}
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

        {/* Statement Summary Strip */}
        <div className="bank-well grid grid-cols-3 gap-3 rounded-xl p-3.5 text-xs">
          <div>
            <span className="text-[11px] text-slate-400">Statement Total</span>
            <div className="mt-0.5 font-semibold text-slate-100">
              <MoneyAmount cents={statement.total_cents} currency={card.currency} />
            </div>
          </div>
          <div>
            <span className="text-[11px] text-slate-400">Already Paid</span>
            <div className="mt-0.5 font-semibold text-emerald-300">
              <MoneyAmount cents={statement.paid_cents} currency={card.currency} />
            </div>
          </div>
          <div>
            <span className="text-[11px] text-slate-400">Remaining Due</span>
            <div className="mt-0.5 font-semibold text-amber-300">
              <MoneyAmount cents={statement.remaining_cents} currency={card.currency} />
            </div>
          </div>
        </div>

        {/* Source ASSET Account */}
        <div>
          <label
            htmlFor="pay-source-account"
            className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
          >
            Pay From (ASSET Account) <span className="text-rose-400">*</span>
          </label>
          {compatibleAssets.length === 0 ? (
            <p className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              No active {card.currency} ASSET accounts available. Create a checking account first.
            </p>
          ) : (
            <select
              id="pay-source-account"
              value={sourceAccountId}
              onChange={(e) => setSourceAccountId(e.target.value)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            >
              {compatibleAssets.map((acct) => {
                const bal = balancesByAccountId[acct.id];
                const balText = bal
                  ? formatCents(bal.balance_cents, acct.currency, { masked: isPrivacyMasked })
                  : '';
                return (
                  <option key={acct.id} value={acct.id}>
                    {acct.name} ({acct.subtype} · {acct.visibility})
                    {balText ? ` — ${balText}` : ''}
                  </option>
                );
              })}
            </select>
          )}
        </div>

        {/* Full vs Partial */}
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                setPayFull(true);
                setAmountCents(0);
              }}
              className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                payFull
                  ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
              }`}
            >
              Pay Full Remaining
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
              className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                !payFull
                  ? 'border-amber-500/50 bg-amber-500/10 text-amber-200'
                  : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
              }`}
            >
              Partial Payment
            </button>
          </div>

          {!payFull ? (
            <MoneyInput
              id="pay-partial-amount"
              label="Partial Payment Amount"
              valueCents={amountCents}
              onChangeCents={setAmountCents}
              currency={card.currency}
              required
              helperText={`Maximum remaining due: ${formatCents(statement.remaining_cents, card.currency, { masked: isPrivacyMasked })}`}
            />
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="pay-effective-date"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Effective Date
            </label>
            <input
              id="pay-effective-date"
              type="date"
              value={effectiveDate}
              onChange={(e) => setEffectiveDate(e.target.value)}
              className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            />
          </div>

          <div>
            <label
              htmlFor="pay-memo"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Memo (Optional)
            </label>
            <input
              id="pay-memo"
              type="text"
              maxLength={255}
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              placeholder={`Payment ${statement.statement_month}`}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
            />
          </div>
        </div>

        {/* Double-Entry Settlement Preview */}
        <div className="rounded-xl border border-slate-800 bg-[#0c1322] px-3.5 py-2.5 text-[11px] text-slate-400">
          <p className="font-medium text-slate-300">Double-Entry Ledger Posting:</p>
          <p className="font-num mt-1">
            DR {card.name} (LIABILITY){' '}
            <MoneyAmount
              cents={resolvedPayCents}
              currency={card.currency}
              showSign
              className="text-emerald-400"
            />{' '}
            · CR Source ASSET{' '}
            <MoneyAmount
              cents={-resolvedPayCents}
              currency={card.currency}
              showSign
              className="text-rose-400"
            />
          </p>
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
              disabled={submitting || compatibleAssets.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>{submitting ? 'Settling...' : 'Confirm Payment'}</span>
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
