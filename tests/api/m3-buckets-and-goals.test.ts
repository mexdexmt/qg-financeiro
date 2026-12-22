import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';

const STRONG_PASSWORD = 'StrongBankingPassword#2026';

interface RegisteredActor {
  readonly userId: string;
  readonly token: string;
  readonly personalWorkspaceId: string;
}

function buildApp(): {
  readonly repos: InMemoryM1Repositories;
  readonly app: ReturnType<typeof createApp>;
} {
  const env = loadEnv({
    NODE_ENV: 'test',
    ALLOW_PUBLIC_REGISTRATION: 'true',
    JWT_SECRET: 'M3BucketsGoalsTestSecretKey!0123456789abcdef',
  });
  const repos = createInMemoryM1Repositories();
  const app = createApp({
    env,
    repositories: repos,
    rateLimits: {
      register: { maxRequests: 100, windowMs: 60_000 },
      loginIp: { maxRequests: 100, windowMs: 60_000 },
      loginEmail: { maxRequests: 100, windowMs: 60_000 },
      preAuthIp: { maxRequests: 500, windowMs: 60_000 },
      api: { maxRequests: 500, windowMs: 60_000 },
    },
  });
  return { repos, app };
}

async function registerActor(
  app: ReturnType<typeof createApp>,
  email: string,
  displayName: string,
): Promise<RegisteredActor> {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: STRONG_PASSWORD, display_name: displayName })
    .expect(201);

  const body = res.body as {
    access_token: string;
    user: { id: string };
    default_workspace: { id: string };
  };

  return {
    userId: body.user.id,
    token: body.access_token,
    personalWorkspaceId: body.default_workspace.id,
  };
}

async function createAccount(
  app: ReturnType<typeof createApp>,
  token: string,
  payload: {
    readonly workspace_id: string;
    readonly name: string;
    readonly type: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
    readonly subtype?: string;
    readonly currency?: string;
    readonly visibility?: 'PRIVATE' | 'SHARED';
  },
): Promise<{ readonly id: string }> {
  const res = await request(app)
    .post('/api/v1/accounts')
    .set('Authorization', `Bearer ${token}`)
    .send(payload)
    .expect(201);
  return res.body as { id: string };
}

describe('Stage M3 API — Configurable Allocation Buckets (10000 bps) & Savings Goals', () => {
  describe('PUT/GET /api/v1/buckets — Atomic Replacement, Validation & Live Drift (INV-301..INV-304)', () => {
    it('returns unconfigured state initially, atomically replaces 50/20/22/8 buckets, updates live drift after deposits, and rejects invalid sums/duplicates/types/archived', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'buckets.owner@example.com', 'Buckets Owner');
      const wsId = owner.personalWorkspaceId;

      // 1. Unconfigured workspace returns is_configured: false
      const emptyRes = await request(app)
        .get(`/api/v1/buckets?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(emptyRes.body).toEqual(
        expect.objectContaining({
          workspace_id: wsId,
          buckets: [],
          summary: {
            total_allocated_assets_cents: 0,
            target_bps_total: 0,
            is_configured: false,
            max_abs_drift_bps: 0,
          },
        }),
      );

      // Unconfigured preview-split and apply-split return 422 BUCKETS_NOT_CONFIGURED
      const unconfPreview = await request(app)
        .post('/api/v1/buckets/preview-split')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ workspace_id: wsId, total_cents: 100_000 });
      expect(unconfPreview.status).toBe(422);
      expect((unconfPreview.body as { error: string }).error).toBe('BUCKETS_NOT_CONFIGURED');

      const checking = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Checking Essentials',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const emergency = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'CDB Emergency',
        type: 'ASSET',
        subtype: 'SAVINGS',
      });
      const fixedIncome = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Tesouro IPCA',
        type: 'ASSET',
        subtype: 'INVESTMENT',
      });
      const goalsAcct = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Goals Reserve',
        type: 'ASSET',
        subtype: 'SAVINGS',
      });
      const equity = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Opening Equity',
        type: 'EQUITY',
        subtype: 'OPENING_BALANCE',
      });
      const cardLiability = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Credit Card',
        type: 'LIABILITY',
        subtype: 'CREDIT_CARD',
      });
      const archivedAsset = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Archived Bank',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      repos.setAccountArchived(archivedAsset.id, true);

      // 2. Reject invalid configurations
      // SUM(target_bps) !== 10_000 (9999 and 10001) -> 422 INVALID_BASIS_POINTS_SUM
      const underSumRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          buckets: [
            { name: 'A', target_bps: 5_000 },
            { name: 'B', target_bps: 4_999 },
          ],
        });
      expect(underSumRes.status).toBe(422);
      expect((underSumRes.body as { error: string }).error).toBe('INVALID_BASIS_POINTS_SUM');

      const overSumRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          buckets: [
            { name: 'A', target_bps: 5_000 },
            { name: 'B', target_bps: 5_001 },
          ],
        });
      expect(overSumRes.status).toBe(422);
      expect((overSumRes.body as { error: string }).error).toBe('INVALID_BASIS_POINTS_SUM');

      // > 20 buckets -> 400 VALIDATION_ERROR
      await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          buckets: Array.from({ length: 21 }, (_, idx) => ({
            name: `Bucket ${idx + 1}`,
            target_bps: idx === 0 ? 10_000 : 0,
          })),
        })
        .expect(400);

      // Duplicate bucket name (case-insensitive) -> 422 DUPLICATE_BUCKET_NAME
      const dupNameRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          buckets: [
            { name: 'Reserva', target_bps: 5_000 },
            { name: '  reserva ', target_bps: 5_000 },
          ],
        });
      expect(dupNameRes.status).toBe(422);
      expect((dupNameRes.body as { error: string }).error).toBe('DUPLICATE_BUCKET_NAME');

      // Duplicate linked_account_id -> 422 DUPLICATE_LINKED_ACCOUNT
      const dupAcctRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          buckets: [
            { name: 'A', target_bps: 5_000, linked_account_id: emergency.id },
            { name: 'B', target_bps: 5_000, linked_account_id: emergency.id },
          ],
        });
      expect(dupAcctRes.status).toBe(422);
      expect((dupAcctRes.body as { error: string }).error).toBe('DUPLICATE_LINKED_ACCOUNT');

      // Non-ASSET linked account -> 422 INVALID_ACCOUNT_TYPE
      const nonAssetRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          buckets: [{ name: 'Bad Link', target_bps: 10_000, linked_account_id: cardLiability.id }],
        });
      expect(nonAssetRes.status).toBe(422);
      expect((nonAssetRes.body as { error: string }).error).toBe('INVALID_ACCOUNT_TYPE');

      // Archived ASSET linked account -> 422 ARCHIVED_ACCOUNT
      const archivedRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          buckets: [{ name: 'Archived Link', target_bps: 10_000, linked_account_id: archivedAsset.id }],
        });
      expect(archivedRes.status).toBe(422);
      expect((archivedRes.body as { error: string }).error).toBe('ARCHIVED_ACCOUNT');

      // 3. Configure valid 50% / 20% / 22% / 8% allocation plan
      const putRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          currency: 'BRL',
          buckets: [
            {
              name: 'Essenciais',
              category: 'ESSENTIALS',
              target_bps: 5_000,
              linked_account_id: checking.id,
            },
            {
              name: 'Reserva de Emergencia',
              category: 'EMERGENCY_RESERVE',
              target_bps: 2_000,
              linked_account_id: emergency.id,
            },
            {
              name: 'Renda Fixa',
              category: 'FIXED_INCOME',
              target_bps: 2_200,
              linked_account_id: fixedIncome.id,
            },
            {
              name: 'Objetivos',
              category: 'GOALS',
              target_bps: 800,
              linked_account_id: goalsAcct.id,
            },
          ],
        })
        .expect(200);

      const configured = putRes.body as {
        buckets: Array<{ id: string; name: string; target_bps: number; actual_cents: number }>;
        summary: { is_configured: boolean; target_bps_total: number; total_allocated_assets_cents: number };
      };
      expect(configured.buckets).toHaveLength(4);
      expect(configured.summary).toEqual(
        expect.objectContaining({
          is_configured: true,
          target_bps_total: 10_000,
          total_allocated_assets_cents: 0,
        }),
      );
      const essentialsId = configured.buckets[0]?.id;
      if (!essentialsId) {
        throw new Error('Expected essentials bucket id');
      }

      // 4. Deposit R$ 1.000,00 into Checking (100% in Essentials -> +5000 bps drift!)
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'deposit-checking-drift')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-01',
          description: 'Deposit checking',
          visibility: 'PRIVATE',
          entries: [
            { account_id: checking.id, amount_cents: 100_000 },
            { account_id: equity.id, amount_cents: -100_000 },
          ],
        })
        .expect(201);

      const driftRes = await request(app)
        .get(`/api/v1/buckets?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const driftBody = driftRes.body as {
        buckets: Array<{
          name: string;
          actual_cents: number;
          actual_bps: number;
          drift_bps: number;
          rebalance_delta_cents: number;
        }>;
        summary: { total_allocated_assets_cents: number; max_abs_drift_bps: number };
      };
      expect(driftBody.summary.total_allocated_assets_cents).toBe(100_000);
      expect(driftBody.summary.max_abs_drift_bps).toBe(5_000);
      expect(driftBody.buckets[0]).toEqual(
        expect.objectContaining({
          name: 'Essenciais',
          actual_cents: 100_000,
          actual_bps: 10_000,
          drift_bps: 5_000,
          rebalance_delta_cents: -50_000,
        }),
      );
      expect(driftBody.buckets.reduce((s, b) => s + b.rebalance_delta_cents, 0)).toBe(0);

      // 5. Atomic replacement preserving Essentials UUID while soft-deactivating removed buckets
      const replacedRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          visibility: 'PRIVATE',
          currency: 'BRL',
          buckets: [
            {
              id: essentialsId,
              name: 'Essenciais Atualizado',
              category: 'ESSENTIALS',
              target_bps: 6_000,
              linked_account_id: checking.id,
            },
            {
              name: 'Reserva Consolidada',
              category: 'EMERGENCY_RESERVE',
              target_bps: 4_000,
              linked_account_id: emergency.id,
            },
          ],
        })
        .expect(200);
      const replacedBuckets = (replacedRes.body as { buckets: Array<{ id: string; name: string }> }).buckets;
      expect(replacedBuckets).toHaveLength(2);
      expect(replacedBuckets[0]?.id).toBe(essentialsId);
      expect(replacedBuckets[0]?.name).toBe('Essenciais Atualizado');
    });
  });

  describe('preview-split & apply-split — Odd-Cent Conservation, Self-Source Folding & Family Idempotency (INV-305..INV-307)', () => {
    it('previews odd cents, folds self-linked source bucket cleanly with zero self-debit, enforces unlinked/no-external errors, and isolates family Idempotency-Keys', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'split.owner@example.com', 'Split Owner');
      const partner = await registerActor(app, 'split.partner@example.com', 'Split Partner');

      const familyWs = repos.createWorkspace({
        name: 'Split Family HQ',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });

      const checking = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Joint Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const fixedAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Joint Fixed Income',
        type: 'ASSET',
        subtype: 'INVESTMENT',
        visibility: 'SHARED',
      });
      const varAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Joint Variable Income',
        type: 'ASSET',
        subtype: 'INVESTMENT',
        visibility: 'SHARED',
      });
      const goalsAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Joint Goals',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'SHARED',
      });

      // 1. Configure buckets where one funded bucket is UNLINKED -> apply-split MUST reject 422 BUCKET_ACCOUNT_UNLINKED
      await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          buckets: [
            { name: 'Checking Bucket', target_bps: 5_000, linked_account_id: checking.id },
            { name: 'Unlinked Bucket', target_bps: 5_000, linked_account_id: null },
          ],
        })
        .expect(200);

      const unlinkedRes = await request(app)
        .post('/api/v1/buckets/apply-split')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'unlinked-split-001')
        .send({
          workspace_id: familyWs.id,
          source_account_id: checking.id,
          total_cents: 100_000,
          effective_date: '2026-03-05',
          visibility: 'SHARED',
        });
      expect(unlinkedRes.status).toBe(422);
      expect((unlinkedRes.body as { error: string }).error).toBe('BUCKET_ACCOUNT_UNLINKED');

      // 2. Single 10_000 bps bucket pointing ONLY to source_account_id -> 422 NO_EXTERNAL_TRANSFER_REQUIRED
      await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          buckets: [{ name: 'All Self', target_bps: 10_000, linked_account_id: checking.id }],
        })
        .expect(200);

      const allSelfRes = await request(app)
        .post('/api/v1/buckets/apply-split')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'all-self-split-001')
        .send({
          workspace_id: familyWs.id,
          source_account_id: checking.id,
          total_cents: 100_000,
          effective_date: '2026-03-05',
          visibility: 'SHARED',
        });
      expect(allSelfRes.status).toBe(422);
      expect((allSelfRes.body as { error: string }).error).toBe('NO_EXTERNAL_TRANSFER_REQUIRED');

      // 3. Configure 50/20/22/8 buckets where 50% links to source `checking` (self-source folding!)
      await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          buckets: [
            { name: 'Essenciais', target_bps: 5_000, linked_account_id: checking.id },
            { name: 'Renda Fixa', target_bps: 2_000, linked_account_id: fixedAcct.id },
            { name: 'Renda Variavel', target_bps: 2_200, linked_account_id: varAcct.id },
            { name: 'Objetivos', target_bps: 800, linked_account_id: goalsAcct.id },
          ],
        })
        .expect(200);

      // Odd-cent preview-split (500_001 -> 250_001, 100_000, 110_000, 40_000)
      const previewRes = await request(app)
        .post('/api/v1/buckets/preview-split')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          total_cents: 500_001,
          visibility: 'SHARED',
        })
        .expect(200);
      const previewAllocs = (
        previewRes.body as { allocations: Array<{ allocated_cents: number }> }
      ).allocations;
      expect(previewAllocs.map((a) => a.allocated_cents)).toEqual([250_001, 100_000, 110_000, 40_000]);
      expect(previewAllocs.reduce((s, a) => s + a.allocated_cents, 0)).toBe(500_001);

      // Missing Idempotency-Key -> 400 VALIDATION_ERROR
      await request(app)
        .post('/api/v1/buckets/apply-split')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          source_account_id: checking.id,
          total_cents: 500_001,
          effective_date: '2026-03-05',
          visibility: 'SHARED',
        })
        .expect(400);

      // 4. Execute apply-split with self-source folding!
      const splitPayload = {
        workspace_id: familyWs.id,
        source_account_id: checking.id,
        total_cents: 500_001,
        effective_date: '2026-03-05',
        description: 'March Salary Split',
        visibility: 'SHARED',
      };
      const sharedSplitKey = 'family-split-key-001';

      const applyRes = await request(app)
        .post('/api/v1/buckets/apply-split')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', sharedSplitKey)
        .send(splitPayload)
        .expect(201);

      const applied = applyRes.body as {
        execution_id: string;
        ledger_transaction_id: string;
        total_cents: number;
        net_transferred_cents: number;
        retained_in_source_cents: number;
        allocations: Array<{
          name: string;
          allocated_cents: number;
          transferred_cents: number;
          retained_in_source: boolean;
        }>;
      };
      expect(applied.total_cents).toBe(500_001);
      expect(applied.retained_in_source_cents).toBe(250_001);
      expect(applied.net_transferred_cents).toBe(250_000);
      expect(applied.allocations[0]).toEqual(
        expect.objectContaining({
          name: 'Essenciais',
          allocated_cents: 250_001,
          transferred_cents: 0,
          retained_in_source: true,
        }),
      );
      expect(applied.allocations.slice(1).map((a) => a.transferred_cents)).toEqual([
        100_000,
        110_000,
        40_000,
      ]);

      // Verify posted ledger transaction has ZERO self-debit and ZERO 0-cent entries, SUM === 0
      const txListRes = await request(app)
        .get(`/api/v1/transactions?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const postedTx = (
        txListRes.body as {
          transactions: Array<{
            id: string;
            entries: Array<{ account_id: string; amount_cents: number }>;
          }>;
        }
      ).transactions.find((t) => t.id === applied.ledger_transaction_id);
      expect(postedTx).toBeDefined();
      expect(postedTx?.entries).toHaveLength(4); // 1 credit on checking + 3 debits on external targets
      expect(postedTx?.entries.every((e) => e.amount_cents !== 0)).toBe(true);
      expect(postedTx?.entries.filter((e) => e.account_id === checking.id)).toEqual([
        expect.objectContaining({ account_id: checking.id, amount_cents: -250_000 }),
      ]);
      expect(postedTx?.entries.reduce((s, e) => s + e.amount_cents, 0)).toBe(0);

      // 5. Exact replay (200 + Idempotency-Replayed: true) and conflict (409)
      const replayRes = await request(app)
        .post('/api/v1/buckets/apply-split')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', sharedSplitKey)
        .send(splitPayload)
        .expect(200);
      expect(replayRes.headers['idempotency-replayed']).toBe('true');
      expect((replayRes.body as { execution_id: string }).execution_id).toBe(applied.execution_id);

      const conflictRes = await request(app)
        .post('/api/v1/buckets/apply-split')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', sharedSplitKey)
        .send({ ...splitPayload, total_cents: 400_000 });
      expect(conflictRes.status).toBe(409);
      expect((conflictRes.body as { error: string }).error).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // 6. Family-safe user-scoped idempotency: Partner reuses SAME Idempotency-Key -> 201 Created!
      const partnerApplyRes = await request(app)
        .post('/api/v1/buckets/apply-split')
        .set('Authorization', `Bearer ${partner.token}`)
        .set('Idempotency-Key', sharedSplitKey)
        .send({ ...splitPayload, total_cents: 100_000, description: 'Partner Bonus Split' })
        .expect(201);
      expect((partnerApplyRes.body as { execution_id: string }).execution_id).not.toBe(
        applied.execution_id,
      );
    });
  });

  describe('GET/POST/PATCH/DELETE /api/v1/goals & M3 Family RBAC/BOLA Matrix (INV-311, INV-312)', () => {
    it('tracks live linked ASSET balance vs manual balance, supports PATCH & soft DELETE, blocks VIEWER writes (403), and enforces stealth 404 on foreign PRIVATE items', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'goals.owner@example.com', 'Owner');
      const partner = await registerActor(app, 'goals.partner@example.com', 'Partner');
      const viewer = await registerActor(app, 'goals.viewer@example.com', 'Viewer');
      const outsider = await registerActor(app, 'goals.outsider@example.com', 'Outsider');

      const familyWs = repos.createWorkspace({
        name: 'Family Goals HQ',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: viewer.userId, role: 'VIEWER' });

      const sharedSavings = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Emergency CDB',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'SHARED',
      });
      const sharedEquity = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Equity',
        type: 'EQUITY',
        subtype: 'OPENING_BALANCE',
        visibility: 'SHARED',
      });
      const partnerPrivateAcct = await createAccount(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Partner Secret Vault',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'PRIVATE',
      });

      // Configure SHARED buckets for owner/family and PRIVATE buckets for partner
      await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          buckets: [{ name: 'Shared Bucket', target_bps: 10_000, linked_account_id: sharedSavings.id }],
        })
        .expect(200);

      const partnerBucketRes = await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'PRIVATE',
          buckets: [
            { name: 'Partner Private Bucket', target_bps: 10_000, linked_account_id: partnerPrivateAcct.id },
          ],
        })
        .expect(200);
      const partnerBucketId = (
        partnerBucketRes.body as { buckets: Array<{ id: string }> }
      ).buckets[0]?.id;
      if (!partnerBucketId) {
        throw new Error('Expected partner private bucket id');
      }

      // 1. Linked ASSET goal computes current_cents live from ledger_entries (INV-311)
      const linkedGoalRes = await request(app)
        .post('/api/v1/goals')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Emergency 6m',
          target_cents: 1_000_000,
          target_date: '2026-12-31',
          monthly_contribution_cents: 100_000,
          linked_account_id: sharedSavings.id,
          visibility: 'SHARED',
        })
        .expect(201);
      const linkedGoalId = (linkedGoalRes.body as { id: string }).id;
      expect((linkedGoalRes.body as { current_cents: number }).current_cents).toBe(0);
      expect((linkedGoalRes.body as { progress_bps: number }).progress_bps).toBe(0);

      // Post ledger deposit of 500_000 -> GET /goals immediately reflects 50% (5_000 bps)
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'goal-live-deposit-001')
        .send({
          workspace_id: familyWs.id,
          effective_date: '2026-03-05',
          description: 'Deposit to emergency fund',
          visibility: 'SHARED',
          entries: [
            { account_id: sharedSavings.id, amount_cents: 500_000 },
            { account_id: sharedEquity.id, amount_cents: -500_000 },
          ],
        })
        .expect(201);

      const goalsLiveRes = await request(app)
        .get(`/api/v1/goals?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const liveGoal = (
        goalsLiveRes.body as {
          goals: Array<{
            id: string;
            current_cents: number;
            remaining_cents: number;
            progress_bps: number;
          }>;
        }
      ).goals.find((g) => g.id === linkedGoalId);
      expect(liveGoal).toEqual(
        expect.objectContaining({
          current_cents: 500_000,
          remaining_cents: 500_000,
          progress_bps: 5_000,
        }),
      );

      // 2. Manual goal + PATCH update + empty PATCH rejection + soft DELETE
      const manualGoalRes = await request(app)
        .post('/api/v1/goals')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Vacation Fund',
          target_cents: 200_000,
          manual_current_cents: 50_000,
          monthly_contribution_cents: 25_000,
          visibility: 'SHARED',
        })
        .expect(201);
      const manualGoalId = (manualGoalRes.body as { id: string }).id;
      expect((manualGoalRes.body as { current_cents: number; progress_bps: number })).toEqual(
        expect.objectContaining({ current_cents: 50_000, progress_bps: 2_500 }),
      );

      // Empty PATCH -> 400 VALIDATION_ERROR
      await request(app)
        .patch(`/api/v1/goals/${manualGoalId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({})
        .expect(400);

      // Valid PATCH updates manual_current_cents & status
      const patchedRes = await request(app)
        .patch(`/api/v1/goals/${manualGoalId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          name: 'Europe Vacation',
          manual_current_cents: 200_000,
          status: 'PAUSED',
        })
        .expect(200);
      expect(patchedRes.body).toEqual(
        expect.objectContaining({
          name: 'Europe Vacation',
          current_cents: 200_000,
          remaining_cents: 0,
          progress_bps: 10_000,
          projection_status: 'COMPLETED',
          status: 'PAUSED',
        }),
      );

      // Soft DELETE -> 200 { id, is_active: false }, hidden from default GET /goals, 404 on repeat
      const delGoalRes = await request(app)
        .delete(`/api/v1/goals/${manualGoalId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(delGoalRes.body).toEqual({ id: manualGoalId, is_active: false });

      const afterDelList = await request(app)
        .get(`/api/v1/goals?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect((afterDelList.body as { goals: Array<{ id: string }> }).goals.map((g) => g.id)).toEqual([
        linkedGoalId,
      ]);

      await request(app)
        .delete(`/api/v1/goals/${manualGoalId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);

      // 3. Partner creates a PRIVATE goal -> OWNER gets stealth 404 on PATCH/DELETE and cannot see it in GET /goals
      const partnerGoalRes = await request(app)
        .post('/api/v1/goals')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Partner Secret Goal',
          target_cents: 300_000,
          linked_account_id: partnerPrivateAcct.id,
          allocation_bucket_id: partnerBucketId,
          visibility: 'PRIVATE',
        })
        .expect(201);
      const partnerGoalId = (partnerGoalRes.body as { id: string }).id;

      await request(app)
        .patch(`/api/v1/goals/${partnerGoalId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ name: 'Hijacked' })
        .expect(404);
      await request(app)
        .delete(`/api/v1/goals/${partnerGoalId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);

      // OWNER cannot link a bucket or goal to Partner's PRIVATE account/bucket (stealth 404)
      await request(app)
        .post('/api/v1/goals')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Stealth Account Probe',
          target_cents: 100_000,
          linked_account_id: partnerPrivateAcct.id,
          visibility: 'SHARED',
        })
        .expect(404);

      // 4. VIEWER blocked with 403 INSUFFICIENT_ROLE on all 5 M3 write endpoints
      await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          buckets: [{ name: 'Blocked', target_bps: 10_000 }],
        })
        .expect(403);

      await request(app)
        .post('/api/v1/buckets/apply-split')
        .set('Authorization', `Bearer ${viewer.token}`)
        .set('Idempotency-Key', 'viewer-blocked-split')
        .send({
          workspace_id: familyWs.id,
          source_account_id: sharedSavings.id,
          total_cents: 10_000,
          effective_date: '2026-03-05',
          visibility: 'SHARED',
        })
        .expect(403);

      await request(app)
        .post('/api/v1/goals')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Blocked Goal',
          target_cents: 100_000,
          visibility: 'SHARED',
        })
        .expect(403);

      await request(app)
        .patch(`/api/v1/goals/${linkedGoalId}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ name: 'Blocked Patch' })
        .expect(403);

      await request(app)
        .delete(`/api/v1/goals/${linkedGoalId}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(403);

      // VIEWER CAN read SHARED buckets, preview-split, and SHARED goals
      await request(app)
        .get(`/api/v1/buckets?workspace_id=${familyWs.id}&visibility=SHARED`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);
      await request(app)
        .post('/api/v1/buckets/preview-split')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ workspace_id: familyWs.id, total_cents: 50_000, visibility: 'SHARED' })
        .expect(200);
      const viewerGoalsRes = await request(app)
        .get(`/api/v1/goals?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);
      expect(
        (viewerGoalsRes.body as { goals: Array<{ id: string }> }).goals.map((g) => g.id),
      ).toEqual([linkedGoalId]);

      // 5. Cross-workspace Outsider receives stealth 404 on M3 endpoints
      await request(app)
        .get(`/api/v1/buckets?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);
      await request(app)
        .get(`/api/v1/goals?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);
      await request(app)
        .patch(`/api/v1/goals/${linkedGoalId}`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .send({ name: 'Cross-WS Attack' })
        .expect(404);
    });
  });
});
