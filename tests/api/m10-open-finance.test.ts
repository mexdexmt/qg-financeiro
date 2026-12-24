import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv, type Env } from '../../src/config/env';
import { seedDemoRepositories } from '../../src/demo-server';
import { IAM_ERROR_CODES } from '../../src/domain/iam-errors';
import {
  OPEN_FINANCE_ERROR_CODES,
  signOpenFinanceWebhookPayload,
} from '../../src/domain/open-finance';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';
import type { OpenFinanceRateLimitOverrides } from '../../src/routes/open-finance';
import {
  createSandboxOpenFinanceAdapter,
  type SandboxOpenFinanceAdapter,
} from '../../src/security/open-finance-provider';

const STRONG_PASSWORD = 'OpenFinanceStrongPass#2026';
const TEST_JWT_SECRET = 'M10OpenFinanceApiTestSecret!0123456789abcdef';
const TEST_IAM_ENCRYPTION_KEY =
  '3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b';
const TEST_SANDBOX_WEBHOOK_SECRET = 'm10-test-open-finance-sandbox-webhook-secret-2026';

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
  readonly sandboxAdapter: SandboxOpenFinanceAdapter;
  readonly getNowMs: () => number;
  readonly advanceSeconds: (seconds: number) => void;
  readonly registerUser: (email: string, displayName?: string) => Promise<RegisteredUser>;
  readonly stepUpWithPassword: (accessToken: string, password?: string) => Promise<string>;
}

function buildTestHarness(options?: {
  readonly openFinanceRateLimits?: OpenFinanceRateLimitOverrides;
}): TestHarness {
  let currentNowMs = Date.now();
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
    openFinanceProviders: {
      sandbox: sandboxAdapter,
    },
    openFinanceRateLimits: options?.openFinanceRateLimits ?? {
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
    iamRateLimits: {
      stepUpUser: { maxRequests: 100, windowMs: 60_000 },
      stepUpIp: { maxRequests: 100, windowMs: 60_000 },
    },
    nowProvider: () => new Date(currentNowMs),
  });

  async function registerUser(email: string, displayName = 'QA Tester'): Promise<RegisteredUser> {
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

  async function stepUpWithPassword(
    accessToken: string,
    password = STRONG_PASSWORD,
  ): Promise<string> {
    const res = await request(app)
      .post('/api/v1/auth/step-up')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ method: 'password', password })
      .expect(200);
    return (res.body as { access_token: string }).access_token;
  }

  return {
    app,
    env,
    repositories,
    sandboxAdapter,
    getNowMs: () => currentNowMs,
    advanceSeconds: (seconds: number) => {
      currentNowMs += seconds * 1_000;
    },
    registerUser,
    stepUpWithPassword,
  };
}

describe('Phase 5 (Stage 10) Open Finance Brasil — Full Wired API Suite (INV-1006..INV-1012)', () => {
  describe('GET /api/v1/open-finance/institutions', () => {
    it('rejects unauthenticated requests with 401 and returns providers + 9 Brazilian institutions when authenticated', async () => {
      const h = buildTestHarness();

      await request(h.app).get('/api/v1/open-finance/institutions').expect(401);

      const user = await h.registerUser('inst@qgbank.test');
      const res = await request(h.app)
        .get('/api/v1/open-finance/institutions')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);

      expect(res.headers['cache-control']).toBe('no-store');
      const body = res.body as {
        providers: Array<{ provider: string; configured: boolean; is_sandbox: boolean }>;
        institutions: Array<{ code: string; name: string; typical_reserve_product: string }>;
      };

      expect(body.providers).toEqual(
        expect.arrayContaining([
          { provider: 'sandbox', configured: true, is_sandbox: true },
        ]),
      );
      expect(body.institutions).toHaveLength(9);
      expect(body.institutions.map((i) => i.code)).toEqual([
        'itau',
        'c6',
        'mercado_pago',
        'nubank',
        'inter',
        'btg',
        'bradesco',
        'santander',
        'caixa',
      ]);
    });
  });

  describe('POST /api/v1/open-finance/connect/start — Step-Up, RBAC, Validation & Zero Credential Leak (INV-1006)', () => {
    it('enforces Step-Up (>300s staleness -> 403), blocks VIEWER (403), rejects unsupported institution/provider, and never leaks secrets', async () => {
      const h = buildTestHarness();
      const owner = await h.registerUser('owner-start@qgbank.test', 'Owner');
      const viewer = await h.registerUser('viewer-start@qgbank.test', 'Viewer');

      // Create family workspace and invite viewer with VIEWER role
      const familyWsRes = await request(h.app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Família Open Finance', default_currency: 'BRL' })
        .expect(201);
      const familyWorkspaceId = (familyWsRes.body as { workspace: { id: string } }).workspace.id;

      const inviteRes = await request(h.app)
        .post(`/api/v1/workspaces/${familyWorkspaceId}/invites`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: viewer.email, role: 'VIEWER', expires_in_hours: 24 })
        .expect(201);
      const inviteToken = (inviteRes.body as { invite_token: string }).invite_token;

      await request(h.app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ token: inviteToken })
        .expect(200);

      // VIEWER receives 403 INSUFFICIENT_ROLE even with fresh step-up
      const viewerStartRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({
          workspace_id: familyWorkspaceId,
          institution_code: 'itau',
          visibility: 'SHARED',
        })
        .expect(403);
      expect((viewerStartRes.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');

      // Unsupported institution returns 422 OPEN_FINANCE_INSTITUTION_NOT_SUPPORTED
      const badInstRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: owner.workspaceId,
          institution_code: 'banco_ficticio_999',
        })
        .expect(422);
      expect((badInstRes.body as { error: string }).error).toBe(
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_INSTITUTION_NOT_SUPPORTED,
      );

      // Unsupported provider returns 400 OPEN_FINANCE_PROVIDER_NOT_SUPPORTED
      const badProviderRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: owner.workspaceId,
          institution_code: 'itau',
          provider: 'unsupported_agg',
        })
        .expect(400);
      expect((badProviderRes.body as { error: string }).error).toBe(
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_PROVIDER_NOT_SUPPORTED,
      );

      // Extra unknown fields (e.g. bank_password) rejected strictly with 400 VALIDATION_ERROR
      await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: owner.workspaceId,
          institution_code: 'itau',
          bank_password: 'never-accepted-password',
        })
        .expect(400);

      // Advance clock past 300s Step-Up window -> 403 STEP_UP_REQUIRED
      h.advanceSeconds(305);
      const staleRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: owner.workspaceId,
          institution_code: 'itau',
        })
        .expect(403);
      expect((staleRes.body as { error: string; max_age_seconds: number }).error).toBe(
        IAM_ERROR_CODES.STEP_UP_REQUIRED,
      );
      expect((staleRes.body as { max_age_seconds: number }).max_age_seconds).toBe(300);

      // Re-authenticate with POST /api/v1/auth/step-up -> 201 Created
      const freshToken = await h.stepUpWithPassword(owner.accessToken);
      const okRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${freshToken}`)
        .send({
          workspace_id: owner.workspaceId,
          institution_code: 'itau',
          visibility: 'PRIVATE',
          consent_days: 180,
        })
        .expect(201);

      const body = okRes.body as {
        connection: Record<string, unknown>;
        connect_token: string;
        widget_url: string;
        expires_in: number;
        sandbox_item_id: string;
      };
      expect(body.connection['status']).toBe('PENDING_CONSENT');
      expect(body.connection['institution_code']).toBe('itau');
      expect(body.connection['provider']).toBe('sandbox');
      expect(body.connect_token).toMatch(/^sbx_tok_/);
      expect(body.widget_url).toContain('institution=itau');
      expect(body.expires_in).toBeGreaterThan(0);
      expect(body.sandbox_item_id).toMatch(/^sbx_item_itau_/);

      // Zero leakage of encrypted credentials or webhook secret
      const serialized = JSON.stringify(body);
      expect(body.connection).not.toHaveProperty('credentials_encrypted');
      expect(body.connection).not.toHaveProperty('credentialsEncrypted');
      expect(serialized).not.toContain(TEST_SANDBOX_WEBHOOK_SECRET);
      expect(serialized).not.toContain(TEST_IAM_ENCRYPTION_KEY);
    });
  });

  describe('Complete, Zero-Sum Ledger Ingestion, CWE-1236 Sanitization, Idempotent Sync & Rate Limiting (INV-1007, INV-1008)', () => {
    it('completes connection, ingests accounts/reserves/balanced ledger entries, neutralizes CWE-1236 formulas, deduplicates re-syncs, and syncs incremental transactions', async () => {
      const h = buildTestHarness();
      const owner = await h.registerUser('sync-owner@qgbank.test');

      const startRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: owner.workspaceId,
          institution_code: 'itau',
          consent_days: 180,
        })
        .expect(201);

      const { connection: pendingConn, sandbox_item_id: sandboxItemId } = startRes.body as {
        connection: { id: string };
        sandbox_item_id: string;
      };

      // Inject an adversarial CWE-1236 formula transaction into the Itaú sandbox checking account BEFORE /complete
      const checkingExtId = `${sandboxItemId}_itau_checking`;
      h.sandboxAdapter.addSyntheticTransaction(sandboxItemId, {
        externalTxId: `${sandboxItemId}_tx_formula_attack`,
        externalAccountId: checkingExtId,
        postedDate: new Date().toISOString().slice(0, 10),
        amountCents: -7_500,
        currency: 'BRL',
        description: "=CMD|' /C calc'!A0 PIX Malicioso",
        counterparty: '+@HYPERLINK("https://evil.invalid") Loja',
        category: 'Serviços',
        rawStatus: 'POSTED',
      });

      const completeRes = await request(h.app)
        .post(`/api/v1/open-finance/connections/${pendingConn.id}/complete`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ external_item_id: sandboxItemId })
        .expect(200);

      const completeBody = completeRes.body as {
        connection: {
          id: string;
          status: string;
          consent_health: string;
          linked_accounts: Array<{
            id: string;
            external_account_id: string;
            external_type: string;
            product_name: string;
            is_reserve_box: boolean;
            yield_rate_bps: number | null;
            qg_account_id: string | null;
            external_balance_cents: number;
          }>;
        };
        sync_summary: {
          accounts_updated: number;
          reserves_updated: number;
          transactions_ingested: number;
          transactions_deduplicated: number;
        };
      };

      expect(completeBody.connection.status).toBe('CONNECTED');
      expect(completeBody.connection.consent_health).toBe('HEALTHY');
      expect(completeBody.sync_summary).toEqual({
        accounts_updated: 3, // checking + credit card + reserve box
        reserves_updated: 1, // Cofrinho CDB Liquidez Diária
        transactions_ingested: 4, // 3 default Itaú + 1 synthetic formula tx
        transactions_deduplicated: 0,
      });

      const checkingLinked = completeBody.connection.linked_accounts.find(
        (a) => a.external_type === 'CHECKING',
      );
      const cardLinked = completeBody.connection.linked_accounts.find(
        (a) => a.external_type === 'CREDIT_CARD',
      );
      const reserveLinked = completeBody.connection.linked_accounts.find(
        (a) => a.external_type === 'RESERVE_BOX',
      );
      expect(checkingLinked?.qg_account_id).toBeTruthy();
      expect(cardLinked?.qg_account_id).toBeNull();
      expect(reserveLinked?.is_reserve_box).toBe(true);
      expect(reserveLinked?.yield_rate_bps).toBe(10_000);
      expect(reserveLinked?.qg_account_id).toBeTruthy();

      // Verify all ingested double-entry transactions are strictly zero-sum AND CWE-1236 sanitized
      const txListRes = await request(h.app)
        .get('/api/v1/transactions')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);

      const transactions = (
        txListRes.body as {
          transactions: Array<{
            id: string;
            description: string;
            counterparty: string | null;
            entries: Array<{ account_id: string; amount_cents: number; memo: string | null }>;
          }>;
        }
      ).transactions;
      expect(transactions).toHaveLength(4);

      for (const tx of transactions) {
        const zeroSum = tx.entries.reduce((acc, entry) => acc + entry.amount_cents, 0);
        expect(zeroSum).toBe(0);
        expect(/^[=+\-@]/.test(tx.description)).toBe(false);
        if (tx.counterparty !== null) {
          expect(/^[=+\-@]/.test(tx.counterparty)).toBe(false);
        }
      }

      const sanitizedFormulaTx = transactions.find((t) =>
        t.description.includes('PIX Malicioso'),
      );
      expect(sanitizedFormulaTx).toBeDefined();
      expect(sanitizedFormulaTx?.description).toBe("CMD|' /C calc'!A0 PIX Malicioso");
      expect(sanitizedFormulaTx?.counterparty).toBe('HYPERLINK("https://evil.invalid") Loja');

      // Record exact checking balance before idempotent re-sync
      const balanceBeforeRes = await request(h.app)
        .get(`/api/v1/accounts/${checkingLinked!.qg_account_id}/balance`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const balanceBefore = (balanceBeforeRes.body as { balance_cents: number }).balance_cents;
      // 450_000 - 42_850 - 7_500 = 399_650
      expect(balanceBefore).toBe(399_650);

      // Idempotent re-sync -> 0 ingested, 4 deduplicated, exact unchanged ledger balance
      const resyncRes = await request(h.app)
        .post(`/api/v1/open-finance/connections/${pendingConn.id}/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({})
        .expect(200);
      expect((resyncRes.body as { sync_summary: Record<string, number> }).sync_summary).toEqual({
        accounts_updated: 3,
        reserves_updated: 1,
        transactions_ingested: 0,
        transactions_deduplicated: 4,
      });

      const balanceAfterResyncRes = await request(h.app)
        .get(`/api/v1/accounts/${checkingLinked!.qg_account_id}/balance`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(
        (balanceAfterResyncRes.body as { balance_cents: number }).balance_cents,
      ).toBe(balanceBefore);

      // Incremental sync after adding 1 new synthetic transaction -> ingests ONLY the new tx
      h.sandboxAdapter.addSyntheticTransaction(sandboxItemId, {
        externalTxId: `${sandboxItemId}_tx_incremental_01`,
        externalAccountId: checkingExtId,
        postedDate: new Date().toISOString().slice(0, 10),
        amountCents: 125_000,
        currency: 'BRL',
        description: 'PIX Recebido — Reembolso Viagem',
        counterparty: 'Empresa Cliente S.A.',
        category: 'Receitas',
        rawStatus: 'POSTED',
      });

      const incrSyncRes = await request(h.app)
        .post(`/api/v1/open-finance/connections/${pendingConn.id}/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({})
        .expect(200);
      expect((incrSyncRes.body as { sync_summary: Record<string, number> }).sync_summary).toEqual({
        accounts_updated: 3,
        reserves_updated: 1,
        transactions_ingested: 1,
        transactions_deduplicated: 4,
      });

      const balanceAfterIncrRes = await request(h.app)
        .get(`/api/v1/accounts/${checkingLinked!.qg_account_id}/balance`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(
        (balanceAfterIncrRes.body as { balance_cents: number }).balance_cents,
      ).toBe(balanceBefore + 125_000);
    });

    it('enforces per-user sync rate limit (429 RATE_LIMITED with numeric Retry-After header)', async () => {
      const h = buildTestHarness({
        openFinanceRateLimits: {
          syncUser: { maxRequests: 2, windowMs: 60_000 },
        },
      });
      const owner = await h.registerUser('ratelimit@qgbank.test');

      const startRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ workspace_id: owner.workspaceId, institution_code: 'mercado_pago' })
        .expect(201);
      const { connection, sandbox_item_id: itemId } = startRes.body as {
        connection: { id: string };
        sandbox_item_id: string;
      };

      await request(h.app)
        .post(`/api/v1/open-finance/connections/${connection.id}/complete`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ external_item_id: itemId })
        .expect(200);

      // 2 allowed manual syncs
      await request(h.app)
        .post(`/api/v1/open-finance/connections/${connection.id}/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({})
        .expect(200);
      await request(h.app)
        .post(`/api/v1/open-finance/connections/${connection.id}/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({})
        .expect(200);

      // 3rd sync hits per-user limiter -> 429 + numeric Retry-After
      const throttled = await request(h.app)
        .post(`/api/v1/open-finance/connections/${connection.id}/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({})
        .expect(429);

      expect(throttled.headers['retry-after']).toMatch(/^\d+$/);
      expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });
  });

  describe('PATCH /api/v1/open-finance/linked-accounts/:id/mapping — Reserves, Visibility Isolation, BOLA & RBAC (INV-1009, INV-1012)', () => {
    it('maps & unmaps reserve boxes to Allocation Buckets and 1y/5y/10y Plan Notes, rejects cross-workspace BOLA (404), visibility mismatch (422), and VIEWER (403)', async () => {
      const h = buildTestHarness();
      const owner = await h.registerUser('map-owner@qgbank.test', 'Owner');
      const viewer = await h.registerUser('map-viewer@qgbank.test', 'Viewer');
      const outsider = await h.registerUser('map-outsider@qgbank.test', 'Outsider');

      // Family workspace for SHARED + VIEWER + visibility isolation checks
      const famRes = await request(h.app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Família Reservas', default_currency: 'BRL' })
        .expect(201);
      const familyWsId = (famRes.body as { workspace: { id: string } }).workspace.id;

      const invRes = await request(h.app)
        .post(`/api/v1/workspaces/${familyWsId}/invites`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: viewer.email, role: 'VIEWER', expires_in_hours: 24 })
        .expect(201);
      await request(h.app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ token: (invRes.body as { invite_token: string }).invite_token })
        .expect(200);

      // Create SHARED and PRIVATE buckets in family workspace
      const sharedBucketsRes = await request(h.app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          visibility: 'SHARED',
          currency: 'BRL',
          buckets: [
            { name: 'Reserva de Emergência Família', category: 'EMERGENCY_RESERVE', target_bps: 10_000 },
          ],
        })
        .expect(200);
      const sharedBucketId = (
        sharedBucketsRes.body as { buckets: Array<{ id: string }> }
      ).buckets[0]!.id;

      const privateBucketsRes = await request(h.app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          visibility: 'PRIVATE',
          currency: 'BRL',
          buckets: [
            { name: 'Reserva Privada Owner', category: 'EMERGENCY_RESERVE', target_bps: 10_000 },
          ],
        })
        .expect(200);
      const privateBucketId = (
        privateBucketsRes.body as { buckets: Array<{ id: string }> }
      ).buckets[0]!.id;

      // Outsider creates a bucket in their own workspace for cross-workspace BOLA check
      const outsiderBucketRes = await request(h.app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({
          workspace_id: outsider.workspaceId,
          visibility: 'PRIVATE',
          currency: 'BRL',
          buckets: [{ name: 'Balde Externo', category: 'EMERGENCY_RESERVE', target_bps: 10_000 }],
        })
        .expect(200);
      const outsiderBucketId = (
        outsiderBucketRes.body as { buckets: Array<{ id: string }> }
      ).buckets[0]!.id;

      // Create SHARED (family) 1y/5y/10y plan notes and a PRIVATE (personal) plan note in family workspace
      const familyPlan1yRes = await request(h.app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          horizon: '1y',
          title: 'Plano 1 Ano — Liquidez Diária',
          content: 'Manter 6 meses de reserva na Caixinha Mercado Pago.',
        })
        .expect(201);
      const familyPlan1yId = (familyPlan1yRes.body as { id: string }).id;

      const familyPlan5yRes = await request(h.app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          horizon: '5y',
          title: 'Plano 5 Anos — Entrada Imóvel',
          content: 'Acumular entrada do apartamento.',
        })
        .expect(201);
      const familyPlan5yId = (familyPlan5yRes.body as { id: string }).id;

      const familyPlan10yRes = await request(h.app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          horizon: '10y',
          title: 'Plano 10 Anos — Independência Financeira',
          content: 'Consolidar patrimônio de longo prazo da família.',
        })
        .expect(201);
      const familyPlan10yId = (familyPlan10yRes.body as { id: string }).id;

      const personalPlanNoteRes = await request(h.app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          scope: 'personal',
          source_type: 'plan',
          horizon: '10y',
          title: 'Plano Privado 10 Anos',
          content: 'Aposentadoria individual.',
        })
        .expect(201);
      const personalPlanNoteId = (personalPlanNoteRes.body as { id: string }).id;

      // Connect Mercado Pago as SHARED connection in family workspace
      const startRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: familyWsId,
          institution_code: 'mercado_pago',
          visibility: 'SHARED',
        })
        .expect(201);
      const { connection, sandbox_item_id: mpItemId } = startRes.body as {
        connection: { id: string };
        sandbox_item_id: string;
      };
      const compRes = await request(h.app)
        .post(`/api/v1/open-finance/connections/${connection.id}/complete`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ external_item_id: mpItemId })
        .expect(200);
      const reserveAccount = (
        compRes.body as {
          connection: { linked_accounts: Array<{ id: string; external_type: string }> };
        }
      ).connection.linked_accounts.find((a) => a.external_type === 'RESERVE_BOX')!;

      // 1. Valid mapping to SHARED bucket + 1y family Plan Note
      const mappedRes = await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          mapped_bucket_id: sharedBucketId,
          mapped_plan_note_id: familyPlan1yId,
          mapped_plan_horizon: '1y',
          auto_sync_enabled: true,
        })
        .expect(200);

      expect((mappedRes.body as { linked_account: Record<string, unknown> }).linked_account).toMatchObject({
        id: reserveAccount.id,
        mapped_bucket_id: sharedBucketId,
        mapped_plan_note_id: familyPlan1yId,
        mapped_plan_horizon: '1y',
        auto_sync_enabled: true,
      });

      // 2. Remap to 5y Plan Note and then 10y Plan Note
      const remappedRes = await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          mapped_plan_note_id: familyPlan5yId,
          mapped_plan_horizon: '5y',
        })
        .expect(200);
      expect(
        (remappedRes.body as { linked_account: { mapped_plan_horizon: string } }).linked_account
          .mapped_plan_horizon,
      ).toBe('5y');

      const remapped10yRes = await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          mapped_plan_note_id: familyPlan10yId,
          mapped_plan_horizon: '10y',
        })
        .expect(200);
      expect(
        (remapped10yRes.body as { linked_account: Record<string, unknown> }).linked_account,
      ).toMatchObject({
        mapped_plan_note_id: familyPlan10yId,
        mapped_plan_horizon: '10y',
      });

      // 3. Unmap with explicit null values
      const unmappedRes = await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          mapped_bucket_id: null,
          mapped_plan_note_id: null,
          mapped_plan_horizon: null,
        })
        .expect(200);
      expect(
        (unmappedRes.body as { linked_account: Record<string, unknown> }).linked_account,
      ).toMatchObject({
        mapped_bucket_id: null,
        mapped_plan_note_id: null,
        mapped_plan_horizon: null,
      });

      // 4. SHARED connection -> PRIVATE bucket rejected with 422 VISIBILITY_MISMATCH
      const visBucketRes = await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ mapped_bucket_id: privateBucketId })
        .expect(422);
      expect((visBucketRes.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');

      // 5. SHARED connection -> personal (PRIVATE) plan note rejected with 422 VISIBILITY_MISMATCH
      const visNoteRes = await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ mapped_plan_note_id: personalPlanNoteId, mapped_plan_horizon: '10y' })
        .expect(422);
      expect((visNoteRes.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');

      // 6. Cross-workspace BOLA: referencing another workspace's bucket returns stealth 404
      await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ mapped_bucket_id: outsiderBucketId })
        .expect(404);

      // 7. Cross-workspace BOLA: outsider attempting to patch linked account returns stealth 404
      const outsiderPatchRes = await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({ mapped_plan_horizon: '1y' })
        .expect(404);
      expect((outsiderPatchRes.body as { error: string }).error).toBe(
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND,
      );

      // 8. VIEWER receives 403 INSUFFICIENT_ROLE
      const viewerPatchRes = await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${reserveAccount.id}/mapping`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({ mapped_plan_horizon: '1y' })
        .expect(403);
      expect((viewerPatchRes.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');
    });
  });

  describe('Renew & Revoke Lifecycle, KPI Summary & Cross-Workspace BOLA (INV-1006, INV-1010, INV-1012)', () => {
    it('enforces Step-Up on /renew & DELETE, extends consent on renew, blocks sync after revoke while preserving ledger history, and enforces KPI accuracy + BOLA 404', async () => {
      const h = buildTestHarness();
      const owner = await h.registerUser('lifecycle-owner@qgbank.test');
      const outsider = await h.registerUser('lifecycle-outsider@qgbank.test');

      // Connect C6 Bank with 60-day consent
      const c6Start = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: owner.workspaceId,
          institution_code: 'c6',
          consent_days: 60,
        })
        .expect(201);
      const c6ConnId = (c6Start.body as { connection: { id: string } }).connection.id;
      const c6ItemId = (c6Start.body as { sandbox_item_id: string }).sandbox_item_id;

      const c6Complete = await request(h.app)
        .post(`/api/v1/open-finance/connections/${c6ConnId}/complete`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ external_item_id: c6ItemId })
        .expect(200);
      const expiresBefore = (
        c6Complete.body as { connection: { consent_expires_at: string } }
      ).connection.consent_expires_at;

      // Also connect Mercado Pago to verify multi-bank KPI aggregation
      const mpStart = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          workspace_id: owner.workspaceId,
          institution_code: 'mercado_pago',
          consent_days: 180,
        })
        .expect(201);
      const mpConnId = (mpStart.body as { connection: { id: string } }).connection.id;
      const mpItemId = (mpStart.body as { sandbox_item_id: string }).sandbox_item_id;
      const mpComplete = await request(h.app)
        .post(`/api/v1/open-finance/connections/${mpConnId}/complete`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ external_item_id: mpItemId })
        .expect(200);
      const mpReserve = (
        mpComplete.body as {
          connection: { linked_accounts: Array<{ id: string; external_type: string }> };
        }
      ).connection.linked_accounts.find((a) => a.external_type === 'RESERVE_BOX')!;

      // Map Mercado Pago Caixinha to 1y horizon so mapped_reserves_count increments to 1
      await request(h.app)
        .patch(`/api/v1/open-finance/linked-accounts/${mpReserve.id}/mapping`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ mapped_plan_horizon: '1y' })
        .expect(200);

      // Verify GET /connections KPI summary totals in exact integer cents
      // C6: checking 412_000 + CDB reserve 980_000 (card -189_000 excluded from bank balance)
      // MP: checking 265_000 + Caixinha reserve 640_000
      const listRes = await request(h.app)
        .get('/api/v1/open-finance/connections')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect((listRes.body as { summary: Record<string, number> }).summary).toEqual({
        connected_count: 2,
        expiring_soon_count: 0,
        total_bank_balance_cents: 412_000 + 980_000 + 265_000 + 640_000,
        total_reserves_cents: 980_000 + 640_000,
        mapped_reserves_count: 1,
      });

      // Verify GET /events returns sync events and supports connection_id filter
      const eventsRes = await request(h.app)
        .get('/api/v1/open-finance/events')
        .query({ workspace_id: owner.workspaceId, connection_id: c6ConnId })
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const c6Events = (eventsRes.body as { events: Array<{ connection_id: string }> }).events;
      expect(c6Events.length).toBeGreaterThanOrEqual(1);
      expect(c6Events.every((e) => e.connection_id === c6ConnId)).toBe(true);

      // Cross-workspace BOLA -> stealth 404 across GET /connections, GET /events, /sync, /renew, DELETE
      await request(h.app)
        .get('/api/v1/open-finance/connections')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .expect(404);
      await request(h.app)
        .get('/api/v1/open-finance/events')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .expect(404);
      await request(h.app)
        .post(`/api/v1/open-finance/connections/${c6ConnId}/sync`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({})
        .expect(404);
      await request(h.app)
        .post(`/api/v1/open-finance/connections/${c6ConnId}/renew`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({ consent_days: 365 })
        .expect(404);
      await request(h.app)
        .delete(`/api/v1/open-finance/connections/${c6ConnId}`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .expect(404);

      // Advance clock > 300s -> /renew rejected with 403 STEP_UP_REQUIRED
      h.advanceSeconds(310);
      const staleRenew = await request(h.app)
        .post(`/api/v1/open-finance/connections/${c6ConnId}/renew`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ consent_days: 365 })
        .expect(403);
      expect((staleRenew.body as { error: string }).error).toBe(IAM_ERROR_CODES.STEP_UP_REQUIRED);

      // Step-up -> /renew succeeds -> /complete extends consent_expires_at
      const tokenAfterStepUp1 = await h.stepUpWithPassword(owner.accessToken);
      const renewRes = await request(h.app)
        .post(`/api/v1/open-finance/connections/${c6ConnId}/renew`)
        .set('Authorization', `Bearer ${tokenAfterStepUp1}`)
        .send({ consent_days: 365 })
        .expect(200);
      const renewedItemId = (renewRes.body as { sandbox_item_id: string }).sandbox_item_id;
      expect(renewedItemId).toBe(c6ItemId);

      const renewComplete = await request(h.app)
        .post(`/api/v1/open-finance/connections/${c6ConnId}/complete`)
        .set('Authorization', `Bearer ${tokenAfterStepUp1}`)
        .send({ external_item_id: renewedItemId })
        .expect(200);
      const expiresAfter = (
        renewComplete.body as { connection: { consent_expires_at: string } }
      ).connection.consent_expires_at;
      expect(Date.parse(expiresAfter)).toBeGreaterThan(Date.parse(expiresBefore));

      // Count historical ledger transactions before revocation
      const txBeforeRevokeRes = await request(h.app)
        .get('/api/v1/transactions')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${tokenAfterStepUp1}`)
        .expect(200);
      const txCountBeforeRevoke = (
        txBeforeRevokeRes.body as { transactions: unknown[] }
      ).transactions.length;
      expect(txCountBeforeRevoke).toBe(5); // 3 C6 + 2 Mercado Pago

      // Advance clock > 300s -> DELETE rejected with 403 STEP_UP_REQUIRED
      h.advanceSeconds(310);
      const staleRevoke = await request(h.app)
        .delete(`/api/v1/open-finance/connections/${c6ConnId}`)
        .set('Authorization', `Bearer ${tokenAfterStepUp1}`)
        .expect(403);
      expect((staleRevoke.body as { error: string }).error).toBe(
        IAM_ERROR_CODES.STEP_UP_REQUIRED,
      );

      // Step-up -> DELETE revokes consent cleanly
      const tokenAfterStepUp2 = await h.stepUpWithPassword(tokenAfterStepUp1);
      const revokeRes = await request(h.app)
        .delete(`/api/v1/open-finance/connections/${c6ConnId}`)
        .set('Authorization', `Bearer ${tokenAfterStepUp2}`)
        .expect(200);
      expect(revokeRes.body).toMatchObject({
        revoked: true,
        connection_id: c6ConnId,
      });
      expect(typeof (revokeRes.body as { revoked_at: string }).revoked_at).toBe('string');

      // Future sync blocked with 422 OPEN_FINANCE_CONNECTION_REVOKED
      const blockedSync = await request(h.app)
        .post(`/api/v1/open-finance/connections/${c6ConnId}/sync`)
        .set('Authorization', `Bearer ${tokenAfterStepUp2}`)
        .send({})
        .expect(422);
      expect((blockedSync.body as { error: string }).error).toBe(
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
      );

      // Historical ledger transactions preserved 100% immutably
      const txAfterRevokeRes = await request(h.app)
        .get('/api/v1/transactions')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${tokenAfterStepUp2}`)
        .expect(200);
      expect(
        (txAfterRevokeRes.body as { transactions: unknown[] }).transactions.length,
      ).toBe(txCountBeforeRevoke);

      // Default GET /connections hides revoked connection; include_revoked=true reveals it
      const activeOnlyRes = await request(h.app)
        .get('/api/v1/open-finance/connections')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${tokenAfterStepUp2}`)
        .expect(200);
      expect(
        (activeOnlyRes.body as { connections: Array<{ id: string }> }).connections.map(
          (c) => c.id,
        ),
      ).toEqual([mpConnId]);

      const withRevokedRes = await request(h.app)
        .get('/api/v1/open-finance/connections')
        .query({ workspace_id: owner.workspaceId, include_revoked: 'true' })
        .set('Authorization', `Bearer ${tokenAfterStepUp2}`)
        .expect(200);
      const revokedRow = (
        withRevokedRes.body as {
          connections: Array<{
            id: string;
            status: string;
            consent_health: string;
            revoke_reason: string | null;
          }>;
        }
      ).connections.find((c) => c.id === c6ConnId);
      expect(revokedRow).toMatchObject({
        id: c6ConnId,
        status: 'REVOKED',
        consent_health: 'REVOKED',
        revoke_reason: 'USER_REVOKED',
      });
    });
  });

  describe('POST /api/v1/open-finance/webhooks/:provider — Signed Raw-Body Delivery & Replay Protection (INV-1003, INV-1011)', () => {
    it('processes signed TRANSACTIONS_CREATED, deduplicates external_event_id, handles CONSENT_EXPIRING & CONSENT_REVOKED, and rejects tampered/wrong-secret/stale webhooks with 401', async () => {
      const h = buildTestHarness();
      const owner = await h.registerUser('webhook-owner@qgbank.test');
      const secret = h.sandboxAdapter.getWebhookSecret();

      const startRes = await request(h.app)
        .post('/api/v1/open-finance/connect/start')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ workspace_id: owner.workspaceId, institution_code: 'nubank' })
        .expect(201);
      const connId = (startRes.body as { connection: { id: string } }).connection.id;
      const itemId = (startRes.body as { sandbox_item_id: string }).sandbox_item_id;

      await request(h.app)
        .post(`/api/v1/open-finance/connections/${connId}/complete`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ external_item_id: itemId })
        .expect(200);

      // Add a new synthetic transaction for the incoming TRANSACTIONS_CREATED webhook
      h.sandboxAdapter.addSyntheticTransaction(itemId, {
        externalTxId: `${itemId}_tx_webhook_01`,
        externalAccountId: `${itemId}_nu_checking`,
        postedDate: new Date().toISOString().slice(0, 10),
        amountCents: -19_900,
        currency: 'BRL',
        description: 'Assinatura Cloud Nubank',
        counterparty: 'Cloud Brasil',
        category: 'Serviços',
        rawStatus: 'POSTED',
      });

      const sendSignedWebhook = (
        rawBody: string,
        opts?: {
          readonly secretOverride?: string;
          readonly timestampOverride?: number;
          readonly signatureOverride?: string;
        },
      ) => {
        const ts = opts?.timestampOverride ?? Math.floor(h.getNowMs() / 1_000);
        const sig =
          opts?.signatureOverride ??
          signOpenFinanceWebhookPayload({
            secret: opts?.secretOverride ?? secret,
            timestampSeconds: ts,
            rawBody,
          });
        return request(h.app)
          .post('/api/v1/open-finance/webhooks/sandbox')
          .set('Content-Type', 'application/json')
          .set('X-OpenFinance-Timestamp', String(ts))
          .set('X-OpenFinance-Signature', sig)
          .send(rawBody);
      };

      // 1. Tampered body (signed body differs from sent body) -> 401
      const validTxBody = JSON.stringify({
        event_id: 'evt_nu_tx_001',
        event_type: 'TRANSACTIONS_CREATED',
        item_id: itemId,
      });
      const tsNow = Math.floor(h.getNowMs() / 1_000);
      const validSig = signOpenFinanceWebhookPayload({
        secret,
        timestampSeconds: tsNow,
        rawBody: validTxBody,
      });

      const tamperedRes = await request(h.app)
        .post('/api/v1/open-finance/webhooks/sandbox')
        .set('Content-Type', 'application/json')
        .set('X-OpenFinance-Timestamp', String(tsNow))
        .set('X-OpenFinance-Signature', validSig)
        .send(`${validTxBody} `)
        .expect(401);
      expect((tamperedRes.body as { error: string }).error).toBe(
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_INVALID_WEBHOOK_SIGNATURE,
      );

      // 2. Wrong secret -> 401
      const wrongSecretRes = await sendSignedWebhook(validTxBody, {
        secretOverride: 'totally-wrong-secret',
      }).expect(401);
      expect((wrongSecretRes.body as { error: string }).error).toBe(
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_INVALID_WEBHOOK_SIGNATURE,
      );

      // 3. Stale timestamp (> 300s old) -> 401 OPEN_FINANCE_WEBHOOK_TIMESTAMP_EXPIRED
      const staleRes = await sendSignedWebhook(validTxBody, {
        timestampOverride: tsNow - 305,
      }).expect(401);
      expect((staleRes.body as { error: string }).error).toBe(
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_WEBHOOK_TIMESTAMP_EXPIRED,
      );

      // 4. Future timestamp (> 300s ahead) -> 401 OPEN_FINANCE_WEBHOOK_TIMESTAMP_EXPIRED
      const futureRes = await sendSignedWebhook(validTxBody, {
        timestampOverride: tsNow + 305,
      }).expect(401);
      expect((futureRes.body as { error: string }).error).toBe(
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_WEBHOOK_TIMESTAMP_EXPIRED,
      );

      // 5. Missing headers -> 401
      await request(h.app)
        .post('/api/v1/open-finance/webhooks/sandbox')
        .set('Content-Type', 'application/json')
        .send(validTxBody)
        .expect(401);

      // 6. Valid signed TRANSACTIONS_CREATED -> 200 PROCESSED, ingests 1 new tx
      const processedRes = await sendSignedWebhook(validTxBody).expect(200);
      expect(processedRes.body).toEqual({
        received: true,
        status: 'PROCESSED',
        event_id: 'evt_nu_tx_001',
        sync_summary: {
          accounts_updated: 3,
          reserves_updated: 1,
          transactions_ingested: 1,
          transactions_deduplicated: 2,
        },
      });

      // 7. Duplicate external_event_id replay -> 200 IGNORED_DUPLICATE
      const dupRes = await sendSignedWebhook(validTxBody).expect(200);
      expect(dupRes.body).toEqual({
        received: true,
        status: 'IGNORED_DUPLICATE',
        event_id: 'evt_nu_tx_001',
      });

      // 7b. Signed BALANCE_UPDATED -> updates reserve box external_balance_cents
      h.sandboxAdapter.updateSyntheticBalance(itemId, `${itemId}_nu_caixinha`, 1_275_000);
      const balanceBody = JSON.stringify({
        event_id: 'evt_nu_balance_001b',
        event_type: 'BALANCE_UPDATED',
        item_id: itemId,
      });
      await sendSignedWebhook(balanceBody).expect(200);

      const afterBalanceList = await request(h.app)
        .get('/api/v1/open-finance/connections')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(
        (afterBalanceList.body as { summary: { total_reserves_cents: number } }).summary
          .total_reserves_cents,
      ).toBe(1_275_000);

      // 8. Signed CONSENT_EXPIRING -> marks connection EXPIRING_SOON
      const expiringBody = JSON.stringify({
        event_id: 'evt_nu_expiring_002',
        event_type: 'CONSENT_EXPIRING',
        item_id: itemId,
      });
      const expiringRes = await sendSignedWebhook(expiringBody).expect(200);
      expect(expiringRes.body).toEqual({
        received: true,
        status: 'PROCESSED',
        event_id: 'evt_nu_expiring_002',
      });

      const afterExpiringList = await request(h.app)
        .get('/api/v1/open-finance/connections')
        .query({ workspace_id: owner.workspaceId })
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect(
        (afterExpiringList.body as { summary: { expiring_soon_count: number } }).summary
          .expiring_soon_count,
      ).toBe(1);
      expect(
        (afterExpiringList.body as { connections: Array<{ status: string; consent_health: string }> })
          .connections[0],
      ).toMatchObject({
        status: 'EXPIRING_SOON',
        consent_health: 'EXPIRING_SOON',
      });

      // 9. Signed CONSENT_REVOKED -> revokes connection & blocks future syncs
      const revokedBody = JSON.stringify({
        event_id: 'evt_nu_revoked_003',
        event_type: 'CONSENT_REVOKED',
        item_id: itemId,
      });
      const revokedRes = await sendSignedWebhook(revokedBody).expect(200);
      expect(revokedRes.body).toEqual({
        received: true,
        status: 'PROCESSED',
        event_id: 'evt_nu_revoked_003',
      });

      // Duplicate CONSENT_REVOKED still safely returns 200 IGNORED_DUPLICATE
      const dupRevokedRes = await sendSignedWebhook(revokedBody).expect(200);
      expect(dupRevokedRes.body).toEqual({
        received: true,
        status: 'IGNORED_DUPLICATE',
        event_id: 'evt_nu_revoked_003',
      });

      await request(h.app)
        .post(`/api/v1/open-finance/connections/${connId}/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({})
        .expect(422);
    });
  });

  describe('seedDemoRepositories() — Open Finance Brasil Sandbox Demo Verification', () => {
    it('seeds Itaú Unibanco & Mercado Pago sandbox connections with pre-mapped Itaú Cofrinho reserve cleanly', async () => {
      const demoEnv = loadEnv({
        NODE_ENV: 'development',
        OPEN_FINANCE_SANDBOX_ENABLED: 'true',
      });
      const seeded = await seedDemoRepositories(demoEnv);

      const connections = await seeded.repositories.openFinance.listConnections({
        workspaceId: seeded.workspaceId,
        userId: seeded.userId,
        includeRevoked: false,
      });

      expect(connections).toHaveLength(2);
      const byInstitution = new Map(connections.map((c) => [c.institutionCode, c]));

      const itau = byInstitution.get('itau');
      expect(itau).toBeDefined();
      expect(itau?.status).toBe('CONNECTED');
      expect(itau?.provider).toBe('sandbox');
      const itauReserve = itau?.linkedAccounts.find((a) => a.externalType === 'RESERVE_BOX');
      expect(itauReserve).toBeDefined();
      expect(itauReserve?.mappedBucketId).not.toBeNull();
      expect(itauReserve?.mappedPlanNoteId).not.toBeNull();
      expect(itauReserve?.mappedPlanHorizon).toBe('1y');

      const mercadoPago = byInstitution.get('mercado_pago');
      expect(mercadoPago).toBeDefined();
      expect(mercadoPago?.status).toBe('CONNECTED');
      expect(mercadoPago?.provider).toBe('sandbox');
      const mpCaixinha = mercadoPago?.linkedAccounts.find((a) => a.externalType === 'RESERVE_BOX');
      expect(mpCaixinha).toBeDefined();
      expect(mpCaixinha?.yieldRateBps).toBe(10_500);
    });
  });
});
