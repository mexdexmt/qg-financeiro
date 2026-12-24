import { AlertTriangle, CreditCard } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import {
  CARD_SKINS,
  type Account,
  type CardSkin,
  type CreateCardRequest,
  type Visibility,
} from '../../api/types';
import { CARD_SKIN_THEMES } from '../../components/GraphicalCreditCard';
import { Modal } from '../../components/Modal';
import { MoneyInput } from '../../components/MoneyInput';
import { useI18n } from '../../i18n/I18nContext';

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
  const { t, formatApiError } = useI18n();

  const [name, setName] = useState('');
  const [lastFour, setLastFour] = useState('');
  const [skin, setSkin] = useState<CardSkin>('black');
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
      setSkin('black');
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
      setErrorMsg(t.cards.errCardName);
      return;
    }

    const cleanedLastFour = lastFour.replace(/\D/g, '');
    if (cleanedLastFour.length > 0 && cleanedLastFour.length !== 4) {
      setErrorMsg(t.cards.errLastFour);
      return;
    }

    if (creditLimitCents <= 0) {
      setErrorMsg(t.cards.errCreditLimit);
      return;
    }

    if (closingDay < 1 || closingDay > 31 || dueDay < 1 || dueDay > 31) {
      setErrorMsg(t.cards.errCycleDays);
      return;
    }

    if (!autoCreateAccount && !liabilityAccountId) {
      setErrorMsg(t.cards.errSelectLiability);
      return;
    }

    const basePayload = {
      workspace_id: workspaceId,
      name: trimmedName,
      ...(cleanedLastFour.length === 4 ? { last_four: cleanedLastFour } : {}),
      skin,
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
      title={t.cards.newCardModalTitle}
      subtitle={t.cards.newCardModalSubtitle}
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

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label
              htmlFor="card-name"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.cardNameLabel} <span className="text-[#DC2626]">*</span>
            </label>
            <input
              id="card-name"
              type="text"
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t.cards.cardNamePlaceholder}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
            />
          </div>

          <div>
            <label
              htmlFor="card-last-four"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.lastFourLabel}
            </label>
            <input
              id="card-last-four"
              type="text"
              inputMode="numeric"
              maxLength={4}
              value={lastFour}
              onChange={(e) => setLastFour(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="4821"
              className="qg-input font-num w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
            />
          </div>
        </div>

        {/* Card Visual Skin Selector */}
        <div>
          <span className="mb-1.5 block text-xs font-medium text-[#475569]">
            {t.cardsPhase3b.skinPickerLabel}
          </span>
          <div className="flex flex-wrap gap-2">
            {CARD_SKINS.map((skinKey) => {
              const selected = skin === skinKey;
              return (
                <button
                  key={skinKey}
                  type="button"
                  onClick={() => setSkin(skinKey)}
                  aria-pressed={selected}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-semibold transition-all ${
                    selected
                      ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                      : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#CBD5E1]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="h-3.5 w-3.5 rounded-full border border-black/10"
                    style={{ backgroundColor: CARD_SKIN_THEMES[skinKey].swatchColor }}
                  />
                  <span>{t.enums.cardSkin[skinKey]}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <MoneyInput
            id="card-limit"
            label={t.cards.creditLimitLabel}
            valueCents={creditLimitCents}
            onChangeCents={setCreditLimitCents}
            currency={currency}
            required
          />

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="card-currency"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.cards.currencyLabel}
              </label>
              <select
                id="card-currency"
                value={currency}
                onChange={(e) => {
                  setCurrency(e.target.value);
                  setLiabilityAccountId('');
                }}
                className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
              >
                <option value="BRL">BRL</option>
                <option value="USD">USD</option>
                <option value="EUR">EUR</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="card-visibility"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.cards.visibilityLabel}
              </label>
              <select
                id="card-visibility"
                value={visibility}
                disabled={!autoCreateAccount && selectedLinkedAccount?.visibility === 'PRIVATE'}
                onChange={(e) => setVisibility(e.target.value as Visibility)}
                className="qg-input w-full rounded-xl px-3 py-2.5 text-sm disabled:opacity-60"
              >
                <option value="PRIVATE">{t.enums.visibility.PRIVATE}</option>
                <option value="SHARED">{t.enums.visibility.SHARED}</option>
              </select>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="card-closing-day"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.closingDayLabel}
            </label>
            <input
              id="card-closing-day"
              type="number"
              min={1}
              max={31}
              required
              value={closingDay}
              onChange={(e) => setClosingDay(Number.parseInt(e.target.value, 10) || 1)}
              className="qg-input font-num w-full rounded-xl px-3 py-2.5 text-sm"
            />
          </div>

          <div>
            <label
              htmlFor="card-due-day"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.dueDayLabel}
            </label>
            <input
              id="card-due-day"
              type="number"
              min={1}
              max={31}
              required
              value={dueDay}
              onChange={(e) => setDueDay(Number.parseInt(e.target.value, 10) || 1)}
              className="qg-input font-num w-full rounded-xl px-3 py-2.5 text-sm"
            />
          </div>
        </div>

        {/* Account Provisioning Mode */}
        <div className="qg-well space-y-3 rounded-xl p-3.5">
          <p className="text-xs font-semibold text-[#111317]">{t.cards.linkedLiabilityTitle}</p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setAutoCreateAccount(true)}
              className={`rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors ${
                autoCreateAccount
                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                  : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#CBD5E1]'
              }`}
            >
              {t.cards.autoCreateTitle}
              <span className="mt-0.5 block text-[10px] font-normal text-[#64748B]">
                {t.cards.autoCreateHint}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setAutoCreateAccount(false)}
              className={`rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors ${
                !autoCreateAccount
                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                  : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#CBD5E1]'
              }`}
            >
              {t.cards.linkExistingTitle}
              <span className="mt-0.5 block text-[10px] font-normal text-[#64748B]">
                {t.cards.linkExistingHint}
              </span>
            </button>
          </div>

          {!autoCreateAccount ? (
            <div>
              <label
                htmlFor="card-liability-account"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.cards.selectLiabilityLabel(currency)}
              </label>
              {availableLiabilityAccounts.length === 0 ? (
                <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  {t.cards.noLiabilityAvailable(currency)}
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
                  className="qg-input w-full rounded-xl px-3 py-2 text-sm"
                >
                  {availableLiabilityAccounts.map((acct) => (
                    <option key={acct.id} value={acct.id}>
                      {acct.name} ({t.enums.visibility[acct.visibility]})
                    </option>
                  ))}
                </select>
              )}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-[#E2E8F0] pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC]"
          >
            {t.common.cancel}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
          >
            <CreditCard className="h-3.5 w-3.5" />
            <span>{submitting ? t.cards.creatingCardCta : t.cards.createCardCta}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
