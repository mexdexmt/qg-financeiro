import { usePrivacy } from '../context/PrivacyContext';
import { useI18n } from '../i18n/I18nContext';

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
  const { formatCurrency, t } = useI18n();

  const formatted = formatCurrency(cents, currency, {
    masked: isPrivacyMasked,
    showSign,
    compact,
  });

  const colorClass =
    !colorize || isPrivacyMasked
      ? ''
      : cents > 0
        ? 'text-[#D9480F]'
        : cents < 0
          ? 'text-[#DC2626]'
          : 'text-[#64748B]';

  return (
    <span
      className={`font-num inline-block whitespace-nowrap ${
        isPrivacyMasked ? 'select-none tracking-wider text-[#64748B]' : colorClass
      } ${className}`}
      aria-label={isPrivacyMasked ? t.common.maskedAmountAria : undefined}
    >
      {formatted}
    </span>
  );
}
