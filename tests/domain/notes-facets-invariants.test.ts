import {
  loadNotesFacetsModule,
  type DirectionEntryInput,
  type FacetableNote,
  type FacetValueCount,
  type LedgerDirection,
  type NotesFacetsModule,
  type NotesFilterInput,
} from '../helpers/domain-loader';

function sumCounts(items: readonly FacetValueCount<string | number>[]): number {
  return items.reduce((acc, item) => acc + item.count, 0);
}

function facetCountMap<T extends string | number>(
  items: readonly FacetValueCount<T>[],
): Record<string, number> {
  const map: Record<string, number> = {};
  for (const item of items) {
    map[String(item.value)] = item.count;
  }
  return map;
}

describe('Phase 3A Pure Domain Invariants — Family Preset, Ledger Direction & Multi-Faceted Notes (INV-601, INV-604, INV-606)', () => {
  let nf: NotesFacetsModule | undefined;

  beforeAll(() => {
    nf = loadNotesFacetsModule();
  });

  function getNf(): NotesFacetsModule {
    return nf ?? loadNotesFacetsModule();
  }

  describe('FAMILY_PRESET_50_20_22_8 — Exact 10,000 BPS Integrity (INV-601, BR-601)', () => {
    it('exports 4 canonical starter buckets summing to exactly 10,000 integer basis points', () => {
      const mod = getNf();
      const preset = mod.FAMILY_PRESET_50_20_22_8;

      expect(preset).toHaveLength(4);
      expect(preset.map((b) => b.name)).toEqual([
        'Essenciais',
        'Reserva de Emergência',
        'Investimentos',
        'Lazer & Metas',
      ]);
      expect(preset.map((b) => b.category)).toEqual([
        'ESSENTIALS',
        'EMERGENCY_RESERVE',
        'FIXED_INCOME',
        'GOALS',
      ]);
      expect(preset.map((b) => b.targetBps)).toEqual([5000, 2000, 2200, 800]);
      expect(preset.map((b) => b.sortOrder)).toEqual([0, 1, 2, 3]);

      for (const bucket of preset) {
        expect(Number.isSafeInteger(bucket.targetBps)).toBe(true);
        expect(bucket.targetBps).toBeGreaterThan(0);
      }

      const totalBps = preset.reduce((sum, b) => sum + b.targetBps, 0);
      expect(totalBps).toBe(10_000);
    });
  });

  describe('deriveTransactionDirection — Deterministic Double-Entry Classification (INV-604, BR-605)', () => {
    it.each<readonly [string, LedgerDirection, readonly DirectionEntryInput[]]>([
      [
        'salary inflow (+ASSET / -INCOME)',
        'inflow',
        [
          { accountType: 'ASSET', amountCents: 800_000 },
          { accountType: 'INCOME', amountCents: -800_000 },
        ],
      ],
      [
        'multi-source income inflow (+ASSET / -INCOME / -INCOME)',
        'inflow',
        [
          { accountType: 'ASSET', amountCents: 950_000 },
          { accountType: 'INCOME', amountCents: -800_000 },
          { accountType: 'INCOME', amountCents: -150_000 },
        ],
      ],
      [
        'income reversal (-ASSET / +INCOME)',
        'outflow',
        [
          { accountType: 'ASSET', amountCents: -800_000 },
          { accountType: 'INCOME', amountCents: 800_000 },
        ],
      ],
      [
        'Pix / debit expense (+EXPENSE / -ASSET)',
        'outflow',
        [
          { accountType: 'EXPENSE', amountCents: 12_500 },
          { accountType: 'ASSET', amountCents: -12_500 },
        ],
      ],
      [
        'credit card purchase (+EXPENSE / -LIABILITY)',
        'outflow',
        [
          { accountType: 'EXPENSE', amountCents: 30_000 },
          { accountType: 'LIABILITY', amountCents: -30_000 },
        ],
      ],
      [
        'split multi-category expense (+EXPENSE + +EXPENSE / -ASSET)',
        'outflow',
        [
          { accountType: 'EXPENSE', amountCents: 5_000 },
          { accountType: 'EXPENSE', amountCents: 7_500 },
          { accountType: 'ASSET', amountCents: -12_500 },
        ],
      ],
      [
        'debit expense refund / reversal (+ASSET / -EXPENSE)',
        'inflow',
        [
          { accountType: 'ASSET', amountCents: 12_500 },
          { accountType: 'EXPENSE', amountCents: -12_500 },
        ],
      ],
      [
        'credit card expense refund / reversal (+LIABILITY / -EXPENSE)',
        'inflow',
        [
          { accountType: 'LIABILITY', amountCents: 10_000 },
          { accountType: 'EXPENSE', amountCents: -10_000 },
        ],
      ],
      [
        'checking-to-savings internal transfer (-ASSET / +ASSET)',
        'transfer',
        [
          { accountType: 'ASSET', amountCents: -100_000 },
          { accountType: 'ASSET', amountCents: 100_000 },
        ],
      ],
      [
        'credit card statement payment (+LIABILITY / -ASSET)',
        'transfer',
        [
          { accountType: 'LIABILITY', amountCents: 150_000 },
          { accountType: 'ASSET', amountCents: -150_000 },
        ],
      ],
      [
        'opening equity balance into checking (+ASSET / -EQUITY)',
        'inflow',
        [
          { accountType: 'ASSET', amountCents: 200_000 },
          { accountType: 'EQUITY', amountCents: -200_000 },
        ],
      ],
      [
        'owner equity withdrawal from checking (-ASSET / +EQUITY)',
        'outflow',
        [
          { accountType: 'ASSET', amountCents: -50_000 },
          { accountType: 'EQUITY', amountCents: 50_000 },
        ],
      ],
      ['empty entry list defaults cleanly to transfer', 'transfer', []],
    ])('classifies %s as %s', (_label, expected, entries) => {
      const mod = getNf();
      expect(mod.deriveTransactionDirection(entries)).toBe(expected);
    });
  });

  describe('filterAndComputeNoteFacets — Self-Excluding Multi-Faceted Search & Counts (INV-606, BR-609)', () => {
    const WS_PERSONAL = '11111111-1111-4111-8111-111111111111';
    const WS_FAMILY = '22222222-2222-4222-8222-222222222222';
    const ACCT_JOINT = '33333333-3333-4333-8333-333333333333';
    const ACCT_PERSONAL = '44444444-4444-4444-8444-444444444444';
    const TX_RENT = '55555555-5555-4555-8555-555555555555';
    const CARD_MAIN = '66666666-6666-4666-8666-666666666666';

    const sampleNotes: readonly FacetableNote[] = [
      {
        id: 'n-001',
        workspaceId: WS_FAMILY,
        scope: 'family',
        sourceType: 'transaction',
        horizon: null,
        sourceId: TX_RENT,
        accountId: ACCT_JOINT,
        accountName: 'Conta Conjunta',
        category: 'Moradia',
        noteDate: '2026-03-15',
        title: 'Aluguel Março',
        content: 'Reajuste anual negociado com proprietário.',
        createdAt: '2026-03-15T10:00:00.000Z',
      },
      {
        id: 'n-002',
        workspaceId: WS_FAMILY,
        scope: 'family',
        sourceType: 'plan',
        horizon: '1y',
        sourceId: null,
        accountId: null,
        accountName: null,
        category: 'Moradia',
        noteDate: '2026-01-10',
        title: 'Plano reforma cozinha 1 ano',
        content: 'Separar verba de reforma sem tocar na reserva.',
        createdAt: '2026-01-10T09:00:00.000Z',
      },
      {
        id: 'n-003',
        workspaceId: WS_FAMILY,
        scope: 'family',
        sourceType: 'plan',
        horizon: '5y',
        sourceId: null,
        accountId: ACCT_JOINT,
        accountName: 'Conta Conjunta',
        category: 'Investimentos',
        noteDate: '2026-03-15',
        title: 'Plano 5 anos Independência',
        content: 'Aumentar aportes mensais em Tesouro IPCA e reserva.',
        createdAt: '2026-03-15T14:00:00.000Z',
      },
      {
        id: 'n-004',
        workspaceId: WS_PERSONAL,
        scope: 'personal',
        sourceType: 'plan',
        horizon: '10y',
        sourceId: null,
        accountId: ACCT_PERSONAL,
        accountName: 'Carteira Pessoal',
        category: 'Investimentos',
        noteDate: '2025-12-20',
        title: 'Plano 10 anos Aposentadoria',
        content: 'Meta de patrimônio líquido de longo prazo.',
        createdAt: '2025-12-20T18:00:00.000Z',
      },
      {
        id: 'n-005',
        workspaceId: WS_PERSONAL,
        scope: 'personal',
        sourceType: 'free',
        horizon: null,
        sourceId: null,
        accountId: ACCT_PERSONAL,
        accountName: 'Carteira Pessoal',
        category: 'Alimentação',
        noteDate: '2026-03-20',
        title: 'Lista supermercado mensal',
        content: 'Comparar preços no atacado.',
        createdAt: '2026-03-20T08:00:00.000Z',
      },
      {
        id: 'n-006',
        workspaceId: WS_FAMILY,
        scope: 'family',
        sourceType: 'card',
        horizon: null,
        sourceId: CARD_MAIN,
        accountId: null,
        accountName: null,
        category: 'Alimentação',
        noteDate: '2025-12-05',
        title: 'Limite Cartão Black',
        content: 'Fatura de dezembro inclui ceia de Natal.',
        createdAt: '2025-12-05T11:00:00.000Z',
      },
      {
        id: 'n-007',
        workspaceId: WS_PERSONAL,
        scope: 'personal',
        sourceType: 'free',
        horizon: null,
        sourceId: null,
        accountId: null,
        accountName: null,
        category: null,
        noteDate: '2026-03-15',
        title: 'Nota rápida sem categoria',
        content: 'Lembrar de revisar seguro residencial.',
        createdAt: '2026-03-15T14:00:00.000Z',
      },
    ];

    it('returns all visible notes sorted deterministically (noteDate DESC, createdAt DESC, id DESC) with exact unfiltered facet counts', () => {
      const mod = getNf();
      const result = mod.filterAndComputeNoteFacets(sampleNotes, { scope: 'both' });

      expect(result.total).toBe(7);
      expect(result.items.map((n) => n.id)).toEqual([
        'n-005', // 2026-03-20
        'n-007', // 2026-03-15T14:00 id 'n-007' > 'n-003'
        'n-003', // 2026-03-15T14:00
        'n-001', // 2026-03-15T10:00
        'n-002', // 2026-01-10
        'n-004', // 2025-12-20
        'n-006', // 2025-12-05
      ]);

      expect(facetCountMap(result.facets.scope)).toEqual({ family: 4, personal: 3 });
      expect(facetCountMap(result.facets.year)).toEqual({ '2026': 5, '2025': 2 });
      expect(facetCountMap(result.facets.month)).toEqual({ '3': 4, '12': 2, '1': 1 });
      expect(facetCountMap(result.facets.category)).toEqual({
        Moradia: 2,
        Investimentos: 2,
        Alimentação: 2,
      });
      expect(facetCountMap(result.facets.sourceType)).toEqual({
        plan: 3,
        free: 2,
        transaction: 1,
        card: 1,
      });
      expect(facetCountMap(result.facets.horizon)).toEqual({
        '1y': 1,
        '5y': 1,
        '10y': 1,
      });
      expect(result.facets.account).toEqual(
        expect.arrayContaining([
          { id: ACCT_JOINT, name: 'Conta Conjunta', count: 2 },
          { id: ACCT_PERSONAL, name: 'Carteira Pessoal', count: 2 },
        ]),
      );
      expect(result.facets.account).toHaveLength(2);

      // INV-606 mutually exclusive conservation checks
      expect(sumCounts(result.facets.scope)).toBe(7);
      expect(sumCounts(result.facets.year)).toBe(7);
      expect(sumCounts(result.facets.month)).toBe(7);
      expect(sumCounts(result.facets.sourceType)).toBe(7);
    });

    it('satisfies Amazon/ML self-excluding facet counts when filtering by category=Moradia (INV-606)', () => {
      const mod = getNf();
      const result = mod.filterAndComputeNoteFacets(sampleNotes, { category: 'Moradia' });

      // Items strictly filtered to Moradia (n-001 and n-002)
      expect(result.total).toBe(2);
      expect(result.items.map((n) => n.id)).toEqual(['n-001', 'n-002']);

      // Other facets narrow dynamically to ONLY Moradia notes
      expect(facetCountMap(result.facets.scope)).toEqual({ family: 2 });
      expect(facetCountMap(result.facets.year)).toEqual({ '2026': 2 });
      expect(facetCountMap(result.facets.month)).toEqual({ '3': 1, '1': 1 });
      expect(facetCountMap(result.facets.sourceType)).toEqual({ transaction: 1, plan: 1 });
      expect(facetCountMap(result.facets.horizon)).toEqual({ '1y': 1 });
      expect(result.facets.account).toEqual([
        { id: ACCT_JOINT, name: 'Conta Conjunta', count: 1 },
      ]);

      // Self-excluded category facet STILL shows sibling categories so the user can switch!
      expect(facetCountMap(result.facets.category)).toEqual({
        Moradia: 2,
        Investimentos: 2,
        Alimentação: 2,
      });
    });

    it('maintains exact self-excluding counts across multi-dimensional filters (scope + year + month + sourceType + horizon + accountId + q)', () => {
      const mod = getNf();

      // Combine scope='family' AND year=2026 (matches n-001, n-002, n-003)
      const family2026 = mod.filterAndComputeNoteFacets(sampleNotes, {
        scope: 'family',
        year: 2026,
      });
      expect(family2026.total).toBe(3);
      expect(family2026.items.map((n) => n.id)).toEqual(['n-003', 'n-001', 'n-002']);

      // scope facet excludes scope filter -> sees all year=2026 notes (3 family + 2 personal = 5)
      expect(facetCountMap(family2026.facets.scope)).toEqual({ family: 3, personal: 2 });
      expect(sumCounts(family2026.facets.scope)).toBe(5);

      // year facet excludes year filter -> sees all scope='family' notes (3 in 2026 + 1 in 2025 = 4)
      expect(facetCountMap(family2026.facets.year)).toEqual({ '2026': 3, '2025': 1 });
      expect(sumCounts(family2026.facets.year)).toBe(4);

      // month & category apply BOTH scope='family' and year=2026
      expect(facetCountMap(family2026.facets.month)).toEqual({ '3': 2, '1': 1 });
      expect(facetCountMap(family2026.facets.category)).toEqual({ Moradia: 2, Investimentos: 1 });
      expect(facetCountMap(family2026.facets.horizon)).toEqual({ '1y': 1, '5y': 1 });

      // Case-insensitive text search `q` applies to ALL facets (including self-excluded ones)
      const qSearch = mod.filterAndComputeNoteFacets(sampleNotes, {
        q: 'RESERVA',
        horizon: '5y',
      });
      // 'reserva' appears in n-002 (1y) and n-003 (5y)
      expect(qSearch.total).toBe(1);
      expect(qSearch.items.map((n) => n.id)).toEqual(['n-003']);
      // horizon facet excludes horizon='5y', keeps q='RESERVA' -> sees both 1y and 5y!
      expect(facetCountMap(qSearch.facets.horizon)).toEqual({ '1y': 1, '5y': 1 });
      expect(sumCounts(qSearch.facets.scope)).toBe(1); // scope applies horizon='5y' + q='RESERVA'

      // sourceId narrows all facets & items strictly to linked entity
      const byTx = mod.filterAndComputeNoteFacets(sampleNotes, {
        sourceType: 'transaction',
        sourceId: TX_RENT,
      });
      expect(byTx.total).toBe(1);
      expect(byTx.items[0]?.id).toBe('n-001');
      expect(facetCountMap(byTx.facets.sourceType)).toEqual({ transaction: 1 });

      // accountId + pagination preserves full total and facet counts while slicing items
      const paged = mod.filterAndComputeNoteFacets(sampleNotes, {
        accountId: ACCT_JOINT,
        limit: 1,
        offset: 1,
      });
      expect(paged.total).toBe(2);
      expect(paged.items).toHaveLength(1);
      expect(paged.items[0]?.id).toBe('n-001');
      // account facet excludes accountId -> shows both Conta Conjunta and Carteira Pessoal
      expect(paged.facets.account).toHaveLength(2);
    });

    it('handles empty datasets and zero-match filters cleanly without errors', () => {
      const mod = getNf();

      const emptyRes = mod.filterAndComputeNoteFacets([], {});
      expect(emptyRes.items).toEqual([]);
      expect(emptyRes.total).toBe(0);
      expect(emptyRes.facets).toEqual({
        scope: [],
        account: [],
        year: [],
        month: [],
        category: [],
        sourceType: [],
        horizon: [],
      });

      const noMatchFilters: NotesFilterInput = {
        q: 'nonexistent-search-token-xyz',
        month: 7,
      };
      const noMatch = mod.filterAndComputeNoteFacets(sampleNotes, noMatchFilters);
      expect(noMatch.items).toEqual([]);
      expect(noMatch.total).toBe(0);
      expect(noMatch.facets.scope).toEqual([]);
      expect(noMatch.facets.year).toEqual([]);
      expect(noMatch.facets.category).toEqual([]);
    });
  });
});
