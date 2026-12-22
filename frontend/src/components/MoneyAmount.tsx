import { usePrivacy } from '../context/PrivacyContext';
import { formatCents } from '../lib/money';

export interface MoneyAmountProps {
  cents: number;
  currency?: string;
  showSign?: boolean;
  compact?: boolean;
  colorize?: boolean;
  className?: string;
}

export function MoneyAmount({
  cents,
  currency = 'BRL',
  showSign = false,
  compact = false,
  colorize = false,
  className = '',
}: MoneyAmountProps) {
  const { isPrivacyMasked } = usePrivacy();

  const formatted = formatCents(cents, currency, {
    masked: isPrivacyMasked,
    showSign,
    compact,
  });

  const colorClass =
    !colorize || isPrivacyMasked
      ? ''
      : cents > 0
        ? 'text-emerald-400'
        : cents < 0
          ? 'text-rose-400'
          : 'text-slate-300';

  return (
    <span
      className={`font-num inline-block whitespace-nowrap ${
        isPrivacyMasked ? 'select-none tracking-wider text-slate-400' : colorClass
      } ${className}`}
      aria-label={isPrivacyMasked ? 'Masked currency amount' : undefined}
    >
      {formatted}
    </span>
  );
}
