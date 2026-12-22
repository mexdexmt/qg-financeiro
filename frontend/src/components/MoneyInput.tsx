import type { ChangeEvent } from 'react';
import { formatCentsForInput, getCurrencySymbol, parseDigitsToCents } from '../lib/money';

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
  placeholder?: string;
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
      <label htmlFor={id} className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400">
        {label}
        {required ? <span className="ml-1 text-rose-400">*</span> : null}
      </label>
      <div
        className={`flex items-center rounded-lg border bg-[#0b1120] px-3 transition-colors focus-within:ring-2 ${
          error
            ? 'border-rose-500/60 focus-within:border-rose-400 focus-within:ring-rose-500/20'
            : 'border-slate-700/80 focus-within:border-emerald-500/70 focus-within:ring-emerald-500/20'
        } ${disabled ? 'opacity-60' : ''}`}
      >
        <span className="font-num mr-2 select-none text-sm font-medium text-slate-400">
          {symbol}
        </span>
        <input
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          disabled={disabled || masked}
          value={masked ? '•••••' : formatCentsForInput(valueCents)}
          onChange={handleChange}
          aria-invalid={Boolean(error)}
          aria-label={masked ? 'Masked currency input' : undefined}
          className={`font-num w-full bg-transparent py-2.5 text-right text-sm font-semibold outline-none placeholder:text-slate-500 ${
            masked ? 'select-none tracking-wider text-slate-400' : 'text-slate-100'
          }`}
        />
      </div>
      {error ? (
        <p className="mt-1 text-xs text-rose-400">{error}</p>
      ) : helperText ? (
        <p className="mt-1 text-xs text-slate-400">{helperText}</p>
      ) : null}
    </div>
  );
}
