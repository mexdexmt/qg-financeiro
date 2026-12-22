import { AlertTriangle, Landmark } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type { AccountSubtype, AccountType, Visibility } from '../../api/types';
import { Modal } from '../../components/Modal';
import { formatApiError } from '../../lib/errors';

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

export function NewAccountModal({
  isOpen,
  onClose,
  workspaceId,
  defaultCurrency,
  onCreated,
}: NewAccountModalProps) {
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
      setErrorMsg('Account name is required.');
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
      title="Create Ledger Account"
      subtitle="Add a typed account to this workspace Chart of Accounts."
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

        <div>
          <label
            htmlFor="acct-name"
            className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
          >
            Account Name <span className="text-rose-400">*</span>
          </label>
          <input
            id="acct-name"
            type="text"
            required
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Conta Corrente Principal"
            className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="acct-type"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Account Type
            </label>
            <select
              id="acct-type"
              value={type}
              onChange={(e) => handleTypeChange(e.target.value as AccountType)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            >
              <option value="ASSET">ASSET (Checking, Savings, Cash)</option>
              <option value="LIABILITY">LIABILITY (Cards, Loans)</option>
              <option value="INCOME">INCOME (Salary, Revenue)</option>
              <option value="EXPENSE">EXPENSE (Living, Bills)</option>
              <option value="EQUITY">EQUITY (Opening Balance)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="acct-subtype"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Subtype
            </label>
            <select
              id="acct-subtype"
              value={subtype}
              onChange={(e) => setSubtype(e.target.value as AccountSubtype)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            >
              {subtypes.map((sub) => (
                <option key={sub} value={sub}>
                  {sub}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="acct-currency"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Currency
            </label>
            <select
              id="acct-currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            >
              <option value="BRL">BRL — Brazilian Real</option>
              <option value="USD">USD — US Dollar</option>
              <option value="EUR">EUR — Euro</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="acct-visibility"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Visibility
            </label>
            <select
              id="acct-visibility"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
            >
              <option value="PRIVATE">PRIVATE (Only you)</option>
              <option value="SHARED">SHARED (All workspace members)</option>
            </select>
          </div>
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
            <Landmark className="h-3.5 w-3.5" />
            <span>{submitting ? 'Creating...' : 'Create Account'}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
