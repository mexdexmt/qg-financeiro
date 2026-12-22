import { AlertTriangle, CreditCard } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type { Account, CreateCardRequest, Visibility } from '../../api/types';
import { Modal } from '../../components/Modal';
import { MoneyInput } from '../../components/MoneyInput';
import { formatApiError } from '../../lib/errors';

interface NewCardModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  defaultCurrency: string;
  accounts: Account[];
  linkedLiabilityAccountIds: ReadonlySet<string>;
  onCreated: (cardId: string) => void;
}

export function NewCardModal({
  isOpen,
  onClose,
  workspaceId,
  defaultCurrency,
  accounts,
  linkedLiabilityAccountIds,
  onCreated,
}: NewCardModalProps) {
  const [name, setName] = useState('');
  const [lastFour, setLastFour] = useState('');
  const [currency, setCurrency] = useState(defaultCurrency);
  const [creditLimitCents, setCreditLimitCents] = useState(500_000);
  const [closingDay, setClosingDay] = useState(10);
  const [dueDay, setDueDay] = useState(17);
  const [visibility, setVisibility] = useState<Visibility>('PRIVATE');
  const [autoCreateAccount, setAutoCreateAccount] = useState(true);
  const [liabilityAccountId, setLiabilityAccountId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const availableLiabilityAccounts = useMemo(
    () =>
      accounts.filter(
        (a) =>
          a.type === 'LIABILITY' &&
          !a.is_archived &&
          a.currency === currency &&
          !linkedLiabilityAccountIds.has(a.id),
      ),
    [accounts, currency, linkedLiabilityAccountIds],
  );

  useEffect(() => {
    if (isOpen) {
      setName('');
      setLastFour('');
      setCurrency(defaultCurrency);
      setCreditLimitCents(500_000);
      setClosingDay(10);
      setDueDay(17);
      setVisibility('PRIVATE');
      setAutoCreateAccount(true);
      setLiabilityAccountId('');
      setErrorMsg(null);
    }
  }, [isOpen, defaultCurrency]);

  useEffect(() => {
    if (!autoCreateAccount && availableLiabilityAccounts.length > 0 && !liabilityAccountId) {
      const first = availableLiabilityAccounts[0];
      if (first) {
        setLiabilityAccountId(first.id);
        if (first.visibility === 'PRIVATE') {
          setVisibility('PRIVATE');
        }
      }
    }
  }, [autoCreateAccount, availableLiabilityAccounts, liabilityAccountId]);

  const selectedLinkedAccount = useMemo(
    () => availableLiabilityAccounts.find((a) => a.id === liabilityAccountId) ?? null,
    [availableLiabilityAccounts, liabilityAccountId],
  );

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg('Card name is required.');
      return;
    }

    const cleanedLastFour = lastFour.replace(/\D/g, '');
    if (cleanedLastFour.length > 0 && cleanedLastFour.length !== 4) {
      setErrorMsg('Last four digits must be exactly 4 numeric digits (or leave blank).');
      return;
    }

    if (creditLimitCents <= 0) {
      setErrorMsg('Credit limit must be greater than zero.');
      return;
    }

    if (closingDay < 1 || closingDay > 31 || dueDay < 1 || dueDay > 31) {
      setErrorMsg('Closing day and due day must be integers between 1 and 31.');
      return;
    }

    if (!autoCreateAccount && !liabilityAccountId) {
      setErrorMsg('Select an existing LIABILITY account or enable auto-create.');
      return;
    }

    const basePayload = {
      workspace_id: workspaceId,
      name: trimmedName,
      ...(cleanedLastFour.length === 4 ? { last_four: cleanedLastFour } : {}),
      currency,
      credit_limit_cents: creditLimitCents,
      closing_day: closingDay,
      due_day: dueDay,
      visibility:
        !autoCreateAccount && selectedLinkedAccount?.visibility === 'PRIVATE'
          ? ('PRIVATE' as const)
          : visibility,
    };

    const payload: CreateCardRequest = autoCreateAccount
      ? { ...basePayload, auto_create_account: true }
      : { ...basePayload, liability_account_id: liabilityAccountId };

    setSubmitting(true);
    try {
      const created = await api.createCard(payload);
      onCreated(created.id);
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
      title="Register Credit Card"
      subtitle="Link a dedicated LIABILITY ledger account for real-time limit & billing cycle tracking."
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

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label
              htmlFor="card-name"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Card Name <span className="text-rose-400">*</span>
            </label>
            <input
              id="card-name"
              type="text"
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Cartão Principal Black"
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
            />
          </div>

          <div>
            <label
              htmlFor="card-last-four"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Last 4 Digits
            </label>
            <input
              id="card-last-four"
              type="text"
              inputMode="numeric"
              maxLength={4}
              value={lastFour}
              onChange={(e) => setLastFour(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="4821"
              className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
            />
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <MoneyInput
            id="card-limit"
            label="Credit Limit"
            valueCents={creditLimitCents}
            onChangeCents={setCreditLimitCents}
            currency={currency}
            required
          />

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="card-currency"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
              >
                Currency
              </label>
              <select
                id="card-currency"
                value={currency}
                onChange={(e) => {
                  setCurrency(e.target.value);
                  setLiabilityAccountId('');
                }}
                className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
              >
                <option value="BRL">BRL</option>
                <option value="USD">USD</option>
                <option value="EUR">EUR</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="card-visibility"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
              >
                Visibility
              </label>
              <select
                id="card-visibility"
                value={visibility}
                disabled={!autoCreateAccount && selectedLinkedAccount?.visibility === 'PRIVATE'}
                onChange={(e) => setVisibility(e.target.value as Visibility)}
                className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70 disabled:opacity-60"
              >
                <option value="PRIVATE">PRIVATE</option>
                <option value="SHARED">SHARED</option>
              </select>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="card-closing-day"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Closing Day (Melhor Dia)
            </label>
            <input
              id="card-closing-day"
              type="number"
              min={1}
              max={31}
              required
              value={closingDay}
              onChange={(e) => setClosingDay(Number.parseInt(e.target.value, 10) || 1)}
              className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            />
          </div>

          <div>
            <label
              htmlFor="card-due-day"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Payment Due Day
            </label>
            <input
              id="card-due-day"
              type="number"
              min={1}
              max={31}
              required
              value={dueDay}
              onChange={(e) => setDueDay(Number.parseInt(e.target.value, 10) || 1)}
              className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            />
          </div>
        </div>

        {/* Account Provisioning Mode */}
        <div className="bank-well space-y-3 rounded-xl p-3.5">
          <p className="text-xs font-semibold text-slate-200">Linked Liability Account</p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setAutoCreateAccount(true)}
              className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                autoCreateAccount
                  ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
              }`}
            >
              Auto-create Liability Account
              <span className="mt-0.5 block text-[10px] font-normal text-slate-400">
                Recommended (`auto_create_account: true`)
              </span>
            </button>
            <button
              type="button"
              onClick={() => setAutoCreateAccount(false)}
              className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                !autoCreateAccount
                  ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
              }`}
            >
              Link Existing Account
              <span className="mt-0.5 block text-[10px] font-normal text-slate-400">
                Attach an unlinked LIABILITY account
              </span>
            </button>
          </div>

          {!autoCreateAccount ? (
            <div>
              <label
                htmlFor="card-liability-account"
                className="mb-1.5 block text-xs font-medium text-slate-400"
              >
                Select Unlinked LIABILITY Account ({currency})
              </label>
              {availableLiabilityAccounts.length === 0 ? (
                <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  No unlinked {currency} LIABILITY accounts found. Use Auto-create above instead.
                </p>
              ) : (
                <select
                  id="card-liability-account"
                  value={liabilityAccountId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setLiabilityAccountId(nextId);
                    const acct = availableLiabilityAccounts.find((a) => a.id === nextId);
                    if (acct?.visibility === 'PRIVATE') {
                      setVisibility('PRIVATE');
                    }
                  }}
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
                >
                  {availableLiabilityAccounts.map((acct) => (
                    <option key={acct.id} value={acct.id}>
                      {acct.name} ({acct.visibility})
                    </option>
                  ))}
                </select>
              )}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-slate-800 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
          >
            <CreditCard className="h-3.5 w-3.5" />
            <span>{submitting ? 'Creating Card...' : 'Create Credit Card'}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
