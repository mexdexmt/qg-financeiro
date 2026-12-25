import crypto from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv, type Env } from '../../src/config/env';
import {
  DEMO_USER_EMAIL,
  DEMO_USER_PASSWORD,
  seedDemoRepositories,
} from '../../src/demo-server';
import { DEFAULT_MONTHLY_REVOLVING_RATE_BPS } from '../../src/domain/credit-payoff';
import { BASIS_POINTS_TOTAL } from '../../src/domain/money';
import { PAYDAY_SORTER_ERROR_CODES } from '../../src/domain/payday-sorter';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';
import { createSandboxOpenFinanceAdapter } from '../../src/security/open-finance-provider';

const STRONG_PASSWORD = 'Phase11BStrongPass#2026';
const TEST_JWT_SECRET = 'M12Phase6BSalarySankeyWheelSecret!0123456789abcdef';
const TEST_IAM_ENCRYPTION_KEY =
  '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d';
const TEST_SANDBOX_WEBHOOK_SECRET = 'm12-phase6b-sandbox-webhook-secret-2026';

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
  ) => Promise<{
    id: string;
    description: string;
    entries: Array<{ id: string; account_id: string; amount_cents: number }>;
  }>;
}

function buildTestHarness(initialNowIso = '2026-06-15T12:00:00.000Z'): TestHarness {
  const fixedNowMs = Date.parse(initialNowIso);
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
    nowProvider: () => new Date(fixedNowMs),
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
      .set('Idempotency-Key', `m12-tx-${crypto.randomUUID()}`)
      .send(payload)
      .expect(201);
    return res.body as {
      id: string;
      description: string;
      entries: Array<{ id: string; account_id: string; amount_cents: number }>;
    };
  }

  return { app, env, repositories, registerUser, createAccount, postTx };
}

interface AllocationLineJson {
  readonly bucket_id: string;
  readonly bucket_name: string;
  readonly category: string;
  readonly target_bps: number;
  readonly effective_bps: number;
  readonly allocated_cents: number;
  readonly linked_account_id: string | null;
  readonly drift_bps: number;
}

interface PaydaySuggestionJson {
  readonly id: string;
  readonly workspace_id: string;
  readonly transaction_id: string;
  readonly source_account_id: string;
  readonly source_account_name: string;
  readonly amount_cents: number;
  readonly currency: string;
  readonly payday_date: string;
  readonly description: string;
  readonly status: 'PENDING' | 'APPLIED' | 'DISMISSED';
  readonly applied_execution_id: string | null;
  readonly applied_at: string | null;
  readonly standard_allocations: AllocationLineJson[];
  readonly drift_allocations: AllocationLineJson[];
}

describe('Stage M12 / Phase 6B API — Salary Sorter, Interactive Cash-Flow Sankey & Card Payment Wheel (INV-1151..INV-1160)', () => {
  // =========================================================================
  // 1. Auth (401), Cache-Control: no-store, and Zod .strict() across ALL 6 endpoints
  // =========================================================================
  describe('Security Headers, Auth (401) & Zod .strict() Validation across all 6 Phase 11B endpoints', () => {
    it('rejects unauthenticated requests with 401 + Cache-Control: no-store and enforces Zod .strict() on every endpoint', async () => {
      const h = buildTestHarness();
      const fakeWs = crypto.randomUUID();
      const fakeTx = crypto.randomUUID();
      const fakeCard = crypto.randomUUID();
      const fakeStmt = crypto.randomUUID();

      const unauthCalls = [
        request(h.app).get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${fakeWs}`),
        request(h.app).put('/api/v1/reconciliation/payday-rules').send({
          workspace_id: fakeWs,
          name: 'Salário',
          min_amount_cents: 100_000,
          prioritize_drift: false,
        }),
        request(h.app)
          .post(`/api/v1/reconciliation/payday-suggestions/${fakeTx}/apply`)
          .send({ workspace_id: fakeWs }),
        request(h.app)
          .post(`/api/v1/reconciliation/payday-suggestions/${fakeTx}/dismiss`)
          .send({ workspace_id: fakeWs }),
        request(h.app).get(`/api/v1/reconciliation/sankey?workspace_id=${fakeWs}`),
        request(h.app)
          .post(`/api/v1/cards/${fakeCard}/statements/${fakeStmt}/simulate-payment`)
          .send({ proposed_payment_cents: 10_000 }),
      ];

      expect(unauthCalls).toHaveLength(6);
      for (const call of unauthCalls) {
        const res = await call.expect(401);
        expect(res.headers['cache-control']).toBe('no-store');
      }

      // Authenticated Zod .strict() rejections on all 6 endpoints
      const user = await h.registerUser('strict12@qgbank.test');
      const strictRejections = [
        request(h.app)
          .get(
            `/api/v1/reconciliation/payday-suggestions?workspace_id=${user.workspaceId}&unknown_q=1`,
          )
          .set('Authorization', `Bearer ${user.accessToken}`),
        request(h.app)
          .put('/api/v1/reconciliation/payday-rules')
          .set('Authorization', `Bearer ${user.accessToken}`)
          .send({
            workspace_id: user.workspaceId,
            name: 'Salário',
            min_amount_cents: 100_000,
            prioritize_drift: false,
            rogue_prop: true,
          }),
        request(h.app)
          .post(`/api/v1/reconciliation/payday-suggestions/${fakeTx}/apply`)
          .set('Authorization', `Bearer ${user.accessToken}`)
          .send({ workspace_id: user.workspaceId, extra: 'nope' }),
        request(h.app)
          .post(`/api/v1/reconciliation/payday-suggestions/${fakeTx}/dismiss`)
          .set('Authorization', `Bearer ${user.accessToken}`)
          .send({ workspace_id: user.workspaceId, extra: 'nope' }),
        request(h.app)
          .get(`/api/v1/reconciliation/sankey?workspace_id=${user.workspaceId}&extra=1`)
          .set('Authorization', `Bearer ${user.accessToken}`),
        request(h.app)
          .post(`/api/v1/cards/${fakeCard}/statements/${fakeStmt}/simulate-payment`)
          .set('Authorization', `Bearer ${user.accessToken}`)
          .send({ proposed_payment_cents: 10_000, unexpected_field: 123 }),
      ];

      expect(strictRejections).toHaveLength(6);
      for (const call of strictRejections) {
        const res = await call.expect(400);
        expect(res.headers['cache-control']).toBe('no-store');
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }

      // Additional query/header validation checks
      await request(h.app)
        .get(
          `/api/v1/reconciliation/sankey?workspace_id=${user.workspaceId}&from=2026-07-01&to=2026-06-01`,
        )
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      await request(h.app)
        .get(`/api/v1/reconciliation/sankey?workspace_id=${user.workspaceId}&months=13`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(400);

      await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${fakeTx}/apply`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Idempotency-Key', 'has spaces invalid')
        .send({ workspace_id: user.workspaceId })
        .expect(400);
    });
  });

  // =========================================================================
  // 2. GET /payday-suggestions & PUT /payday-rules (CWE-1236, Filters, RBAC, BOLA)
  // =========================================================================
  describe('GET /payday-suggestions & PUT /payday-rules (INV-1151, INV-1160)', () => {
    it('configures payday rules with CWE-1236 sanitization, filters candidates cleanly, and enforces RBAC & cross-workspace stealth 404', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const owner = await h.registerUser('payday-owner@qgbank.test', 'Owner');
      const viewer = await h.registerUser('payday-viewer@qgbank.test', 'Viewer');
      const outsider = await h.registerUser('payday-outsider@qgbank.test', 'Outsider');

      // Shared family workspace + invite VIEWER
      const famRes = await request(h.app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Família Payday', default_currency: 'BRL' })
        .expect(201);
      const wsId = (famRes.body as { workspace: { id: string } }).workspace.id;

      const invRes = await request(h.app)
        .post(`/api/v1/workspaces/${wsId}/invites`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: viewer.email, role: 'VIEWER', expires_in_hours: 24 })
        .expect(201);
      await request(h.app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ token: (invRes.body as { invite_token: string }).invite_token })
        .expect(200);

      const checking = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Conta Principal',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const savings = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Reserva CDB',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'SHARED',
      });
      const salaryInc = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Salário',
        type: 'INCOME',
        subtype: 'SALARY',
        visibility: 'SHARED',
      });
      const expenseAcct = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Despesas',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'SHARED',
      });

      // Configure SHARED buckets (70% Checking, 30% Savings)
      await request(h.app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          visibility: 'SHARED',
          currency: 'BRL',
          buckets: [
            {
              name: 'Essenciais',
              category: 'ESSENTIALS',
              target_bps: 7_000,
              linked_account_id: checking.id,
            },
            {
              name: 'Reserva',
              category: 'EMERGENCY_RESERVE',
              target_bps: 3_000,
              linked_account_id: savings.id,
            },
          ],
        })
        .expect(200);

      // Post 2 salary inflows: one matching ACME on checking (R$ 8.500), one on savings (R$ 2.500)
      const acmeSalary = await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-06-05',
        description: 'Crédito Salário ACME Corp',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 850_000 },
          { account_id: salaryInc.id, amount_cents: -850_000 },
        ],
      });
      await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-06-06',
        description: 'Crédito Salário Secundário',
        visibility: 'SHARED',
        entries: [
          { account_id: savings.id, amount_cents: 250_000 },
          { account_id: salaryInc.id, amount_cents: -250_000 },
        ],
      });

      // CWE-1236 sanitization: formula prefixes stripped from rule name & match_pattern
      const rulePutRes = await request(h.app)
        .put('/api/v1/reconciliation/payday-rules')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          visibility: 'SHARED',
          name: '=HYPERLINK("evil") Salário ACME',
          match_pattern: '+ACME',
          min_amount_cents: 500_000,
          source_account_id: checking.id,
          prioritize_drift: true,
        })
        .expect(200);
      expect(rulePutRes.headers['cache-control']).toBe('no-store');
      const savedRule = (
        rulePutRes.body as {
          rule: { name: string; match_pattern: string | null; min_amount_cents: number; prioritize_drift: boolean };
        }
      ).rule;
      expect(savedRule.name.startsWith('=')).toBe(false);
      expect(savedRule.match_pattern).toBe('ACME');
      expect(savedRule.min_amount_cents).toBe(500_000);
      expect(savedRule.prioritize_drift).toBe(true);

      // Pure formula string rejected with 400
      await request(h.app)
        .put('/api/v1/reconciliation/payday-rules')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          visibility: 'SHARED',
          name: '====',
          min_amount_cents: 100_000,
          prioritize_drift: false,
        })
        .expect(400);

      // Non-ASSET source_account_id rejected with 422
      await request(h.app)
        .put('/api/v1/reconciliation/payday-rules')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          visibility: 'SHARED',
          name: 'Regra Inválida',
          min_amount_cents: 100_000,
          source_account_id: expenseAcct.id,
          prioritize_drift: false,
        })
        .expect(422);

      // GET /payday-suggestions applies rule (only ACME on checking >= R$ 5.000 matches)
      const listRes = await request(h.app)
        .get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(listRes.headers['cache-control']).toBe('no-store');
      const listBody = listRes.body as {
        workspace_id: string;
        rule: { match_pattern: string };
        suggestions: PaydaySuggestionJson[];
      };
      expect(listBody.rule.match_pattern).toBe('ACME');
      expect(listBody.suggestions).toHaveLength(1);
      expect(listBody.suggestions[0]?.transaction_id).toBe(acmeSalary.id);
      expect(listBody.suggestions[0]?.status).toBe('PENDING');
      expect(
        listBody.suggestions[0]!.standard_allocations.reduce((s, a) => s + a.allocated_cents, 0),
      ).toBe(850_000);
      expect(
        listBody.suggestions[0]!.drift_allocations.reduce((s, a) => s + a.allocated_cents, 0),
      ).toBe(850_000);

      // VIEWER can GET /payday-suggestions (200), but receives 403 INSUFFICIENT_ROLE on PUT /payday-rules
      await request(h.app)
        .get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .expect(200);

      const viewerPut = await request(h.app)
        .put('/api/v1/reconciliation/payday-rules')
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({
          workspace_id: wsId,
          visibility: 'SHARED',
          name: 'Viewer Hack',
          min_amount_cents: 100_000,
          prioritize_drift: false,
        })
        .expect(403);
      expect((viewerPut.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');

      // Cross-workspace outsider receives stealth 404 on both GET & PUT
      await request(h.app)
        .get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .expect(404);
      await request(h.app)
        .put('/api/v1/reconciliation/payday-rules')
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({
          workspace_id: wsId,
          name: 'Outsider',
          min_amount_cents: 100_000,
          prioritize_drift: false,
        })
        .expect(404);
    });
  });

  // =========================================================================
  // 3. POST /payday-suggestions/:txId/apply & /dismiss (Standard, Drift, Custom, Idempotency)
  // =========================================================================
  describe('POST /payday-suggestions/:txId/apply & /dismiss (INV-1152, INV-1156, INV-1157, INV-1160)', () => {
    it('applies standard, drift-priority + save_as_default_rule, custom_allocations, idempotent replay, dismiss lifecycle, and leaves historical salary tx immutable', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const owner = await h.registerUser('apply-owner@qgbank.test', 'Owner');
      const viewer = await h.registerUser('apply-viewer@qgbank.test', 'Viewer');
      const outsider = await h.registerUser('apply-outsider@qgbank.test', 'Outsider');

      const famRes = await request(h.app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Família Sorter', default_currency: 'BRL' })
        .expect(201);
      const wsId = (famRes.body as { workspace: { id: string } }).workspace.id;

      const invRes = await request(h.app)
        .post(`/api/v1/workspaces/${wsId}/invites`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: viewer.email, role: 'VIEWER', expires_in_hours: 24 })
        .expect(201);
      await request(h.app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ token: (invRes.body as { invite_token: string }).invite_token })
        .expect(200);

      const checking = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Conta Corrente',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const emergency = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Reserva CDB',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'SHARED',
      });
      const investments = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Tesouro IPCA+',
        type: 'ASSET',
        subtype: 'INVESTMENT',
        visibility: 'SHARED',
      });
      const equity = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Saldo Inicial',
        type: 'EQUITY',
        subtype: 'OPENING_BALANCE',
        visibility: 'SHARED',
      });
      const salaryInc = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Salário',
        type: 'INCOME',
        subtype: 'SALARY',
        visibility: 'SHARED',
      });

      // Configure 3 buckets (50% Checking, 30% Emergency, 20% Investments)
      const bucketsPut = await request(h.app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          visibility: 'SHARED',
          currency: 'BRL',
          buckets: [
            {
              name: 'Essenciais',
              category: 'ESSENTIALS',
              target_bps: 5_000,
              linked_account_id: checking.id,
            },
            {
              name: 'Reserva',
              category: 'EMERGENCY_RESERVE',
              target_bps: 3_000,
              linked_account_id: emergency.id,
            },
            {
              name: 'Investimentos',
              category: 'FIXED_INCOME',
              target_bps: 2_000,
              linked_account_id: investments.id,
            },
          ],
        })
        .expect(200);

      const bucketList = (bucketsPut.body as { buckets: Array<{ id: string; name: string }> })
        .buckets;
      const essentialsBucketId = bucketList[0]!.id;
      const emergencyBucketId = bucketList[1]!.id;
      const investBucketId = bucketList[2]!.id;

      // Seed strong initial drift: Checking R$ 9.000 (90%), Emergency R$ 500 (5%), Investments R$ 500 (5%)
      await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-04-01',
        description: 'Abertura Patrimônio',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 900_000 },
          { account_id: emergency.id, amount_cents: 50_000 },
          { account_id: investments.id, amount_cents: 50_000 },
          { account_id: equity.id, amount_cents: -1_000_000 },
        ],
      });

      // Post 4 salary deposits (prime odd amounts to test Hamilton cent conservation!)
      const salStandard = await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-04-05',
        description: 'Crédito Salário Abril',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 1_000_003 },
          { account_id: salaryInc.id, amount_cents: -1_000_003 },
        ],
      });
      const salDrift = await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-05-05',
        description: 'Crédito Salário Maio',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 1_000_007 },
          { account_id: salaryInc.id, amount_cents: -1_000_007 },
        ],
      });
      const salCustom = await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-06-05',
        description: 'Crédito Salário Junho',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 750_001 },
          { account_id: salaryInc.id, amount_cents: -750_001 },
        ],
      });
      const salDismiss = await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-06-10',
        description: 'Crédito Salário Bônus Extra',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 300_000 },
          { account_id: salaryInc.id, amount_cents: -300_000 },
        ],
      });

      // Helper to count workspace ledger transactions
      const countWorkspaceTxs = async (): Promise<number> => {
        const res = await request(h.app)
          .get(`/api/v1/transactions?workspace_id=${wsId}&limit=100`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .expect(200);
        return (res.body as { transactions: unknown[] }).transactions.length;
      };

      const txCountBeforeApply = await countWorkspaceTxs();

      // (A) Standard mode apply on salStandard
      const stdApplyRes = await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salStandard.id}/apply`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Idempotency-Key', 'payday-std-01')
        .send({ workspace_id: wsId, prioritize_drift: false })
        .expect(200);
      expect(stdApplyRes.headers['cache-control']).toBe('no-store');

      const stdBody = stdApplyRes.body as {
        suggestion: PaydaySuggestionJson;
        applied_allocations: AllocationLineJson[];
        execution_id: string;
        replayed: boolean;
      };
      expect(stdBody.replayed).toBe(false);
      expect(stdBody.suggestion.status).toBe('APPLIED');
      expect(stdBody.suggestion.applied_execution_id).toBe(stdBody.execution_id);
      expect(stdBody.applied_allocations.reduce((s, a) => s + a.allocated_cents, 0)).toBe(1_000_003);
      expect(stdBody.applied_allocations.reduce((s, a) => s + a.effective_bps, 0)).toBe(
        BASIS_POINTS_TOTAL,
      );
      expect(stdBody.applied_allocations.every((a) => a.effective_bps === a.target_bps)).toBe(true);

      const txCountAfterStdApply = await countWorkspaceTxs();
      expect(txCountAfterStdApply).toBe(txCountBeforeApply + 1);

      // Verify historical salary transaction is 100% untouched!
      const txListRes = await request(h.app)
        .get(`/api/v1/transactions?workspace_id=${wsId}&limit=100`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const originalSalaryInLedger = (
        txListRes.body as {
          transactions: Array<{
            id: string;
            description: string;
            entries: Array<{ account_id: string; amount_cents: number }>;
          }>;
        }
      ).transactions.find((t) => t.id === salStandard.id);
      expect(originalSalaryInLedger?.description).toBe('Crédito Salário Abril');
      expect(originalSalaryInLedger?.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ account_id: checking.id, amount_cents: 1_000_003 }),
          expect.objectContaining({ account_id: salaryInc.id, amount_cents: -1_000_003 }),
        ]),
      );

      // (B) Idempotent replay returns replayed: true, same execution_id, ZERO duplicate ledger entries
      const replayRes = await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salStandard.id}/apply`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Idempotency-Key', 'payday-std-01')
        .send({ workspace_id: wsId, prioritize_drift: false })
        .expect(200);
      expect(replayRes.headers['idempotency-replayed']).toBe('true');
      expect((replayRes.body as { replayed: boolean; execution_id: string }).replayed).toBe(true);
      expect((replayRes.body as { execution_id: string }).execution_id).toBe(stdBody.execution_id);
      expect(await countWorkspaceTxs()).toBe(txCountAfterStdApply);

      // Dismissing an already APPLIED suggestion returns 409
      const dismissAppliedRes = await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salStandard.id}/dismiss`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ workspace_id: wsId })
        .expect(409);
      expect((dismissAppliedRes.body as { error: string }).error).toBe(
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_ALREADY_PROCESSED,
      );

      // (C) Drift-priority mode + save_as_default_rule: true on salDrift
      const driftApplyRes = await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salDrift.id}/apply`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Idempotency-Key', 'payday-drift-02')
        .send({
          workspace_id: wsId,
          prioritize_drift: true,
          save_as_default_rule: true,
        })
        .expect(200);
      const driftBody = driftApplyRes.body as {
        suggestion: PaydaySuggestionJson;
        applied_allocations: AllocationLineJson[];
        replayed: boolean;
      };
      expect(driftBody.replayed).toBe(false);
      expect(driftBody.applied_allocations.reduce((s, a) => s + a.allocated_cents, 0)).toBe(
        1_000_007,
      );
      expect(driftBody.applied_allocations.reduce((s, a) => s + a.effective_bps, 0)).toBe(
        BASIS_POINTS_TOTAL,
      );
      // Emergency & Investments were under-allocated -> boosted above target_bps!
      const emergencyDriftLine = driftBody.applied_allocations.find(
        (a) => a.bucket_id === emergencyBucketId,
      )!;
      const essentialsDriftLine = driftBody.applied_allocations.find(
        (a) => a.bucket_id === essentialsBucketId,
      )!;
      expect(emergencyDriftLine.effective_bps).toBeGreaterThan(emergencyDriftLine.target_bps);
      expect(essentialsDriftLine.effective_bps).toBeLessThan(essentialsDriftLine.target_bps);

      // Default rule was persisted with prioritize_drift: true
      const afterSaveRuleRes = await request(h.app)
        .get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(
        (afterSaveRuleRes.body as { rule: { prioritize_drift: boolean; source_account_id: string } })
          .rule,
      ).toMatchObject({
        prioritize_drift: true,
        source_account_id: checking.id,
      });

      // (D) custom_allocations validation (bad sum -> 422) & valid apply on salCustom
      await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salCustom.id}/apply`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          custom_allocations: [
            { bucket_id: essentialsBucketId, target_bps: 5_000 },
            { bucket_id: emergencyBucketId, target_bps: 4_000 },
          ],
        })
        .expect(422);

      const customApplyRes = await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salCustom.id}/apply`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Idempotency-Key', 'payday-custom-03')
        .send({
          workspace_id: wsId,
          custom_allocations: [
            { bucket_id: essentialsBucketId, target_bps: 2_000 },
            { bucket_id: emergencyBucketId, target_bps: 5_000 },
            { bucket_id: investBucketId, target_bps: 3_000 },
          ],
        })
        .expect(200);
      const customBody = customApplyRes.body as {
        applied_allocations: AllocationLineJson[];
      };
      expect(customBody.applied_allocations.reduce((s, a) => s + a.allocated_cents, 0)).toBe(
        750_001,
      );
      expect(
        customBody.applied_allocations.find((a) => a.bucket_id === emergencyBucketId)?.effective_bps,
      ).toBe(5_000);

      // (E) RBAC check BEFORE dismissing salDismiss: VIEWER gets 403 on apply & dismiss, outsider gets stealth 404
      for (const reqPromise of [
        request(h.app)
          .post(`/api/v1/reconciliation/payday-suggestions/${salDismiss.id}/apply`)
          .set('Authorization', `Bearer ${viewer.accessToken}`)
          .send({ workspace_id: wsId }),
        request(h.app)
          .post(`/api/v1/reconciliation/payday-suggestions/${salDismiss.id}/dismiss`)
          .set('Authorization', `Bearer ${viewer.accessToken}`)
          .send({ workspace_id: wsId }),
      ]) {
        const res = await reqPromise.expect(403);
        expect((res.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');
      }

      await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salDismiss.id}/apply`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({ workspace_id: wsId })
        .expect(404);
      await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salDismiss.id}/dismiss`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({ workspace_id: wsId })
        .expect(404);

      // (F) Dismiss salDismiss -> hidden from default list, visible with include_history=true
      const dismissRes = await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salDismiss.id}/dismiss`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ workspace_id: wsId })
        .expect(200);
      expect(dismissRes.headers['cache-control']).toBe('no-store');
      expect((dismissRes.body as { suggestion: PaydaySuggestionJson }).suggestion.status).toBe(
        'DISMISSED',
      );

      // Applying an already DISMISSED suggestion returns 409
      const applyDismissed = await request(h.app)
        .post(`/api/v1/reconciliation/payday-suggestions/${salDismiss.id}/apply`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ workspace_id: wsId })
        .expect(409);
      expect((applyDismissed.body as { error: string }).error).toBe(
        PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_ALREADY_PROCESSED,
      );

      // Default GET /payday-suggestions returns 0 PENDING items
      const pendingOnlyRes = await request(h.app)
        .get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(
        (pendingOnlyRes.body as { suggestions: PaydaySuggestionJson[] }).suggestions,
      ).toHaveLength(0);

      // include_history=true surfaces all 3 APPLIED + 1 DISMISSED
      const historyRes = await request(h.app)
        .get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${wsId}&include_history=true`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const hist = (historyRes.body as { suggestions: PaydaySuggestionJson[] }).suggestions;
      expect(hist).toHaveLength(4);
      expect(hist.filter((s) => s.status === 'APPLIED')).toHaveLength(3);
      expect(hist.filter((s) => s.status === 'DISMISSED')).toHaveLength(1);
    });
  });

  // =========================================================================
  // 4. GET /reconciliation/sankey (Transfer Exclusion, Date/Months, RBAC, BOLA)
  // =========================================================================
  describe('GET /reconciliation/sankey (INV-1153, INV-1158, INV-1160)', () => {
    it('shrinks inflow/outflow and increments excluded_transfers_count after confirming Phase 11A transfer, supports from/to/months, allows VIEWER, and stealth-404s outsiders', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const owner = await h.registerUser('sankey-owner@qgbank.test', 'Owner');
      const viewer = await h.registerUser('sankey-viewer@qgbank.test', 'Viewer');
      const outsider = await h.registerUser('sankey-outsider@qgbank.test', 'Outsider');

      const famRes = await request(h.app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Família Sankey', default_currency: 'BRL' })
        .expect(201);
      const wsId = (famRes.body as { workspace: { id: string } }).workspace.id;

      const invRes = await request(h.app)
        .post(`/api/v1/workspaces/${wsId}/invites`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: viewer.email, role: 'VIEWER', expires_in_hours: 24 })
        .expect(201);
      await request(h.app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ token: (invRes.body as { invite_token: string }).invite_token })
        .expect(200);

      const checking = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Conta Corrente',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const cdb = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'CDB Liquidez',
        type: 'ASSET',
        subtype: 'INVESTMENT',
        visibility: 'SHARED',
      });
      const salaryInc = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Salário',
        type: 'INCOME',
        subtype: 'SALARY',
        visibility: 'SHARED',
      });
      const rentExp = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Moradia',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'SHARED',
      });
      const xferOutExp = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Saída Pix',
        type: 'EXPENSE',
        subtype: 'OTHER',
        visibility: 'SHARED',
      });
      const xferInInc = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Entrada Pix',
        type: 'INCOME',
        subtype: 'OTHER',
        visibility: 'SHARED',
      });

      // April income (outside 1-month June window, inside 3-month window)
      await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-04-05',
        description: 'Salário Abril',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 500_000 },
          { account_id: salaryInc.id, amount_cents: -500_000 },
        ],
      });

      // June real salary (R$ 10.000) & rent expense (R$ 3.000)
      await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-06-05',
        description: 'Salário Junho',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 1_000_000 },
          { account_id: salaryInc.id, amount_cents: -1_000_000 },
        ],
      });
      await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-06-08',
        description: 'Aluguel Junho',
        visibility: 'SHARED',
        entries: [
          { account_id: rentExp.id, amount_cents: 300_000 },
          { account_id: checking.id, amount_cents: -300_000 },
        ],
      });

      // Internal transfer pair (R$ 2.000 Checking -> CDB) in June
      const xferOut = await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-06-10',
        description: 'PIX Aplicação CDB',
        visibility: 'SHARED',
        entries: [
          { account_id: xferOutExp.id, amount_cents: 200_000 },
          { account_id: checking.id, amount_cents: -200_000 },
        ],
      });
      const xferIn = await h.postTx(owner.accessToken, {
        workspace_id: wsId,
        effective_date: '2026-06-10',
        description: 'PIX Recebido CDB',
        visibility: 'SHARED',
        entries: [
          { account_id: cdb.id, amount_cents: 200_000 },
          { account_id: xferInInc.id, amount_cents: -200_000 },
        ],
      });

      // Before confirmation: transfer inflates both inflow (+200k) and outflow (+200k)
      const beforeRes = await request(h.app)
        .get(`/api/v1/reconciliation/sankey?workspace_id=${wsId}&from=2026-06-01&to=2026-06-30`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(beforeRes.headers['cache-control']).toBe('no-store');
      expect(beforeRes.body).toMatchObject({
        workspace_id: wsId,
        currency: 'BRL',
        from_date: '2026-06-01',
        to_date: '2026-06-30',
        total_inflow_cents: 1_200_000,
        total_outflow_cents: 500_000,
        net_savings_cents: 700_000,
        excluded_transfers_count: 0,
      });

      // Confirm transfer via Phase 11A endpoint
      await request(h.app)
        .post('/api/v1/reconciliation/transfers/confirm')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          outflow_transaction_id: xferOut.id,
          inflow_transaction_id: xferIn.id,
          action: 'CONFIRM',
        })
        .expect(200);

      // After confirmation: both inflow & outflow shrink by R$ 2.000 and excluded_transfers_count increments!
      const afterRes = await request(h.app)
        .get(`/api/v1/reconciliation/sankey?workspace_id=${wsId}&from=2026-06-01&to=2026-06-30`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const afterBody = afterRes.body as {
        total_inflow_cents: number;
        total_outflow_cents: number;
        net_savings_cents: number;
        savings_rate_bps: number;
        excluded_transfers_count: number;
        nodes: Array<{ column: number; amount_cents: number; share_bps: number }>;
      };
      expect(afterBody).toMatchObject({
        total_inflow_cents: 1_000_000,
        total_outflow_cents: 300_000,
        net_savings_cents: 700_000,
        savings_rate_bps: 7_000,
        excluded_transfers_count: 2,
      });
      expect(
        afterBody.nodes.filter((n) => n.column === 0).reduce((s, n) => s + n.share_bps, 0),
      ).toBe(BASIS_POINTS_TOTAL);
      expect(
        afterBody.nodes.filter((n) => n.column === 2).reduce((s, n) => s + n.share_bps, 0),
      ).toBe(BASIS_POINTS_TOTAL);

      // months=1 vs months=3 windowing (fixed now = 2026-06-15)
      const oneMonthRes = await request(h.app)
        .get(`/api/v1/reconciliation/sankey?workspace_id=${wsId}&months=1`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(oneMonthRes.body).toMatchObject({
        from_date: '2026-06-01',
        to_date: '2026-06-30',
        total_inflow_cents: 1_000_000,
      });

      const threeMonthsRes = await request(h.app)
        .get(`/api/v1/reconciliation/sankey?workspace_id=${wsId}&months=3`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(threeMonthsRes.body).toMatchObject({
        from_date: '2026-04-01',
        to_date: '2026-06-30',
        total_inflow_cents: 1_500_000,
      });

      // VIEWER can read Sankey (200); cross-workspace outsider receives stealth 404
      await request(h.app)
        .get(`/api/v1/reconciliation/sankey?workspace_id=${wsId}&months=3`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .expect(200);

      await request(h.app)
        .get(`/api/v1/reconciliation/sankey?workspace_id=${wsId}&months=3`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .expect(404);
    });
  });

  // =========================================================================
  // 5. POST /cards/:cardId/statements/:statementId/simulate-payment
  // =========================================================================
  describe('POST /cards/:cardId/statements/:statementId/simulate-payment (INV-1154, INV-1159, INV-1160)', () => {
    it('simulates full, partial, and minimum payoffs with exact CET math, containment/exit plans, zero DB mutation, VIEWER read access on SHARED cards, and stealth 404 on PRIVATE/foreign cards', async () => {
      const h = buildTestHarness('2026-06-15T12:00:00.000Z');
      const owner = await h.registerUser('wheel-owner@qgbank.test', 'Owner');
      const viewer = await h.registerUser('wheel-viewer@qgbank.test', 'Viewer');
      const outsider = await h.registerUser('wheel-outsider@qgbank.test', 'Outsider');

      const famRes = await request(h.app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Família Wheel', default_currency: 'BRL' })
        .expect(201);
      const wsId = (famRes.body as { workspace: { id: string } }).workspace.id;

      const invRes = await request(h.app)
        .post(`/api/v1/workspaces/${wsId}/invites`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: viewer.email, role: 'VIEWER', expires_in_hours: 24 })
        .expect(201);
      await request(h.app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ token: (invRes.body as { invite_token: string }).invite_token })
        .expect(200);

      const sharedExpense = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Compras Família',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'SHARED',
      });
      const privateExpense = await h.createAccount(owner.accessToken, {
        workspace_id: wsId,
        name: 'Compras Privadas',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'PRIVATE',
      });

      // Create SHARED card + PRIVATE card
      const sharedCardRes = await request(h.app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          name: 'Nubank Família',
          last_four: '4829',
          credit_limit_cents: 1_000_000,
          closing_day: 25,
          due_day: 5,
          visibility: 'SHARED',
          auto_create_account: true,
        })
        .expect(201);
      const sharedCardId = (sharedCardRes.body as { id: string }).id;

      const privateCardRes = await request(h.app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          name: 'Cartão Secreto Owner',
          last_four: '9999',
          credit_limit_cents: 500_000,
          closing_day: 25,
          due_day: 5,
          visibility: 'PRIVATE',
          auto_create_account: true,
        })
        .expect(201);
      const privateCardId = (privateCardRes.body as { id: string }).id;

      // Purchase R$ 4.000,00 on SHARED card (1x -> single statement of 400_000 cents)
      await request(h.app)
        .post(`/api/v1/cards/${sharedCardId}/purchases`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Idempotency-Key', 'wheel-shared-purchase-01')
        .send({
          description: 'Notebook Trabalho',
          purchase_date: '2026-06-10',
          total_cents: 400_000,
          installment_count: 1,
          expense_account_id: sharedExpense.id,
        })
        .expect(201);

      // Purchase R$ 1.000,00 on PRIVATE card
      await request(h.app)
        .post(`/api/v1/cards/${privateCardId}/purchases`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Idempotency-Key', 'wheel-private-purchase-01')
        .send({
          description: 'Compra Privada',
          purchase_date: '2026-06-10',
          total_cents: 100_000,
          installment_count: 1,
          expense_account_id: privateExpense.id,
        })
        .expect(201);

      // Fetch statements before simulation
      const sharedStmtsBefore = await request(h.app)
        .get(`/api/v1/cards/${sharedCardId}/statements`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const sharedStmt = (
        sharedStmtsBefore.body as {
          statements: Array<{
            id: string;
            statement_month: string;
            total_cents: number;
            paid_cents: number;
            remaining_cents: number;
            status: string;
          }>;
        }
      ).statements[0]!;
      expect(sharedStmt.remaining_cents).toBe(400_000);

      const privateStmts = await request(h.app)
        .get(`/api/v1/cards/${privateCardId}/statements`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const privateStmtId = (
        privateStmts.body as { statements: Array<{ id: string }> }
      ).statements[0]!.id;

      // Configure SHARED Containment Plan (ceiling R$ 5.000 -> 400k/500k = 80% NEAR_CAP)
      // and Credit Exit Plan (monthly cap R$ 100k)
      await request(h.app)
        .put('/api/v1/cards/containment-plan')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          visibility: 'SHARED',
          currency: 'BRL',
          month: sharedStmt.statement_month,
          global_monthly_ceiling_cents: 500_000,
        })
        .expect(200);

      await request(h.app)
        .put('/api/v1/cards/credit-exit-plan')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: wsId,
          visibility: 'SHARED',
          currency: 'BRL',
          monthly_credit_cap_cents: 100_000,
          target_months: 6,
          start_month: sharedStmt.statement_month,
        })
        .expect(200);

      // (1) Full payoff -> 0 interest, FULL_ZERO_INTEREST, 0 exit delta
      const fullRes = await request(h.app)
        .post(`/api/v1/cards/${sharedCardId}/statements/${sharedStmt.id}/simulate-payment`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ proposed_payment_cents: 400_000 })
        .expect(200);
      expect(fullRes.headers['cache-control']).toBe('no-store');
      expect(fullRes.body).toEqual({
        card_id: sharedCardId,
        statement_id: sharedStmt.id,
        currency: 'BRL',
        statement_total_cents: 400_000,
        already_paid_cents: 0,
        remaining_due_cents: 400_000,
        minimum_payment_cents: 60_000,
        proposed_payment_cents: 400_000,
        unpaid_balance_cents: 0,
        payment_ratio_bps: 10_000,
        monthly_revolving_rate_bps: DEFAULT_MONTHLY_REVOLVING_RATE_BPS,
        next_cycle_revolving_interest_cents: 0,
        interest_avoided_vs_minimum_cents: 49_300,
        full_payoff_additional_savings_cents: 0,
        containment_cap_cents: 500_000,
        containment_status: 'NEAR_CAP',
        estimated_exit_months_delta: 0,
        risk_zone: 'FULL_ZERO_INTEREST',
      });

      // (2) Partial 50% payoff at default 14.50% CET
      const partialRes = await request(h.app)
        .post(`/api/v1/cards/${sharedCardId}/statements/${sharedStmt.id}/simulate-payment`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ proposed_payment_cents: 200_000 })
        .expect(200);
      expect(partialRes.body).toMatchObject({
        unpaid_balance_cents: 200_000,
        payment_ratio_bps: 5_000,
        next_cycle_revolving_interest_cents: 29_000, // 200_000 * 14.5%
        interest_avoided_vs_minimum_cents: 20_300, // 49_300 - 29_000
        full_payoff_additional_savings_cents: 29_000,
        containment_status: 'NEAR_CAP',
        estimated_exit_months_delta: 3, // ceil((200k + 29k) / 100k) = 3
        risk_zone: 'PARTIAL_HIGH_INTEREST',
      });

      // (3) Minimum 15% payoff -> MINIMUM_DANGER
      const minRes = await request(h.app)
        .post(`/api/v1/cards/${sharedCardId}/statements/${sharedStmt.id}/simulate-payment`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ proposed_payment_cents: 60_000 })
        .expect(200);
      expect(minRes.body).toMatchObject({
        unpaid_balance_cents: 340_000,
        next_cycle_revolving_interest_cents: 49_300,
        interest_avoided_vs_minimum_cents: 0,
        full_payoff_additional_savings_cents: 49_300,
        risk_zone: 'MINIMUM_DANGER',
      });

      // (4) Out-of-bounds proposed_payment_cents & monthly_revolving_rate_bps -> 400 VALIDATION_ERROR
      for (const badBody of [
        { proposed_payment_cents: 400_001 },
        { proposed_payment_cents: -1 },
        { proposed_payment_cents: 100_000, monthly_revolving_rate_bps: 99 },
        { proposed_payment_cents: 100_000, monthly_revolving_rate_bps: 3_501 },
      ]) {
        const res = await request(h.app)
          .post(`/api/v1/cards/${sharedCardId}/statements/${sharedStmt.id}/simulate-payment`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send(badBody)
          .expect(400);
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }

      // (5) VIEWER is allowed (200) to simulate SHARED card read-only!
      const viewerSimRes = await request(h.app)
        .post(`/api/v1/cards/${sharedCardId}/statements/${sharedStmt.id}/simulate-payment`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ proposed_payment_cents: 300_000, monthly_revolving_rate_bps: 1_200 })
        .expect(200);
      expect(viewerSimRes.body).toMatchObject({
        proposed_payment_cents: 300_000,
        unpaid_balance_cents: 100_000,
        next_cycle_revolving_interest_cents: 12_000,
        risk_zone: 'PARTIAL_LOW_RISK',
      });

      // (6) Foreign PRIVATE card (same workspace VIEWER) & cross-workspace outsider -> stealth 404
      await request(h.app)
        .post(`/api/v1/cards/${privateCardId}/statements/${privateStmtId}/simulate-payment`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ proposed_payment_cents: 50_000 })
        .expect(404);

      await request(h.app)
        .post(`/api/v1/cards/${sharedCardId}/statements/${sharedStmt.id}/simulate-payment`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({ proposed_payment_cents: 200_000 })
        .expect(404);

      // (7) Zero DB mutation verified via subsequent GET /statements
      const sharedStmtsAfter = await request(h.app)
        .get(`/api/v1/cards/${sharedCardId}/statements`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(sharedStmtsAfter.body).toEqual(sharedStmtsBefore.body);
    });
  });

  // =========================================================================
  // 6. seedDemoRepositories() Phase 11B Smoke Check
  // =========================================================================
  describe('seedDemoRepositories() — Phase 11B Live Demo Verification', () => {
    it('exposes live PENDING R$ 13.500,00 salary suggestion, live Sankey graph, and live card statement payment simulation', async () => {
      const demoEnv = loadEnv({
        NODE_ENV: 'development',
        OPEN_FINANCE_SANDBOX_ENABLED: 'true',
      });
      const seeded = await seedDemoRepositories(demoEnv);

      // 1. Live PENDING R$ 13.500,00 salary suggestion
      const paydayRes = await seeded.repositories.reconciliation.listPaydaySuggestions({
        workspaceId: seeded.workspaceId,
        userId: seeded.userId,
        includeHistory: false,
      });
      expect(paydayRes.rule).not.toBeNull();
      expect(paydayRes.rule?.name).toBe('Salário Mensal');
      const salarySuggestion = paydayRes.suggestions.find(
        (s) => s.status === 'PENDING' && s.amountCents === 1_350_000,
      );
      expect(salarySuggestion).toBeDefined();
      expect(
        salarySuggestion!.standardAllocations.reduce((s, a) => s + a.allocatedCents, 0),
      ).toBe(1_350_000);
      expect(
        salarySuggestion!.driftAllocations.reduce((s, a) => s + a.allocatedCents, 0),
      ).toBe(1_350_000);

      // 2. Live Cash-Flow Sankey over current 3-month window
      const now = new Date();
      const toDate = `${now.toISOString().slice(0, 7)}-28`;
      const fromYear = now.getUTCMonth() >= 2 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
      const fromMonth = ((now.getUTCMonth() - 2 + 12) % 12) + 1;
      const fromDate = `${String(fromYear).padStart(4, '0')}-${String(fromMonth).padStart(2, '0')}-01`;

      const sankey = await seeded.repositories.reconciliation.getCashFlowSankey({
        workspaceId: seeded.workspaceId,
        userId: seeded.userId,
        fromDate,
        toDate,
      });
      expect(sankey.total_inflow_cents).toBeGreaterThanOrEqual(1_350_000);
      expect(sankey.total_outflow_cents).toBeGreaterThan(0);
      expect(sankey.nodes.length).toBeGreaterThanOrEqual(3);
      expect(
        sankey.nodes.filter((n) => n.column === 0).reduce((s, n) => s + n.share_bps, 0),
      ).toBe(BASIS_POINTS_TOTAL);
      expect(
        sankey.nodes.filter((n) => n.column === 2).reduce((s, n) => s + n.share_bps, 0),
      ).toBe(BASIS_POINTS_TOTAL);

      // 3. Live card statement payment simulation via wired Express app
      const demoApp = createApp({
        env: demoEnv,
        repositories: seeded.repositories,
        openFinanceProviders: seeded.openFinanceProviders,
      });
      const loginRes = await request(demoApp)
        .post('/api/v1/auth/login')
        .send({
          email: DEMO_USER_EMAIL,
          password: DEMO_USER_PASSWORD,
        })
        .expect(200);
      const demoToken = (loginRes.body as { access_token: string }).access_token;

      const cardsRes = await request(demoApp)
        .get(`/api/v1/cards?workspace_id=${seeded.workspaceId}`)
        .set('Authorization', `Bearer ${demoToken}`)
        .expect(200);
      const demoCard = (cardsRes.body as { cards: Array<{ id: string; name: string }> }).cards[0]!;
      expect(demoCard).toBeDefined();

      const stmtsRes = await request(demoApp)
        .get(`/api/v1/cards/${demoCard.id}/statements`)
        .set('Authorization', `Bearer ${demoToken}`)
        .expect(200);
      const openStmt = (
        stmtsRes.body as {
          statements: Array<{ id: string; remaining_cents: number }>;
        }
      ).statements.find((s) => s.remaining_cents > 0)!;
      expect(openStmt).toBeDefined();

      const simFullRes = await request(demoApp)
        .post(`/api/v1/cards/${demoCard.id}/statements/${openStmt.id}/simulate-payment`)
        .set('Authorization', `Bearer ${demoToken}`)
        .send({ proposed_payment_cents: openStmt.remaining_cents })
        .expect(200);
      expect(simFullRes.body).toMatchObject({
        card_id: demoCard.id,
        statement_id: openStmt.id,
        next_cycle_revolving_interest_cents: 0,
        risk_zone: 'FULL_ZERO_INTEREST',
      });
    });
  });
});
