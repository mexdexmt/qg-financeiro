import type { Locale } from '../i18n/types';

export interface LedgerCategoryOption {
  /** Canonical stored category key persisted in transaction_metadata.category & financial_notes.category */
  id: string;
  labelPt: string;
  labelEn: string;
}

export const LEDGER_CATEGORIES: readonly LedgerCategoryOption[] = [
  { id: 'Moradia', labelPt: 'Moradia', labelEn: 'Housing' },
  { id: 'Alimentação', labelPt: 'Alimentação', labelEn: 'Food & Dining' },
  { id: 'Transporte', labelPt: 'Transporte', labelEn: 'Transport' },
  { id: 'Saúde', labelPt: 'Saúde', labelEn: 'Health' },
  { id: 'Educação', labelPt: 'Educação', labelEn: 'Education' },
  { id: 'Lazer', labelPt: 'Lazer', labelEn: 'Leisure' },
  { id: 'Investimentos', labelPt: 'Investimentos', labelEn: 'Investments' },
  { id: 'Salário', labelPt: 'Salário', labelEn: 'Income / Salary' },
  { id: 'Outros', labelPt: 'Outros', labelEn: 'Other' },
] as const;

export function getCategoryLabel(category: string, locale: Locale): string {
  const found = LEDGER_CATEGORIES.find(
    (c) => c.id.toLowerCase() === category.trim().toLowerCase(),
  );
  if (!found) {
    return category;
  }
  return locale === 'en-US' ? found.labelEn : found.labelPt;
}
