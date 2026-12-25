import fs from 'node:fs';
import path from 'node:path';
import {
  buildCashFlowSankey,
  type CashFlowSankeyFlowInput,
} from '../../src/domain/cashflow-sankey';
import {
  CreditPayoffError,
  DEFAULT_MONTHLY_REVOLVING_RATE_BPS,
  MAX_MONTHLY_REVOLVING_RATE_BPS,
  MIN_MONTHLY_REVOLVING_RATE_BPS,
  MINIMUM_PAYMENT_BPS,
  simulateStatementPayoff,
} from '../../src/domain/credit-payoff';
import { BASIS_POINTS_TOTAL } from '../../src/domain/money';
import {
  computePaydaySortAllocation,
  DEFAULT_PAYDAY_MIN_AMOUNT_CENTS,
  detectPaydayCandidates,
  PAYDAY_SORTER_ERROR_CODES,
  PaydaySorterError,
  type PaydayInflowInput,
  type PaydaySortBucketInput,
} from '../../src/domain/payday-sorter';

const ALL_53_AUDIT_ACTIONS = [
  // M4..Phase 3C (19)
  'PROFILE_UPDATED',
  'PREFERENCES_UPDATED',
  'PASSWORD_CHANGED',
  'LOGOUT',
  'WORKSPACE_CREATED',
  'WORKSPACE_INVITE_CREATED',
  'WORKSPACE_INVITE_REVOKED',
  'WORKSPACE_INVITE_ACCEPTED',
  'WORKSPACE_MEMBER_UPDATED',
  'WORKSPACE_MEMBER_REVOKED',
  'STATEMENT_IMPORTED',
  'FAMILY_WIZARD_CREATED',
  'LEDGER_METADATA_UPDATED',
  'NOTE_CREATED',
  'NOTE_DELETED',
  'CARD_APPEARANCE_UPDATED',
  'CONTAINMENT_PLAN_UPDATED',
  'CREDIT_EXIT_PLAN_UPDATED',
  'ACCOUNT_UPDATED',
  // Phase 4 / Stage 9 IAM (18)
  'SESSION_CREATED',
  'SESSION_REFRESHED',
  'SESSION_REVOKED',
  'TOKEN_REUSE_DETECTED',
  'NEW_DEVICE_LOGIN_ALERT',
  'STEP_UP_VERIFIED',
  'OAUTH_LINKED',
  'OAUTH_UNLINKED',
  'OAUTH_LOGIN',
  'MFA_TOTP_ENABLED',
  'MFA_TOTP_DISABLED',
  'MFA_CHALLENGE_PASSED',
  'MFA_CHALLENGE_FAILED',
  'MFA_BACKUP_CODE_USED',
  'MFA_EMAIL_CODE_SENT',
  'PASSKEY_REGISTERED',
  'PASSKEY_LOGIN',
  'PASSKEY_REMOVED',
  // Phase 5 / Stage 10 Open Finance Brasil (7)
  'OPEN_FINANCE_CONSENT_STARTED',
  'OPEN_FINANCE_CONNECTED',
  'OPEN_FINANCE_SYNCED',
  'OPEN_FINANCE_MAPPING_UPDATED',
  'OPEN_FINANCE_CONSENT_REVOKED',
  'OPEN_FINANCE_WEBHOOK_PROCESSED',
  'OPEN_FINANCE_WEBHOOK_REJECTED',
  // Phase 6A / Stage 11A Reconciliation, Rules, Subscriptions & Budgets (6)
  'RECONCILIATION_UPDATED',
  'TRANSACTION_RULE_CREATED',
  'TRANSACTION_RULE_UPDATED',
  'TRANSACTION_RULE_DELETED',
  'SUBSCRIPTION_UPDATED',
  'CATEGORY_BUDGET_UPDATED',
  // Phase 6B / Stage 11B Contextual Salary Sorter (3)
  'PAYDAY_RULE_SAVED',
  'PAYDAY_SORT_APPLIED',
  'PAYDAY_SORT_DISMISSED',
] as const;

describe('Phase 6B / Stage 11B Domain & Migration Invariants (INV-1151..INV-1155)', () => {
  // =========================================================================
  // INV-1151: Contextual Salary Sorter Candidate Detector
  // =========================================================================
  describe('INV-1151: detectPaydayCandidates', () => {
    const baseInflow = (overrides: Partial<PaydayInflowInput> = {}): PaydayInflowInput => ({
      transactionId: 'tx-salary-01',
      workspaceId: 'ws-1',
      sourceAccountId: 'acct-checking',
      sourceAccountName: 'Conta Corrente',
      accountType: 'ASSET',
      amountCents: 1_350_000,
      currency: 'brl',
      paydayDate: '2026-06-05',
      description: 'Crédito Salário Mensal ACME',
      category: 'Salário',
      counterparty: 'ACME Ltda',
      visibility: 'PRIVATE',
      isOpeningEquity: false,
      ...overrides,
    });

    it('detects salary credits by default keywords & categories (diacritic-folded) and sorts deterministically', () => {
      const inflows: PaydayInflowInput[] = [
        baseInflow({
          transactionId: 'tx-keyword-folha',
          paydayDate: '2026-05-05',
          amountCents: 850_000,
          description: 'TED Folha Mensal',
          category: null,
        }),
        baseInflow({
          transactionId: 'tx-cat-receitas',
          paydayDate: '2026-06-05',
          amountCents: 120_000,
          description: 'Transferência Empresa XYZ',
          category: 'Receitas',
        }),
        baseInflow({
          transactionId: 'tx-pro-labore',
          paydayDate: '2026-06-05',
          amountCents: 1_500_000,
          description: 'Crédito Pró-Labore Sócios',
          category: null,
        }),
        baseInflow({
          transactionId: 'tx-not-salary',
          paydayDate: '2026-06-06',
          amountCents: 450_000,
          description: 'PIX Recebido Amigo Churrasco',
          category: 'Reembolso',
        }),
        baseInflow({
          transactionId: 'tx-below-default-min',
          paydayDate: '2026-06-07',
          amountCents: DEFAULT_PAYDAY_MIN_AMOUNT_CENTS - 1,
          description: 'Crédito Salário Parcial',
          category: 'Salário',
        }),
        baseInflow({
          transactionId: 'tx-exact-default-min',
          paydayDate: '2026-06-07',
          amountCents: DEFAULT_PAYDAY_MIN_AMOUNT_CENTS,
          description: 'Crédito Salário Bônus',
          category: 'Salário',
        }),
      ];

      const candidates = detectPaydayCandidates(inflows);
      expect(candidates.map((c) => c.transactionId)).toEqual([
        'tx-exact-default-min',
        'tx-pro-labore',
        'tx-cat-receitas',
        'tx-keyword-folha',
      ]);
      expect(candidates[0]?.currency).toBe('BRL');
    });

    it('strictly excludes confirmed internal transfers, APPLIED/DISMISSED suggestions, non-ASSET, opening equity, duplicates, and inactive rules', () => {
      const inflows: PaydayInflowInput[] = [
        baseInflow({ transactionId: 'tx-confirmed-xfer', description: 'Salário Transferido CDB' }),
        baseInflow({ transactionId: 'tx-already-applied', description: 'Crédito Salário Maio' }),
        baseInflow({ transactionId: 'tx-already-dismissed', description: 'Crédito Salário Abril' }),
        baseInflow({ transactionId: 'tx-still-pending', description: 'Crédito Salário Junho' }),
        baseInflow({ transactionId: 'tx-still-pending', description: 'Crédito Salário Junho dup' }),
        baseInflow({
          transactionId: 'tx-non-asset',
          accountType: 'INCOME',
          description: 'Crédito Salário',
        }),
        baseInflow({
          transactionId: 'tx-opening-equity',
          isOpeningEquity: true,
          description: 'Crédito Salário Abertura',
        }),
        baseInflow({
          transactionId: 'tx-zero-amt',
          amountCents: 0,
          description: 'Crédito Salário Zero',
        }),
        baseInflow({
          transactionId: 'tx-neg-amt',
          amountCents: -100_000,
          description: 'Crédito Salário Negativo',
        }),
      ];

      // Array form of confirmedTransferTxIds works identically to Set
      const candidates = detectPaydayCandidates(
        inflows,
        ['tx-confirmed-xfer'],
        [
          { transactionId: 'tx-already-applied', status: 'APPLIED' },
          { transactionId: 'tx-already-dismissed', status: 'DISMISSED' },
          { transactionId: 'tx-still-pending', status: 'PENDING' },
        ],
      );
      expect(candidates.map((c) => c.transactionId)).toEqual(['tx-still-pending']);

      // Set form of confirmedTransferTxIds
      const candidatesSet = detectPaydayCandidates(
        inflows,
        new Set(['tx-confirmed-xfer', 'tx-still-pending']),
        [
          { transactionId: 'tx-already-applied', status: 'APPLIED' },
          { transactionId: 'tx-already-dismissed', status: 'DISMISSED' },
        ],
      );
      expect(candidatesSet).toEqual([]);

      // Inactive rule disables detection completely
      const inactiveRuleResult = detectPaydayCandidates(inflows, new Set(), [], {
        minAmountCents: 100_000,
        matchPattern: null,
        sourceAccountId: null,
        isActive: false,
      });
      expect(inactiveRuleResult).toEqual([]);
    });

    it('enforces minAmountCents, sourceAccountId, and literal non-regex ReDoS-proof matchPattern', () => {
      const adversarialPattern = '(a+)+$';
      const pathologicalInput = `${'a'.repeat(20_000)}!`;

      const inflows: PaydayInflowInput[] = [
        baseInflow({
          transactionId: 'tx-pathological-nonmatch',
          sourceAccountId: 'acct-checking',
          amountCents: 900_000,
          description: pathologicalInput,
          category: 'Outros',
        }),
        baseInflow({
          transactionId: 'tx-literal-regex-chars',
          sourceAccountId: 'acct-checking',
          amountCents: 900_000,
          description: 'REMESSA FOLHA (a+)+$ REF 2026',
          category: 'Outros',
        }),
        baseInflow({
          transactionId: 'tx-wrong-account',
          sourceAccountId: 'acct-savings',
          amountCents: 900_000,
          description: 'REMESSA FOLHA (a+)+$ REF 2026',
          category: 'Outros',
        }),
        baseInflow({
          transactionId: 'tx-below-rule-min',
          sourceAccountId: 'acct-checking',
          amountCents: 499_999,
          description: 'REMESSA FOLHA (a+)+$ REF 2026',
          category: 'Outros',
        }),
      ];

      const startMs = Date.now();
      const matched = detectPaydayCandidates(inflows, new Set(), [], {
        minAmountCents: 500_000,
        matchPattern: adversarialPattern,
        sourceAccountId: 'acct-checking',
        isActive: true,
      });
      const elapsedMs = Date.now() - startMs;

      expect(elapsedMs).toBeLessThan(200);
      expect(matched.map((c) => c.transactionId)).toEqual(['tx-literal-regex-chars']);

      // Literal match checks counterparty and strips CWE-1236 formula prefixes from returned description
      const counterpartyMatched = detectPaydayCandidates(
        [
          baseInflow({
            transactionId: 'tx-counterparty-hit',
            description: '=CMD|ACME Payroll',
            counterparty: 'TechCorp Folha',
            category: 'Outros',
          }),
        ],
        new Set(),
        [],
        {
          minAmountCents: 100_000,
          matchPattern: 'techcorp',
          sourceAccountId: null,
          isActive: true,
        },
      );
      expect(counterpartyMatched).toHaveLength(1);
      expect(counterpartyMatched[0]?.description.startsWith('=')).toBe(false);
    });
  });

  // =========================================================================
  // INV-1152: Hamilton Cent Conservation & Drift-Priority Allocation
  // =========================================================================
  describe('INV-1152: computePaydaySortAllocation', () => {
    const fourBucketsWithDrift: readonly PaydaySortBucketInput[] = [
      {
        bucketId: 'b-essentials',
        bucketName: 'Essenciais',
        category: 'ESSENTIALS',
        targetBps: 5_000,
        actualBps: 7_000, // +2000 bps over-allocated
        linkedAccountId: 'acct-checking',
      },
      {
        bucketId: 'b-emergency',
        bucketName: 'Reserva de Emergência',
        category: 'EMERGENCY_RESERVE',
        targetBps: 2_000,
        actualBps: 500, // -1500 bps under-allocated
        linkedAccountId: 'acct-emergency',
      },
      {
        bucketId: 'b-fixed',
        bucketName: 'Renda Fixa',
        category: 'FIXED_INCOME',
        targetBps: 2_200,
        actualBps: 1_700, // -500 bps under-allocated
        linkedAccountId: 'acct-fixed',
      },
      {
        bucketId: 'b-goals',
        bucketName: 'Objetivos',
        category: 'GOALS',
        targetBps: 800,
        actualBps: 800, // 0 bps drift
        linkedAccountId: 'acct-goals',
      },
    ];

    const oddAndPrimeAmounts = [
      1, 2, 3, 7, 13, 97, 997, 10_001, 100_003, 1_350_007, 99_999_991, 333_333_337,
    ];

    it('strictly conserves every cent (SUM === amountCents) and SUM(effectiveBps) === 10_000 across odd/prime amounts in both standard and drift-priority modes', () => {
      const threeEqualishBuckets: readonly PaydaySortBucketInput[] = [
        { bucketId: 'b1', targetBps: 3_334, driftBps: 1_000 },
        { bucketId: 'b2', targetBps: 3_333, driftBps: -800 },
        { bucketId: 'b3', targetBps: 3_333, driftBps: -200 },
      ];

      for (const buckets of [fourBucketsWithDrift, threeEqualishBuckets]) {
        for (const amountCents of oddAndPrimeAmounts) {
          for (const prioritizeDrift of [false, true]) {
            const alloc = computePaydaySortAllocation({
              amountCents,
              buckets,
              prioritizeDrift,
            });

            const totalCents = alloc.reduce((sum, line) => sum + line.allocatedCents, 0);
            const totalBps = alloc.reduce((sum, line) => sum + line.effectiveBps, 0);

            expect(totalCents).toBe(amountCents);
            expect(totalBps).toBe(BASIS_POINTS_TOTAL);
            for (const line of alloc) {
              expect(Number.isSafeInteger(line.allocatedCents)).toBe(true);
              expect(line.allocatedCents).toBeGreaterThanOrEqual(0);
              expect(Number.isSafeInteger(line.effectiveBps)).toBe(true);
              expect(line.effectiveBps).toBeGreaterThanOrEqual(0);
            }
          }
        }
      }
    });

    it('boosts under-allocated buckets in prioritizeDrift mode while keeping zero-target buckets at 0 and non-zero tiny targets >= 1 bps', () => {
      const amountCents = 1_350_000;
      const standard = computePaydaySortAllocation({
        amountCents,
        buckets: fourBucketsWithDrift,
        prioritizeDrift: false,
      });
      const drift = computePaydaySortAllocation({
        amountCents,
        buckets: fourBucketsWithDrift,
        prioritizeDrift: true,
      });

      // Standard mode keeps effectiveBps === targetBps
      for (const line of standard) {
        expect(line.effectiveBps).toBe(line.targetBps);
      }

      const stdById = new Map(standard.map((l) => [l.bucketId, l]));
      const driftById = new Map(drift.map((l) => [l.bucketId, l]));

      // Under-allocated Emergency (-1500 bps) & Fixed Income (-500 bps) MUST be boosted
      expect(driftById.get('b-emergency')!.effectiveBps).toBeGreaterThan(
        stdById.get('b-emergency')!.effectiveBps,
      );
      expect(driftById.get('b-emergency')!.allocatedCents).toBeGreaterThan(
        stdById.get('b-emergency')!.allocatedCents,
      );
      expect(driftById.get('b-fixed')!.effectiveBps).toBeGreaterThan(
        stdById.get('b-fixed')!.effectiveBps,
      );

      // Over-allocated Essentials (+2000 bps) receives a smaller share to fund drift closure
      expect(driftById.get('b-essentials')!.effectiveBps).toBeLessThan(
        stdById.get('b-essentials')!.effectiveBps,
      );

      // Edge case: zero-target bucket stays strictly 0 & tiny 1-bps non-zero target stays >= 1 bps
      const edgeAlloc = computePaydaySortAllocation({
        amountCents: 1_000_003,
        prioritizeDrift: true,
        buckets: [
          { bucketId: 'zero-target', targetBps: 0, driftBps: -500 },
          { bucketId: 'tiny-target', targetBps: 1, driftBps: 500 },
          { bucketId: 'big-deficit', targetBps: 9_999, driftBps: -9_999 },
        ],
      });
      const edgeById = new Map(edgeAlloc.map((l) => [l.bucketId, l]));
      expect(edgeById.get('zero-target')!.effectiveBps).toBe(0);
      expect(edgeById.get('zero-target')!.allocatedCents).toBe(0);
      expect(edgeById.get('tiny-target')!.effectiveBps).toBeGreaterThanOrEqual(1);
      expect(edgeAlloc.reduce((s, l) => s + l.effectiveBps, 0)).toBe(BASIS_POINTS_TOTAL);
      expect(edgeAlloc.reduce((s, l) => s + l.allocatedCents, 0)).toBe(1_000_003);

      // Zero drift: prioritizeDrift === true produces exact standard bps & cents
      const zeroDriftBuckets: readonly PaydaySortBucketInput[] = [
        { bucketId: 'a', targetBps: 6_000, driftBps: 0 },
        { bucketId: 'b', targetBps: 4_000, driftBps: 0 },
      ];
      expect(
        computePaydaySortAllocation({
          amountCents: 500_001,
          buckets: zeroDriftBuckets,
          prioritizeDrift: true,
        }),
      ).toEqual(
        computePaydaySortAllocation({
          amountCents: 500_001,
          buckets: zeroDriftBuckets,
          prioritizeDrift: false,
        }),
      );
    });

    it('rejects invalid inputs with structured PaydaySorterError codes', () => {
      const expectError = (fn: () => unknown, code: string): void => {
        try {
          fn();
          throw new Error('Expected PaydaySorterError');
        } catch (err) {
          expect(err).toBeInstanceOf(PaydaySorterError);
          expect((err as PaydaySorterError).code).toBe(code);
        }
      };

      expectError(
        () => computePaydaySortAllocation({ amountCents: 100_000, buckets: [], prioritizeDrift: false }),
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_NO_ACTIVE_BUCKETS,
      );
      expectError(
        () =>
          computePaydaySortAllocation({
            amountCents: 0,
            buckets: [{ bucketId: 'a', targetBps: 10_000 }],
            prioritizeDrift: false,
          }),
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
      );
      expectError(
        () =>
          computePaydaySortAllocation({
            amountCents: 100_000,
            buckets: [
              { bucketId: 'a', targetBps: 5_000 },
              { bucketId: 'b', targetBps: 4_999 },
            ],
            prioritizeDrift: false,
          }),
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
      );
      expectError(
        () =>
          computePaydaySortAllocation({
            amountCents: 100_000,
            buckets: [
              { bucketId: 'dup', targetBps: 5_000 },
              { bucketId: 'dup', targetBps: 5_000 },
            ],
            prioritizeDrift: true,
          }),
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
      );
    });
  });

  // =========================================================================
  // INV-1153: Cash-Flow Sankey Builder
  // =========================================================================
  describe('INV-1153: buildCashFlowSankey', () => {
    it('excludes confirmed internal transfers, conserves surplus inflow/outflow/net_savings, and assigns exact integer share_bps summing to 10_000', () => {
      const flows: CashFlowSankeyFlowInput[] = [
        { transactionId: 'tx-sal', kind: 'INCOME', category: 'Salário', amountCents: 1_350_007, effectiveDate: '2026-06-05' },
        { transactionId: 'tx-div', kind: 'INCOME', category: 'Rendimentos', amountCents: 54_503, effectiveDate: '2026-06-15' },
        // Confirmed internal transfer pair (MUST be excluded from both sides!)
        { transactionId: 'tx-xfer-out', kind: 'EXPENSE', category: 'Transferência', amountCents: 200_000, effectiveDate: '2026-06-10' },
        { transactionId: 'tx-xfer-in', kind: 'INCOME', category: 'Transferência', amountCents: 200_000, effectiveDate: '2026-06-10' },
        // Out-of-window flow (MUST be excluded)
        { transactionId: 'tx-old', kind: 'EXPENSE', category: 'Moradia', amountCents: 999_999, effectiveDate: '2026-01-01' },
        // Real outflows across EXPENSE, CARD, RESERVE
        { transactionId: 'tx-rent', kind: 'EXPENSE', category: 'Moradia', amountCents: 310_003, effectiveDate: '2026-06-06' },
        { transactionId: 'tx-food', kind: 'EXPENSE', category: 'Alimentação', amountCents: 170_009, effectiveDate: '2026-06-08' },
        { transactionId: 'tx-card', kind: 'CARD', category: 'Cartão Nubank', amountCents: 245_001, effectiveDate: '2026-06-12' },
        { transactionId: 'tx-res', kind: 'RESERVE', category: 'Tesouro IPCA+', amountCents: 300_000, effectiveDate: '2026-06-14' },
      ];

      const sankey = buildCashFlowSankey({
        flows,
        confirmedTransferTxIds: new Set(['tx-xfer-out', 'tx-xfer-in']),
        currency: 'brl',
        fromDate: '2026-06-01',
        toDate: '2026-06-30',
      });

      expect(sankey.currency).toBe('BRL');
      expect(sankey.excluded_transfers_count).toBe(2);
      expect(sankey.total_inflow_cents).toBe(1_404_510);
      expect(sankey.total_outflow_cents).toBe(1_025_013);
      expect(sankey.net_savings_cents).toBe(379_497);
      // 379_497 * 10_000 / 1_404_510 = 2701.98859... -> 2702 bps
      expect(sankey.savings_rate_bps).toBe(2_702);

      const col0 = sankey.nodes.filter((n) => n.column === 0);
      const col1 = sankey.nodes.filter((n) => n.column === 1);
      const col2 = sankey.nodes.filter((n) => n.column === 2);

      expect(col1).toHaveLength(1);
      expect(col1[0]?.group).toBe('POOL');
      expect(col1[0]?.amount_cents).toBe(1_404_510);
      expect(col1[0]?.share_bps).toBe(BASIS_POINTS_TOTAL);

      expect(col0.reduce((s, n) => s + n.amount_cents, 0)).toBe(1_404_510);
      expect(col2.reduce((s, n) => s + n.amount_cents, 0)).toBe(1_404_510);
      expect(col0.reduce((s, n) => s + n.share_bps, 0)).toBe(BASIS_POINTS_TOTAL);
      expect(col2.reduce((s, n) => s + n.share_bps, 0)).toBe(BASIS_POINTS_TOTAL);

      const netSavingsNode = col2.find((n) => n.group === 'NET_SAVINGS');
      expect(netSavingsNode?.amount_cents).toBe(379_497);
      expect(col0.some((n) => n.group === 'DEFICIT')).toBe(false);

      // Every node share_bps in [0, 10_000] and links match exact node totals
      for (const node of sankey.nodes) {
        expect(Number.isSafeInteger(node.share_bps)).toBe(true);
        expect(node.share_bps).toBeGreaterThanOrEqual(0);
        expect(node.share_bps).toBeLessThanOrEqual(BASIS_POINTS_TOTAL);
      }
      const inLinks = sankey.links.filter((l) => l.target_id === col1[0]!.id);
      const outLinks = sankey.links.filter((l) => l.source_id === col1[0]!.id);
      expect(inLinks.reduce((s, l) => s + l.amount_cents, 0)).toBe(1_404_510);
      expect(outLinks.reduce((s, l) => s + l.amount_cents, 0)).toBe(1_404_510);
      expect(inLinks.reduce((s, l) => s + l.share_bps, 0)).toBe(BASIS_POINTS_TOTAL);
      expect(outLinks.reduce((s, l) => s + l.share_bps, 0)).toBe(BASIS_POINTS_TOTAL);
    });

    it('emits a Column 0 DEFICIT balancing node when outflow > inflow, rolls up >6 categories, and handles empty/balanced flows cleanly', () => {
      // Deficit scenario with 8 expense categories to test top-6 + Outros rollup
      const deficitFlows: CashFlowSankeyFlowInput[] = [
        { transactionId: 'inc-1', kind: 'INCOME', category: 'Freelance', amountCents: 300_000 },
        { transactionId: 'exp-1', kind: 'EXPENSE', category: 'Cat1', amountCents: 100_000 },
        { transactionId: 'exp-2', kind: 'EXPENSE', category: 'Cat2', amountCents: 90_000 },
        { transactionId: 'exp-3', kind: 'EXPENSE', category: 'Cat3', amountCents: 80_000 },
        { transactionId: 'exp-4', kind: 'EXPENSE', category: 'Cat4', amountCents: 70_000 },
        { transactionId: 'exp-5', kind: 'EXPENSE', category: 'Cat5', amountCents: 60_000 },
        { transactionId: 'exp-6', kind: 'EXPENSE', category: 'Cat6', amountCents: 50_000 },
        { transactionId: 'exp-7', kind: 'EXPENSE', category: 'Cat7', amountCents: 40_000 },
        { transactionId: 'exp-8', kind: 'EXPENSE', category: 'Cat8', amountCents: 10_000 },
      ];

      const deficit = buildCashFlowSankey({
        flows: deficitFlows,
        confirmedTransferTxIds: [],
        currency: 'BRL',
        fromDate: '2026-06-01',
        toDate: '2026-06-30',
      });

      expect(deficit.total_inflow_cents).toBe(300_000);
      expect(deficit.total_outflow_cents).toBe(500_000);
      expect(deficit.net_savings_cents).toBe(-200_000);
      // -200_000 / 300_000 = -6666.666... -> -6667 bps
      expect(deficit.savings_rate_bps).toBe(-6_667);

      const col0 = deficit.nodes.filter((n) => n.column === 0);
      const col1 = deficit.nodes.filter((n) => n.column === 1);
      const col2 = deficit.nodes.filter((n) => n.column === 2);

      expect(col1[0]?.amount_cents).toBe(500_000);
      expect(col0.find((n) => n.group === 'DEFICIT')?.amount_cents).toBe(200_000);
      expect(col2.some((n) => n.group === 'NET_SAVINGS')).toBe(false);
      // Top 6 + Outros = 7 EXPENSE nodes
      expect(col2).toHaveLength(7);
      expect(col2.find((n) => n.id === 'expense:other')?.amount_cents).toBe(50_000);
      expect(col0.reduce((s, n) => s + n.amount_cents, 0)).toBe(500_000);
      expect(col2.reduce((s, n) => s + n.amount_cents, 0)).toBe(500_000);
      expect(col0.reduce((s, n) => s + n.share_bps, 0)).toBe(BASIS_POINTS_TOTAL);
      expect(col2.reduce((s, n) => s + n.share_bps, 0)).toBe(BASIS_POINTS_TOTAL);

      // Exact balanced scenario emits neither NET_SAVINGS nor DEFICIT
      const balanced = buildCashFlowSankey({
        flows: [
          { transactionId: 'b-in', kind: 'INCOME', category: 'Salário', amountCents: 250_000 },
          { transactionId: 'b-out', kind: 'EXPENSE', category: 'Moradia', amountCents: 250_000 },
        ],
        confirmedTransferTxIds: [],
        currency: 'BRL',
        fromDate: '2026-06-01',
        toDate: '2026-06-30',
      });
      expect(balanced.net_savings_cents).toBe(0);
      expect(balanced.savings_rate_bps).toBe(0);
      expect(balanced.nodes.some((n) => n.group === 'NET_SAVINGS' || n.group === 'DEFICIT')).toBe(false);

      // Empty flows after transfer exclusion still reports excluded_transfers_count
      const emptyAfterExclusion = buildCashFlowSankey({
        flows: [{ transactionId: 'only-xfer', kind: 'INCOME', category: 'Pix', amountCents: 50_000 }],
        confirmedTransferTxIds: ['only-xfer'],
        currency: 'BRL',
        fromDate: '2026-06-01',
        toDate: '2026-06-30',
      });
      expect(emptyAfterExclusion.excluded_transfers_count).toBe(1);
      expect(emptyAfterExclusion.nodes).toEqual([]);
      expect(emptyAfterExclusion.links).toEqual([]);
    });
  });

  // =========================================================================
  // INV-1154: Credit-Card Statement Payment Wheel Simulator
  // =========================================================================
  describe('INV-1154: simulateStatementPayoff', () => {
    it('computes exact BigInt half-up revolving interest (14.50% CET & custom), minimum 15%, avoidance & full-payoff savings', () => {
      // Exact half-up tie check: unpaid = 100 cents * 1_450 bps / 10_000 = 14.5 -> 15 cents
      const halfUpTie = simulateStatementPayoff({
        statementRemainingCents: 200,
        proposedPaymentCents: 100,
      });
      expect(halfUpTie.monthly_revolving_rate_bps).toBe(DEFAULT_MONTHLY_REVOLVING_RATE_BPS);
      expect(halfUpTie.minimum_payment_cents).toBe(30); // 15% of 200
      expect(halfUpTie.unpaid_balance_cents).toBe(100);
      expect(halfUpTie.next_cycle_revolving_interest_cents).toBe(15);
      // Minimum unpaid = 170 -> 170 * 1450 / 10000 = 24.65 -> 25 cents; avoided = 25 - 15 = 10
      expect(halfUpTie.interest_avoided_vs_minimum_cents).toBe(10);
      expect(halfUpTie.full_payoff_additional_savings_cents).toBe(15);

      // Realistic R$ 4.000,00 statement with custom 12.00% CET
      const partialCustom = simulateStatementPayoff({
        statementTotalCents: 400_000,
        alreadyPaidCents: 0,
        statementRemainingCents: 400_000,
        proposedPaymentCents: 200_000,
        monthlyRevolvingRateBps: 1_200,
      });
      expect(partialCustom.minimum_payment_cents).toBe(60_000); // 15%
      expect(partialCustom.unpaid_balance_cents).toBe(200_000);
      expect(partialCustom.payment_ratio_bps).toBe(5_000);
      expect(partialCustom.next_cycle_revolving_interest_cents).toBe(24_000); // 200_000 * 12%
      // Minimum unpaid = 340_000 -> 340_000 * 12% = 40_800; avoided = 40_800 - 24_000 = 16_800
      expect(partialCustom.interest_avoided_vs_minimum_cents).toBe(16_800);
      expect(partialCustom.full_payoff_additional_savings_cents).toBe(24_000);
      expect(partialCustom.risk_zone).toBe('PARTIAL_HIGH_INTEREST');

      // Full payoff = ZERO revolving interest, FULL_ZERO_INTEREST, 0 exit months delta
      const fullPayoff = simulateStatementPayoff({
        statementRemainingCents: 400_000,
        proposedPaymentCents: 400_000,
      });
      expect(fullPayoff.unpaid_balance_cents).toBe(0);
      expect(fullPayoff.next_cycle_revolving_interest_cents).toBe(0);
      expect(fullPayoff.full_payoff_additional_savings_cents).toBe(0);
      // Minimum unpaid = 340_000 * 14.5% = 49_300
      expect(fullPayoff.interest_avoided_vs_minimum_cents).toBe(49_300);
      expect(fullPayoff.payment_ratio_bps).toBe(BASIS_POINTS_TOTAL);
      expect(fullPayoff.estimated_exit_months_delta).toBe(0);
      expect(fullPayoff.risk_zone).toBe('FULL_ZERO_INTEREST');

      // Tiny remaining balance enforces >= 1 cent minimum payment floor
      const tiny = simulateStatementPayoff({
        statementRemainingCents: 3,
        proposedPaymentCents: 1,
      });
      expect(tiny.minimum_payment_cents).toBe(1);

      // Already-paid statement (remaining = 0)
      const zeroDue = simulateStatementPayoff({
        statementTotalCents: 100_000,
        alreadyPaidCents: 100_000,
        statementRemainingCents: 0,
        proposedPaymentCents: 0,
      });
      expect(zeroDue.minimum_payment_cents).toBe(0);
      expect(zeroDue.payment_ratio_bps).toBe(BASIS_POINTS_TOTAL);
      expect(zeroDue.next_cycle_revolving_interest_cents).toBe(0);
      expect(zeroDue.risk_zone).toBe('FULL_ZERO_INTEREST');
    });

    it('covers all 4 containment_status states, all 4 risk_zone states, and deterministic estimated_exit_months_delta', () => {
      // 1. NO_CAP + MINIMUM_DANGER (at exact 15% minimum)
      const noCapMin = simulateStatementPayoff({
        statementTotalCents: 200_000,
        statementRemainingCents: 200_000,
        proposedPaymentCents: (200_000 * MINIMUM_PAYMENT_BPS) / BASIS_POINTS_TOTAL,
        containmentCapCents: null,
      });
      expect(noCapMin.containment_status).toBe('NO_CAP');
      expect(noCapMin.risk_zone).toBe('MINIMUM_DANGER');
      expect(noCapMin.interest_avoided_vs_minimum_cents).toBe(0);
      expect(noCapMin.estimated_exit_months_delta).toBe(3);

      // 2. WITHIN_CAP (< 80% of cap) + PARTIAL_HIGH_INTEREST (50% paid)
      const withinCapHigh = simulateStatementPayoff({
        statementTotalCents: 399_999,
        statementRemainingCents: 399_999,
        proposedPaymentCents: 200_000,
        containmentCapCents: 500_000,
      });
      expect(withinCapHigh.containment_status).toBe('WITHIN_CAP');
      expect(withinCapHigh.risk_zone).toBe('PARTIAL_HIGH_INTEREST');
      expect(withinCapHigh.estimated_exit_months_delta).toBe(2);

      // 3. NEAR_CAP (>= 80% and <= 100% of cap) + PARTIAL_LOW_RISK (>= 75% paid)
      const nearCapLow = simulateStatementPayoff({
        statementTotalCents: 400_000,
        statementRemainingCents: 400_000,
        proposedPaymentCents: 300_000, // exact 75%
        containmentCapCents: 500_000, // exact 80%
      });
      expect(nearCapLow.containment_status).toBe('NEAR_CAP');
      expect(nearCapLow.risk_zone).toBe('PARTIAL_LOW_RISK');
      expect(nearCapLow.estimated_exit_months_delta).toBe(1);

      // 4. OVER_CAP (> 100% of cap) + FULL_ZERO_INTEREST
      const overCapFull = simulateStatementPayoff({
        statementTotalCents: 500_001,
        statementRemainingCents: 500_001,
        proposedPaymentCents: 500_001,
        containmentCapCents: 500_000,
      });
      expect(overCapFull.containment_status).toBe('OVER_CAP');
      expect(overCapFull.risk_zone).toBe('FULL_ZERO_INTEREST');
      expect(overCapFull.estimated_exit_months_delta).toBe(0);

      // With active credit exit plan monthly cap -> exact ceil((unpaid + interest) / cap), capped at 24
      const withExitCap = simulateStatementPayoff({
        statementRemainingCents: 500_000,
        proposedPaymentCents: 100_000, // unpaid 400_000 + interest 58_000 = 458_000 -> ceil(458k/100k) = 5
        exitPlanMonthlyCapCents: 100_000,
      });
      expect(withExitCap.estimated_exit_months_delta).toBe(5);

      const cappedAt24 = simulateStatementPayoff({
        statementRemainingCents: 5_000_000,
        proposedPaymentCents: 0,
        exitPlanMonthlyCapCents: 10_000,
      });
      expect(cappedAt24.estimated_exit_months_delta).toBe(24);
    });

    it('rejects out-of-bounds payments, invalid rates, and non-integer cents with CreditPayoffError', () => {
      const expectPayoffError = (fn: () => unknown, code: string): void => {
        try {
          fn();
          throw new Error('Expected CreditPayoffError');
        } catch (err) {
          expect(err).toBeInstanceOf(CreditPayoffError);
          expect((err as CreditPayoffError).code).toBe(code);
        }
      };

      expectPayoffError(
        () => simulateStatementPayoff({ statementRemainingCents: 100_000, proposedPaymentCents: 100_001 }),
        'PROPOSED_PAYMENT_OUT_OF_RANGE',
      );
      expectPayoffError(
        () => simulateStatementPayoff({ statementRemainingCents: 100_000, proposedPaymentCents: -1 }),
        'PROPOSED_PAYMENT_OUT_OF_RANGE',
      );
      expectPayoffError(
        () =>
          simulateStatementPayoff({
            statementRemainingCents: 100_000,
            proposedPaymentCents: 50_000,
            monthlyRevolvingRateBps: MIN_MONTHLY_REVOLVING_RATE_BPS - 1,
          }),
        'INVALID_REVOLVING_RATE_BPS',
      );
      expectPayoffError(
        () =>
          simulateStatementPayoff({
            statementRemainingCents: 100_000,
            proposedPaymentCents: 50_000,
            monthlyRevolvingRateBps: MAX_MONTHLY_REVOLVING_RATE_BPS + 1,
          }),
        'INVALID_REVOLVING_RATE_BPS',
      );
      expectPayoffError(
        () =>
          simulateStatementPayoff({
            statementRemainingCents: 100.5,
            proposedPaymentCents: 50,
          }),
        'INVALID_INTEGER_CENTS',
      );
    });
  });

  // =========================================================================
  // INV-1155: Static Verification of Migration 013
  // =========================================================================
  describe('INV-1155: Migration 013 Static Contract', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const migrationSql = fs.readFileSync(
      path.join(repoRoot, 'db/migrations/013_phase6b_salary_sorter.sql'),
      'utf8',
    );
    const m4TypesSource = fs.readFileSync(
      path.join(repoRoot, 'src/repositories/m4-types.ts'),
      'utf8',
    );

    it('creates payday_rules and payday_sort_suggestions idempotently with composite workspace-safe FKs', () => {
      expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.payday_rules');
      expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.payday_sort_suggestions');
      expect(migrationSql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS uq_payday_rules_workspace_owner_vis_active',
      );
      expect(migrationSql).toContain(
        'CREATE INDEX IF NOT EXISTS idx_payday_sort_workspace_status',
      );

      // Composite workspace-safe foreign keys
      expect(migrationSql).toMatch(
        /FOREIGN KEY\s*\(\s*source_account_id\s*,\s*workspace_id\s*\)\s*REFERENCES\s+public\.accounts\s*\(\s*id\s*,\s*workspace_id\s*\)/i,
      );
      expect(migrationSql).toMatch(
        /FOREIGN KEY\s*\(\s*transaction_id\s*,\s*workspace_id\s*\)\s*REFERENCES\s+public\.ledger_transactions\s*\(\s*id\s*,\s*workspace_id\s*\)/i,
      );
      expect(migrationSql).toMatch(
        /CONSTRAINT\s+uq_payday_sort_suggestions_workspace_tx\s+UNIQUE\s*\(\s*workspace_id\s*,\s*transaction_id\s*\)/i,
      );
    });

    it('extends chk_security_audit_logs_action with all 53 canonical audit actions matching SecurityAuditAction', () => {
      expect(ALL_53_AUDIT_ACTIONS).toHaveLength(53);

      const checkMatch =
        /ADD CONSTRAINT chk_security_audit_logs_action\s+CHECK\s*\(\s*action IN \(([\s\S]*?)\)\s*\)/m.exec(
          migrationSql,
        );
      expect(checkMatch).not.toBeNull();
      const actionBlock = checkMatch?.[1] ?? '';
      const extractedActions = [...actionBlock.matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]);

      expect(extractedActions).toHaveLength(53);
      expect(new Set(extractedActions).size).toBe(53);
      expect([...extractedActions].sort()).toEqual([...ALL_53_AUDIT_ACTIONS].sort());

      // Cross-check TypeScript SecurityAuditAction union in src/repositories/m4-types.ts
      // (superset-safe so future additive migrations like Phase 12A+ keep Migration 013 checks green)
      const tsUnionMatch = /export type SecurityAuditAction =([\s\S]*?);/m.exec(m4TypesSource);
      expect(tsUnionMatch).not.toBeNull();
      const tsActions = [...(tsUnionMatch?.[1] ?? '').matchAll(/'([A-Z0-9_]+)'/g)].map(
        (m) => m[1],
      );
      expect(tsActions.length).toBeGreaterThanOrEqual(53);
      for (const action of ALL_53_AUDIT_ACTIONS) {
        expect(tsActions).toContain(action);
      }
    });

    it('grants ONLY SELECT, INSERT, UPDATE on payday_rules & payday_sort_suggestions to qg_app with ZERO DELETE/TRUNCATE/ALL', () => {
      const grantStatements = [...migrationSql.matchAll(/\bGRANT\b[^;]+;/gi)].map((m) => m[0]);
      expect(grantStatements).toHaveLength(1);

      const grantStmt = grantStatements[0]!;
      expect(grantStmt).toMatch(/GRANT\s+SELECT,\s*INSERT,\s*UPDATE\s+ON\s+TABLE/i);
      expect(grantStmt).toContain('public.payday_rules');
      expect(grantStmt).toContain('public.payday_sort_suggestions');
      expect(grantStmt).toMatch(/TO\s+qg_app\s*;/i);

      for (const stmt of grantStatements) {
        expect(stmt).not.toMatch(/\bDELETE\b/i);
        expect(stmt).not.toMatch(/\bTRUNCATE\b/i);
        expect(stmt).not.toMatch(/\bGRANT\s+ALL\b/i);
      }
    });
  });
});
