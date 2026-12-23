import { ApiClientError } from '../api/client';
import type { Locale, TranslationDictionary } from './types';

const currencyFormatterCache = new Map<string, Intl.NumberFormat>();
const integerFormatterCache = new Map<Locale, Intl.NumberFormat>();

function getCurrencyFormatter(currency: string, locale: Locale): Intl.NumberFormat {
  const code = /^[A-Z]{3}$/.test(currency) ? currency : 'BRL';
  const key = `${locale}:${code}`;
  let cached = currencyFormatterCache.get(key);
  if (!cached) {
    cached = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    currencyFormatterCache.set(key, cached);
  }
  return cached;
}

function getIntegerFormatter(locale: Locale): Intl.NumberFormat {
  let cached = integerFormatterCache.get(locale);
  if (!cached) {
    cached = new Intl.NumberFormat(locale, {
      useGrouping: true,
      maximumFractionDigits: 0,
    });
    integerFormatterCache.set(locale, cached);
  }
  return cached;
}

export function getLocalizedCurrencySymbol(currency = 'BRL', locale: Locale = 'pt-BR'): string {
  const parts = getCurrencyFormatter(currency, locale).formatToParts(0);
  const symbolPart = parts.find((p) => p.type === 'currency');
  return symbolPart?.value ?? (currency === 'BRL' ? 'R$' : currency);
}

export interface LocalizedCurrencyOptions {
  masked?: boolean;
  showSign?: boolean;
  compact?: boolean;
}

/**
 * Formats integer cents cleanly via Intl.NumberFormat respecting active locale (pt-BR / en-US)
 * with zero floating-point monetary arithmetic.
 */
export function formatCurrency(
  cents: number,
  currency = 'BRL',
  locale: Locale = 'pt-BR',
  options: LocalizedCurrencyOptions = {},
): string {
  const { masked = false, showSign = false, compact = false } = options;
  const symbol = getLocalizedCurrencySymbol(currency, locale);

  if (masked) {
    return `${symbol} •••••`;
  }

  const safeCents = Number.isSafeInteger(cents) ? cents : Math.trunc(cents);
  const isNegative = safeCents < 0;
  const absCents = Math.abs(safeCents);
  const whole = Math.floor(absCents / 100);
  const frac = absCents % 100;
  const decSep = locale === 'pt-BR' ? ',' : '.';

  if (compact && whole >= 1_000) {
    const sign = isNegative ? '-' : showSign && safeCents > 0 ? '+' : '';
    if (whole >= 1_000_000) {
      const millionsInt = Math.floor(whole / 100_000);
      const major = Math.floor(millionsInt / 10);
      const tenth = millionsInt % 10;
      return `${sign}${symbol}\u00a0${major}${decSep}${tenth}M`;
    }
    const thousandsInt = Math.floor(whole / 100);
    const major = Math.floor(thousandsInt / 10);
    const tenth = thousandsInt % 10;
    return `${sign}${symbol}\u00a0${major}${decSep}${tenth}k`;
  }

  const fracStr = String(frac).padStart(2, '0');
  const parts = getCurrencyFormatter(currency, locale).formatToParts(whole);
  const formattedAbs = parts
    .map((part) => (part.type === 'fraction' ? fracStr : part.value))
    .join('');

  if (isNegative) {
    return `-${formattedAbs}`;
  }
  if (showSign && safeCents > 0) {
    return `+${formattedAbs}`;
  }
  return formattedAbs;
}

/**
 * Formats integer cents for MoneyInput respecting locale thousand/decimal separators.
 */
export function formatCentsForLocaleInput(cents: number, locale: Locale = 'pt-BR'): string {
  const safe = Number.isSafeInteger(cents) && cents >= 0 ? cents : 0;
  const whole = Math.floor(safe / 100);
  const frac = String(safe % 100).padStart(2, '0');
  const decSep = locale === 'pt-BR' ? ',' : '.';
  return `${getIntegerFormatter(locale).format(whole)}${decSep}${frac}`;
}

/**
 * Formats integer basis points (10_000 = 100.00%) using locale decimal separator, zero float math.
 */
export function formatPercentFromBps(
  bps: number,
  locale: Locale = 'pt-BR',
  options: { showSign?: boolean; trimTrailingZeros?: boolean } = {},
): string {
  const { showSign = false, trimTrailingZeros = false } = options;
  const safeBps = Number.isSafeInteger(bps) ? bps : Math.trunc(bps);
  const isNegative = safeBps < 0;
  const absBps = Math.abs(safeBps);
  const whole = Math.floor(absBps / 100);
  const frac = absBps % 100;
  const sign = isNegative ? '-' : showSign && safeBps > 0 ? '+' : '';
  const decSep = locale === 'pt-BR' ? ',' : '.';

  if (trimTrailingZeros && frac === 0) {
    return `${sign}${whole}%`;
  }
  const fracStr = String(frac).padStart(2, '0');
  return `${sign}${whole}${decSep}${fracStr}%`;
}

function capitalizeShortMonth(raw: string): string {
  const cleaned = raw.replace(/\.$/, '');
  if (!cleaned) return cleaned;
  return cleaned[0]!.toUpperCase() + cleaned.slice(1).toLowerCase();
}

/**
 * Formats YYYY-MM-DD cleanly with Intl.DateTimeFormat in UTC (zero timezone drift).
 * Example: '2026-12-17' -> '17 Dez 2026' (pt-BR) / 'Dec 17, 2026' (en-US).
 */
export function formatLocalizedDate(isoDate: string, locale: Locale = 'pt-BR'): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(isoDate);
  if (!match) {
    return isoDate;
  }
  const year = Number.parseInt(match[1] ?? '2026', 10);
  const month = Number.parseInt(match[2] ?? '1', 10);
  const day = Number.parseInt(match[3] ?? '1', 10);
  const utcDate = new Date(Date.UTC(year, month - 1, day));

  const parts = new Intl.DateTimeFormat(locale, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).formatToParts(utcDate);

  const dayStr = parts.find((p) => p.type === 'day')?.value ?? String(day).padStart(2, '0');
  const monthStr = capitalizeShortMonth(parts.find((p) => p.type === 'month')?.value ?? '');
  const yearStr = parts.find((p) => p.type === 'year')?.value ?? String(year);

  return locale === 'pt-BR'
    ? `${dayStr} ${monthStr} ${yearStr}`
    : `${monthStr} ${dayStr}, ${yearStr}`;
}

/**
 * Formats YYYY-MM into localized month label ('Dez 2026' / 'Dec 2026', or short 'Dez' / 'Dec').
 */
export function formatLocalizedMonth(
  yyyyMm: string,
  locale: Locale = 'pt-BR',
  shortOnly = false,
): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(yyyyMm);
  if (!match) {
    return yyyyMm;
  }
  const year = Number.parseInt(match[1] ?? '2026', 10);
  const month = Number.parseInt(match[2] ?? '1', 10);
  const utcDate = new Date(Date.UTC(year, month - 1, 1));

  const monthRaw = new Intl.DateTimeFormat(locale, {
    month: 'short',
    timeZone: 'UTC',
  }).format(utcDate);

  const monthLabel = capitalizeShortMonth(monthRaw);
  return shortOnly ? monthLabel : `${monthLabel} ${year}`;
}

/**
 * Translates ApiClientError and unknown errors using the active locale dictionary.
 */
export function translateApiError(err: unknown, dict: TranslationDictionary): string {
  if (err instanceof ApiClientError) {
    if (err.code === 'RATE_LIMIT_EXCEEDED') {
      return err.retryAfterSeconds
        ? dict.errors.rateLimitWithWait(err.retryAfterSeconds)
        : dict.errors.rateLimitGeneric;
    }

    if (err.code === 'VALIDATION_ERROR' && err.details && err.details.length > 0) {
      const detailSummary = err.details
        .slice(0, 3)
        .map((d) => (d.path ? `${d.path}: ${d.message}` : d.message))
        .join(' • ');
      return dict.errors.validationPrefix(detailSummary);
    }

    const mapped = dict.errors[err.code as keyof TranslationDictionary['errors']];
    if (typeof mapped === 'string') {
      return mapped;
    }

    return err.message || dict.errors.unexpected;
  }

  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }

  return dict.errors.unexpected;
}
