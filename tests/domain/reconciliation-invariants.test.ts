import fs from 'node:fs';
import path from 'node:path';
import {
  compoundMonthlyBps,
  computeAnnualizedSubscriptionCents,
  computeCategoryRolloverBudgets,
  computeMonthlyEquivalentSubscriptionCents,
  computePortfolioProfitability,
  computeProactiveAlerts,
  computeRealReturnBps,
  computeSafeToSpend,
  DEFAULT_BENCHMARK_SERIES,
  detectRecurringSubscriptions,
  type CategoryBudgetConfigInput,
  type EvaluatedCategoryBudget,
  type MonthlyCategorySpendInput,
  type RecurringOutflowInput,
} from '../../src/domain/profitability-and-subscriptions';
import {
  detectInternalTransferCandidates,
  evaluateTransactionRules,
  normalizeMerchantKey,
  RECONCILIATION_ERROR_CODES,
  sanitizeMetadataString,
  type AssetLedgerFlowInput,
  type EvaluableTransactionRule,
} from '../../src/domain/reconciliation-and-rules';

const ALL_50_AUDIT_ACTIONS: readonly string[] = [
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
] as const;

describe('Phase 6A (Stage 11A) Reconciliation, Rules, Profitability & Subscriptions — Pure Domain Invariants (INV-1101..INV-1108, INV-1112)', () => {
  // =========================================================================
  // INV-1101: Merchant Normalization & Internal Transfer Candidate Detection
  // =========================================================================
  describe('INV-1101: normalizeMerchantKey & detectInternalTransferCandidates', () => {
    it('strips Brazilian payment rail prefixes, folds diacritics, and preserves UBER *TRIP vs UBER *EATS', () => {
      expect(normalizeMerchantKey('PIX ENVIADO - Padaria São José Ltda.')).toBe(
        'padaria sao jose ltda',
      );
      expect(normalizeMerchantKey('PIX RECEBIDO - Consultoria Ágil')).toBe('consultoria agil');
      expect(normalizeMerchantKey('PIX Transferência Itaú')).toBe('transferencia itau');
      expect(normalizeMerchantKey('TED - Corretora XP')).toBe('corretora xp');
      expect(normalizeMerchantKey('DOC Aluguel Centro')).toBe('aluguel centro');
      expect(normalizeMerchantKey('PAG*Cloud Storage Pro')).toBe('cloud storage pro');
      expect(normalizeMerchantKey('MP *Streaming Cinema 4K')).toBe('streaming cinema 4k');
      expect(normalizeMerchantKey('PG *Academia Smart')).toBe('academia smart');
      expect(normalizeMerchantKey('MERCPAGO*Mercado Livre')).toBe('mercado livre');
      expect(normalizeMerchantKey('COMPRA NO DEBITO Farmácia Saúde')).toBe('farmacia saude');
      expect(normalizeMerchantKey('DEBITO AUTOMATICO Energia SP')).toBe('energia sp');
      expect(normalizeMerchantKey('PAYPAL *Spotify Brasil')).toBe('spotify brasil');

      // Chained prefixes are stripped deterministically
      expect(normalizeMerchantKey('PIX - PAG*Loja Central')).toBe('loja central');

      // Critical invariant: UBER *TRIP and UBER *EATS remain distinct normalized keys
      const uberTrip = normalizeMerchantKey('UBER *TRIP Aeroporto');
      const uberEats = normalizeMerchantKey('UBER *EATS Restaurante');
      expect(uberTrip).toBe('uber trip aeroporto');
      expect(uberEats).toBe('uber eats restaurante');
      expect(normalizeMerchantKey('UBER *TRIP')).toBe('uber trip');
      expect(normalizeMerchantKey('UBER *EATS')).toBe('uber eats');
      expect(normalizeMerchantKey('UBER *TRIP')).not.toBe(normalizeMerchantKey('UBER *EATS'));

      // Edge cases: empty / punctuation-only / >120 chars bounded safely
      expect(normalizeMerchantKey('   ')).toBe('');
      expect(normalizeMerchantKey('---***!!!')).toBe('');
      const veryLong = normalizeMerchantKey(`PAG*${'A'.repeat(200)}`);
      expect(veryLong.length).toBe(120);
    });

    it('detects opposite-sign exact-amount ASSET pairs within ±2d and scores 10000 / 9000 / 8200 / 7500 bps', () => {
      const wsId = 'ws-1101';
      const flows: AssetLedgerFlowInput[] = [
        // Pair A: Same day + PIX keyword -> 10_000 bps
        {
          transactionId: 'tx-a-out',
          workspaceId: wsId,
          accountId: 'acct-checking',
          accountName: 'Conta Corrente Itaú',
          accountType: 'ASSET',
          amountCents: -150_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX Enviado - Aplicação CDB',
        },
        {
          transactionId: 'tx-a-in',
          workspaceId: wsId,
          accountId: 'acct-cdb',
          accountName: 'Caixinha CDB',
          accountType: 'ASSET',
          amountCents: 150_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'Crédito CDB Liquidez',
        },
        // Pair B: Same day WITHOUT transfer keyword -> 9_000 bps
        {
          transactionId: 'tx-b-out',
          workspaceId: wsId,
          accountId: 'acct-checking',
          accountName: 'Conta Corrente Itaú',
          accountType: 'ASSET',
          amountCents: -80_000,
          currency: 'BRL',
          effectiveDate: '2026-06-11',
          description: 'Movimentação interna conta A',
        },
        {
          transactionId: 'tx-b-in',
          workspaceId: wsId,
          accountId: 'acct-savings',
          accountName: 'Poupança',
          accountType: 'ASSET',
          amountCents: 80_000,
          currency: 'BRL',
          effectiveDate: '2026-06-11',
          description: 'Entrada conta B',
        },
        // Pair C: ±1 day + TED keyword -> 8_200 bps
        {
          transactionId: 'tx-c-out',
          workspaceId: wsId,
          accountId: 'acct-checking',
          accountName: 'Conta Corrente Itaú',
          accountType: 'ASSET',
          amountCents: -250_000,
          currency: 'BRL',
          effectiveDate: '2026-06-12',
          description: 'TED enviada corretora',
        },
        {
          transactionId: 'tx-c-in',
          workspaceId: wsId,
          accountId: 'acct-broker',
          accountName: 'Corretora',
          accountType: 'ASSET',
          amountCents: 250_000,
          currency: 'BRL',
          effectiveDate: '2026-06-13',
          description: 'Depósito recebido',
        },
        // Pair D: ±1 day WITHOUT keyword -> 7_500 bps
        {
          transactionId: 'tx-d-out',
          workspaceId: wsId,
          accountId: 'acct-checking',
          accountName: 'Conta Corrente Itaú',
          accountType: 'ASSET',
          amountCents: -45_000,
          currency: 'BRL',
          effectiveDate: '2026-06-14',
          description: 'Saída carteira',
        },
        {
          transactionId: 'tx-d-in',
          workspaceId: wsId,
          accountId: 'acct-wallet',
          accountName: 'Carteira Digital',
          accountType: 'ASSET',
          amountCents: 45_000,
          currency: 'BRL',
          effectiveDate: '2026-06-15',
          description: 'Recarga recebida',
        },
        // Pair E: ±2 days WITH keyword -> 7_500 bps
        {
          transactionId: 'tx-e-out',
          workspaceId: wsId,
          accountId: 'acct-checking',
          accountName: 'Conta Corrente Itaú',
          accountType: 'ASSET',
          amountCents: -33_000,
          currency: 'BRL',
          effectiveDate: '2026-06-16',
          description: 'PIX reserva',
        },
        {
          transactionId: 'tx-e-in',
          workspaceId: wsId,
          accountId: 'acct-cdb',
          accountName: 'Caixinha CDB',
          accountType: 'ASSET',
          amountCents: 33_000,
          currency: 'BRL',
          effectiveDate: '2026-06-18',
          description: 'PIX recebido',
        },
      ];

      const candidates = detectInternalTransferCandidates(flows);
      expect(candidates).toHaveLength(5);

      // Sorted deterministically by confidence DESC, dayDiff ASC
      expect(
        candidates.map((c) => ({
          out: c.outflowTransactionId,
          in: c.inflowTransactionId,
          bps: c.matchConfidenceBps,
          amount: c.amountCents,
        })),
      ).toEqual([
        { out: 'tx-a-out', in: 'tx-a-in', bps: 10_000, amount: 150_000 },
        { out: 'tx-b-out', in: 'tx-b-in', bps: 9_000, amount: 80_000 },
        { out: 'tx-c-out', in: 'tx-c-in', bps: 8_200, amount: 250_000 },
        { out: 'tx-d-out', in: 'tx-d-in', bps: 7_500, amount: 45_000 },
        { out: 'tx-e-out', in: 'tx-e-in', bps: 7_500, amount: 33_000 },
      ]);
    });

    it('never self-matches, rejects same-account/non-ASSET/cross-workspace/diff-currency/>2d flows, and excludes CONFIRMED/DISMISSED pairs', () => {
      const flows: AssetLedgerFlowInput[] = [
        // Self-match attempt (same transactionId on two distinct ASSET accounts = already a single ledger transfer!)
        {
          transactionId: 'tx-single-transfer',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: -10_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX próprio',
        },
        {
          transactionId: 'tx-single-transfer',
          workspaceId: 'ws-1',
          accountId: 'acct-2',
          accountName: 'Savings',
          accountType: 'ASSET',
          amountCents: 10_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX próprio',
        },
        // Same account outflow & inflow -> rejected
        {
          transactionId: 'tx-same-acct-out',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: -20_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'Estorno',
        },
        {
          transactionId: 'tx-same-acct-in',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: 20_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'Estorno',
        },
        // Non-ASSET accounts (EXPENSE / LIABILITY) -> rejected
        {
          transactionId: 'tx-non-asset-out',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: -30_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'Pagamento fatura',
        },
        {
          transactionId: 'tx-non-asset-in',
          workspaceId: 'ws-1',
          accountId: 'acct-card-liab',
          accountName: 'Cartão',
          accountType: 'LIABILITY',
          amountCents: 30_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'Pagamento fatura',
        },
        // Different currencies -> rejected
        {
          transactionId: 'tx-fx-out',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking BRL',
          accountType: 'ASSET',
          amountCents: -40_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX câmbio',
        },
        {
          transactionId: 'tx-fx-in',
          workspaceId: 'ws-1',
          accountId: 'acct-usd',
          accountName: 'Conta USD',
          accountType: 'ASSET',
          amountCents: 40_000,
          currency: 'USD',
          effectiveDate: '2026-06-10',
          description: 'PIX câmbio',
        },
        // Different workspaces -> rejected
        {
          transactionId: 'tx-other-ws-out',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: -50_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX',
        },
        {
          transactionId: 'tx-other-ws-in',
          workspaceId: 'ws-2',
          accountId: 'acct-9',
          accountName: 'Other WS',
          accountType: 'ASSET',
          amountCents: 50_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX',
        },
        // 3 calendar days apart -> outside ±2d window -> rejected
        {
          transactionId: 'tx-3d-out',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: -60_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX',
        },
        {
          transactionId: 'tx-3d-in',
          workspaceId: 'ws-1',
          accountId: 'acct-2',
          accountName: 'Savings',
          accountType: 'ASSET',
          amountCents: 60_000,
          currency: 'BRL',
          effectiveDate: '2026-06-13',
          description: 'PIX',
        },
        // Already confirmed & already dismissed pairs
        {
          transactionId: 'tx-confirmed-out',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: -70_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX confirmado',
        },
        {
          transactionId: 'tx-confirmed-in',
          workspaceId: 'ws-1',
          accountId: 'acct-2',
          accountName: 'Savings',
          accountType: 'ASSET',
          amountCents: 70_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX confirmado',
        },
        {
          transactionId: 'tx-confirmed-in-alt',
          workspaceId: 'ws-1',
          accountId: 'acct-3',
          accountName: 'CDB',
          accountType: 'ASSET',
          amountCents: 70_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX outro',
        },
        {
          transactionId: 'tx-dismissed-out',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: -90_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX ignorado',
        },
        {
          transactionId: 'tx-dismissed-in',
          workspaceId: 'ws-1',
          accountId: 'acct-2',
          accountName: 'Savings',
          accountType: 'ASSET',
          amountCents: 90_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX ignorado',
        },
      ];

      const candidates = detectInternalTransferCandidates(flows, [
        {
          outflowTransactionId: 'tx-confirmed-out',
          inflowTransactionId: 'tx-confirmed-in',
          status: 'CONFIRMED',
        },
        {
          outflowTransactionId: 'tx-dismissed-out',
          inflowTransactionId: 'tx-dismissed-in',
          status: 'DISMISSED',
        },
      ]);

      expect(candidates).toEqual([]);
    });

    it('enforces greedy 1-to-1 assignment so a single transaction is never suggested twice', () => {
      const flows: AssetLedgerFlowInput[] = [
        {
          transactionId: 'tx-out-1',
          workspaceId: 'ws-1',
          accountId: 'acct-1',
          accountName: 'Checking',
          accountType: 'ASSET',
          amountCents: -100_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'Transferência genérica',
        },
        {
          transactionId: 'tx-in-day1',
          workspaceId: 'ws-1',
          accountId: 'acct-2',
          accountName: 'Savings A',
          accountType: 'ASSET',
          amountCents: 100_000,
          currency: 'BRL',
          effectiveDate: '2026-06-11',
          description: 'Depósito',
        },
        {
          transactionId: 'tx-in-same-day-pix',
          workspaceId: 'ws-1',
          accountId: 'acct-3',
          accountName: 'Savings B',
          accountType: 'ASSET',
          amountCents: 100_000,
          currency: 'BRL',
          effectiveDate: '2026-06-10',
          description: 'PIX recebido',
        },
      ];

      const candidates = detectInternalTransferCandidates(flows);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.inflowTransactionId).toBe('tx-in-same-day-pix');
      expect(candidates[0]!.matchConfidenceBps).toBe(10_000);
    });
  });

  // =========================================================================
  // INV-1102: Deterministic Non-Regex Rules Engine & CWE-1236 Hygiene
  // =========================================================================
  describe('INV-1102: evaluateTransactionRules (Priority, Non-Regex ReDoS-Proof, Bounds & CWE-1236)', () => {
    const baseRule = (
      overrides: Partial<EvaluableTransactionRule> & { id: string },
    ): EvaluableTransactionRule => ({
      name: 'Rule',
      priority: 100,
      matchField: 'DESCRIPTION',
      matchOperator: 'CONTAINS',
      matchPattern: 'uber',
      directionFilter: null,
      minAmountCents: null,
      maxAmountCents: null,
      targetCategory: 'Transporte',
      targetCounterparty: null,
      markAsInternalTransfer: false,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      revokedAt: null,
      ...overrides,
    });

    it('evaluates active non-revoked rules strictly by (priority ASC, createdAt ASC, id ASC)', () => {
      const rules: EvaluableTransactionRule[] = [
        baseRule({
          id: 'rule-inactive',
          priority: 1,
          isActive: false,
          targetCategory: 'ShouldSkipInactive',
        }),
        baseRule({
          id: 'rule-revoked',
          priority: 1,
          revokedAt: '2026-05-01T00:00:00.000Z',
          targetCategory: 'ShouldSkipRevoked',
        }),
        baseRule({
          id: 'rule-p20',
          priority: 20,
          createdAt: '2026-01-01T00:00:00.000Z',
          targetCategory: 'LowPriority',
        }),
        baseRule({
          id: 'rule-p10-later',
          priority: 10,
          createdAt: '2026-02-01T00:00:00.000Z',
          targetCategory: 'LaterCreated',
        }),
        baseRule({
          id: 'rule-p10-earlier',
          priority: 10,
          createdAt: '2026-01-15T00:00:00.000Z',
          targetCategory: 'Winner',
          targetCounterparty: 'Uber Brasil',
        }),
      ];

      const match = evaluateTransactionRules(rules, {
        description: 'UBER *TRIP Centro',
        direction: 'outflow',
        amountCents: 3_500,
      });

      expect(match).toEqual({
        ruleId: 'rule-p10-earlier',
        ruleName: 'Rule',
        targetCategory: 'Winner',
        targetCounterparty: 'Uber Brasil',
        markAsInternalTransfer: false,
      });
    });

    it('supports CONTAINS, EXACT, STARTS_WITH across DESCRIPTION, COUNTERPARTY, ANY without regexes (ReDoS-proof)', () => {
      // Regex catastrophic-backtracking payload treated strictly as a literal string
      const evilPattern = '(a+)+$';
      const redosRule = baseRule({
        id: 'rule-redos',
        matchField: 'DESCRIPTION',
        matchOperator: 'CONTAINS',
        matchPattern: evilPattern,
        targetCategory: 'LiteralMatch',
      });

      const startedAt = Date.now();
      const nonMatch = evaluateTransactionRules([redosRule], {
        description: `${'a'.repeat(50_000)}!`,
        direction: 'OUTFLOW',
        amountCents: 1_000,
      });
      const elapsedMs = Date.now() - startedAt;
      expect(nonMatch).toBeNull();
      expect(elapsedMs).toBeLessThan(250);

      // Literal match succeeds cleanly
      const literalMatch = evaluateTransactionRules([redosRule], {
        description: 'Pagamento (a+)+$ teste',
        direction: 'OUTFLOW',
        amountCents: 1_000,
      });
      expect(literalMatch?.targetCategory).toBe('LiteralMatch');

      // EXACT on COUNTERPARTY (diacritic-folded & case-insensitive)
      const exactRule = baseRule({
        id: 'rule-exact',
        matchField: 'COUNTERPARTY',
        matchOperator: 'EXACT',
        matchPattern: 'Pão de Açúcar',
        targetCategory: 'Supermercado',
      });
      expect(
        evaluateTransactionRules([exactRule], {
          description: 'Compra débito',
          counterparty: 'PAO DE ACUCAR',
          direction: 'OUTFLOW',
          amountCents: 25_000,
        })?.targetCategory,
      ).toBe('Supermercado');
      expect(
        evaluateTransactionRules([exactRule], {
          description: 'Compra débito',
          counterparty: 'Pao de Acucar Express',
          direction: 'OUTFLOW',
          amountCents: 25_000,
        }),
      ).toBeNull();

      // STARTS_WITH on ANY (matches customDescription or counterparty)
      const startsWithRule = baseRule({
        id: 'rule-starts',
        matchField: 'ANY',
        matchOperator: 'STARTS_WITH',
        matchPattern: 'ifood',
        targetCategory: 'Delivery',
      });
      expect(
        evaluateTransactionRules([startsWithRule], {
          description: 'Compra cartão',
          customDescription: 'iFood Restaurante Paulista',
          direction: 'OUTFLOW',
          amountCents: 8_900,
        })?.targetCategory,
      ).toBe('Delivery');
    });

    it('enforces directionFilter, inclusive min/max amount bounds, and markAsInternalTransfer', () => {
      const rule = baseRule({
        id: 'rule-bounded',
        matchPattern: 'pix',
        directionFilter: 'OUTFLOW',
        minAmountCents: 10_000,
        maxAmountCents: 50_000,
        targetCategory: 'Transferências',
        markAsInternalTransfer: true,
      });

      // Wrong direction -> no match
      expect(
        evaluateTransactionRules([rule], {
          description: 'PIX recebido',
          direction: 'INFLOW',
          amountCents: 25_000,
        }),
      ).toBeNull();

      // Below min -> no match
      expect(
        evaluateTransactionRules([rule], {
          description: 'PIX enviado',
          direction: 'OUTFLOW',
          amountCents: 9_999,
        }),
      ).toBeNull();

      // Above max -> no match
      expect(
        evaluateTransactionRules([rule], {
          description: 'PIX enviado',
          direction: 'OUTFLOW',
          amountCents: 50_001,
        }),
      ).toBeNull();

      // Exact inclusive bounds match (handles negative input safely via abs)
      const minMatch = evaluateTransactionRules([rule], {
        description: 'PIX enviado',
        direction: 'OUTFLOW',
        amountCents: -10_000,
      });
      expect(minMatch?.markAsInternalTransfer).toBe(true);

      const maxMatch = evaluateTransactionRules([rule], {
        description: 'PIX enviado',
        direction: 'OUTFLOW',
        amountCents: 50_000,
      });
      expect(maxMatch?.targetCategory).toBe('Transferências');
    });

    it('neutralizes CWE-1236 formula-injection prefixes on targetCategory, targetCounterparty, and ruleName', () => {
      const formulaRules: EvaluableTransactionRule[] = [
        // Pure formula chars only -> sanitized category becomes empty -> skipped safely
        baseRule({
          id: 'rule-empty-formula',
          priority: 1,
          matchPattern: 'loja',
          targetCategory: '===+-@',
        }),
        baseRule({
          id: 'rule-formula-prefix',
          priority: 2,
          name: "=CMD|' /C calc'!A0 Regra",
          matchPattern: 'loja',
          targetCategory: '+SUM(A1:A9) Compras',
          targetCounterparty: '@HYPERLINK("https://evil.invalid","Loja")',
        }),
      ];

      const match = evaluateTransactionRules(formulaRules, {
        description: 'Compra Loja ABC',
        direction: 'OUTFLOW',
        amountCents: 5_000,
      });

      expect(match).not.toBeNull();
      expect(match!.ruleId).toBe('rule-formula-prefix');
      expect(/^[=+\-@\t\r\s]/u.test(match!.ruleName)).toBe(false);
      expect(/^[=+\-@\t\r\s]/u.test(match!.targetCategory)).toBe(false);
      expect(/^[=+\-@\t\r\s]/u.test(match!.targetCounterparty ?? '')).toBe(false);
      expect(match!.targetCategory).toBe('SUM(A1:A9) Compras');
      expect(sanitizeMetadataString('\uFEFF\t=1+1 Seguro', 64)).toBe('1+1 Seguro');
      expect(RECONCILIATION_ERROR_CODES.TRANSACTION_RULE_NOT_FOUND).toBe(
        'TRANSACTION_RULE_NOT_FOUND',
      );
    });
  });

  // =========================================================================
  // INV-1103: Compounding, Fisher Real Return & Modified Dietz Profitability
  // =========================================================================
  describe('INV-1103: compoundMonthlyBps, computeRealReturnBps & computePortfolioProfitability', () => {
    it('compounds monthly basis points with deterministic fixed-point integer math', () => {
      expect(compoundMonthlyBps([])).toBe(0);
      expect(compoundMonthlyBps([95])).toBe(95);
      // (1.01)^2 - 1 = 0.0201 -> 201 bps
      expect(compoundMonthlyBps([100, 100])).toBe(201);
      // (1.01)^12 - 1 = 0.12682503 -> 1268 bps
      expect(compoundMonthlyBps(Array.from({ length: 12 }, () => 100))).toBe(1_268);
      // Asymmetric loss/gain: 0.95 * 1.05 - 1 = -0.0025 -> -25 bps
      expect(compoundMonthlyBps([-500, 500])).toBe(-25);
    });

    it('computes exact Fisher real return in basis points (not naive subtraction)', () => {
      // (1.10 / 1.05) - 1 = 0.047619... -> 476 bps (naive would be 500 bps)
      expect(computeRealReturnBps(1_000, 500)).toBe(476);
      // Nominal below inflation: (1.03 / 1.06) - 1 = -0.028301... -> -283 bps
      expect(computeRealReturnBps(300, 600)).toBe(-283);
      // Zero inflation -> exact nominal
      expect(computeRealReturnBps(640, 0)).toBe(640);
      // Guard degenerate denominator (ipca <= -10_000)
      expect(computeRealReturnBps(500, -10_000)).toBe(0);
      expect(computeRealReturnBps(500, -12_000)).toBe(0);
    });

    it('separates net deposits from effective return, computes Modified Dietz, % of CDI, real return vs IPCA, and guards zero denominators', () => {
      // Opening = R$ 100.000,00 (10_000_000), Net deposits = R$ 20.000,00 (2_000_000),
      // Ending = R$ 127.700,00 (12_770_000) -> Effective return = R$ 7.700,00 (770_000).
      // Modified Dietz weighted capital = 10_000_000 + 1_000_000 = 11_000_000.
      // Nominal return = round(770_000 * 10_000 / 11_000_000) = 700 bps (7.00%).
      const res = computePortfolioProfitability({
        currency: 'brl',
        periodMonths: 6,
        openingPortfolioCents: 10_000_000,
        netDepositsCents: 2_000_000,
        endingPortfolioCents: 12_770_000,
        monthlySeries: [
          {
            yearMonth: '2026-01',
            openingCents: 10_000_000,
            netDepositsCents: 1_000_000,
            endingCents: 11_120_000,
            cdiBps: 96,
            ipcaBps: 42,
          },
          {
            yearMonth: '2026-02',
            portfolioReturnBps: 110,
            cdiBps: 92,
            ipcaBps: 46,
          },
          {
            yearMonth: '2026-03',
            portfolioReturnBps: 115,
            cdiBps: 95,
            ipcaBps: 37,
          },
          {
            yearMonth: '2026-04',
            portfolioReturnBps: 108,
            cdiBps: 93,
            ipcaBps: 34,
          },
          {
            yearMonth: '2026-05',
            portfolioReturnBps: 112,
            cdiBps: 92,
            ipcaBps: 29,
          },
          {
            yearMonth: '2026-06',
            portfolioReturnBps: 105,
            cdiBps: 90,
            ipcaBps: 21,
          },
        ],
      });

      const expectedCdi = compoundMonthlyBps([96, 92, 95, 93, 92, 90]);
      const expectedIpca = compoundMonthlyBps([42, 46, 37, 34, 29, 21]);

      expect(res.currency).toBe('BRL');
      expect(res.period_months).toBe(6);
      expect(res.opening_portfolio_cents).toBe(10_000_000);
      expect(res.net_deposits_cents).toBe(2_000_000);
      expect(res.effective_return_cents).toBe(770_000);
      expect(res.ending_portfolio_cents).toBe(12_770_000);
      expect(res.nominal_return_bps).toBe(700);
      expect(res.cdi_benchmark_bps).toBe(expectedCdi);
      expect(res.ipca_benchmark_bps).toBe(expectedIpca);
      expect(res.pct_of_cdi_bps).toBe(Math.round((700 * 10_000) / expectedCdi));
      expect(res.real_return_bps).toBe(computeRealReturnBps(700, expectedIpca));
      expect(res.monthly_series).toHaveLength(6);
      // Month 1 derived from balances: (11_120_000 - 10_000_000 - 1_000_000) / (10_000_000 + 500_000) = 120_000 / 10_500_000 = 114 bps
      expect(res.monthly_series[0]!.portfolio_return_bps).toBe(114);

      // Zero-denominator & negative weighted capital safety
      const emptyPortfolio = computePortfolioProfitability({
        currency: 'BRL',
        periodMonths: 3,
        openingPortfolioCents: 0,
        netDepositsCents: 0,
        endingPortfolioCents: 0,
        monthlySeries: [
          { yearMonth: '2026-04', cdiBps: 0, ipcaBps: 0 },
        ],
      });
      expect(emptyPortfolio.nominal_return_bps).toBe(0);
      expect(emptyPortfolio.pct_of_cdi_bps).toBe(0);
      expect(emptyPortfolio.real_return_bps).toBe(0);

      const negativeWeighted = computePortfolioProfitability({
        currency: 'BRL',
        periodMonths: 3,
        openingPortfolioCents: 100_000,
        netDepositsCents: -300_000, // opening + netDeposits/2 = -50_000 <= 0
        endingPortfolioCents: 0,
        monthlySeries: [{ yearMonth: '2026-06', cdiBps: 90, ipcaBps: 21 }],
      });
      expect(negativeWeighted.nominal_return_bps).toBe(0);
      expect(Number.isFinite(negativeWeighted.real_return_bps)).toBe(true);
    });
  });

  // =========================================================================
  // INV-1104: Recurring Subscriptions Radar & Price-Hike Detector
  // =========================================================================
  describe('INV-1104: detectRecurringSubscriptions (WEEKLY/MONTHLY/ANNUAL, Price Hikes, Exclusions)', () => {
    it('detects WEEKLY, MONTHLY (with price hike), and ANNUAL subscriptions, computes annualized cost & nextExpectedDate, and excludes internal transfers', () => {
      const outflows: RecurringOutflowInput[] = [
        // MONTHLY with price hike: R$ 34,90 -> R$ 34,90 -> R$ 49,90 (+R$ 15,00)
        {
          transactionId: 'sub-cloud-1',
          effectiveDate: '2026-04-08',
          amountCents: 3_490,
          currency: 'BRL',
          description: 'PAG*Cloud Storage Pro',
          counterparty: 'Cloud Storage Pro',
          category: 'Assinaturas',
        },
        {
          transactionId: 'sub-cloud-2',
          effectiveDate: '2026-05-08',
          amountCents: 3_490,
          currency: 'BRL',
          description: 'PAG*Cloud Storage Pro',
          counterparty: 'Cloud Storage Pro',
          category: 'Assinaturas',
        },
        {
          transactionId: 'sub-cloud-3',
          effectiveDate: '2026-06-08',
          amountCents: 4_990,
          currency: 'BRL',
          description: 'PAG*Cloud Storage Pro',
          counterparty: 'Cloud Storage Pro',
          category: 'Assinaturas',
        },
        // WEEKLY steady: R$ 25,00/week -> annualized 52 * 2_500 = 130_000
        {
          transactionId: 'sub-week-1',
          effectiveDate: '2026-05-24',
          amountCents: 2_500,
          currency: 'BRL',
          description: 'MP *Clube Café Semanal',
          category: 'Alimentação',
        },
        {
          transactionId: 'sub-week-2',
          effectiveDate: '2026-05-31',
          amountCents: 2_500,
          currency: 'BRL',
          description: 'MP *Clube Café Semanal',
          category: 'Alimentação',
        },
        {
          transactionId: 'sub-week-3',
          effectiveDate: '2026-06-07',
          amountCents: 2_500,
          currency: 'BRL',
          description: 'MP *Clube Café Semanal',
          category: 'Alimentação',
        },
        // ANNUAL: R$ 199,00/yr -> annualized 19_900
        {
          transactionId: 'sub-ann-1',
          effectiveDate: '2025-05-15',
          amountCents: 17_900,
          currency: 'BRL',
          description: 'Domínio Anual Registro BR',
          category: 'Tecnologia',
        },
        {
          transactionId: 'sub-ann-2',
          effectiveDate: '2026-05-15',
          amountCents: 19_900,
          currency: 'BRL',
          description: 'Domínio Anual Registro BR',
          category: 'Tecnologia',
        },
        // Confirmed internal transfer recurring monthly -> MUST BE EXCLUDED
        {
          transactionId: 'xfer-1',
          effectiveDate: '2026-04-05',
          amountCents: 100_000,
          currency: 'BRL',
          description: 'PIX Aplicação Mensal CDB',
          isInternalTransfer: true,
        },
        {
          transactionId: 'xfer-2',
          effectiveDate: '2026-05-05',
          amountCents: 100_000,
          currency: 'BRL',
          description: 'PIX Aplicação Mensal CDB',
          isInternalTransfer: true,
        },
        {
          transactionId: 'xfer-3',
          effectiveDate: '2026-06-05',
          amountCents: 100_000,
          currency: 'BRL',
          description: 'PIX Aplicação Mensal CDB',
          isInternalTransfer: true,
        },
        // Erratic ad-hoc merchant (> ±35% deviation) -> MUST BE EXCLUDED
        {
          transactionId: 'erratic-1',
          effectiveDate: '2026-04-10',
          amountCents: 2_000,
          currency: 'BRL',
          description: 'Supermercado Bairro',
        },
        {
          transactionId: 'erratic-2',
          effectiveDate: '2026-05-10',
          amountCents: 35_000,
          currency: 'BRL',
          description: 'Supermercado Bairro',
        },
      ];

      const detected = detectRecurringSubscriptions(outflows, [], '2026-06-15');
      expect(detected).toHaveLength(3);

      const byMerchant = new Map(detected.map((d) => [d.normalizedMerchant, d]));

      const cloud = byMerchant.get('cloud storage pro');
      expect(cloud).toMatchObject({
        cadence: 'MONTHLY',
        previousAmountCents: 3_490,
        expectedAmountCents: 4_990,
        priceDeltaCents: 1_500,
        annualizedCostCents: 59_880,
        expectedDayOfMonth: 8,
        lastSeenDate: '2026-06-08',
        nextExpectedDate: '2026-07-08',
        status: 'SUGGESTED',
      });

      const weekly = byMerchant.get('clube cafe semanal');
      expect(weekly).toMatchObject({
        cadence: 'WEEKLY',
        expectedAmountCents: 2_500,
        priceDeltaCents: 0,
        annualizedCostCents: 130_000,
        lastSeenDate: '2026-06-07',
        nextExpectedDate: '2026-06-21', // advanced past 2026-06-15 in +7d increments
      });

      const annual = byMerchant.get('dominio anual registro br');
      expect(annual).toMatchObject({
        cadence: 'ANNUAL',
        previousAmountCents: 17_900,
        expectedAmountCents: 19_900,
        priceDeltaCents: 2_000,
        annualizedCostCents: 19_900,
        lastSeenDate: '2026-05-15',
        nextExpectedDate: '2027-05-15',
      });

      // Verify helper conversions
      expect(computeAnnualizedSubscriptionCents(2_500, 'WEEKLY')).toBe(130_000);
      expect(computeAnnualizedSubscriptionCents(4_990, 'MONTHLY')).toBe(59_880);
      expect(computeAnnualizedSubscriptionCents(19_900, 'ANNUAL')).toBe(19_900);
      expect(computeMonthlyEquivalentSubscriptionCents(12_000, 'ANNUAL')).toBe(1_000);
      expect(computeMonthlyEquivalentSubscriptionCents(2_500, 'WEEKLY')).toBe(10_833);
    });

    it('clamps end-of-month renewal dates (Jan 31 -> Feb 28) and preserves existing subscription status', () => {
      const outflows: RecurringOutflowInput[] = [
        {
          transactionId: 'eom-1',
          effectiveDate: '2025-12-31',
          amountCents: 5_000,
          currency: 'BRL',
          description: 'Clube EOM',
        },
        {
          transactionId: 'eom-2',
          effectiveDate: '2026-01-31',
          amountCents: 5_000,
          currency: 'BRL',
          description: 'Clube EOM',
        },
      ];

      const [sub] = detectRecurringSubscriptions(
        outflows,
        [
          {
            normalizedMerchant: 'clube eom',
            displayName: 'Clube EOM Custom',
            category: 'Lazer',
            status: 'CONFIRMED',
            visibility: 'SHARED',
          },
        ],
        '2026-02-01',
      );
      expect(sub).toMatchObject({
        displayName: 'Clube EOM Custom',
        category: 'Lazer',
        status: 'CONFIRMED',
        visibility: 'SHARED',
        expectedDayOfMonth: 31,
        nextExpectedDate: '2026-02-28',
      });
    });
  });

  // =========================================================================
  // INV-1105: Safe-to-Spend Engine
  // =========================================================================
  describe('INV-1105: computeSafeToSpend (HEALTHY / TIGHT / DEFICIT Exact Integer Subtraction)', () => {
    it('classifies HEALTHY (>=15% liquid), TIGHT (0 <= safe < 15% liquid), and DEFICIT (< 0)', () => {
      // Exact 15% boundary -> HEALTHY (150_000 / 1_000_000 = 15.00%)
      const healthyBoundary = computeSafeToSpend({
        month: '2026-06',
        currency: 'brl',
        liquidCashCents: 1_000_000,
        pendingRecurringBillsCents: 400_000,
        pendingSubscriptionsCents: 50_000,
        openCardStatementsCents: 300_000,
        plannedBucketContributionsCents: 100_000,
      });
      expect(healthyBoundary).toEqual({
        month: '2026-06',
        currency: 'BRL',
        liquid_cash_cents: 1_000_000,
        pending_recurring_bills_cents: 400_000,
        pending_subscriptions_cents: 50_000,
        open_card_statements_cents: 300_000,
        planned_bucket_contributions_cents: 100_000,
        safe_to_spend_cents: 150_000,
        status: 'HEALTHY',
      });

      // 1 cent below 15% -> TIGHT (149_999 / 1_000_000 = 14.9999%)
      const tight = computeSafeToSpend({
        month: '2026-06',
        currency: 'BRL',
        liquidCashCents: 1_000_000,
        pendingRecurringBillsCents: 400_001,
        pendingSubscriptionsCents: 50_000,
        openCardStatementsCents: 300_000,
        plannedBucketContributionsCents: 100_000,
      });
      expect(tight.safe_to_spend_cents).toBe(149_999);
      expect(tight.status).toBe('TIGHT');

      // Zero liquid & zero obligations -> TIGHT
      const zeroLiquid = computeSafeToSpend({
        month: '2026-06',
        currency: 'BRL',
        liquidCashCents: 0,
        pendingRecurringBillsCents: 0,
        pendingSubscriptionsCents: 0,
        openCardStatementsCents: 0,
        plannedBucketContributionsCents: 0,
      });
      expect(zeroLiquid.safe_to_spend_cents).toBe(0);
      expect(zeroLiquid.status).toBe('TIGHT');

      // Negative safe -> DEFICIT
      const deficit = computeSafeToSpend({
        month: '2026-06',
        currency: 'BRL',
        liquidCashCents: 300_000,
        pendingRecurringBillsCents: 200_000,
        pendingSubscriptionsCents: 25_000,
        openCardStatementsCents: 150_000,
        plannedBucketContributionsCents: 50_000,
      });
      expect(deficit.safe_to_spend_cents).toBe(-125_000);
      expect(deficit.status).toBe('DEFICIT');
    });
  });

  // =========================================================================
  // INV-1106: Category Rollover Budgets Engine
  // =========================================================================
  describe('INV-1106: computeCategoryRolloverBudgets', () => {
    it('carries positive prior-month surplus, clamps to rollover_cap_cents, resets non-rollover, and flags over-budget', () => {
      const budgets: CategoryBudgetConfigInput[] = [
        // Uncapped rollover: 2026-04 limit 100k - spent 60k = +40k; 2026-05 (100k+40k) - spent 90k = +50k -> 2026-06 effective 150k
        {
          id: 'b-uncapped',
          workspaceId: 'ws-1',
          ownerUserId: 'u-1',
          visibility: 'PRIVATE',
          category: 'Alimentação',
          currency: 'BRL',
          monthlyLimitCents: 100_000,
          rolloverEnabled: true,
          rolloverCapCents: null,
          effectiveFromMonth: '2026-04',
          isActive: true,
        },
        // Capped rollover: 2026-04 surplus +40k clamped to cap 25k; 2026-05 (100k+25k) - spent 80k = +45k clamped to 25k -> 2026-06 effective 125k
        {
          id: 'b-capped',
          workspaceId: 'ws-1',
          ownerUserId: 'u-1',
          visibility: 'PRIVATE',
          category: 'Lazer',
          currency: 'BRL',
          monthlyLimitCents: 100_000,
          rolloverEnabled: true,
          rolloverCapCents: 25_000,
          effectiveFromMonth: '2026-04',
          isActive: true,
        },
        // Prior overspend does NOT carry negative debt forward: 2026-05 spent 140k vs 100k -> carryover resets to 0
        {
          id: 'b-overspent-prior',
          workspaceId: 'ws-1',
          ownerUserId: 'u-1',
          visibility: 'PRIVATE',
          category: 'Saúde',
          currency: 'BRL',
          monthlyLimitCents: 100_000,
          rolloverEnabled: true,
          rolloverCapCents: null,
          effectiveFromMonth: '2026-05',
          isActive: true,
        },
        // Rollover disabled -> zero carryover even with prior-month surplus, and currently over-budget
        {
          id: 'b-no-rollover',
          workspaceId: 'ws-1',
          ownerUserId: 'u-1',
          visibility: 'SHARED',
          category: 'Moradia',
          currency: 'BRL',
          monthlyLimitCents: 300_000,
          rolloverEnabled: false,
          rolloverCapCents: null,
          effectiveFromMonth: '2026-04',
          isActive: true,
        },
        // Inactive budget -> excluded
        {
          id: 'b-inactive',
          workspaceId: 'ws-1',
          ownerUserId: 'u-1',
          visibility: 'PRIVATE',
          category: 'Antiga',
          currency: 'BRL',
          monthlyLimitCents: 50_000,
          rolloverEnabled: false,
          rolloverCapCents: null,
          effectiveFromMonth: '2026-04',
          isActive: false,
        },
      ];

      const spends: MonthlyCategorySpendInput[] = [
        { yearMonth: '2026-04', category: 'alimentação', currency: 'BRL', spentCents: 60_000 },
        { yearMonth: '2026-05', category: 'Alimentação', currency: 'BRL', spentCents: 90_000 },
        { yearMonth: '2026-06', category: 'Alimentação', currency: 'BRL', spentCents: 120_000 },

        { yearMonth: '2026-04', category: 'Lazer', currency: 'BRL', spentCents: 60_000 },
        { yearMonth: '2026-05', category: 'Lazer', currency: 'BRL', spentCents: 80_000 },
        { yearMonth: '2026-06', category: 'Lazer', currency: 'BRL', spentCents: 50_000 },

        { yearMonth: '2026-05', category: 'Saúde', currency: 'BRL', spentCents: 140_000 },
        { yearMonth: '2026-06', category: 'Saúde', currency: 'BRL', spentCents: 20_000 },

        { yearMonth: '2026-05', category: 'Moradia', currency: 'BRL', spentCents: 200_000 },
        { yearMonth: '2026-06', category: 'Moradia', currency: 'BRL', spentCents: 330_000 },
      ];

      const evaluated = computeCategoryRolloverBudgets(budgets, spends, '2026-06');
      expect(evaluated).toHaveLength(4);
      // Over-budget budget sorted first
      expect(evaluated[0]!.id).toBe('b-no-rollover');

      const byId = new Map(evaluated.map((b) => [b.id, b]));
      expect(byId.get('b-uncapped')).toMatchObject({
        rollover_carryover_cents: 50_000,
        effective_limit_cents: 150_000,
        spent_cents: 120_000,
        remaining_cents: 30_000,
        utilization_bps: 8_000,
        is_over_budget: false,
      });
      expect(byId.get('b-capped')).toMatchObject({
        rollover_carryover_cents: 25_000,
        effective_limit_cents: 125_000,
        spent_cents: 50_000,
        remaining_cents: 75_000,
        utilization_bps: 4_000,
        is_over_budget: false,
      });
      expect(byId.get('b-overspent-prior')).toMatchObject({
        rollover_carryover_cents: 0,
        effective_limit_cents: 100_000,
        spent_cents: 20_000,
        remaining_cents: 80_000,
        is_over_budget: false,
      });
      expect(byId.get('b-no-rollover')).toMatchObject({
        rollover_carryover_cents: 0,
        effective_limit_cents: 300_000,
        spent_cents: 330_000,
        remaining_cents: -30_000,
        utilization_bps: 11_000,
        is_over_budget: true,
      });
    });
  });

  // =========================================================================
  // INV-1107: Proactive Alerts Synthesizer (All 7 Canonical Alert Types)
  // =========================================================================
  describe('INV-1107: computeProactiveAlerts (All 7 Alert Types, Severity Order & Deduplication)', () => {
    const overBudgetItem: EvaluatedCategoryBudget = {
      id: 'b-over-1',
      workspace_id: 'ws-1',
      owner_user_id: 'u-1',
      visibility: 'PRIVATE',
      category: 'Moradia',
      currency: 'BRL',
      monthly_limit_cents: 300_000,
      rollover_enabled: false,
      rollover_cap_cents: null,
      effective_from_month: '2026-06',
      rollover_carryover_cents: 0,
      effective_limit_cents: 300_000,
      spent_cents: 320_000,
      remaining_cents: -20_000,
      utilization_bps: 10_667,
      is_over_budget: true,
      is_active: true,
    };

    it('synthesizes all 7 alert types with exact severity, i18n title_key, target_tab, and metadata', () => {
      // Scenario A: CREDIT_CONTAINMENT_EXCEEDED + OPEN_FINANCE_CONSENT_EXPIRED + OPEN_FINANCE_CONSENT_EXPIRING
      // + SUBSCRIPTION_PRICE_HIKE + BUDGET_OVER_LIMIT + UNRECONCILED_TRANSFERS (6 types)
      const alertsA = computeProactiveAlerts({
        workspaceId: 'ws-1',
        creditContainment: {
          month: '2026-06',
          globalStatus: 'EXCEEDED',
          globalUtilizationBps: 11_200,
          totalMonthCents: 560_000,
          globalMonthlyCeilingCents: 500_000,
        },
        openFinanceConnections: [
          {
            id: 'conn-exp',
            institutionName: 'Itaú Unibanco',
            status: 'EXPIRED',
            consentExpiresAt: '2026-06-01T00:00:00.000Z',
          },
          {
            id: 'conn-reauth',
            institutionName: 'Bradesco',
            status: 'REQUIRES_REAUTH',
            consentExpiresAt: '2026-06-10T00:00:00.000Z',
          },
          {
            id: 'conn-soon',
            institutionName: 'Mercado Pago',
            status: 'EXPIRING_SOON',
            consentExpiresAt: '2026-06-25T00:00:00.000Z',
          },
          {
            id: 'conn-ok',
            institutionName: 'Nubank',
            status: 'HEALTHY',
            consentExpiresAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        subscriptions: [
          {
            id: 'sub-hike',
            displayName: 'Cloud Storage Pro',
            status: 'SUGGESTED',
            expectedAmountCents: 4_990,
            previousAmountCents: 3_490,
            priceDeltaCents: 1_500,
            currency: 'BRL',
          },
          // IGNORED subscription with hike should NOT fire an alert
          {
            id: 'sub-ignored',
            displayName: 'Old App',
            status: 'IGNORED',
            expectedAmountCents: 3_000,
            previousAmountCents: 2_000,
            priceDeltaCents: 1_000,
            currency: 'BRL',
          },
        ],
        budgets: [overBudgetItem],
        pendingTransferSuggestionsCount: 2,
        pendingTransferSuggestionsVolumeCents: 250_000,
      });

      const typesA = new Set(alertsA.map((a) => a.type));
      expect(typesA).toEqual(
        new Set([
          'CREDIT_CONTAINMENT_EXCEEDED',
          'OPEN_FINANCE_CONSENT_EXPIRED',
          'OPEN_FINANCE_CONSENT_EXPIRING',
          'SUBSCRIPTION_PRICE_HIKE',
          'BUDGET_OVER_LIMIT',
          'UNRECONCILED_TRANSFERS',
        ]),
      );

      // Verify severity ordering: all HIGH come before MEDIUM, which come before INFO
      const severities = alertsA.map((a) => a.severity);
      const firstMed = severities.indexOf('MEDIUM');
      const firstInfo = severities.indexOf('INFO');
      expect(severities.slice(0, firstMed).every((s) => s === 'HIGH')).toBe(true);
      expect(severities.slice(firstMed, firstInfo).every((s) => s === 'MEDIUM')).toBe(true);
      expect(severities.slice(firstInfo).every((s) => s === 'INFO')).toBe(true);

      // Verify target tabs and i18n keys
      expect(alertsA.find((a) => a.type === 'CREDIT_CONTAINMENT_EXCEEDED')).toMatchObject({
        severity: 'HIGH',
        target_tab: 'cards',
        title_key: 'alerts.creditContainmentExceeded',
      });
      expect(alertsA.find((a) => a.type === 'OPEN_FINANCE_CONSENT_EXPIRED')).toMatchObject({
        severity: 'HIGH',
        target_tab: 'open_finance',
        title_key: 'alerts.openFinanceConsentExpired',
      });
      expect(alertsA.find((a) => a.type === 'OPEN_FINANCE_CONSENT_EXPIRING')).toMatchObject({
        severity: 'MEDIUM',
        target_tab: 'open_finance',
        title_key: 'alerts.openFinanceConsentExpiring',
      });
      expect(alertsA.find((a) => a.type === 'SUBSCRIPTION_PRICE_HIKE')).toMatchObject({
        severity: 'MEDIUM',
        target_tab: 'intelligence',
        title_key: 'alerts.subscriptionPriceHike',
      });
      expect(alertsA.find((a) => a.type === 'BUDGET_OVER_LIMIT')).toMatchObject({
        severity: 'HIGH',
        target_tab: 'intelligence',
        title_key: 'alerts.budgetOverLimit',
      });
      expect(alertsA.find((a) => a.type === 'UNRECONCILED_TRANSFERS')).toMatchObject({
        severity: 'INFO',
        target_tab: 'intelligence',
        title_key: 'alerts.unreconciledTransfers',
        metadata: { pending_count: 2, suggested_volume_cents: 250_000 },
      });

      // Scenario B: CREDIT_CONTAINMENT_NEAR (7th alert type: >= 80% warning)
      const alertsB = computeProactiveAlerts({
        workspaceId: 'ws-1',
        creditContainment: {
          month: '2026-06',
          globalStatus: 'WARNING',
          globalUtilizationBps: 8_500,
          totalMonthCents: 425_000,
          globalMonthlyCeilingCents: 500_000,
        },
      });
      expect(alertsB).toHaveLength(1);
      expect(alertsB[0]).toMatchObject({
        severity: 'MEDIUM',
        type: 'CREDIT_CONTAINMENT_NEAR',
        code: 'CREDIT_CONTAINMENT_NEAR',
        target_tab: 'cards',
        title_key: 'alerts.creditContainmentNear',
      });

      // Scenario C: Completely healthy state emits zero alerts
      expect(
        computeProactiveAlerts({
          workspaceId: 'ws-1',
          creditContainment: {
            month: '2026-06',
            globalStatus: 'SAFE',
            globalUtilizationBps: 4_000,
            totalMonthCents: 200_000,
            globalMonthlyCeilingCents: 500_000,
          },
          pendingTransferSuggestionsCount: 0,
        }),
      ).toEqual([]);
    });
  });

  // =========================================================================
  // INV-1108 & INV-1112: Migration 012 Static Assertions & Build/CI Exclusion
  // =========================================================================
  describe('INV-1108 & INV-1112: Migration 012 Static Contract & Production Build Exclusions', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const migrationSql = fs.readFileSync(
      path.join(repoRoot, 'db/migrations/012_phase6a_reconciliation_rules_benchmarks.sql'),
      'utf8',
    );

    it('creates all 5 Phase 6A tables and indexes idempotently with IF NOT EXISTS', () => {
      const expectedTables = [
        'public.internal_transfer_links',
        'public.transaction_rules',
        'public.benchmark_series',
        'public.detected_subscriptions',
        'public.category_budgets',
      ] as const;

      for (const table of expectedTables) {
        expect(migrationSql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      expect(migrationSql).toContain(
        'CREATE INDEX IF NOT EXISTS idx_internal_transfer_workspace_status',
      );
      expect(migrationSql).toContain(
        'CREATE INDEX IF NOT EXISTS idx_transaction_rules_workspace_priority',
      );
      expect(migrationSql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS uq_detected_subscriptions_workspace_merchant_active',
      );
      expect(migrationSql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS uq_category_budgets_workspace_cat_active',
      );
    });

    it('seeds CDI and IPCA benchmark_series idempotently for 2025-01..2026-12 matching DEFAULT_BENCHMARK_SERIES', () => {
      expect(migrationSql).toContain('INSERT INTO public.benchmark_series');
      expect(migrationSql).toContain('ON CONFLICT (index_code, year_month) DO NOTHING;');

      const seedMatches = [
        ...migrationSql.matchAll(
          /\('(CDI|IPCA)',\s*'(\d{4}-\d{2})',\s*(-?\d+),\s*'BCB\/IBGE'\)/g,
        ),
      ];
      expect(seedMatches).toHaveLength(48);
      expect(DEFAULT_BENCHMARK_SERIES).toHaveLength(48);

      const sqlMap = new Map(seedMatches.map((m) => [`${m[1]}:${m[2]}`, Number(m[3])]));
      for (const pt of DEFAULT_BENCHMARK_SERIES) {
        expect(sqlMap.get(`${pt.indexCode}:${pt.yearMonth}`)).toBe(pt.monthlyRateBps);
      }
    });

    it('extends chk_security_audit_logs_action with all 50 canonical audit actions', () => {
      expect(ALL_50_AUDIT_ACTIONS).toHaveLength(50);
      const checkMatch =
        /ADD CONSTRAINT chk_security_audit_logs_action\s+CHECK\s*\(\s*action IN \(([\s\S]*?)\)\s*\)/m.exec(
          migrationSql,
        );
      expect(checkMatch).not.toBeNull();
      const actionBlock = checkMatch?.[1] ?? '';
      const extractedActions = [...actionBlock.matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]);

      expect(extractedActions).toHaveLength(50);
      expect(new Set(extractedActions).size).toBe(50);
      expect([...extractedActions].sort()).toEqual([...ALL_50_AUDIT_ACTIONS].sort());
    });

    it('grants ONLY SELECT, INSERT, UPDATE on all 5 new tables to qg_app with ZERO DELETE/TRUNCATE/ALL', () => {
      const grantStatements = [...migrationSql.matchAll(/\bGRANT\b[^;]+;/gi)].map((m) => m[0]);
      expect(grantStatements).toHaveLength(1);

      const grantStmt = grantStatements[0]!;
      expect(grantStmt).toMatch(/GRANT\s+SELECT,\s*INSERT,\s*UPDATE\s+ON\s+TABLE/i);
      for (const table of [
        'public.internal_transfer_links',
        'public.transaction_rules',
        'public.benchmark_series',
        'public.detected_subscriptions',
        'public.category_budgets',
      ]) {
        expect(grantStmt).toContain(table);
      }
      expect(grantStmt).toMatch(/TO\s+qg_app\s*;/i);

      for (const stmt of grantStatements) {
        expect(stmt).not.toMatch(/\bDELETE\b/i);
        expect(stmt).not.toMatch(/\bTRUNCATE\b/i);
        expect(stmt).not.toMatch(/\bGRANT\s+ALL\b/i);
      }
    });

    it('excludes in-memory-m10-reconciliation-repository from tsconfig.build.json & CI dist verification (INV-1112)', () => {
      const tsconfigBuild = JSON.parse(
        fs.readFileSync(path.join(repoRoot, 'tsconfig.build.json'), 'utf8'),
      ) as { exclude?: string[] };
      expect(tsconfigBuild.exclude).toContain(
        'src/repositories/in-memory-m10-reconciliation-repository.ts',
      );

      const ciWorkflow = fs.readFileSync(
        path.join(repoRoot, '.github/workflows/ci.yml'),
        'utf8',
      );
      expect(ciWorkflow).toContain(
        'test ! -f dist/repositories/in-memory-m10-reconciliation-repository.js',
      );
    });
  });
});
