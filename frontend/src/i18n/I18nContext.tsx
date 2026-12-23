import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  formatCentsForLocaleInput,
  formatCurrency as formatCurrencyRaw,
  formatLocalizedDate,
  formatLocalizedMonth,
  formatPercentFromBps as formatPercentFromBpsRaw,
  getLocalizedCurrencySymbol,
  translateApiError,
  type LocalizedCurrencyOptions,
} from './formatters';
import { enUS } from './locales/en-US';
import { ptBR } from './locales/pt-BR';
import type { Locale, TranslationDictionary } from './types';

const LOCALE_STORAGE_KEY = 'qg_bank_locale';

const DICTIONARIES: Record<Locale, TranslationDictionary> = {
  'pt-BR': ptBR,
  'en-US': enUS,
};

function parseLocaleString(raw: string | null | undefined): Locale | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'pt-br' || normalized.startsWith('pt')) {
    return 'pt-BR';
  }
  if (normalized === 'en-us' || normalized.startsWith('en')) {
    return 'en-US';
  }
  return null;
}

function resolveInitialLocale(): Locale {
  try {
    const saved = parseLocaleString(window.localStorage.getItem(LOCALE_STORAGE_KEY));
    if (saved) return saved;
  } catch {
    // Ignore storage read errors in restricted contexts
  }

  if (typeof navigator !== 'undefined') {
    const fromNav = parseLocaleString(navigator.language);
    if (fromNav) return fromNav;
  }

  return 'pt-BR';
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: TranslationDictionary;
  formatCurrency: (
    cents: number,
    currency?: string,
    options?: LocalizedCurrencyOptions,
  ) => string;
  formatCentsInput: (cents: number) => string;
  getCurrencySymbol: (currency?: string) => string;
  formatPercentFromBps: (
    bps: number,
    options?: { showSign?: boolean; trimTrailingZeros?: boolean },
  ) => string;
  formatDate: (isoDate: string) => string;
  formatMonthLabel: (yyyyMm: string, shortOnly?: boolean) => string;
  formatApiError: (err: unknown) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(resolveInitialLocale);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // Ignore storage write errors
    }
  }, []);

  const t = DICTIONARIES[locale];

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      setLocale,
      t,
      formatCurrency: (cents, currency = 'BRL', options) =>
        formatCurrencyRaw(cents, currency, locale, options),
      formatCentsInput: (cents) => formatCentsForLocaleInput(cents, locale),
      getCurrencySymbol: (currency = 'BRL') => getLocalizedCurrencySymbol(currency, locale),
      formatPercentFromBps: (bps, options) => formatPercentFromBpsRaw(bps, locale, options),
      formatDate: (isoDate) => formatLocalizedDate(isoDate, locale),
      formatMonthLabel: (yyyyMm, shortOnly = false) =>
        formatLocalizedMonth(yyyyMm, locale, shortOnly),
      formatApiError: (err) => translateApiError(err, t),
    }),
    [locale, setLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return ctx;
}
