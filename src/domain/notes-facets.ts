export type NoteScope = 'personal' | 'family';
export type NoteSourceType = 'free' | 'plan' | 'transaction' | 'card';
export type NoteHorizon = '1y' | '5y' | '10y';
export type LedgerDirection = 'inflow' | 'outflow' | 'transfer';

export const FAMILY_PRESET_50_20_22_8 = [
  { name: 'Essenciais', category: 'ESSENTIALS', targetBps: 5000, sortOrder: 0 },
  { name: 'Reserva de Emergência', category: 'EMERGENCY_RESERVE', targetBps: 2000, sortOrder: 1 },
  { name: 'Investimentos', category: 'FIXED_INCOME', targetBps: 2200, sortOrder: 2 },
  { name: 'Lazer & Metas', category: 'GOALS', targetBps: 800, sortOrder: 3 },
] as const;

export interface DirectionEntryInput {
  readonly accountType: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
  readonly amountCents: number;
}

/**
 * Pure deterministic ledger direction classifier (zero floats; BigInt summation):
 *   1. INCOME present & no EXPENSE: SUM(INCOME) < 0 -> 'inflow', else 'outflow' (reversal)
 *   2. EXPENSE present & no INCOME: SUM(EXPENSE) > 0 -> 'outflow', else 'inflow' (refund/reversal)
 *   3. ASSET + LIABILITY only (card payment) or multi-ASSET transfer -> 'transfer'
 *   4. Otherwise: pure ASSET inflows (net > 0, no negative ASSET) -> 'inflow';
 *      pure ASSET outflows (net < 0, no positive ASSET) -> 'outflow'; else 'transfer'.
 */
export function deriveTransactionDirection(
  entries: readonly DirectionEntryInput[],
): LedgerDirection {
  if (entries.length === 0) {
    return 'transfer';
  }

  let hasIncome = false;
  let hasExpense = false;
  let hasAsset = false;
  let hasLiability = false;
  let hasPositiveAsset = false;
  let hasNegativeAsset = false;
  let assetCount = 0;

  let incomeSum = 0n;
  let expenseSum = 0n;
  let assetSum = 0n;

  for (const entry of entries) {
    const amountBig = BigInt(Math.trunc(entry.amountCents));
    switch (entry.accountType) {
      case 'INCOME':
        hasIncome = true;
        incomeSum += amountBig;
        break;
      case 'EXPENSE':
        hasExpense = true;
        expenseSum += amountBig;
        break;
      case 'ASSET':
        hasAsset = true;
        assetCount += 1;
        assetSum += amountBig;
        if (amountBig > 0n) {
          hasPositiveAsset = true;
        } else if (amountBig < 0n) {
          hasNegativeAsset = true;
        }
        break;
      case 'LIABILITY':
        hasLiability = true;
        break;
      case 'EQUITY':
        break;
    }
  }

  // 1. INCOME present & no EXPENSE
  if (hasIncome && !hasExpense) {
    return incomeSum < 0n ? 'inflow' : 'outflow';
  }

  // 2. EXPENSE present & no INCOME
  if (hasExpense && !hasIncome) {
    return expenseSum > 0n ? 'outflow' : 'inflow';
  }

  // 3. ASSET + LIABILITY only (card payment) or multi-ASSET transfer
  if (!hasIncome && !hasExpense) {
    if (hasAsset && hasLiability) {
      return 'transfer';
    }
    if (assetCount >= 2 && hasPositiveAsset && hasNegativeAsset) {
      return 'transfer';
    }
  }

  // 4. Fallback based on pure ASSET movement
  if (assetSum > 0n && !hasNegativeAsset) {
    return 'inflow';
  }
  if (assetSum < 0n && !hasPositiveAsset) {
    return 'outflow';
  }
  return 'transfer';
}

export interface FacetableNote {
  readonly id: string;
  readonly workspaceId: string;
  readonly scope: NoteScope;
  readonly sourceType: NoteSourceType;
  readonly horizon: NoteHorizon | null;
  readonly sourceId: string | null;
  readonly accountId: string | null;
  readonly accountName: string | null;
  readonly category: string | null;
  readonly noteDate: string; // 'YYYY-MM-DD'
  readonly title: string;
  readonly content: string;
  readonly createdAt: string;
}

export interface NotesFilterInput {
  readonly scope?: 'personal' | 'family' | 'both';
  readonly accountId?: string;
  readonly year?: number;
  readonly month?: number;
  readonly category?: string;
  readonly sourceType?: NoteSourceType;
  readonly horizon?: NoteHorizon;
  readonly sourceId?: string;
  readonly q?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface FacetValueCount<T extends string | number = string> {
  readonly value: T;
  readonly count: number;
}

export interface AccountFacetCount {
  readonly id: string;
  readonly name: string;
  readonly count: number;
}

export interface NotesFacetsResult {
  readonly scope: FacetValueCount<NoteScope>[];
  readonly account: AccountFacetCount[];
  readonly year: FacetValueCount<number>[];
  readonly month: FacetValueCount<number>[];
  readonly category: FacetValueCount<string>[];
  readonly sourceType: FacetValueCount<NoteSourceType>[];
  readonly horizon: FacetValueCount<NoteHorizon>[];
}

export interface FilteredNotesResult<T extends FacetableNote> {
  readonly items: T[];
  readonly total: number;
  readonly facets: NotesFacetsResult;
}

type FacetKey = 'scope' | 'account' | 'year' | 'month' | 'category' | 'sourceType' | 'horizon';

const HORIZON_ORDER: Record<NoteHorizon, number> = {
  '1y': 0,
  '5y': 1,
  '10y': 2,
};

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function parseNoteYear(noteDate: string): number {
  return Number(noteDate.slice(0, 4));
}

function parseNoteMonth(noteDate: string): number {
  return Number(noteDate.slice(5, 7));
}

/**
 * Applies combinable filters + self-excluding multi-faceted counting over an already
 * authorization-filtered list of visible notes.
 * Sorts results deterministically by noteDate DESC, createdAt DESC, id DESC.
 */
export function filterAndComputeNoteFacets<T extends FacetableNote>(
  visibleNotes: readonly T[],
  filters: NotesFilterInput,
): FilteredNotesResult<T> {
  const normalizedQuery =
    filters.q !== undefined && filters.q.trim().length > 0
      ? normalizeSearchText(filters.q.trim())
      : null;

  const normalizedCategoryFilter =
    filters.category !== undefined && filters.category.trim().length > 0
      ? filters.category.trim().toLowerCase()
      : null;

  // Base set: apply always-on filters (`sourceId` and text search `q`)
  const baseNotes: Array<{
    readonly note: T;
    readonly year: number;
    readonly month: number;
    readonly categoryLower: string | null;
  }> = [];

  for (const note of visibleNotes) {
    if (filters.sourceId !== undefined && note.sourceId !== filters.sourceId) {
      continue;
    }
    if (normalizedQuery !== null) {
      const haystack = normalizeSearchText(
        `${note.title} ${note.content} ${note.category ?? ''} ${note.accountName ?? ''}`,
      );
      if (!haystack.includes(normalizedQuery)) {
        continue;
      }
    }
    baseNotes.push({
      note,
      year: parseNoteYear(note.noteDate),
      month: parseNoteMonth(note.noteDate),
      categoryLower:
        note.category !== null && note.category.trim().length > 0
          ? note.category.trim().toLowerCase()
          : null,
    });
  }

  const matchesFacets = (
    entry: (typeof baseNotes)[number],
    excludeFacet: FacetKey | null,
  ): boolean => {
    if (
      excludeFacet !== 'scope' &&
      filters.scope !== undefined &&
      filters.scope !== 'both' &&
      entry.note.scope !== filters.scope
    ) {
      return false;
    }
    if (
      excludeFacet !== 'account' &&
      filters.accountId !== undefined &&
      entry.note.accountId !== filters.accountId
    ) {
      return false;
    }
    if (excludeFacet !== 'year' && filters.year !== undefined && entry.year !== filters.year) {
      return false;
    }
    if (excludeFacet !== 'month' && filters.month !== undefined && entry.month !== filters.month) {
      return false;
    }
    if (
      excludeFacet !== 'category' &&
      normalizedCategoryFilter !== null &&
      entry.categoryLower !== normalizedCategoryFilter
    ) {
      return false;
    }
    if (
      excludeFacet !== 'sourceType' &&
      filters.sourceType !== undefined &&
      entry.note.sourceType !== filters.sourceType
    ) {
      return false;
    }
    if (
      excludeFacet !== 'horizon' &&
      filters.horizon !== undefined &&
      entry.note.horizon !== filters.horizon
    ) {
      return false;
    }
    return true;
  };

  // Compute fully filtered items
  const matchedNotes: T[] = [];
  for (const entry of baseNotes) {
    if (matchesFacets(entry, null)) {
      matchedNotes.push(entry.note);
    }
  }

  matchedNotes.sort((a, b) => {
    if (a.noteDate !== b.noteDate) {
      return b.noteDate.localeCompare(a.noteDate);
    }
    if (a.createdAt !== b.createdAt) {
      return b.createdAt.localeCompare(a.createdAt);
    }
    return b.id.localeCompare(a.id);
  });

  const total = matchedNotes.length;
  const offset = Math.max(0, Math.trunc(filters.offset ?? 0));
  const limit = Math.max(1, Math.trunc(filters.limit ?? 50));
  const items = matchedNotes.slice(offset, offset + limit);

  // Self-excluding facet counts (BR-609, INV-606)
  const scopeCounts = new Map<NoteScope, number>();
  const accountCounts = new Map<string, { name: string; count: number }>();
  const yearCounts = new Map<number, number>();
  const monthCounts = new Map<number, number>();
  const categoryCounts = new Map<string, { label: string; count: number }>();
  const sourceTypeCounts = new Map<NoteSourceType, number>();
  const horizonCounts = new Map<NoteHorizon, number>();

  for (const entry of baseNotes) {
    if (matchesFacets(entry, 'scope')) {
      scopeCounts.set(entry.note.scope, (scopeCounts.get(entry.note.scope) ?? 0) + 1);
    }
    if (matchesFacets(entry, 'account') && entry.note.accountId !== null) {
      const existing = accountCounts.get(entry.note.accountId);
      if (existing !== undefined) {
        existing.count += 1;
      } else {
        accountCounts.set(entry.note.accountId, {
          name: entry.note.accountName ?? entry.note.accountId,
          count: 1,
        });
      }
    }
    if (matchesFacets(entry, 'year')) {
      yearCounts.set(entry.year, (yearCounts.get(entry.year) ?? 0) + 1);
    }
    if (matchesFacets(entry, 'month')) {
      monthCounts.set(entry.month, (monthCounts.get(entry.month) ?? 0) + 1);
    }
    if (matchesFacets(entry, 'category') && entry.categoryLower !== null && entry.note.category !== null) {
      const existing = categoryCounts.get(entry.categoryLower);
      if (existing !== undefined) {
        existing.count += 1;
      } else {
        categoryCounts.set(entry.categoryLower, {
          label: entry.note.category.trim(),
          count: 1,
        });
      }
    }
    if (matchesFacets(entry, 'sourceType')) {
      sourceTypeCounts.set(
        entry.note.sourceType,
        (sourceTypeCounts.get(entry.note.sourceType) ?? 0) + 1,
      );
    }
    if (matchesFacets(entry, 'horizon') && entry.note.horizon !== null) {
      horizonCounts.set(entry.note.horizon, (horizonCounts.get(entry.note.horizon) ?? 0) + 1);
    }
  }

  const scopeFacet: FacetValueCount<NoteScope>[] = [...scopeCounts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.value.localeCompare(b.value)));

  const accountFacet: AccountFacetCount[] = [...accountCounts.entries()]
    .map(([id, info]) => ({ id, name: info.name, count: info.count }))
    .sort((a, b) =>
      b.count !== a.count
        ? b.count - a.count
        : a.name !== b.name
          ? a.name.localeCompare(b.name)
          : a.id.localeCompare(b.id),
    );

  const yearFacet: FacetValueCount<number>[] = [...yearCounts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.value - a.value);

  const monthFacet: FacetValueCount<number>[] = [...monthCounts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => a.value - b.value);

  const categoryFacet: FacetValueCount<string>[] = [...categoryCounts.values()]
    .map(({ label, count }) => ({ value: label, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.value.localeCompare(b.value)));

  const sourceTypeFacet: FacetValueCount<NoteSourceType>[] = [...sourceTypeCounts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.value.localeCompare(b.value)));

  const horizonFacet: FacetValueCount<NoteHorizon>[] = [...horizonCounts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => HORIZON_ORDER[a.value] - HORIZON_ORDER[b.value]);

  return {
    items,
    total,
    facets: {
      scope: scopeFacet,
      account: accountFacet,
      year: yearFacet,
      month: monthFacet,
      category: categoryFacet,
      sourceType: sourceTypeFacet,
      horizon: horizonFacet,
    },
  };
}
