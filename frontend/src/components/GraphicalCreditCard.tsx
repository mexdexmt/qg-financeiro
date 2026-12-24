import type { CardSkin, CreditCardSummary } from '../api/types';
import { useI18n } from '../i18n/I18nContext';
import { computePercentInt } from '../lib/money';
import { MoneyAmount } from './MoneyAmount';

export interface CardSkinTheme {
  background: string;
  swatchColor: string;
  isLightSurface: boolean;
  chipFill: string;
  chipStroke: string;
  borderColor: string;
}

/**
 * Curated banking card surface themes.
 * Explicit color exception scoped strictly to the graphical credit card face.
 */
export const CARD_SKIN_THEMES: Record<CardSkin, CardSkinTheme> = {
  black: {
    background: 'linear-gradient(135deg, #1A1D24 0%, #0D0F14 58%, #262B36 100%)',
    swatchColor: '#14171D',
    isLightSurface: false,
    chipFill: '#D4B475',
    chipStroke: '#9A7D43',
    borderColor: 'rgba(255,255,255,0.12)',
  },
  platinum: {
    background: 'linear-gradient(135deg, #F4F6F9 0%, #D4DCE6 54%, #E8EDF4 100%)',
    swatchColor: '#CBD5E1',
    isLightSurface: true,
    chipFill: '#C5B07F',
    chipStroke: '#8F7B4F',
    borderColor: 'rgba(17,19,23,0.14)',
  },
  green: {
    background: 'linear-gradient(135deg, #0E3F30 0%, #145238 56%, #08291F 100%)',
    swatchColor: '#145238',
    isLightSurface: false,
    chipFill: '#DEC285',
    chipStroke: '#9B8048',
    borderColor: 'rgba(255,255,255,0.14)',
  },
  blue: {
    background: 'linear-gradient(135deg, #102A54 0%, #1D3F7A 56%, #0B1B38 100%)',
    swatchColor: '#1D3F7A',
    isLightSurface: false,
    chipFill: '#D9C08B',
    chipStroke: '#987E4B',
    borderColor: 'rgba(255,255,255,0.14)',
  },
  qg_orange: {
    background: 'linear-gradient(135deg, #FF5500 0%, #E04B00 58%, #B83808 100%)',
    swatchColor: '#FF5500',
    isLightSurface: false,
    chipFill: '#F2D79D',
    chipStroke: '#A6833E',
    borderColor: 'rgba(255,255,255,0.2)',
  },
  graphite: {
    background: 'linear-gradient(135deg, #3A4658 0%, #242E3D 58%, #475569 100%)',
    swatchColor: '#334155',
    isLightSurface: false,
    chipFill: '#D4C39A',
    chipStroke: '#8F7E56',
    borderColor: 'rgba(255,255,255,0.14)',
  },
  burgundy: {
    background: 'linear-gradient(135deg, #691731 0%, #841F3F 56%, #450D20 100%)',
    swatchColor: '#7F1D3A',
    isLightSurface: false,
    chipFill: '#E2C78E',
    chipStroke: '#9C804A',
    borderColor: 'rgba(255,255,255,0.15)',
  },
};

export function resolveCardSkin(skin?: string | null): CardSkin {
  if (skin && skin in CARD_SKIN_THEMES) {
    return skin as CardSkin;
  }
  return 'black';
}

export interface GraphicalCreditCardProps {
  card: CreditCardSummary;
  compact?: boolean;
  className?: string;
}

export function GraphicalCreditCard({
  card,
  compact = false,
  className = '',
}: GraphicalCreditCardProps) {
  const { t } = useI18n();
  const skinKey = resolveCardSkin(card.skin);
  const theme = CARD_SKIN_THEMES[skinKey];

  const usedPct = computePercentInt(card.used_limit_cents, card.credit_limit_cents);
  const clampedPct = Math.min(100, Math.max(0, usedPct));
  const isOverLimit = card.available_limit_cents < 0;

  const textPrimary = theme.isLightSurface ? 'text-[#111317]' : 'text-white';
  const textMuted = theme.isLightSurface ? 'text-[#475569]' : 'text-white/75';
  const pillBg = theme.isLightSurface
    ? 'bg-[#111317]/8 text-[#111317]'
    : 'bg-white/14 text-white';
  const trackBg = theme.isLightSurface ? 'bg-[#111317]/12' : 'bg-white/20';
  const barFill = isOverLimit
    ? '#DC2626'
    : skinKey === 'qg_orange'
      ? '#FFFFFF'
      : theme.isLightSurface
        ? '#FF5500'
        : '#FF8533';

  return (
    <div
      style={{
        background: theme.background,
        borderColor: theme.borderColor,
      }}
      className={`qg-card-face relative aspect-[1.586/1] w-full overflow-hidden rounded-2xl border select-none shadow-[0_14px_32px_rgba(17,19,23,0.18)] ${
        compact ? 'p-4' : 'p-5 sm:p-6'
      } ${className}`}
    >
      {/* Subtle architectural specular highlight */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-16 -right-14 h-44 w-44 rounded-full"
        style={{
          background: theme.isLightSurface
            ? 'radial-gradient(circle, rgba(255,255,255,0.65) 0%, rgba(255,255,255,0) 70%)'
            : 'radial-gradient(circle, rgba(255,255,255,0.14) 0%, rgba(255,255,255,0) 70%)',
        }}
      />

      <div className="relative flex h-full flex-col justify-between">
        {/* Top Row: Brand & Visibility Pill */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <span
              className={`font-display block text-[10px] font-bold tracking-[0.18em] uppercase ${textMuted}`}
            >
              {t.brand.name}
            </span>
            <h3
              className={`font-display mt-0.5 truncate font-bold tracking-tight ${textPrimary} ${
                compact ? 'text-sm' : 'text-base'
              }`}
            >
              {card.name}
            </h3>
          </div>

          <span
            className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-semibold backdrop-blur-xs ${pillBg}`}
          >
            {t.enums.visibility[card.visibility]}
          </span>
        </div>

        {/* Middle Row: Metallic EMV Chip, Contactless Glyph & Masked Digits */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {/* Subtle Metallic EMV Chip SVG */}
            <svg
              width={compact ? '30' : '36'}
              height={compact ? '22' : '26'}
              viewBox="0 0 36 26"
              fill="none"
              aria-hidden="true"
              className="shrink-0"
            >
              <rect
                x="0.75"
                y="0.75"
                width="34.5"
                height="24.5"
                rx="4.5"
                fill={theme.chipFill}
                stroke={theme.chipStroke}
                strokeWidth="1.2"
              />
              <line x1="12" y1="1" x2="12" y2="25" stroke={theme.chipStroke} strokeWidth="0.9" />
              <line x1="24" y1="1" x2="24" y2="25" stroke={theme.chipStroke} strokeWidth="0.9" />
              <line x1="1" y1="9" x2="12" y2="9" stroke={theme.chipStroke} strokeWidth="0.9" />
              <line x1="24" y1="9" x2="35" y2="9" stroke={theme.chipStroke} strokeWidth="0.9" />
              <line x1="1" y1="17" x2="12" y2="17" stroke={theme.chipStroke} strokeWidth="0.9" />
              <line x1="24" y1="17" x2="35" y2="17" stroke={theme.chipStroke} strokeWidth="0.9" />
            </svg>

            {/* Contactless Waves SVG */}
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
              className={textMuted}
            >
              <path
                d="M8.5 16.5C10.5 14.5 10.5 9.5 8.5 7.5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
              <path
                d="M12.5 19C16 15.5 16 8.5 12.5 5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
              <path
                d="M16.5 21.5C21.5 16.5 21.5 7.5 16.5 2.5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
          </div>

          <p
            className={`font-num tracking-[0.16em] font-semibold ${textPrimary} ${
              compact ? 'text-xs' : 'text-sm'
            }`}
          >
            •••• •••• •••• {card.last_four ?? '••••'}
          </p>
        </div>

        {/* Bottom Row: Limit Utilization Bar & Cycle Dates */}
        <div className="space-y-1.5">
          <div className={`h-1.5 w-full overflow-hidden rounded-full ${trackBg}`}>
            <div
              className="h-full rounded-full transition-all duration-300"
              style={{
                width: `${clampedPct}%`,
                backgroundColor: barFill,
              }}
            />
          </div>

          <div className="flex items-end justify-between gap-2 text-[11px]">
            <div className="min-w-0">
              <span className={`block text-[10px] ${textMuted}`}>{t.cards.usedLimit}</span>
              <MoneyAmount
                cents={card.used_limit_cents}
                currency={card.currency}
                className={`font-semibold ${textPrimary}`}
              />
            </div>

            <div className="text-right">
              <span className={`font-num block text-[10px] ${textMuted}`}>
                {t.cards.closesDay(card.closing_day)} · {t.cards.dueDay(card.due_day)}
              </span>
              <span className={`font-num text-[11px] font-semibold ${textPrimary}`}>
                {usedPct}% ·{' '}
                <MoneyAmount cents={card.available_limit_cents} currency={card.currency} />
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
