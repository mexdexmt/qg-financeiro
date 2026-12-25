import crypto from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv, type Env } from '../../src/config/env';
import { seedDemoRepositories } from '../../src/demo-server';
import { RECONCILIATION_ERROR_CODES } from '../../src/domain/reconciliation-and-rules';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';
import { createSandboxOpenFinanceAdapter } from '../../src/security/open-finance-provider';

const STRONG_PASSWORD = 'ReconciliationStrongPass#2026';
const TEST_JWT_SECRET = 'M11Phase6AReconciliationTestSecret!0123456789abcdef';
const TEST_IAM_ENCRYPTION_KEY =
  '5a6b7c8d9e0f1a2b3c4d5e6f708192a35a6b7c8d9e0f1a2b3c4d5e6f708192a3';
const TEST_SANDBOX_WEBHOOK_SECRET = 'm11-reconciliation-sandbox-webhook-secret-2026';

interface RegisteredUser {
  readonly accessToken: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly email: string;
}

interface TestHarness {
  readonly app: Express;
  readonly env: Env;
  readonly repositories: InMemoryM1Repositories;
  readonly registerUser: (email: string, displayName?: string) => Promise<RegisteredUser>;
  readonly createAccount: (
    token: string,
    payload: {
      workspace_id: string;
      name: string;
      type: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
      subtype?:
        | 'CHECKING'
        | 'SAVINGS'
        | 'CASH'
        | 'INVESTMENT'
        | 'CREDIT_CARD'
        | 'LOAN'
        | 'SALARY'
        | 'OPERATING_EXPENSE'
        | 'OPENING_BALANCE'
        | 'OTHER';
      currency?: string;
      visibility?: 'PRIVATE' | 'SHARED';
    },
  ) => Promise<{ id: string; name: string }>;
  readonly postTx: (
    token: string,
    payload: {
      workspace_id: string;
      effective_date: string;
      description: string;
      visibility?: 'PRIVATE' | 'SHARED';
      entries: Array<{ account_id: string; amount_cents: number; memo?: string | null }>;
    },
  ) => Promise<{ id: string; description: string; entries: Array<{ id: string; account_id: string; amount_cents: number }> }>;
}

function buildTestHarness(initialNowIso?: string): TestHarness {
  let currentNowMs = initialNowIso !== undefined ? Date.parse(initialNowIso) : Date.now();
  const env = loadEnv({
    NODE_ENV: 'test',
    ALLOW_PUBLIC_REGISTRATION: 'true',
    JWT_SECRET: TEST_JWT_SECRET,
    JWT_ACCESS_TTL_SECONDS: '3600',
    IAM_ENCRYPTION_KEY: TEST_IAM_ENCRYPTION_KEY,
    OPEN_FINANCE_SANDBOX_ENABLED: 'true',
    OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET: TEST_SANDBOX_WEBHOOK_SECRET,
    OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS: '300',
  });

  const repositories = createInMemoryM1Repositories();
  const sandboxAdapter = createSandboxOpenFinanceAdapter(env);
  const app = createApp({
    env,
    repositories,
    openFinanceProviders: { sandbox: sandboxAdapter },
    openFinanceRateLimits: {
      syncUser: { maxRequests: 100, windowMs: 60_000 },
      webhookIp: { maxRequests: 100, windowMs: 60_000 },
    },
    rateLimits: {
      register: { maxRequests: 100, windowMs: 60_000 },
      loginIp: { maxRequests: 100, windowMs: 60_000 },
      loginEmail: { maxRequests: 100, windowMs: 60_000 },
      preAuthIp: { maxRequests: 1_000, windowMs: 60_000 },
      api: { maxRequests: 1_000, windowMs: 60_000 },
    },
    nowProvider: () => new Date(currentNowMs),
  });

  async function registerUser(email: string, displayName = 'QA User'): Promise<RegisteredUser> {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email,
        password: STRONG_PASSWORD,
        display_name: displayName,
      })
      .expect(201);

    const body = res.body as {
      access_token: string;
      user: { id: string; email: string };
      default_workspace: { id: string };
    };
    return {
      accessToken: body.access_token,
      userId: body.user.id,
      workspaceId: body.default_workspace.id,
      email: body.user.email,
    };
  }

  async function createAccount(
    token: string,
    payload: {
      workspace_id: string;
      name: string;
      type: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
      subtype?:
        | 'CHECKING'
        | 'SAVINGS'
        | 'CASH'
        | 'INVESTMENT'
        | 'CREDIT_CARD'
        | 'LOAN'
        | 'SALARY'
        | 'OPERATING_EXPENSE'
        | 'OPENING_BALANCE'
        | 'OTHER';
      currency?: string;
      visibility?: 'PRIVATE' | 'SHARED';
    },
  ): Promise<{ id: string; name: string }> {
    const res = await request(app)
      .post('/api/v1/accounts')
      .set('Authorization', `Bearer ${token}`)
      .send(payload)
      .expect(201);
    return res.body as { id: string; name: string };
  }

  async function postTx(
    token: string,
    payload: {
      workspace_id: string;
      effective_date: string;
      description: string;
      visibility?: 'PRIVATE' | 'SHARED';
      entries: Array<{ account_id: string; amount_cents: number; memo?: string | null }>;
    },
  ): Promise<{
    id: string;
    description: string;
    entries: Array<{ id: string; account_id: string; amount_cents: number }>;
  }> {
    const res = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `idem-${crypto.randomUUID()}`)
      .send(payload)
      .expect(201);
    return res.body as {
      id: string;
      description: string;
      entries: Array<{ id: string; account_id: string; amount_cents: number }>;
    };
  }

  return {
    app,
    env,
    repositories,
    registerUser,
    createAccount,
    postTx,
  };
}

describe('Phase 6A (Stage 11A) Reconciliation, Rules, Subscriptions & Rollover Budgets — Full Wired API Suite (INV-1101..INV-1111)', () => {
  // =========================================================================
  // 1. Auth (401 + Cache-Control: no-store) & Zod .strict() on all 12 routes
  // =========================================================================
  describe('Authentication & Zod .strict() Validation Across All 12 /api/v1/reconciliation/* Routes', () => {
    it('rejects unauthenticated requests with 401 and Cache-Control: no-store on all 12 endpoints', async () => {
      const h = buildTestHarness();
      const fakeId = crypto.randomUUID();
      const fakeWs = crypto.randomUUID();

      const checks = [
        request(h.app).get(`/api/v1/reconciliation/overview?workspace_id=${fakeWs}`),
        request(h.app).get(`/api/v1/reconciliation/transfers?workspace_id=${fakeWs}`),
        request(h.app).post('/api/v1/reconciliation/transfers/confirm').send({}),
        request(h.app).get(`/api/v1/reconciliation/rules?workspace_id=${fakeWs}`),
        request(h.app).post('/api/v1/reconciliation/rules').send({}),
        request(h.app).patch(`/api/v1/reconciliation/rules/${fakeId}`).send({}),
        request(h.app).delete(`/api/v1/reconciliation/rules/${fakeId}`),
        request(h.app).post('/api/v1/reconciliation/rules/apply').send({}),
        request(h.app).get(`/api/v1/reconciliation/subscriptions?workspace_id=${fakeWs}`),
        request(h.app).patch(`/api/v1/reconciliation/subscriptions/${fakeId}`).send({}),
        request(h.app).get(`/api/v1/reconciliation/budgets?workspace_id=${fakeWs}`),
        request(h.app).put('/api/v1/reconciliation/budgets').send({}),
      ];

      expect(checks).toHaveLength(12);
      for (const reqPromise of checks) {
        const res = await reqPromise.expect(401);
        expect(res.headers['cache-control']).toBe('no-store');
      }
    });

    it('enforces Zod .strict() unknown-key rejection and semantic bounds on queries and bodies', async () => {
      const h = buildTestHarness();
      const user = await h.registerUser('strict@qgbank.test');
      const fakeId = crypto.randomUUID();

      // Extra query parameters rejected
      await request(h.app)
        .get(`/api/v1/reconciliation/overview?workspace_id=${user.workspaceId}&extra=1`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      await request(h.app)
        .get(`/api/v1/reconciliation/overview?workspace_id=${user.workspaceId}&months=2`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      await request(h.app)
        .get(`/api/v1/reconciliation/overview?workspace_id=${user.workspaceId}&months=25`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      await request(h.app)
        .get(`/api/v1/reconciliation/transfers?workspace_id=${user.workspaceId}&unknown=true`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      await request(h.app)
        .get(`/api/v1/reconciliation/rules?workspace_id=${user.workspaceId}&foo=bar`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      await request(h.app)
        .get(`/api/v1/reconciliation/subscriptions?workspace_id=${user.workspaceId}&foo=bar`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      await request(h.app)
        .get(`/api/v1/reconciliation/budgets?workspace_id=${user.workspaceId}&foo=bar`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      // Unknown body fields rejected
      await request(h.app)
        .post('/api/v1/reconciliation/transfers/confirm')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          outflow_transaction_id: crypto.randomUUID(),
          inflow_transaction_id: crypto.randomUUID(),
          action: 'CONFIRM',
          rogue_field: true,
        })
        .expect(400);

      await request(h.app)
        .post('/api/v1/reconciliation/rules')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          name: 'Test',
          match_field: 'DESCRIPTION',
          match_operator: 'CONTAINS',
          match_pattern: 'UBER',
          target_category: 'Transporte',
          min_amount_cents: 50_000,
          max_amount_cents: 10_000, // min > max rejected
        })
        .expect(400);

      await request(h.app)
        .patch(`/api/v1/reconciliation/rules/${fakeId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({}) // empty PATCH rejected
        .expect(400);

      await request(h.app)
        .post('/api/v1/reconciliation/rules/apply')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({ workspace_id: user.workspaceId, extra: 123 })
        .expect(400);

      await request(h.app)
        .patch(`/api/v1/reconciliation/subscriptions/${fakeId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({}) // empty PATCH rejected
        .expect(400);

      await request(h.app)
        .put('/api/v1/reconciliation/budgets')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          category: 'Alimentação',
          monthly_limit_cents: 100_000,
          rollover_enabled: true,
          injected: 'nope',
        })
        .expect(400);
    });
  });

  // =========================================================================
  // 2. Internal Transfer Reconciliation & Ledger Immutability (INV-1101, INV-1109)
  // =========================================================================
  describe('Internal Transfer Reconciliation — Immutability, Profitability Deduction & Dismiss Flow (INV-1109)', () => {
    it('detects suggested pair, confirms without altering ledger_transactions/entries, deducts from profitability & budgets, and supports dismiss/include_dismissed', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const user = await h.registerUser('transfers@qgbank.test');

      const checking = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Conta Corrente Itaú',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const cdb = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'CDB Liquidez Diária',
        type: 'ASSET',
        subtype: 'INVESTMENT',
      });
      const equity = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Saldo Inicial',
        type: 'EQUITY',
        subtype: 'OPENING_BALANCE',
      });
      const offsetExpense = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Transferências Enviadas',
        type: 'EXPENSE',
        subtype: 'OTHER',
      });
      const offsetIncome = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Transferências Recebidas',
        type: 'INCOME',
        subtype: 'OTHER',
      });

      // Opening balances (R$ 5.000 checking, R$ 10.000 CDB)
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-01-01',
        description: 'Saldo inicial contas',
        entries: [
          { account_id: checking.id, amount_cents: 500_000 },
          { account_id: cdb.id, amount_cents: 1_000_000 },
          { account_id: equity.id, amount_cents: -1_500_000 },
        ],
      });

      // Pair 1 (to CONFIRM): R$ 1.500,00 Checking -> CDB via separate imported offset legs
      const outTx = await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-10',
        description: 'PIX Enviado - Aplicação CDB',
        entries: [
          { account_id: offsetExpense.id, amount_cents: 150_000 },
          { account_id: checking.id, amount_cents: -150_000 },
        ],
      });
      const inTx = await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-10',
        description: 'PIX Recebido - Aplicação CDB',
        entries: [
          { account_id: cdb.id, amount_cents: 150_000 },
          { account_id: offsetIncome.id, amount_cents: -150_000 },
        ],
      });

      // Pair 2 (to DISMISS): R$ 400,00 same-day Checking -> CDB
      const dismissOutTx = await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-12',
        description: 'Movimentação avulsa',
        entries: [
          { account_id: offsetExpense.id, amount_cents: 40_000 },
          { account_id: checking.id, amount_cents: -40_000 },
        ],
      });
      const dismissInTx = await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-12',
        description: 'Entrada avulsa',
        entries: [
          { account_id: cdb.id, amount_cents: 40_000 },
          { account_id: offsetIncome.id, amount_cents: -40_000 },
        ],
      });

      // Budget on the offset expense category so we verify confirmed transfer is deducted from spend
      await request(h.app)
        .put('/api/v1/reconciliation/budgets')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          category: 'Transferências Enviadas',
          monthly_limit_cents: 500_000,
          rollover_enabled: false,
          effective_from_month: '2026-06',
        })
        .expect(200);

      // Snapshot ledger transactions & overview BEFORE confirmation
      const txListBefore = await request(h.app)
        .get(`/api/v1/transactions?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);

      const overviewBefore = await request(h.app)
        .get(`/api/v1/reconciliation/overview?workspace_id=${user.workspaceId}&month=2026-06&months=6`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      const profBefore = (
        overviewBefore.body as {
          profitability: { net_deposits_cents: number; effective_return_cents: number };
        }
      ).profitability;
      // Before confirming, inTx looks like INCOME yield (net_deposits = 0, effective_return = 190_000)
      expect(profBefore.net_deposits_cents).toBe(0);
      expect(profBefore.effective_return_cents).toBe(190_000);

      const budgetsBefore = await request(h.app)
        .get(`/api/v1/reconciliation/budgets?workspace_id=${user.workspaceId}&month=2026-06`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect((budgetsBefore.body as { total_spent_cents: number }).total_spent_cents).toBe(190_000);

      // List suggested transfers -> both pairs detected
      const listBeforeRes = await request(h.app)
        .get(`/api/v1/reconciliation/transfers?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(listBeforeRes.headers['cache-control']).toBe('no-store');
      expect(listBeforeRes.body).toMatchObject({
        confirmed_count: 0,
        suggested_count: 2,
        deduplicated_volume_cents: 0,
      });

      // Invalid pair rejection (same transaction ID -> 422 TRANSFER_INVALID_PAIR)
      const selfPairRes = await request(h.app)
        .post('/api/v1/reconciliation/transfers/confirm')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          outflow_transaction_id: outTx.id,
          inflow_transaction_id: outTx.id,
          action: 'CONFIRM',
        })
        .expect(422);
      expect((selfPairRes.body as { error: string }).error).toBe(
        RECONCILIATION_ERROR_CODES.TRANSFER_INVALID_PAIR,
      );

      // Confirm Pair 1
      const confirmRes = await request(h.app)
        .post('/api/v1/reconciliation/transfers/confirm')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          outflow_transaction_id: outTx.id,
          inflow_transaction_id: inTx.id,
          action: 'CONFIRM',
        })
        .expect(200);
      expect((confirmRes.body as { transfer: Record<string, unknown> }).transfer).toMatchObject({
        outflow_transaction_id: outTx.id,
        inflow_transaction_id: inTx.id,
        amount_cents: 150_000,
        match_confidence_bps: 10_000,
        status: 'CONFIRMED',
      });
      expect(
        (confirmRes.body as { transfer: { confirmed_at: string | null } }).transfer.confirmed_at,
      ).not.toBeNull();

      // Dismiss Pair 2
      const dismissRes = await request(h.app)
        .post('/api/v1/reconciliation/transfers/confirm')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          outflow_transaction_id: dismissOutTx.id,
          inflow_transaction_id: dismissInTx.id,
          action: 'DISMISS',
        })
        .expect(200);
      expect((dismissRes.body as { transfer: { status: string; confirmed_at: null } }).transfer).toMatchObject({
        status: 'DISMISSED',
        confirmed_at: null,
      });

      // Default GET /transfers hides dismissed; include_dismissed=true returns it
      const listAfterDefault = await request(h.app)
        .get(`/api/v1/reconciliation/transfers?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(listAfterDefault.body).toMatchObject({
        confirmed_count: 1,
        suggested_count: 0,
        deduplicated_volume_cents: 150_000,
      });
      expect((listAfterDefault.body as { transfers: unknown[] }).transfers).toHaveLength(1);

      const listAfterWithDismissed = await request(h.app)
        .get(`/api/v1/reconciliation/transfers?workspace_id=${user.workspaceId}&include_dismissed=true`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect((listAfterWithDismissed.body as { transfers: Array<{ status: string }> }).transfers.map((t) => t.status)).toEqual([
        'CONFIRMED',
        'DISMISSED',
      ]);

      // INV-1109: Ledger transactions & entries remain 100% immutable!
      const txListAfter = await request(h.app)
        .get(`/api/v1/transactions?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(txListAfter.body).toEqual(txListBefore.body);

      // INV-1109: Confirmed pair is deducted from effective_return (reclassified as net deposit) and from budget spend!
      const overviewAfter = await request(h.app)
        .get(`/api/v1/reconciliation/overview?workspace_id=${user.workspaceId}&month=2026-06&months=6`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      const profAfter = (
        overviewAfter.body as {
          profitability: { net_deposits_cents: number; effective_return_cents: number };
        }
      ).profitability;
      expect(profAfter.net_deposits_cents).toBe(150_000);
      expect(profAfter.effective_return_cents).toBe(40_000); // dropped by exact 150_000!

      const budgetsAfter = await request(h.app)
        .get(`/api/v1/reconciliation/budgets?workspace_id=${user.workspaceId}&month=2026-06`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect((budgetsAfter.body as { total_spent_cents: number }).total_spent_cents).toBe(40_000); // dropped by exact 150_000!
    });
  });

  // =========================================================================
  // 3. Auto-Categorization Rules CRUD & Apply dry_run vs persist (INV-1102, INV-1110)
  // =========================================================================
  describe('Auto-Categorization Rules CRUD & POST /rules/apply (INV-1102, INV-1110)', () => {
    it('supports full CRUD, soft-revoke DELETE, CWE-1236 sanitization, dry_run=true (zero writes) vs dry_run=false (persists metadata & increments times_applied)', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const user = await h.registerUser('rules@qgbank.test');

      const checking = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Conta Corrente',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const expense = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Despesas Gerais',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });

      const uberTx = await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-10',
        description: 'UBER *TRIP Congonhas',
        entries: [
          { account_id: expense.id, amount_cents: 6_850 },
          { account_id: checking.id, amount_cents: -6_850 },
        ],
      });
      const regexLitTx = await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-11',
        description: 'Pagamento literal (a+)+$ teste',
        entries: [
          { account_id: expense.id, amount_cents: 2_500 },
          { account_id: checking.id, amount_cents: -2_500 },
        ],
      });

      // Create rule with CWE-1236 formula prefixes -> sanitized cleanly
      const createRes = await request(h.app)
        .post('/api/v1/reconciliation/rules')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          name: '=CMD Regra Uber',
          priority: 10,
          match_field: 'DESCRIPTION',
          match_operator: 'CONTAINS',
          match_pattern: 'UBER *TRIP',
          direction_filter: 'OUTFLOW',
          target_category: '+SUM(1,2) Transporte',
          target_counterparty: '@Uber Brasil',
        })
        .expect(201);
      const uberRule = (createRes.body as { rule: Record<string, unknown> }).rule;
      const uberRuleId = uberRule['id'] as string;
      expect(uberRule['name']).toBe('CMD Regra Uber');
      expect(uberRule['target_category']).toBe('SUM(1,2) Transporte');
      expect(uberRule['target_counterparty']).toBe('Uber Brasil');
      expect(uberRule['times_applied']).toBe(0);

      // Create second rule with regex metacharacters
      const regexRuleRes = await request(h.app)
        .post('/api/v1/reconciliation/rules')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          name: 'Literal Metachar Rule',
          priority: 20,
          match_field: 'DESCRIPTION',
          match_operator: 'CONTAINS',
          match_pattern: '(a+)+$',
          target_category: 'Testes',
        })
        .expect(201);
      const regexRuleId = (regexRuleRes.body as { rule: { id: string } }).rule.id;

      // PATCH rule -> updates cleanly
      const patchRes = await request(h.app)
        .patch(`/api/v1/reconciliation/rules/${uberRuleId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          priority: 5,
          target_category: '=Transporte Seguro',
        })
        .expect(200);
      expect((patchRes.body as { rule: { priority: number; target_category: string } }).rule).toMatchObject({
        priority: 5,
        target_category: 'Transporte Seguro',
      });

      // GET /rules sorted by priority ASC
      const listRes = await request(h.app)
        .get(`/api/v1/reconciliation/rules?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect((listRes.body as { rules: Array<{ id: string }> }).rules.map((r) => r.id)).toEqual([
        uberRuleId,
        regexRuleId,
      ]);

      // Apply with dry_run: true -> matches both, updates 0, zero DB writes
      const dryRunRes = await request(h.app)
        .post('/api/v1/reconciliation/rules/apply')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          dry_run: true,
        })
        .expect(200);
      expect(dryRunRes.body).toMatchObject({
        workspace_id: user.workspaceId,
        dry_run: true,
        matched_count: 2,
        updated_count: 0,
      });

      // Verify zero metadata persisted and times_applied still 0 after dry_run
      const txAfterDry = await request(h.app)
        .get(`/api/v1/transactions?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      const txItemsDry = (
        txAfterDry.body as { transactions: Array<{ id: string; category: string | null }> }
      ).transactions;
      expect(txItemsDry.find((t) => t.id === uberTx.id)?.category).toBeNull();
      expect(txItemsDry.find((t) => t.id === regexLitTx.id)?.category).toBeNull();

      const rulesAfterDry = await request(h.app)
        .get(`/api/v1/reconciliation/rules?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(
        (rulesAfterDry.body as { rules: Array<{ times_applied: number }> }).rules.every(
          (r) => r.times_applied === 0,
        ),
      ).toBe(true);

      // Apply with dry_run: false -> persists sanitized metadata and increments times_applied
      const applyRes = await request(h.app)
        .post('/api/v1/reconciliation/rules/apply')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          dry_run: false,
        })
        .expect(200);
      expect(applyRes.body).toMatchObject({
        workspace_id: user.workspaceId,
        dry_run: false,
        matched_count: 2,
        updated_count: 2,
      });

      const txAfterApply = await request(h.app)
        .get(`/api/v1/transactions?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      const txItemsApplied = (
        txAfterApply.body as {
          transactions: Array<{ id: string; category: string | null; counterparty: string | null }>;
        }
      ).transactions;
      expect(txItemsApplied.find((t) => t.id === uberTx.id)).toMatchObject({
        category: 'Transporte Seguro',
        counterparty: 'Uber Brasil',
      });
      expect(txItemsApplied.find((t) => t.id === regexLitTx.id)?.category).toBe('Testes');

      const rulesAfterApply = await request(h.app)
        .get(`/api/v1/reconciliation/rules?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(
        (rulesAfterApply.body as { rules: Array<{ id: string; times_applied: number }> }).rules,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: uberRuleId, times_applied: 1 }),
          expect.objectContaining({ id: regexRuleId, times_applied: 1 }),
        ]),
      );

      // only_uncategorized: true skips already-categorized transactions
      const onlyUncatRes = await request(h.app)
        .post('/api/v1/reconciliation/rules/apply')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          dry_run: false,
          only_uncategorized: true,
        })
        .expect(200);
      expect(onlyUncatRes.body).toMatchObject({
        matched_count: 0,
        updated_count: 0,
      });

      // Soft-revoke DELETE rule -> disappears from GET /rules, second DELETE -> 404
      const delRes = await request(h.app)
        .delete(`/api/v1/reconciliation/rules/${regexRuleId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(delRes.body).toEqual({ deleted: true, rule_id: regexRuleId });

      const listAfterDel = await request(h.app)
        .get(`/api/v1/reconciliation/rules?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect((listAfterDel.body as { rules: Array<{ id: string }> }).rules.map((r) => r.id)).toEqual([
        uberRuleId,
      ]);

      await request(h.app)
        .delete(`/api/v1/reconciliation/rules/${regexRuleId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(404);
    });
  });

  // =========================================================================
  // 4. Subscriptions Radar (GET /subscriptions, PATCH /subscriptions/:id)
  // =========================================================================
  describe('Subscriptions Radar — Detection, Price Hike, Confirm / Ignore / Cancel (INV-1104)', () => {
    it('detects recurring subscriptions with price hike and supports status transitions & include_ignored', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const user = await h.registerUser('subs@qgbank.test');

      const checking = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Conta Corrente',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const subExpense = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Assinaturas',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });

      // Sub 1: Cloud Storage Pro with +R$ 15,00 price hike
      for (const [date, amt] of [
        ['2026-04-08', 3_490],
        ['2026-05-08', 3_490],
        ['2026-06-08', 4_990],
      ] as const) {
        await h.postTx(user.accessToken, {
          workspace_id: user.workspaceId,
          effective_date: date,
          description: 'PAG*Cloud Storage Pro',
          entries: [
            { account_id: subExpense.id, amount_cents: amt },
            { account_id: checking.id, amount_cents: -amt },
          ],
        });
      }

      // Sub 2: Streaming 4K steady R$ 55,90
      for (const date of ['2026-04-12', '2026-05-12', '2026-06-12']) {
        await h.postTx(user.accessToken, {
          workspace_id: user.workspaceId,
          effective_date: date,
          description: 'MP *Streaming 4K',
          entries: [
            { account_id: subExpense.id, amount_cents: 5_590 },
            { account_id: checking.id, amount_cents: -5_590 },
          ],
        });
      }

      const listRes = await request(h.app)
        .get(`/api/v1/reconciliation/subscriptions?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      const listBody = listRes.body as {
        monthly_total_cents: number;
        annual_total_cents: number;
        price_hikes_count: number;
        subscriptions: Array<{
          id: string;
          normalized_merchant: string;
          expected_amount_cents: number;
          previous_amount_cents: number;
          price_delta_cents: number;
          annualized_cost_cents: number;
          status: string;
        }>;
      };

      expect(listBody.price_hikes_count).toBe(1);
      expect(listBody.monthly_total_cents).toBe(4_990 + 5_590);
      expect(listBody.annual_total_cents).toBe((4_990 + 5_590) * 12);
      expect(listBody.subscriptions).toHaveLength(2);

      const cloudSub = listBody.subscriptions.find(
        (s) => s.normalized_merchant === 'cloud storage pro',
      )!;
      const streamSub = listBody.subscriptions.find(
        (s) => s.normalized_merchant === 'streaming 4k',
      )!;

      expect(cloudSub).toMatchObject({
        expected_amount_cents: 4_990,
        previous_amount_cents: 3_490,
        price_delta_cents: 1_500,
        annualized_cost_cents: 59_880,
        status: 'SUGGESTED',
      });

      // Confirm Cloud Storage Pro & sanitize display_name/category
      const confirmRes = await request(h.app)
        .patch(`/api/v1/reconciliation/subscriptions/${cloudSub.id}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          status: 'CONFIRMED',
          display_name: '=Cloud Storage Pro 2TB',
          category: '+Cloud & SaaS',
        })
        .expect(200);
      expect((confirmRes.body as { subscription: Record<string, unknown> }).subscription).toMatchObject({
        status: 'CONFIRMED',
        display_name: 'Cloud Storage Pro 2TB',
        category: 'Cloud & SaaS',
      });

      // Ignore Streaming 4K -> hidden by default, visible with include_ignored=true, excluded from totals
      await request(h.app)
        .patch(`/api/v1/reconciliation/subscriptions/${streamSub.id}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({ status: 'IGNORED' })
        .expect(200);

      const afterIgnore = await request(h.app)
        .get(`/api/v1/reconciliation/subscriptions?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(afterIgnore.body).toMatchObject({
        monthly_total_cents: 4_990,
        annual_total_cents: 59_880,
        price_hikes_count: 1,
      });
      expect((afterIgnore.body as { subscriptions: unknown[] }).subscriptions).toHaveLength(1);

      const withIgnored = await request(h.app)
        .get(`/api/v1/reconciliation/subscriptions?workspace_id=${user.workspaceId}&include_ignored=true`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect((withIgnored.body as { subscriptions: unknown[] }).subscriptions).toHaveLength(2);

      // Cancel Cloud Storage Pro -> excluded from active totals and price_hikes_count
      await request(h.app)
        .patch(`/api/v1/reconciliation/subscriptions/${cloudSub.id}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({ status: 'CANCELLED' })
        .expect(200);

      const afterCancel = await request(h.app)
        .get(`/api/v1/reconciliation/subscriptions?workspace_id=${user.workspaceId}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(afterCancel.body).toMatchObject({
        monthly_total_cents: 0,
        annual_total_cents: 0,
        price_hikes_count: 0,
      });
    });
  });

  // =========================================================================
  // 5. Category Rollover Budgets (PUT /budgets, GET /budgets, INV-1106)
  // =========================================================================
  describe('Category Rollover Budgets (INV-1106)', () => {
    it('computes prior-month rollover carryover with/without rollover_cap_cents and resets when rollover_enabled=false', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const user = await h.registerUser('budgets@qgbank.test');

      const checking = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Conta Corrente',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const foodExp = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Alimentação',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });
      const leisureExp = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Lazer',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });
      const transportExp = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Transporte',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });

      // Prior-month (2026-05) spends
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-05-12',
        description: 'Supermercado Maio',
        entries: [
          { account_id: foodExp.id, amount_cents: 125_000 },
          { account_id: checking.id, amount_cents: -125_000 },
        ],
      });
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-05-14',
        description: 'Cinema Maio',
        entries: [
          { account_id: leisureExp.id, amount_cents: 10_000 },
          { account_id: checking.id, amount_cents: -10_000 },
        ],
      });
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-05-16',
        description: 'Uber Maio',
        entries: [
          { account_id: transportExp.id, amount_cents: 20_000 },
          { account_id: checking.id, amount_cents: -20_000 },
        ],
      });

      // Current-month (2026-06) spends
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-10',
        description: 'Supermercado Junho',
        entries: [
          { account_id: foodExp.id, amount_cents: 180_000 },
          { account_id: checking.id, amount_cents: -180_000 },
        ],
      });
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-11',
        description: 'Uber Junho',
        entries: [
          { account_id: transportExp.id, amount_cents: 55_000 },
          { account_id: checking.id, amount_cents: -55_000 },
        ],
      });

      // 1. Uncapped rollover: limit 160_000, prior spent 125_000 -> +35_000 carryover -> effective 195_000
      await request(h.app)
        .put('/api/v1/reconciliation/budgets')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          category: 'Alimentação',
          monthly_limit_cents: 160_000,
          rollover_enabled: true,
          rollover_cap_cents: null,
          effective_from_month: '2026-05',
        })
        .expect(200);

      // 2. Capped rollover: limit 50_000, prior spent 10_000 -> surplus 40_000 clamped to cap 20_000 -> effective 70_000
      await request(h.app)
        .put('/api/v1/reconciliation/budgets')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          category: 'Lazer',
          monthly_limit_cents: 50_000,
          rollover_enabled: true,
          rollover_cap_cents: 20_000,
          effective_from_month: '2026-05',
        })
        .expect(200);

      // 3. Non-rollover: limit 50_000, prior spent 20_000 -> carryover 0 -> effective 50_000 vs 55_000 spent (over budget!)
      await request(h.app)
        .put('/api/v1/reconciliation/budgets')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          category: 'Transporte',
          monthly_limit_cents: 50_000,
          rollover_enabled: false,
          effective_from_month: '2026-05',
        })
        .expect(200);

      const getRes = await request(h.app)
        .get(`/api/v1/reconciliation/budgets?workspace_id=${user.workspaceId}&month=2026-06`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      const body = getRes.body as {
        total_effective_limit_cents: number;
        total_spent_cents: number;
        budgets: Array<{
          category: string;
          rollover_carryover_cents: number;
          effective_limit_cents: number;
          spent_cents: number;
          remaining_cents: number;
          is_over_budget: boolean;
        }>;
      };

      expect(body.total_effective_limit_cents).toBe(195_000 + 70_000 + 50_000);
      expect(body.total_spent_cents).toBe(180_000 + 0 + 55_000);

      const byCat = new Map(body.budgets.map((b) => [b.category, b]));
      expect(byCat.get('Alimentação')).toMatchObject({
        rollover_carryover_cents: 35_000,
        effective_limit_cents: 195_000,
        spent_cents: 180_000,
        remaining_cents: 15_000,
        is_over_budget: false,
      });
      expect(byCat.get('Lazer')).toMatchObject({
        rollover_carryover_cents: 20_000,
        effective_limit_cents: 70_000,
        spent_cents: 0,
        remaining_cents: 70_000,
        is_over_budget: false,
      });
      expect(byCat.get('Transporte')).toMatchObject({
        rollover_carryover_cents: 0,
        effective_limit_cents: 50_000,
        spent_cents: 55_000,
        remaining_cents: -5_000,
        is_over_budget: true,
      });
    });
  });

  // =========================================================================
  // 6. Unified GET /overview (Safe-to-Spend, Profitability, Alerts, KPIs)
  // =========================================================================
  describe('Unified GET /api/v1/reconciliation/overview (INV-1103, INV-1105, INV-1107)', () => {
    it('aggregates Safe-to-Spend, Real Profitability vs CDI/IPCA, all proactive alert sources, and exact KPIs', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const user = await h.registerUser('overview@qgbank.test');

      const checking = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Conta Corrente',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const portfolio = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Carteira Tesouro & CDB',
        type: 'ASSET',
        subtype: 'INVESTMENT',
      });
      const equity = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Patrimônio Inicial',
        type: 'EQUITY',
        subtype: 'OPENING_BALANCE',
      });
      const yieldIncome = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Rendimentos',
        type: 'INCOME',
        subtype: 'OTHER',
      });
      const housingExpense = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Moradia',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });
      const subExpense = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Assinaturas',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });
      const xferExp = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Saída Conciliar',
        type: 'EXPENSE',
        subtype: 'OTHER',
      });
      const xferInc = await h.createAccount(user.accessToken, {
        workspace_id: user.workspaceId,
        name: 'Entrada Conciliar',
        type: 'INCOME',
        subtype: 'OTHER',
      });

      // Opening balances: R$ 10.000 checking, R$ 100.000 portfolio
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2025-12-20',
        description: 'Saldo inicial',
        entries: [
          { account_id: checking.id, amount_cents: 1_000_000 },
          { account_id: portfolio.id, amount_cents: 10_000_000 },
          { account_id: equity.id, amount_cents: -11_000_000 },
        ],
      });

      // Investment yields over 2026-01..2026-06 (+R$ 6.500,00 = +650 bps nominal)
      for (const date of [
        '2026-01-25',
        '2026-02-25',
        '2026-03-25',
        '2026-04-25',
        '2026-05-25',
        '2026-06-10',
      ]) {
        await h.postTx(user.accessToken, {
          workspace_id: user.workspaceId,
          effective_date: date,
          description: 'Rendimento CDB',
          entries: [
            { account_id: portfolio.id, amount_cents: 108_333 },
            { account_id: yieldIncome.id, amount_cents: -108_333 },
          ],
        });
      }

      // Recurring bill (R$ 1.200,00) & Savings Goal monthly contribution (R$ 500,00)
      await request(h.app)
        .post('/api/v1/forecast/recurring')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          name: 'Internet & Condomínio',
          direction: 'EXPENSE',
          amount_cents: 120_000,
          currency: 'BRL',
          day_of_month: 20,
        })
        .expect(201);

      await request(h.app)
        .post('/api/v1/goals')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          name: 'Reserva Internacional',
          currency: 'BRL',
          target_cents: 2_000_000,
          monthly_contribution_cents: 50_000,
        })
        .expect(201);

      // Credit Card with purchase in 2026-06 statement + Containment Plan exceeded (>100%)
      const cardRes = await request(h.app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          name: 'QG Black',
          credit_limit_cents: 1_000_000,
          closing_day: 10,
          due_day: 20,
          auto_create_account: true,
        })
        .expect(201);
      const cardId = (cardRes.body as { id: string }).id;

      await request(h.app)
        .post(`/api/v1/cards/${cardId}/purchases`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Idempotency-Key', `card-${crypto.randomUUID()}`)
        .send({
          description: 'Notebook Trabalho',
          purchase_date: '2026-06-05',
          total_cents: 220_000,
          installment_count: 1,
          expense_account_id: housingExpense.id,
        })
        .expect(201);

      await request(h.app)
        .put('/api/v1/cards/containment-plan')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          month: '2026-06',
          global_monthly_ceiling_cents: 200_000, // 220k / 200k = 110% -> CREDIT_CONTAINMENT_EXCEEDED
        })
        .expect(200);

      // Open Finance connection with 30-day consent -> EXPIRING_SOON (<= 30 days)
      const ofStart = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          institution_code: 'itau',
          consent_days: 30,
        })
        .expect(201);
      const ofConnId = (ofStart.body as { connection: { id: string } }).connection.id;
      const sandboxItemId = (ofStart.body as { sandbox_item_id: string }).sandbox_item_id;
      await request(h.app)
        .post(`/api/v1/open-finance/connections/${ofConnId}/complete`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({ external_item_id: sandboxItemId })
        .expect(200);

      // Subscription with price hike
      for (const [date, amt] of [
        ['2026-04-08', 3_500],
        ['2026-05-08', 3_500],
        ['2026-06-08', 4_500],
      ] as const) {
        await h.postTx(user.accessToken, {
          workspace_id: user.workspaceId,
          effective_date: date,
          description: 'PAG*SaaS Analytics',
          entries: [
            { account_id: subExpense.id, amount_cents: amt },
            { account_id: checking.id, amount_cents: -amt },
          ],
        });
      }

      // Over-budget Moradia spend + budget
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-03',
        description: 'Aluguel Junho',
        entries: [
          { account_id: housingExpense.id, amount_cents: 320_000 },
          { account_id: checking.id, amount_cents: -320_000 },
        ],
      });
      await request(h.app)
        .put('/api/v1/reconciliation/budgets')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          category: 'Moradia',
          monthly_limit_cents: 300_000,
          rollover_enabled: false,
          effective_from_month: '2026-06',
        })
        .expect(200);

      // Pending unreconciled transfer suggestion (Checking -> Portfolio R$ 500,00)
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-11',
        description: 'PIX Aplicação',
        entries: [
          { account_id: xferExp.id, amount_cents: 50_000 },
          { account_id: checking.id, amount_cents: -50_000 },
        ],
      });
      await h.postTx(user.accessToken, {
        workspace_id: user.workspaceId,
        effective_date: '2026-06-11',
        description: 'PIX Aplicação',
        entries: [
          { account_id: portfolio.id, amount_cents: 50_000 },
          { account_id: xferInc.id, amount_cents: -50_000 },
        ],
      });

      // Active auto-categorization rule
      await request(h.app)
        .post('/api/v1/reconciliation/rules')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          workspace_id: user.workspaceId,
          name: 'SaaS Rule',
          match_field: 'DESCRIPTION',
          match_operator: 'CONTAINS',
          match_pattern: 'SaaS',
          target_category: 'Assinaturas',
        })
        .expect(201);

      // Call unified GET /overview
      const ovRes = await request(h.app)
        .get(`/api/v1/reconciliation/overview?workspace_id=${user.workspaceId}&month=2026-06&months=6`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      expect(ovRes.headers['cache-control']).toBe('no-store');

      const ov = ovRes.body as {
        workspace_id: string;
        month: string;
        safe_to_spend: {
          liquid_cash_cents: number;
          pending_recurring_bills_cents: number;
          pending_subscriptions_cents: number;
          open_card_statements_cents: number;
          planned_bucket_contributions_cents: number;
          safe_to_spend_cents: number;
          status: string;
        };
        profitability: {
          period_months: number;
          nominal_return_bps: number;
          cdi_benchmark_bps: number;
          ipca_benchmark_bps: number;
          pct_of_cdi_bps: number;
          real_return_bps: number;
          monthly_series: unknown[];
        };
        alerts: Array<{ type: string; severity: string }>;
        kpis: {
          deduplicated_transfers_count: number;
          pending_transfer_suggestions_count: number;
          active_rules_count: number;
          active_subscriptions_monthly_cents: number;
          active_subscriptions_annual_cents: number;
          price_hikes_count: number;
          over_budget_categories_count: number;
        };
      };

      expect(ov.workspace_id).toBe(user.workspaceId);
      expect(ov.month).toBe('2026-06');

      // Exact Safe-to-Spend arithmetic invariant
      const s = ov.safe_to_spend;
      expect(s.pending_recurring_bills_cents).toBe(120_000);
      expect(s.pending_subscriptions_cents).toBe(4_500);
      expect(s.open_card_statements_cents).toBe(220_000);
      expect(s.planned_bucket_contributions_cents).toBe(50_000);
      expect(s.safe_to_spend_cents).toBe(
        s.liquid_cash_cents -
          s.pending_recurring_bills_cents -
          s.pending_subscriptions_cents -
          s.open_card_statements_cents -
          s.planned_bucket_contributions_cents,
      );

      // Profitability vs CDI & IPCA populated cleanly
      expect(ov.profitability.period_months).toBe(6);
      expect(ov.profitability.monthly_series).toHaveLength(6);
      expect(ov.profitability.cdi_benchmark_bps).toBeGreaterThan(500);
      expect(ov.profitability.ipca_benchmark_bps).toBeGreaterThan(150);
      expect(ov.profitability.nominal_return_bps).toBeGreaterThan(0);

      // All 5 live proactive alert categories surfaced!
      const alertTypes = new Set(ov.alerts.map((a) => a.type));
      expect(alertTypes.has('CREDIT_CONTAINMENT_EXCEEDED')).toBe(true);
      expect(alertTypes.has('OPEN_FINANCE_CONSENT_EXPIRING')).toBe(true);
      expect(alertTypes.has('SUBSCRIPTION_PRICE_HIKE')).toBe(true);
      expect(alertTypes.has('BUDGET_OVER_LIMIT')).toBe(true);
      expect(alertTypes.has('UNRECONCILED_TRANSFERS')).toBe(true);

      // Exact KPIs
      expect(ov.kpis).toMatchObject({
        deduplicated_transfers_count: 0,
        pending_transfer_suggestions_count: 1,
        active_rules_count: 1,
        active_subscriptions_monthly_cents: 4_500,
        active_subscriptions_annual_cents: 54_000,
        price_hikes_count: 1,
        over_budget_categories_count: 1,
      });
    });
  });

  // =========================================================================
  // 7. RBAC (VIEWER Read-Only + Non-Mutation) & Cross-Workspace BOLA (INV-1111)
  // =========================================================================
  describe('RBAC & Cross-Workspace BOLA Isolation (INV-1111)', () => {
    it('allows VIEWER to read SHARED data without mutating detected_subscriptions, rejects VIEWER mutations with 403 INSUFFICIENT_ROLE, and returns stealth 404 to cross-workspace outsiders', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const owner = await h.registerUser('owner11@qgbank.test', 'Owner');
      const partner = await h.registerUser('partner11@qgbank.test', 'Partner');
      const viewer = await h.registerUser('viewer11@qgbank.test', 'Viewer');
      const outsider = await h.registerUser('outsider11@qgbank.test', 'Outsider');

      // Create shared family workspace & invite PARTNER + VIEWER
      const famRes = await request(h.app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Família Inteligência', default_currency: 'BRL' })
        .expect(201);
      const familyWsId = (famRes.body as { workspace: { id: string } }).workspace.id;

      for (const [member, role] of [
        [partner, 'PARTNER'],
        [viewer, 'VIEWER'],
      ] as const) {
        const invRes = await request(h.app)
          .post(`/api/v1/workspaces/${familyWsId}/invites`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ email: member.email, role, expires_in_hours: 24 })
          .expect(201);
        await request(h.app)
          .post('/api/v1/workspaces/invites/accept')
          .set('Authorization', `Bearer ${member.accessToken}`)
          .send({ token: (invRes.body as { invite_token: string }).invite_token })
          .expect(200);
      }

      // Create SHARED accounts & recurring SHARED subscription transactions
      const sharedChecking = await h.createAccount(owner.accessToken, {
        workspace_id: familyWsId,
        name: 'Conta Família',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const sharedSavings = await h.createAccount(owner.accessToken, {
        workspace_id: familyWsId,
        name: 'Reserva Família',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'SHARED',
      });
      const sharedExpense = await h.createAccount(owner.accessToken, {
        workspace_id: familyWsId,
        name: 'Assinaturas Família',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'SHARED',
      });
      const sharedIncome = await h.createAccount(owner.accessToken, {
        workspace_id: familyWsId,
        name: 'Entradas Família',
        type: 'INCOME',
        subtype: 'OTHER',
        visibility: 'SHARED',
      });

      // Transfer pair
      const xferOut = await h.postTx(owner.accessToken, {
        workspace_id: familyWsId,
        effective_date: '2026-06-10',
        description: 'PIX Reserva Família',
        visibility: 'SHARED',
        entries: [
          { account_id: sharedExpense.id, amount_cents: 100_000 },
          { account_id: sharedChecking.id, amount_cents: -100_000 },
        ],
      });
      const xferIn = await h.postTx(owner.accessToken, {
        workspace_id: familyWsId,
        effective_date: '2026-06-10',
        description: 'PIX Reserva Família',
        visibility: 'SHARED',
        entries: [
          { account_id: sharedSavings.id, amount_cents: 100_000 },
          { account_id: sharedIncome.id, amount_cents: -100_000 },
        ],
      });

      // Recurring SHARED subscription transactions (before OWNER ever calls GET /subscriptions!)
      for (const date of ['2026-04-05', '2026-05-05', '2026-06-05']) {
        await h.postTx(owner.accessToken, {
          workspace_id: familyWsId,
          effective_date: date,
          description: 'MP *Plano Família Streaming',
          visibility: 'SHARED',
          entries: [
            { account_id: sharedExpense.id, amount_cents: 6_990 },
            { account_id: sharedChecking.id, amount_cents: -6_990 },
          ],
        });
      }

      // Owner creates 1 SHARED rule and 1 PRIVATE rule + 1 SHARED budget and 1 PRIVATE budget
      const sharedRuleRes = await request(h.app)
        .post('/api/v1/reconciliation/rules')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          visibility: 'SHARED',
          name: 'Regra Compartilhada',
          match_field: 'DESCRIPTION',
          match_operator: 'CONTAINS',
          match_pattern: 'Streaming',
          target_category: 'Entretenimento',
        })
        .expect(201);
      const sharedRuleId = (sharedRuleRes.body as { rule: { id: string } }).rule.id;

      const privateRuleRes = await request(h.app)
        .post('/api/v1/reconciliation/rules')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          visibility: 'PRIVATE',
          name: 'Regra Privada Owner',
          match_field: 'DESCRIPTION',
          match_operator: 'CONTAINS',
          match_pattern: 'Secreto',
          target_category: 'Pessoal',
        })
        .expect(201);
      const privateRuleId = (privateRuleRes.body as { rule: { id: string } }).rule.id;

      await request(h.app)
        .put('/api/v1/reconciliation/budgets')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          visibility: 'SHARED',
          category: 'Entretenimento',
          monthly_limit_cents: 50_000,
          rollover_enabled: false,
          effective_from_month: '2026-06',
        })
        .expect(200);

      await request(h.app)
        .put('/api/v1/reconciliation/budgets')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          visibility: 'PRIVATE',
          category: 'SegredoOwner',
          monthly_limit_cents: 50_000,
          rollover_enabled: false,
          effective_from_month: '2026-06',
        })
        .expect(200);

      // 1. VIEWER can GET visible SHARED data (and NEVER sees PRIVATE owner rules/budgets)
      const viewerRulesRes = await request(h.app)
        .get(`/api/v1/reconciliation/rules?workspace_id=${familyWsId}`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .expect(200);
      expect((viewerRulesRes.body as { rules: Array<{ id: string }> }).rules.map((r) => r.id)).toEqual([
        sharedRuleId,
      ]);

      const viewerBudgetsRes = await request(h.app)
        .get(`/api/v1/reconciliation/budgets?workspace_id=${familyWsId}&month=2026-06`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .expect(200);
      expect(
        (viewerBudgetsRes.body as { budgets: Array<{ category: string }> }).budgets.map((b) => b.category),
      ).toEqual(['Entretenimento']);

      await request(h.app)
        .get(`/api/v1/reconciliation/transfers?workspace_id=${familyWsId}`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .expect(200);

      await request(h.app)
        .get(`/api/v1/reconciliation/overview?workspace_id=${familyWsId}&month=2026-06`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .expect(200);

      // 2. VIEWER calling GET /subscriptions sees detected subscription ephemerally WITHOUT mutating detected_subscriptions!
      const viewerSubsRes = await request(h.app)
        .get(`/api/v1/reconciliation/subscriptions?workspace_id=${familyWsId}`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .expect(200);
      const viewerSubs = (
        viewerSubsRes.body as { subscriptions: Array<{ id: string; normalized_merchant: string }> }
      ).subscriptions;
      expect(viewerSubs).toHaveLength(1);
      const viewerEphemeralSubId = viewerSubs[0]!.id;

      // Proof of non-mutation: OWNER trying to PATCH viewerEphemeralSubId gets 404 because VIEWER wrote ZERO rows!
      await request(h.app)
        .patch(`/api/v1/reconciliation/subscriptions/${viewerEphemeralSubId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ status: 'CONFIRMED' })
        .expect(404);

      // Now OWNER calls GET /subscriptions -> persists a real subscription row
      const ownerSubsRes = await request(h.app)
        .get(`/api/v1/reconciliation/subscriptions?workspace_id=${familyWsId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const persistedSubId = (
        ownerSubsRes.body as { subscriptions: Array<{ id: string }> }
      ).subscriptions[0]!.id;
      expect(persistedSubId).not.toBe(viewerEphemeralSubId);

      // 3. VIEWER receives 403 INSUFFICIENT_ROLE on ALL 7 mutation endpoints
      const viewerMutations = [
        request(h.app)
          .post('/api/v1/reconciliation/transfers/confirm')
          .set('Authorization', `Bearer ${viewer.accessToken}`)
          .send({
            workspace_id: familyWsId,
            outflow_transaction_id: xferOut.id,
            inflow_transaction_id: xferIn.id,
            action: 'CONFIRM',
          }),
        request(h.app)
          .post('/api/v1/reconciliation/rules')
          .set('Authorization', `Bearer ${viewer.accessToken}`)
          .send({
            workspace_id: familyWsId,
            visibility: 'SHARED',
            name: 'Viewer Blocked',
            match_field: 'DESCRIPTION',
            match_operator: 'CONTAINS',
            match_pattern: 'foo',
            target_category: 'Bar',
          }),
        request(h.app)
          .patch(`/api/v1/reconciliation/rules/${sharedRuleId}`)
          .set('Authorization', `Bearer ${viewer.accessToken}`)
          .send({ name: 'Hijack' }),
        request(h.app)
          .delete(`/api/v1/reconciliation/rules/${sharedRuleId}`)
          .set('Authorization', `Bearer ${viewer.accessToken}`),
        request(h.app)
          .post('/api/v1/reconciliation/rules/apply')
          .set('Authorization', `Bearer ${viewer.accessToken}`)
          .send({ workspace_id: familyWsId, dry_run: true }),
        request(h.app)
          .patch(`/api/v1/reconciliation/subscriptions/${persistedSubId}`)
          .set('Authorization', `Bearer ${viewer.accessToken}`)
          .send({ status: 'CONFIRMED' }),
        request(h.app)
          .put('/api/v1/reconciliation/budgets')
          .set('Authorization', `Bearer ${viewer.accessToken}`)
          .send({
            workspace_id: familyWsId,
            visibility: 'SHARED',
            category: 'Entretenimento',
            monthly_limit_cents: 90_000,
            rollover_enabled: false,
          }),
      ];

      for (const reqPromise of viewerMutations) {
        const res = await reqPromise.expect(403);
        expect((res.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');
      }

      // 4. PARTNER can mutate SHARED resources, but receives stealth 404 on OWNER's PRIVATE rule
      await request(h.app)
        .patch(`/api/v1/reconciliation/subscriptions/${persistedSubId}`)
        .set('Authorization', `Bearer ${partner.accessToken}`)
        .send({ status: 'CONFIRMED' })
        .expect(200);

      await request(h.app)
        .patch(`/api/v1/reconciliation/rules/${privateRuleId}`)
        .set('Authorization', `Bearer ${partner.accessToken}`)
        .send({ name: 'BOLA Private' })
        .expect(404);

      await request(h.app)
        .delete(`/api/v1/reconciliation/rules/${privateRuleId}`)
        .set('Authorization', `Bearer ${partner.accessToken}`)
        .expect(404);

      // 5. Cross-workspace OUTSIDER receives stealth 404 across all endpoints
      const outsiderChecks = [
        request(h.app)
          .get(`/api/v1/reconciliation/overview?workspace_id=${familyWsId}`)
          .set('Authorization', `Bearer ${outsider.accessToken}`),
        request(h.app)
          .get(`/api/v1/reconciliation/transfers?workspace_id=${familyWsId}`)
          .set('Authorization', `Bearer ${outsider.accessToken}`),
        request(h.app)
          .post('/api/v1/reconciliation/transfers/confirm')
          .set('Authorization', `Bearer ${outsider.accessToken}`)
          .send({
            workspace_id: familyWsId,
            outflow_transaction_id: xferOut.id,
            inflow_transaction_id: xferIn.id,
            action: 'CONFIRM',
          }),
        request(h.app)
          .get(`/api/v1/reconciliation/rules?workspace_id=${familyWsId}`)
          .set('Authorization', `Bearer ${outsider.accessToken}`),
        request(h.app)
          .post('/api/v1/reconciliation/rules')
          .set('Authorization', `Bearer ${outsider.accessToken}`)
          .send({
            workspace_id: familyWsId,
            name: 'Outsider',
            match_field: 'DESCRIPTION',
            match_operator: 'CONTAINS',
            match_pattern: 'x',
            target_category: 'Y',
          }),
        request(h.app)
          .patch(`/api/v1/reconciliation/rules/${sharedRuleId}`)
          .set('Authorization', `Bearer ${outsider.accessToken}`)
          .send({ name: 'BOLA' }),
        request(h.app)
          .delete(`/api/v1/reconciliation/rules/${sharedRuleId}`)
          .set('Authorization', `Bearer ${outsider.accessToken}`),
        request(h.app)
          .post('/api/v1/reconciliation/rules/apply')
          .set('Authorization', `Bearer ${outsider.accessToken}`)
          .send({ workspace_id: familyWsId, dry_run: true }),
        request(h.app)
          .get(`/api/v1/reconciliation/subscriptions?workspace_id=${familyWsId}`)
          .set('Authorization', `Bearer ${outsider.accessToken}`),
        request(h.app)
          .patch(`/api/v1/reconciliation/subscriptions/${persistedSubId}`)
          .set('Authorization', `Bearer ${outsider.accessToken}`)
          .send({ status: 'IGNORED' }),
        request(h.app)
          .get(`/api/v1/reconciliation/budgets?workspace_id=${familyWsId}`)
          .set('Authorization', `Bearer ${outsider.accessToken}`),
        request(h.app)
          .put('/api/v1/reconciliation/budgets')
          .set('Authorization', `Bearer ${outsider.accessToken}`)
          .send({
            workspace_id: familyWsId,
            category: 'Alimentação',
            monthly_limit_cents: 100_000,
            rollover_enabled: false,
          }),
      ];

      expect(outsiderChecks).toHaveLength(12);
      for (const reqPromise of outsiderChecks) {
        await reqPromise.expect(404);
      }
    });
  });

  // =========================================================================
  // 8. seedDemoRepositories() Phase 11A Smoke Check
  // =========================================================================
  describe('seedDemoRepositories() — Phase 11A Demo Verification', () => {
    it('seeds Phase 11A demo rules, transfer pair, subscriptions (incl. price hike), rollover budgets, and overview KPIs cleanly', async () => {
      const demoEnv = loadEnv({
        NODE_ENV: 'development',
        OPEN_FINANCE_SANDBOX_ENABLED: 'true',
      });
      const seeded = await seedDemoRepositories(demoEnv);
      const currentMonth = new Date().toISOString().slice(0, 7);

      const rules = await seeded.repositories.reconciliation.listRules({
        workspaceId: seeded.workspaceId,
        userId: seeded.userId,
      });
      expect(rules.length).toBeGreaterThanOrEqual(2);
      expect(rules.map((r) => r.name)).toEqual(
        expect.arrayContaining(['Corridas Uber', 'Supermercados & Feira']),
      );

      const transfers = await seeded.repositories.reconciliation.listTransfers({
        workspaceId: seeded.workspaceId,
        userId: seeded.userId,
        includeDismissed: false,
      });
      expect(transfers.suggestedCount).toBeGreaterThanOrEqual(1);
      expect(transfers.transfers.some((t) => t.amountCents === 150_000 && t.status === 'SUGGESTED')).toBe(
        true,
      );

      const subs = await seeded.repositories.reconciliation.listSubscriptions({
        workspaceId: seeded.workspaceId,
        userId: seeded.userId,
        includeIgnored: false,
      });
      expect(subs.priceHikesCount).toBeGreaterThanOrEqual(1);
      expect(
        subs.subscriptions.some(
          (s) => s.normalizedMerchant.includes('cloud storage') && s.priceDeltaCents === 1_500,
        ),
      ).toBe(true);
      expect(
        subs.subscriptions.some(
          (s) => s.normalizedMerchant.includes('streaming cinema') && s.status === 'CONFIRMED',
        ),
      ).toBe(true);

      const budgets = await seeded.repositories.reconciliation.listBudgets({
        workspaceId: seeded.workspaceId,
        userId: seeded.userId,
        month: currentMonth,
      });
      const foodBudget = budgets.budgets.find((b) => b.category === 'Alimentação');
      const housingBudget = budgets.budgets.find((b) => b.category === 'Moradia');
      expect(foodBudget).toBeDefined();
      expect(foodBudget?.rollover_enabled).toBe(true);
      expect(foodBudget?.rollover_carryover_cents).toBe(35_000);
      expect(housingBudget).toBeDefined();
      expect(housingBudget?.is_over_budget).toBe(true);

      const overview = await seeded.repositories.reconciliation.getOverview({
        workspaceId: seeded.workspaceId,
        userId: seeded.userId,
        month: currentMonth,
        months: 6,
      });
      expect(overview.kpis.activeRulesCount).toBeGreaterThanOrEqual(2);
      expect(overview.kpis.pendingTransferSuggestionsCount).toBeGreaterThanOrEqual(1);
      expect(overview.kpis.priceHikesCount).toBeGreaterThanOrEqual(1);
      expect(overview.kpis.overBudgetCategoriesCount).toBeGreaterThanOrEqual(1);
      expect(overview.profitability.cdi_benchmark_bps).toBeGreaterThan(0);
      expect(overview.profitability.ipca_benchmark_bps).toBeGreaterThan(0);
      expect(overview.alerts.length).toBeGreaterThanOrEqual(3);
    });
  });
});
