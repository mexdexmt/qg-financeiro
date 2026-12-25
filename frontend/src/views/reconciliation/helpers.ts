import { useEffect, type RefObject } from 'react';
import type {
  InternalTransferStatus,
  ProactiveAlertItem,
  ProactiveAlertSeverity,
  SafeToSpendStatus,
  SubscriptionStatus,
} from '../../api/types';
import type { BadgeTone } from '../../components/Badge';
import type { LocalizedCurrencyOptions } from '../../i18n/formatters';
import type { Locale, TranslationDictionary } from '../../i18n/types';
import { getCategoryLabel } from '../../lib/categories';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function useModalFocusTrap(params: {
  isOpen: boolean;
  dialogRef: RefObject<HTMLDivElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  isBusy?: boolean;
}): void {
  const { isOpen, dialogRef, initialFocusRef, onClose, isBusy = false } = params;

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const frame = requestAnimationFrame(() => {
      if (initialFocusRef?.current) {
        initialFocusRef.current.focus();
      } else if (dialogRef.current) {
        const firstFocusable = dialogRef.current.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
        firstFocusable?.focus();
      }
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!isBusy) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
        return;
      }

      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);

        if (focusables.length === 0) {
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;

        if (e.shiftKey) {
          if (
            document.activeElement === first ||
            !dialogRef.current.contains(document.activeElement)
          ) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', handleKeyDown, true);
      previouslyFocused?.focus();
    };
  }, [isOpen, dialogRef, initialFocusRef, onClose, isBusy]);
}

export function alertSeverityTone(severity: ProactiveAlertSeverity): BadgeTone {
  switch (severity) {
    case 'HIGH':
      return 'danger';
    case 'MEDIUM':
      return 'amber';
    case 'INFO':
    default:
      return 'orange';
  }
}

export function safeToSpendStatusTone(status: SafeToSpendStatus): BadgeTone {
  switch (status) {
    case 'HEALTHY':
      return 'orange';
    case 'TIGHT':
      return 'amber';
    case 'DEFICIT':
      return 'danger';
  }
}

export function transferStatusTone(status: InternalTransferStatus): BadgeTone {
  switch (status) {
    case 'SUGGESTED':
      return 'amber';
    case 'CONFIRMED':
      return 'orange';
    case 'DISMISSED':
      return 'neutral';
  }
}

export function subscriptionStatusTone(status: SubscriptionStatus): BadgeTone {
  switch (status) {
    case 'CONFIRMED':
      return 'orange';
    case 'SUGGESTED':
      return 'amber';
    case 'IGNORED':
      return 'neutral';
    case 'CANCELLED':
      return 'danger';
  }
}

export function extractIsoDate(isoTimestamp: string | null | undefined): string | null {
  if (!isoTimestamp) {
    return null;
  }
  const datePart = isoTimestamp.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(datePart) ? datePart : null;
}

export function shiftYearMonth(yyyyMm: string, deltaMonths: number): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(yyyyMm);
  if (!match) {
    return yyyyMm;
  }
  const year = Number.parseInt(match[1] ?? '2026', 10);
  const month = Number.parseInt(match[2] ?? '1', 10);
  const total = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

function readMetaString(
  meta: Record<string, string | number | boolean | null>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function readMetaNumber(
  meta: Record<string, string | number | boolean | null>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

export interface FormattedProactiveAlert {
  title: string;
  detail: string;
  actionLabel: string;
}

export function formatProactiveAlert(
  alert: ProactiveAlertItem,
  ctx: {
    t: TranslationDictionary;
    locale: Locale;
    currency: string;
    isPrivacyMasked: boolean;
    formatCurrency: (
      cents: number,
      currency?: string,
      options?: LocalizedCurrencyOptions,
    ) => string;
    formatPercentFromBps: (
      bps: number,
      options?: { showSign?: boolean; trimTrailingZeros?: boolean },
    ) => string;
  },
): FormattedProactiveAlert {
  const { t, locale, currency, isPrivacyMasked, formatCurrency, formatPercentFromBps } = ctx;
  const meta = alert.metadata ?? {};
  const alertCurrency = readMetaString(meta, ['currency']) ?? currency;

  const actionLabel =
    alert.target_tab === 'cards'
      ? t.intelligence.alertActionCards
      : alert.target_tab === 'open_finance'
        ? t.intelligence.alertActionOpenFinance
        : t.intelligence.alertActionIntelligence;

  switch (alert.type) {
    case 'CREDIT_CONTAINMENT_EXCEEDED': {
      const scope =
        readMetaString(meta, ['card_name', 'scope_label', 'scope']) ??
        t.intelligence.alertDefaultScope;
      const excessCents = readMetaNumber(meta, ['excess_cents', 'overrun_cents', 'delta_cents']);
      const excessText =
        excessCents !== null && excessCents > 0
          ? formatCurrency(excessCents, alertCurrency, { masked: isPrivacyMasked })
          : null;
      return {
        title: t.intelligence.alertCreditExceededTitle,
        detail: t.intelligence.alertCreditExceededDetail(scope, excessText),
        actionLabel,
      };
    }

    case 'CREDIT_CONTAINMENT_NEAR': {
      const scope =
        readMetaString(meta, ['card_name', 'scope_label', 'scope']) ??
        t.intelligence.alertDefaultScope;
      const utilBps = readMetaNumber(meta, ['utilization_bps', 'usage_bps']);
      const pctText =
        utilBps !== null
          ? formatPercentFromBps(Math.round(utilBps), { trimTrailingZeros: true })
          : null;
      return {
        title: t.intelligence.alertCreditNearTitle,
        detail: t.intelligence.alertCreditNearDetail(scope, pctText),
        actionLabel,
      };
    }

    case 'OPEN_FINANCE_CONSENT_EXPIRING': {
      const institution = readMetaString(meta, ['institution_name', 'bank_name', 'institution']);
      const days = readMetaNumber(meta, ['days_until_expiry', 'days_remaining', 'days']);
      return {
        title: t.intelligence.alertConsentExpiringTitle,
        detail: t.intelligence.alertConsentExpiringDetail(
          institution,
          days !== null ? Math.max(0, Math.round(days)) : null,
        ),
        actionLabel,
      };
    }

    case 'OPEN_FINANCE_CONSENT_EXPIRED': {
      const institution = readMetaString(meta, ['institution_name', 'bank_name', 'institution']);
      return {
        title: t.intelligence.alertConsentExpiredTitle,
        detail: t.intelligence.alertConsentExpiredDetail(institution),
        actionLabel,
      };
    }

    case 'SUBSCRIPTION_PRICE_HIKE': {
      const merchant = readMetaString(meta, [
        'display_name',
        'merchant',
        'subscription_name',
        'normalized_merchant',
      ]);
      const deltaCents = readMetaNumber(meta, ['price_delta_cents', 'delta_cents']);
      const deltaText =
        deltaCents !== null && deltaCents > 0
          ? formatCurrency(deltaCents, alertCurrency, {
              masked: isPrivacyMasked,
              showSign: true,
            })
          : null;
      return {
        title: t.intelligence.alertSubscriptionHikeTitle,
        detail: t.intelligence.alertSubscriptionHikeDetail(merchant, deltaText),
        actionLabel,
      };
    }

    case 'BUDGET_OVER_LIMIT': {
      const rawCategory = readMetaString(meta, ['category', 'category_name']);
      const category = rawCategory ? getCategoryLabel(rawCategory, locale) : null;
      const overrunCents = readMetaNumber(meta, ['overrun_cents', 'excess_cents']);
      const spentCents = readMetaNumber(meta, ['spent_cents']);
      const limitCents = readMetaNumber(meta, ['effective_limit_cents', 'monthly_limit_cents']);
      const computedOverrun =
        overrunCents !== null
          ? overrunCents
          : spentCents !== null && limitCents !== null && spentCents > limitCents
            ? spentCents - limitCents
            : null;
      const overrunText =
        computedOverrun !== null && computedOverrun > 0
          ? formatCurrency(computedOverrun, alertCurrency, { masked: isPrivacyMasked })
          : null;
      return {
        title: t.intelligence.alertBudgetOverTitle,
        detail: t.intelligence.alertBudgetOverDetail(category, overrunText),
        actionLabel,
      };
    }

    case 'UNRECONCILED_TRANSFERS': {
      const count = readMetaNumber(meta, ['count', 'pending_count', 'suggested_count']);
      const volumeCents = readMetaNumber(meta, ['volume_cents', 'total_volume_cents']);
      const volumeText =
        volumeCents !== null && volumeCents > 0
          ? formatCurrency(volumeCents, alertCurrency, { masked: isPrivacyMasked })
          : null;
      return {
        title: t.intelligence.alertUnreconciledTransfersTitle,
        detail: t.intelligence.alertUnreconciledTransfersDetail(
          count !== null ? Math.round(count) : null,
          volumeText,
        ),
        actionLabel,
      };
    }
  }
}
