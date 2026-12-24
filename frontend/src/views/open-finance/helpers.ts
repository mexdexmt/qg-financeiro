import type {
  OpenFinanceConsentHealth,
  OpenFinanceSyncEventStatus,
} from '../../api/types';
import type { BadgeTone } from '../../components/Badge';
import type { Locale } from '../../i18n/types';

/**
 * Validates that an Open Finance widget URL returned by the API uses HTTPS
 * (or localhost HTTP strictly in development) to prevent open-redirect / XSS.
 */
export function isSafeOpenFinanceWidgetUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (
      import.meta.env.DEV &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Formats integer basis points (e.g. 10500 -> "105%", 10250 -> "102,50%" / "102.50%")
 * without floating-point inaccuracy.
 */
export function formatYieldCdiPercent(yieldRateBps: number, locale: Locale): string {
  const safe = Number.isSafeInteger(yieldRateBps) ? yieldRateBps : Math.trunc(yieldRateBps);
  const whole = Math.floor(Math.abs(safe) / 100);
  const frac = Math.abs(safe) % 100;
  if (frac === 0) {
    return `${whole}%`;
  }
  const decSep = locale === 'pt-BR' ? ',' : '.';
  return `${whole}${decSep}${String(frac).padStart(2, '0')}%`;
}

/**
 * Formats an ISO timestamp string into a concise localized date-time label.
 */
export function formatIsoDateTime(iso: string, locale: Locale): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat(locale, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

/**
 * Extracts YYYY-MM-DD from an ISO timestamp or date string for `formatDate`.
 */
export function extractIsoDatePart(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Maps consent health to QG Bank's brand BadgeTone palette:
 * - HEALTHY -> soft orange
 * - EXPIRING_SOON / PENDING -> amber
 * - EXPIRED / REQUIRES_REAUTH -> danger red
 * - REVOKED -> neutral slate
 */
export function consentHealthBadgeTone(health: OpenFinanceConsentHealth): BadgeTone {
  switch (health) {
    case 'HEALTHY':
      return 'orange';
    case 'EXPIRING_SOON':
    case 'PENDING':
      return 'amber';
    case 'EXPIRED':
    case 'REQUIRES_REAUTH':
      return 'danger';
    case 'REVOKED':
      return 'neutral';
  }
}

export function syncEventStatusTone(status: OpenFinanceSyncEventStatus): BadgeTone {
  switch (status) {
    case 'PROCESSED':
      return 'orange';
    case 'RECEIVED':
      return 'amber';
    case 'IGNORED_DUPLICATE':
      return 'neutral';
    case 'FAILED':
      return 'danger';
  }
}

/**
 * Architectural, WCAG-compliant monogram badge classes for supported Brazilian banks
 * using QG Bank's neutral graphite, warm orange, amber, and slate palette.
 */
export function getInstitutionBadgeClasses(institutionCode: string): string {
  switch (institutionCode.toLowerCase()) {
    case 'itau':
      return 'border-[#FFD8BF] bg-[#FF5500] text-white';
    case 'inter':
      return 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]';
    case 'c6':
    case 'btg':
      return 'border-[#334155] bg-[#111317] text-white';
    case 'mercado_pago':
      return 'border-amber-200 bg-amber-50 text-amber-900';
    case 'nubank':
      return 'border-slate-300 bg-slate-800 text-white';
    case 'bradesco':
    case 'santander':
      return 'border-red-200 bg-[#FEF2F2] text-[#DC2626]';
    case 'caixa':
      return 'border-[#CBD5E1] bg-[#F1F5F9] text-[#111317]';
    default:
      return 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]';
  }
}

export function getInstitutionMonogram(institutionCode: string, shortCode?: string): string {
  if (shortCode && shortCode.trim().length > 0) {
    return shortCode.trim().slice(0, 3).toUpperCase();
  }
  const clean = institutionCode.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return clean.slice(0, 3) || 'BK';
}
