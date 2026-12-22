export const MAX_AMOUNT_CENTS = 10_000_000_000_000 as const;
export const MAX_INSTALLMENT_COUNT = 120 as const;

const formatterCache = new Map<string, Intl.NumberFormat>();
const integerGroupFormatter = new Intl.NumberFormat('pt-BR', {
  useGrouping: true,
  maximumFractionDigits: 0,
});

function getCurrencyFormatter(currency: string): Intl.NumberFormat {
  const code = /^[A-Z]{3}$/.test(currency) ? currency : 'BRL';
  let cached = formatterCache.get(code);
  if (!cached) {
    cached = new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    formatterCache.set(code, cached);
  }
  return cached;
}

export function getCurrencySymbol(currency = 'BRL'): string {
  const parts = getCurrencyFormatter(currency).formatToParts(0);
  const symbolPart = parts.find((p) => p.type === 'currency');
  return symbolPart?.value ?? (currency === 'BRL' ? 'R$' : currency);
}

export interface FormatCentsOptions {
  masked?: boolean;
  showSign?: boolean;
  compact?: boolean;
}

/**
 * Formats signed integer cents into pt-BR currency string using Intl.NumberFormat
 * without mutating or relying on floating-point monetary arithmetic.
 */
export function formatCents(
  cents: number,
  currency = 'BRL',
  options: FormatCentsOptions = {},
): string {
  const { masked = false, showSign = false, compact = false } = options;
  const symbol = getCurrencySymbol(currency);

  if (masked) {
    return `${symbol} •••••`;
  }

  const safeCents = Number.isSafeInteger(cents) ? cents : Math.trunc(cents);
  const isNegative = safeCents < 0;
  const absCents = Math.abs(safeCents);
  const whole = Math.floor(absCents / 100);
  const frac = absCents % 100;

  if (compact && whole >= 1_000) {
    const sign = isNegative ? '-' : showSign && safeCents > 0 ? '+' : '';
    if (whole >= 1_000_000) {
      const millionsInt = Math.floor(whole / 100_000);
      const major = Math.floor(millionsInt / 10);
      const tenth = millionsInt % 10;
      return `${sign}${symbol}\u00a0${major},${tenth}M`;
    }
    const thousandsInt = Math.floor(whole / 100);
    const major = Math.floor(thousandsInt / 10);
    const tenth = thousandsInt % 10;
    return `${sign}${symbol}\u00a0${major},${tenth}k`;
  }

  const fracStr = String(frac).padStart(2, '0');
  const parts = getCurrencyFormatter(currency).formatToParts(whole);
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
 * Formats integer cents as pt-BR decimal string without currency prefix (e.g. 123456 -> "1.234,56").
 */
export function formatCentsForInput(cents: number): string {
  const safe = Number.isSafeInteger(cents) && cents >= 0 ? cents : 0;
  const whole = Math.floor(safe / 100);
  const frac = String(safe % 100).padStart(2, '0');
  return `${integerGroupFormatter.format(whole)},${frac}`;
}

/**
 * Strict digit-only string parser converting user currency text into non-negative integer cents.
 * Never uses float multiplication.
 */
export function parseDigitsToCents(raw: string): number {
  const digitsOnly = raw.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  if (digitsOnly.length === 0) {
    return 0;
  }
  const bounded = digitsOnly.slice(0, 14);
  const parsed = Number.parseInt(bounded, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return 0;
  }
  return parsed > MAX_AMOUNT_CENTS ? MAX_AMOUNT_CENTS : parsed;
}

/**
 * Pure UI preview of the backend penny-spread installment split (authoritative values come from API).
 */
export function previewInstallmentSplit(
  totalCents: number,
  installmentCount: number,
  strategy: 'FIRST' | 'LAST' = 'FIRST',
): number[] {
  if (
    !Number.isSafeInteger(totalCents) ||
    totalCents <= 0 ||
    !Number.isSafeInteger(installmentCount) ||
    installmentCount < 1 ||
    installmentCount > MAX_INSTALLMENT_COUNT
  ) {
    return [];
  }

  const base = Math.floor(totalCents / installmentCount);
  const remainder = totalCents % installmentCount;

  const result: number[] = [];
  for (let i = 0; i < installmentCount; i += 1) {
    const getsExtra =
      strategy === 'FIRST' ? i < remainder : i >= installmentCount - remainder;
    result.push(getsExtra ? base + 1 : base);
  }
  return result;
}

/**
 * Safe integer utilization percentage in [0, 999] for visual progress bars.
 */
export function computePercentInt(usedCents: number, totalCents: number): number {
  if (!Number.isSafeInteger(usedCents) || !Number.isSafeInteger(totalCents) || totalCents <= 0) {
    return 0;
  }
  if (usedCents <= 0) {
    return 0;
  }
  const scaled = (BigInt(usedCents) * 100n) / BigInt(totalCents);
  const num = Number(scaled);
  return num > 999 ? 999 : num;
}
