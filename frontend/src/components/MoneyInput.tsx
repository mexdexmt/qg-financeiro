import type { ChangeEvent } from 'react';
import { useI18n } from '../i18n/I18nContext';
import { parseDigitsToCents } from '../lib/money';

export interface MoneyInputProps {
  id: string;
  label: string;
  valueCents: number;
  onChangeCents: (cents: number) => void;
  currency?: string;
  required?: boolean;
  disabled?: boolean;
  masked?: boolean;
  helperText?: string;
  error?: string | null;
}

/**
 * Bank-grade cents-first input control using strict digit-only integer parsing (zero float arithmetic).
 */
export function MoneyInput({
  id,
  label,
  valueCents,
  onChangeCents,
  currency = 'BRL',
  required = false,
  disabled = false,
  masked = false,
  helperText,
  error,
}: MoneyInputProps) {
  const { formatCentsInput, getCurrencySymbol, t } = useI18n();
  const symbol = getCurrencySymbol(currency);

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (masked) {
      return;
    }
    const nextCents = parseDigitsToCents(e.target.value);
    onChangeCents(nextCents);
  };

  return (
    <div>
      <label
        htmlFor={id}
        className="mb-1.5 block text-xs font-medium text-[#475569]"
      >
        {label}
        {required ? <span className="ml-1 text-[#DC2626]">*</span> : null}
      </label>
      <div
        className={`flex items-center rounded-xl border bg-white px-3 transition-all focus-within:ring-3 ${
          error
            ? 'border-[#DC2626] focus-within:border-[#DC2626] focus-within:ring-red-100'
            : 'border-[#CBD5E1] hover:border-[#94A3B8] focus-within:border-[#FF5500] focus-within:ring-[#FF5500]/15'
        } ${disabled || masked ? 'bg-[#F8FAFC] opacity-75' : ''}`}
      >
        <span className="font-num mr-2 select-none text-sm font-medium text-[#64748B]">
          {symbol}
        </span>
        <input
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          disabled={disabled || masked}
          value={masked ? '•••••' : formatCentsInput(valueCents)}
          onChange={handleChange}
          aria-invalid={Boolean(error)}
          aria-label={masked ? t.common.maskedInputAria : undefined}
          className={`font-num w-full bg-transparent py-2.5 text-right text-sm font-semibold outline-none placeholder:text-[#94A3B8] ${
            masked ? 'select-none tracking-wider text-[#64748B]' : 'text-[#111317]'
          }`}
        />
      </div>
      {error ? (
        <p className="mt-1 text-xs text-[#DC2626]">{error}</p>
      ) : helperText ? (
        <p className="mt-1 text-xs text-[#64748B]">{helperText}</p>
      ) : null}
    </div>
  );
}
