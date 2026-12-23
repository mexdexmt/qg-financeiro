import { AlertTriangle, Landmark } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type { AccountSubtype, AccountType, Visibility } from '../../api/types';
import { Modal } from '../../components/Modal';
import { useI18n } from '../../i18n/I18nContext';

interface NewAccountModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  defaultCurrency: string;
  onCreated: () => void;
}

const SUBTYPES_BY_TYPE: Record<AccountType, readonly AccountSubtype[]> = {
  ASSET: ['CHECKING', 'SAVINGS', 'CASH', 'INVESTMENT', 'OTHER'],
  LIABILITY: ['CREDIT_CARD', 'LOAN', 'OTHER'],
  INCOME: ['SALARY', 'OTHER'],
  EXPENSE: ['OPERATING_EXPENSE', 'OTHER'],
  EQUITY: ['OPENING_BALANCE', 'OTHER'],
};

const ALL_ACCOUNT_TYPES: readonly AccountType[] = [
  'ASSET',
  'LIABILITY',
  'INCOME',
  'EXPENSE',
  'EQUITY',
];

export function NewAccountModal({
  isOpen,
  onClose,
  workspaceId,
  defaultCurrency,
  onCreated,
}: NewAccountModalProps) {
  const { t, formatApiError } = useI18n();

  const [name, setName] = useState('');
  const [type, setType] = useState<AccountType>('ASSET');
  const [subtype, setSubtype] = useState<AccountSubtype>('CHECKING');
  const [currency, setCurrency] = useState(defaultCurrency);
  const [visibility, setVisibility] = useState<Visibility>('PRIVATE');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setName('');
      setType('ASSET');
      setSubtype('CHECKING');
      setCurrency(defaultCurrency);
      setVisibility('PRIVATE');
      setErrorMsg(null);
    }
  }, [isOpen, defaultCurrency]);

  const handleTypeChange = (nextType: AccountType) => {
    setType(nextType);
    const defaultSub = SUBTYPES_BY_TYPE[nextType][0] ?? 'OTHER';
    setSubtype(defaultSub);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!name.trim()) {
      setErrorMsg(t.ledger.errAccountName);
      return;
    }

    setSubmitting(true);
    try {
      await api.createAccount({
        workspace_id: workspaceId,
        name: name.trim(),
        type,
        subtype,
        currency,
        visibility,
      });
      onCreated();
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const subtypes = SUBTYPES_BY_TYPE[type];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.ledger.newAccountModalTitle}
      subtitle={t.ledger.newAccountModalSubtitle}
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

        <div>
          <label
            htmlFor="acct-name"
            className="mb-1.5 block text-xs font-medium text-[#475569]"
          >
            {t.ledger.accountNameLabel} <span className="text-[#DC2626]">*</span>
          </label>
          <input
            id="acct-name"
            type="text"
            required
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t.ledger.accountNamePlaceholder}
            className="qg-input w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="acct-type"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.ledger.accountTypeLabel}
            </label>
            <select
              id="acct-type"
              value={type}
              onChange={(e) => handleTypeChange(e.target.value as AccountType)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
            >
              {ALL_ACCOUNT_TYPES.map((accountType) => (
                <option key={accountType} value={accountType}>
                  {t.enums.accountType[accountType]}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="acct-subtype"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.ledger.subtypeLabel}
            </label>
            <select
              id="acct-subtype"
              value={subtype}
              onChange={(e) => setSubtype(e.target.value as AccountSubtype)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
            >
              {subtypes.map((sub) => (
                <option key={sub} value={sub}>
                  {t.enums.accountSubtype[sub]}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="acct-currency"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.ledger.currencyLabel}
            </label>
            <select
              id="acct-currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
            >
              <option value="BRL">BRL</option>
              <option value="USD">USD</option>
              <option value="EUR">EUR</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="acct-visibility"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.ledger.visibilityLabel}
            </label>
            <select
              id="acct-visibility"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
            >
              <option value="PRIVATE">{t.ledger.visibilityPrivateOption}</option>
              <option value="SHARED">{t.ledger.visibilitySharedOption}</option>
            </select>
          </div>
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
            <Landmark className="h-3.5 w-3.5" />
            <span>{submitting ? t.ledger.creatingAccountCta : t.ledger.createAccountCta}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
