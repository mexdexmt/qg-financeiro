import crypto from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv, type Env } from '../../src/config/env';
import {
  DEMO_PARTNER_EMAIL,
  DEMO_PARTNER_PASSWORD,
  DEMO_USER_EMAIL,
  DEMO_USER_PASSWORD,
  seedDemoRepositories,
} from '../../src/demo-server';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';

const STRONG_PASSWORD = 'Phase12AStrongPass#2026';
const TEST_JWT_SECRET = 'M13Phase7ALivingNotesFamilyInboxSecret!0123456789abcdef';
const TEST_IAM_ENCRYPTION_KEY =
  '1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e';

interface RegisteredUser {
  readonly accessToken: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly email: string;
}

function createHarness() {
  const env: Env = loadEnv({
    ...process.env,
    NODE_ENV: 'test',
    JWT_SECRET: TEST_JWT_SECRET,
    IAM_ENCRYPTION_KEY: TEST_IAM_ENCRYPTION_KEY,
    ALLOW_PUBLIC_REGISTRATION: 'true',
  });
  const repositories: InMemoryM1Repositories = createInMemoryM1Repositories();
  const app: Express = createApp({
    env,
    repositories,
    rateLimits: {
      register: { maxRequests: 100, windowMs: 60_000 },
      loginIp: { maxRequests: 100, windowMs: 60_000 },
      loginEmail: { maxRequests: 100, windowMs: 60_000 },
      preAuthIp: { maxRequests: 5_000, windowMs: 60_000 },
      api: { maxRequests: 5_000, windowMs: 60_000 },
    },
  });

  const registerUser = async (
    email: string,
    displayName = 'QG User',
  ): Promise<RegisteredUser> => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ email, password: STRONG_PASSWORD, display_name: displayName })
      .expect(201);
    return {
      accessToken: res.body.access_token as string,
      userId: res.body.user.id as string,
      workspaceId: res.body.default_workspace.id as string,
      email,
    };
  };

  const createAccount = async (
    token: string,
    payload: {
      workspace_id: string;
      name: string;
      type: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
      subtype: string;
      visibility?: 'PRIVATE' | 'SHARED';
    },
  ): Promise<{ id: string; name: string }> => {
    const res = await request(app)
      .post('/api/v1/accounts')
      .set('Authorization', `Bearer ${token}`)
      .send({ currency: 'BRL', visibility: 'PRIVATE', ...payload })
      .expect(201);
    return res.body as { id: string; name: string };
  };

  const postTx = async (
    token: string,
    payload: {
      workspace_id: string;
      effective_date: string;
      description: string;
      visibility: 'PRIVATE' | 'SHARED';
      entries: Array<{ account_id: string; amount_cents: number; memo?: string | null }>;
    },
  ): Promise<{ id: string }> => {
    const res = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `m13-tx-${crypto.randomUUID()}`)
      .send(payload)
      .expect(201);
    return res.body as { id: string };
  };

  return { app, env, repositories, registerUser, createAccount, postTx };
}

describe('Stage M13 / Phase 7A API — Living Financial Notes & Family Collaborative Review Inbox (INV-1201..INV-1210)', () => {
  it('enforces 401 + Cache-Control: no-store + Pragma: no-cache and Zod .strict() on all 9 Phase 12A endpoints', async () => {
    const { app, registerUser } = createHarness();
    const dummyId = '00000000-0000-4000-8000-000000000001';
    const dummyId2 = '00000000-0000-4000-8000-000000000002';

    const unauthEndpoints: Array<['get' | 'post' | 'put' | 'delete', string]> = [
      ['get', `/api/v1/notes/metric-catalog?workspace_id=${dummyId}`],
      ['post', '/api/v1/notes/resolve-metrics'],
      ['get', `/api/v1/notes/backlinks?workspace_id=${dummyId}&target_type=networth`],
      ['get', `/api/v1/collaboration/review-inbox?workspace_id=${dummyId}`],
      ['put', `/api/v1/collaboration/transactions/${dummyId}/review`],
      ['post', '/api/v1/collaboration/transactions/bulk-review'],
      ['get', `/api/v1/collaboration/transactions/${dummyId}/comments`],
      ['post', `/api/v1/collaboration/transactions/${dummyId}/comments`],
      ['delete', `/api/v1/collaboration/transactions/${dummyId}/comments/${dummyId2}`],
    ];

    for (const [method, url] of unauthEndpoints) {
      const res = await request(app)[method](url).send({});
      expect(res.status).toBe(401);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['pragma']).toBe('no-cache');
    }

    const user = await registerUser('strict@qg.local', 'Strict Owner');

    // Zod .strict() rejects extraneous fields
    await request(app)
      .post('/api/v1/notes/resolve-metrics')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        workspace_id: user.workspaceId,
        scope: 'personal',
        content: '{{networth}}',
        extra_field: true,
      })
      .expect(400);

    await request(app)
      .put(`/api/v1/collaboration/transactions/${dummyId}/review`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        workspace_id: user.workspaceId,
        review_status: 'REVIEWED',
        unexpected: 1,
      })
      .expect(400);

    await request(app)
      .post('/api/v1/collaboration/transactions/bulk-review')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        workspace_id: user.workspaceId,
        transaction_ids: [dummyId],
        review_status: 'REVIEWED',
        extra: 'no',
      })
      .expect(400);

    await request(app)
      .post(`/api/v1/collaboration/transactions/${dummyId}/comments`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        workspace_id: user.workspaceId,
        body: 'Valid comment',
        extra: 'nope',
      })
      .expect(400);

    // Invalid networth backlink with target_id rejected
    await request(app)
      .get(
        `/api/v1/notes/backlinks?workspace_id=${user.workspaceId}&target_type=networth&target_id=${dummyId}`,
      )
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(400);

    // Invalid ownership query param on /api/v1/transactions rejected
    await request(app)
      .get(`/api/v1/transactions?workspace_id=${user.workspaceId}&ownership=invalid_mode`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(400);
  });

  it('resolves Living Financial Notes live metrics with zero-BOLA / zero-IDOR isolation, drift alerts, and automatic soft-synced backlinks (INV-1201, INV-1203, INV-1204)', async () => {
    const { app, repositories, registerUser, createAccount, postTx } = createHarness();
    const owner = await registerUser('owner-notes@qg.local', 'Owner Alice');
    const partner = await registerUser('partner-notes@qg.local', 'Partner Bob');
    const outsider = await registerUser('outsider-notes@qg.local', 'Outsider Eve');

    // Create FAMILY workspace with owner + partner
    const famRes = await request(app)
      .post('/api/v1/families')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        name: 'Família Living',
        default_currency: 'BRL',
        settings: {
          share_accounts: true,
          share_goals: true,
          share_notes: true,
          share_cards: true,
          members_can_edit_plans: true,
        },
        initial_invites: [],
        initial_setup: {
          create_shared_accounts: false,
          bucket_preset: 'none',
          custom_buckets: [],
          initial_goal: null,
          initial_plan_note: null,
        },
      })
      .expect(201);
    const familyWsId = famRes.body.workspace.id as string;
    repositories.setWorkspaceMember({
      workspaceId: familyWsId,
      userId: partner.userId,
      role: 'PARTNER',
      status: 'ACTIVE',
    });

    // Shared & Private accounts inside family workspace + outsider account in outsider's workspace
    const sharedChecking = await createAccount(owner.accessToken, {
      workspace_id: familyWsId,
      name: 'Conta Conjunta',
      type: 'ASSET',
      subtype: 'CHECKING',
      visibility: 'SHARED',
    });
    const ownerPrivateVault = await createAccount(owner.accessToken, {
      workspace_id: familyWsId,
      name: 'Reserva Secreta Alice',
      type: 'ASSET',
      subtype: 'SAVINGS',
      visibility: 'PRIVATE',
    });
    const sharedEquity = await createAccount(owner.accessToken, {
      workspace_id: familyWsId,
      name: 'Saldo Inicial Família',
      type: 'EQUITY',
      subtype: 'OPENING_BALANCE',
      visibility: 'SHARED',
    });
    const privateEquity = await createAccount(owner.accessToken, {
      workspace_id: familyWsId,
      name: 'Saldo Inicial Alice',
      type: 'EQUITY',
      subtype: 'OPENING_BALANCE',
      visibility: 'PRIVATE',
    });
    const outsiderAccount = await createAccount(outsider.accessToken, {
      workspace_id: outsider.workspaceId,
      name: 'Conta Eve',
      type: 'ASSET',
      subtype: 'CHECKING',
      visibility: 'PRIVATE',
    });

    await postTx(owner.accessToken, {
      workspace_id: familyWsId,
      effective_date: '2026-06-01',
      description: 'Aporte Família',
      visibility: 'SHARED',
      entries: [
        { account_id: sharedChecking.id, amount_cents: 1_000_000 },
        { account_id: sharedEquity.id, amount_cents: -1_000_000 },
      ],
    });
    await postTx(owner.accessToken, {
      workspace_id: familyWsId,
      effective_date: '2026-06-01',
      description: 'Reserva Privada Alice',
      visibility: 'PRIVATE',
      entries: [
        { account_id: ownerPrivateVault.id, amount_cents: 5_000_000 },
        { account_id: privateEquity.id, amount_cents: -5_000_000 },
      ],
    });

    // Configure SHARED buckets where bucket 1 has strong negative drift (-5000 bps)
    const bucketsPut = await request(app)
      .put('/api/v1/buckets')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        workspace_id: familyWsId,
        visibility: 'SHARED',
        buckets: [
          {
            name: 'Reserva Emergência',
            category: 'EMERGENCY_RESERVE',
            target_bps: 5000,
            linked_account_id: null,
            sort_order: 0,
          },
          {
            name: 'Caixa Operacional',
            category: 'ESSENTIALS',
            target_bps: 5000,
            linked_account_id: sharedChecking.id,
            sort_order: 1,
          },
        ],
      })
      .expect(200);
    const driftingBucketId = (
      bucketsPut.body.buckets as Array<{ id: string; name: string }>
    ).find((b) => b.name === 'Reserva Emergência')!.id;

    // 1. Metric catalog respects scope: 'family' excludes owner's PRIVATE account
    const famCatalogRes = await request(app)
      .get(`/api/v1/notes/metric-catalog?workspace_id=${familyWsId}&scope=family`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);
    expect(famCatalogRes.body.networth.primary_cents).toBe(1_000_000);
    expect(
      (famCatalogRes.body.accounts as Array<{ target_id: string }>).some(
        (a) => a.target_id === ownerPrivateVault.id,
      ),
    ).toBe(false);

    // Personal scope inside family workspace includes owner's PRIVATE account
    const personalCatalogRes = await request(app)
      .get(`/api/v1/notes/metric-catalog?workspace_id=${familyWsId}&scope=personal`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);
    expect(personalCatalogRes.body.networth.primary_cents).toBe(6_000_000);
    expect(
      (personalCatalogRes.body.accounts as Array<{ target_id: string }>).some(
        (a) => a.target_id === ownerPrivateVault.id,
      ),
    ).toBe(true);

    // 2. Resolve metrics in family scope: PRIVATE account, outsider account, and nonexistent UUID ALL resolve identically to RESTRICTED
    const missingUuid = '99999999-9999-4999-8999-999999999999';
    const resolveRes = await request(app)
      .post('/api/v1/notes/resolve-metrics')
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .send({
        workspace_id: familyWsId,
        scope: 'family',
        content: [
          `Caixa {{account:${sharedChecking.id}}}`,
          `Balde {{bucket:${driftingBucketId}}}`,
          `Patrimônio {{networth}}`,
          `Privado {{account:${ownerPrivateVault.id}}}`,
          `Externo {{account:${outsiderAccount.id}}}`,
          `Inexistente {{account:${missingUuid}}}`,
        ].join('\n'),
      })
      .expect(200);

    const byToken = new Map<string, Record<string, unknown>>(
      (resolveRes.body.metrics as Array<Record<string, unknown>>).map((m) => [
        m['token'] as string,
        m,
      ]),
    );

    expect(byToken.get(`{{account:${sharedChecking.id}}}`)).toMatchObject({
      status: 'RESOLVED',
      label: 'Conta Conjunta',
      primary_cents: 1_000_000,
    });
    expect(byToken.get(`{{bucket:${driftingBucketId}}}`)).toMatchObject({
      status: 'RESOLVED',
      drift_bps: -5000,
      health: 'CRITICAL',
    });
    expect(byToken.get('{{networth}}')).toMatchObject({
      status: 'RESOLVED',
      primary_cents: 1_000_000,
    });

    // Zero-oracle parity: PRIVATE-in-family, cross-workspace, and unknown UUIDs return identical RESTRICTED shape
    for (const secretId of [ownerPrivateVault.id, outsiderAccount.id, missingUuid]) {
      expect(byToken.get(`{{account:${secretId}}}`)).toMatchObject({
        status: 'RESTRICTED',
        label: null,
        primary_cents: null,
        currency: null,
      });
    }

    // Stale drift alert emitted for the drifting bucket
    expect(resolveRes.body.stale_alerts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'BUCKET_NEGATIVE_DRIFT',
          severity: 'CRITICAL',
          target_id: driftingBucketId,
        }),
      ]),
    );

    // 3. Automatic backlinks lifecycle on create -> update -> delete + visibility isolation
    const familyNoteRes = await request(app)
      .post('/api/v1/notes')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        workspace_id: familyWsId,
        scope: 'family',
        source_type: 'plan',
        horizon: '1y',
        title: 'Plano Conjunto Vivo',
        content: `Acompanhar {{account:${sharedChecking.id}}} e {{networth}}.`,
      })
      .expect(201);
    const familyNoteId = familyNoteRes.body.id as string;

    // Personal-scoped note mentioning sharedChecking must NOT appear in partner's backlinks
    await request(app)
      .post('/api/v1/notes')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        workspace_id: familyWsId,
        scope: 'personal',
        source_type: 'free',
        title: 'Anotação Privada Alice',
        content: `Nota privada citando {{account:${sharedChecking.id}}}.`,
      })
      .expect(201);

    const partnerBacklinks = await request(app)
      .get(
        `/api/v1/notes/backlinks?workspace_id=${familyWsId}&target_type=account&target_id=${sharedChecking.id}`,
      )
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(200);
    expect(partnerBacklinks.body.backlinks).toHaveLength(1);
    expect(partnerBacklinks.body.backlinks[0].id).toBe(familyNoteId);

    const ownerBacklinks = await request(app)
      .get(
        `/api/v1/notes/backlinks?workspace_id=${familyWsId}&target_type=account&target_id=${sharedChecking.id}`,
      )
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);
    expect(ownerBacklinks.body.backlinks).toHaveLength(2);

    // Updating note content drops account reference and adds bucket reference (soft-deactivate, zero DELETE)
    await request(app)
      .patch(`/api/v1/notes/${familyNoteId}`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        content: `Agora acompanhando apenas {{bucket:${driftingBucketId}}}.`,
      })
      .expect(200);

    const afterUpdateAcct = await request(app)
      .get(
        `/api/v1/notes/backlinks?workspace_id=${familyWsId}&target_type=account&target_id=${sharedChecking.id}`,
      )
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(200);
    expect(afterUpdateAcct.body.backlinks).toHaveLength(0);

    const afterUpdateBucket = await request(app)
      .get(
        `/api/v1/notes/backlinks?workspace_id=${familyWsId}&target_type=bucket&target_id=${driftingBucketId}`,
      )
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(200);
    expect(afterUpdateBucket.body.backlinks).toHaveLength(1);

    // Soft-deleting the note clears its backlink
    await request(app)
      .delete(`/api/v1/notes/${familyNoteId}`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);

    const afterDeleteBucket = await request(app)
      .get(
        `/api/v1/notes/backlinks?workspace_id=${familyWsId}&target_type=bucket&target_id=${driftingBucketId}`,
      )
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(200);
    expect(afterDeleteBucket.body.backlinks).toHaveLength(0);

    // Outsider gets stealth 404 on catalog, resolve-metrics, and backlinks
    await request(app)
      .get(`/api/v1/notes/metric-catalog?workspace_id=${familyWsId}&scope=family`)
      .set('Authorization', `Bearer ${outsider.accessToken}`)
      .expect(404);
    await request(app)
      .post('/api/v1/notes/resolve-metrics')
      .set('Authorization', `Bearer ${outsider.accessToken}`)
      .send({ workspace_id: familyWsId, scope: 'family', content: '{{networth}}' })
      .expect(404);
    await request(app)
      .get(`/api/v1/notes/backlinks?workspace_id=${familyWsId}&target_type=networth`)
      .set('Authorization', `Bearer ${outsider.accessToken}`)
      .expect(404);
  });

  it('enforces 3-way ownership filters, Review Inbox triage, bulk confirm, comments, reactions, CWE-1236, RBAC & stealth 404 (INV-1206..INV-1208)', async () => {
    const { app, repositories, registerUser, createAccount, postTx } = createHarness();
    const owner = await registerUser('owner-inbox@qg.local', 'Alice Owner');
    const partner = await registerUser('partner-inbox@qg.local', 'Bob Partner');
    const viewer = await registerUser('viewer-inbox@qg.local', 'Carol Viewer');
    const outsider = await registerUser('outsider-inbox@qg.local', 'Eve Outsider');

    const famWs = repositories.createWorkspace({
      name: 'Família Inbox',
      type: 'FAMILY',
      ownerUserId: owner.userId,
    });
    repositories.setWorkspaceMember({
      workspaceId: famWs.id,
      userId: partner.userId,
      role: 'PARTNER',
      status: 'ACTIVE',
    });
    repositories.setWorkspaceMember({
      workspaceId: famWs.id,
      userId: viewer.userId,
      role: 'VIEWER',
      status: 'ACTIVE',
    });

    const sharedChecking = await createAccount(owner.accessToken, {
      workspace_id: famWs.id,
      name: 'Conta Conjunta',
      type: 'ASSET',
      subtype: 'CHECKING',
      visibility: 'SHARED',
    });
    const sharedExpense = await createAccount(owner.accessToken, {
      workspace_id: famWs.id,
      name: 'Despesas Casa',
      type: 'EXPENSE',
      subtype: 'OPERATING_EXPENSE',
      visibility: 'SHARED',
    });
    const ownerPrivateChecking = await createAccount(owner.accessToken, {
      workspace_id: famWs.id,
      name: 'Conta Pessoal Alice',
      type: 'ASSET',
      subtype: 'CHECKING',
      visibility: 'PRIVATE',
    });
    const ownerPrivateExpense = await createAccount(owner.accessToken, {
      workspace_id: famWs.id,
      name: 'Gastos Pessoais Alice',
      type: 'EXPENSE',
      subtype: 'OPERATING_EXPENSE',
      visibility: 'PRIVATE',
    });

    // 3 transactions: owner SHARED, partner SHARED, owner PRIVATE
    const ownerSharedTx = await postTx(owner.accessToken, {
      workspace_id: famWs.id,
      effective_date: '2026-06-05',
      description: 'Condomínio Junho',
      visibility: 'SHARED',
      entries: [
        { account_id: sharedExpense.id, amount_cents: 120_000 },
        { account_id: sharedChecking.id, amount_cents: -120_000 },
      ],
    });
    const partnerSharedTx = await postTx(partner.accessToken, {
      workspace_id: famWs.id,
      effective_date: '2026-06-06',
      description: 'Farmácia Central',
      visibility: 'SHARED',
      entries: [
        { account_id: sharedExpense.id, amount_cents: 24_500 },
        { account_id: sharedChecking.id, amount_cents: -24_500 },
      ],
    });
    const ownerPrivateTx = await postTx(owner.accessToken, {
      workspace_id: famWs.id,
      effective_date: '2026-06-07',
      description: 'Presente Surpresa Bob',
      visibility: 'PRIVATE',
      entries: [
        { account_id: ownerPrivateExpense.id, amount_cents: 45_000 },
        { account_id: ownerPrivateChecking.id, amount_cents: -45_000 },
      ],
    });

    // 1. Ownership filters on GET /api/v1/transactions (zero PRIVATE leakage!)
    const partnerViewingPartner = await request(app)
      .get(`/api/v1/transactions?workspace_id=${famWs.id}&ownership=partner`)
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(200);
    expect(
      (partnerViewingPartner.body.transactions as Array<{ id: string }>).map((t) => t.id),
    ).toEqual([ownerSharedTx.id]); // Owner's PRIVATE tx strictly hidden!

    const partnerViewingMine = await request(app)
      .get(`/api/v1/transactions?workspace_id=${famWs.id}&ownership=mine`)
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(200);
    expect(
      (partnerViewingMine.body.transactions as Array<{ id: string }>).map((t) => t.id),
    ).toEqual([partnerSharedTx.id]);

    const ownerViewingMine = await request(app)
      .get(`/api/v1/transactions?workspace_id=${famWs.id}&ownership=mine`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);
    expect(
      new Set((ownerViewingMine.body.transactions as Array<{ id: string }>).map((t) => t.id)),
    ).toEqual(new Set([ownerSharedTx.id, ownerPrivateTx.id]));

    // 2. Partner posts a QUESTION comment with CWE-1236 formula payload + auto_flag_on_question=true
    const commentRes = await request(app)
      .post(`/api/v1/collaboration/transactions/${partnerSharedTx.id}/comments`)
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .send({
        workspace_id: famWs.id,
        body: '=CMD|calc! Dividimos 50/50 essa farmácia?',
        reaction_tag: 'QUESTION',
        auto_flag_on_question: true,
      })
      .expect(201);
    const partnerCommentId = commentRes.body.comment.id as string;
    expect(commentRes.body.comment.body).not.toMatch(/^[=+\-@]/);
    expect(commentRes.body.review.review_status).toBe('FLAGGED');

    // VIEWER can read shared comment thread (200) and inbox (200), but gets 403 on all mutations
    const viewerThread = await request(app)
      .get(`/api/v1/collaboration/transactions/${partnerSharedTx.id}/comments`)
      .set('Authorization', `Bearer ${viewer.accessToken}`)
      .expect(200);
    expect(viewerThread.body.comments).toHaveLength(1);
    expect(viewerThread.body.comments[0].can_delete).toBe(false);

    await request(app)
      .put(`/api/v1/collaboration/transactions/${partnerSharedTx.id}/review`)
      .set('Authorization', `Bearer ${viewer.accessToken}`)
      .send({ workspace_id: famWs.id, review_status: 'REVIEWED' })
      .expect(403);
    await request(app)
      .post('/api/v1/collaboration/transactions/bulk-review')
      .set('Authorization', `Bearer ${viewer.accessToken}`)
      .send({
        workspace_id: famWs.id,
        transaction_ids: [partnerSharedTx.id],
        review_status: 'REVIEWED',
      })
      .expect(403);
    await request(app)
      .post(`/api/v1/collaboration/transactions/${partnerSharedTx.id}/comments`)
      .set('Authorization', `Bearer ${viewer.accessToken}`)
      .send({ workspace_id: famWs.id, body: 'Viewer comment blocked' })
      .expect(403);
    await request(app)
      .delete(
        `/api/v1/collaboration/transactions/${partnerSharedTx.id}/comments/${partnerCommentId}`,
      )
      .set('Authorization', `Bearer ${viewer.accessToken}`)
      .expect(403);

    // 3. Partner cannot touch owner's PRIVATE tx (stealth 404); owner cannot assign PRIVATE tx to partner (422 VISIBILITY_MISMATCH)
    await request(app)
      .put(`/api/v1/collaboration/transactions/${ownerPrivateTx.id}/review`)
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .send({ workspace_id: famWs.id, review_status: 'REVIEWED' })
      .expect(404);
    await request(app)
      .get(`/api/v1/collaboration/transactions/${ownerPrivateTx.id}/comments`)
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(404);
    await request(app)
      .put(`/api/v1/collaboration/transactions/${ownerPrivateTx.id}/review`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        workspace_id: famWs.id,
        review_status: 'NEEDS_REVIEW',
        assigned_to_user_id: partner.userId,
      })
      .expect(422);

    // Assigning outsider to SHARED tx fails with 422 ASSIGNEE_NOT_FOUND
    await request(app)
      .put(`/api/v1/collaboration/transactions/${ownerSharedTx.id}/review`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        workspace_id: famWs.id,
        review_status: 'NEEDS_REVIEW',
        assigned_to_user_id: outsider.userId,
      })
      .expect(422);

    // Owner posts a comment on ownerSharedTx; partner gets 403 trying to delete owner's comment; owner CAN moderate partner's comment
    const ownerCommentRes = await request(app)
      .post(`/api/v1/collaboration/transactions/${ownerSharedTx.id}/comments`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        workspace_id: famWs.id,
        body: 'Condomínio conferido com boleto.',
        reaction_tag: 'HOUSEHOLD_EXPENSE',
      })
      .expect(201);
    const ownerCommentId = ownerCommentRes.body.comment.id as string;

    await request(app)
      .delete(
        `/api/v1/collaboration/transactions/${ownerSharedTx.id}/comments/${ownerCommentId}`,
      )
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(403);

    await request(app)
      .delete(
        `/api/v1/collaboration/transactions/${partnerSharedTx.id}/comments/${partnerCommentId}`,
      )
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);

    // Soft-deleted comment disappears from thread
    const afterDelThread = await request(app)
      .get(`/api/v1/collaboration/transactions/${partnerSharedTx.id}/comments`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);
    expect(afterDelThread.body.comments).toHaveLength(0);

    // 4. Bulk review confirms both shared transactions atomically
    const bulkRes = await request(app)
      .post('/api/v1/collaboration/transactions/bulk-review')
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .send({
        workspace_id: famWs.id,
        transaction_ids: [ownerSharedTx.id, partnerSharedTx.id],
        review_status: 'REVIEWED',
      })
      .expect(200);
    expect(bulkRes.body).toMatchObject({
      workspace_id: famWs.id,
      review_status: 'REVIEWED',
      updated_count: 2,
    });

    // Review inbox summary reflects updated states for partner (strictly 2 shared txs, 0 private leakage)
    const inboxRes = await request(app)
      .get(`/api/v1/collaboration/review-inbox?workspace_id=${famWs.id}&status=ALL`)
      .set('Authorization', `Bearer ${partner.accessToken}`)
      .expect(200);
    expect(inboxRes.body.summary).toMatchObject({
      needs_review_count: 0,
      flagged_count: 0,
      reviewed_count: 2,
      commented_count: 1,
    });
    expect(inboxRes.body.members).toHaveLength(3);

    // Outsider gets stealth 404 on inbox
    await request(app)
      .get(`/api/v1/collaboration/review-inbox?workspace_id=${famWs.id}`)
      .set('Authorization', `Bearer ${outsider.accessToken}`)
      .expect(404);
  });

  it('seedDemoRepositories() surfaces live Living Financial Notes chips, backlinks, and Family Review Inbox data', async () => {
    const demoEnv = loadEnv({
      ...process.env,
      NODE_ENV: 'development',
      JWT_SECRET: TEST_JWT_SECRET,
      IAM_ENCRYPTION_KEY: TEST_IAM_ENCRYPTION_KEY,
    });
    const seeded = await seedDemoRepositories(demoEnv);
    const demoApp = createApp({
      env: demoEnv,
      repositories: seeded.repositories,
      openFinanceProviders: seeded.openFinanceProviders,
    });

    const ownerLogin = await request(demoApp)
      .post('/api/v1/auth/login')
      .send({ email: DEMO_USER_EMAIL, password: DEMO_USER_PASSWORD })
      .expect(200);
    const ownerToken = ownerLogin.body.access_token as string;

    const partnerLogin = await request(demoApp)
      .post('/api/v1/auth/login')
      .send({ email: DEMO_PARTNER_EMAIL, password: DEMO_PARTNER_PASSWORD })
      .expect(200);
    const partnerToken = partnerLogin.body.access_token as string;

    // 1. Personal 1y Plan note resolves live tokens & has active networth backlinks
    const notesRes = await request(demoApp)
      .get(`/api/v1/notes?workspace_id=${seeded.workspaceId}&source_type=plan&horizon=1y`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const plan1y = (notesRes.body.items as Array<{ content: string }>)[0]!;
    expect(plan1y.content).toContain('{{networth}}');

    const resolved = await request(demoApp)
      .post('/api/v1/notes/resolve-metrics')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: seeded.workspaceId,
        scope: 'personal',
        content: plan1y.content,
      })
      .expect(200);
    expect((resolved.body.metrics as Array<{ status: string }>).length).toBeGreaterThanOrEqual(3);
    expect(
      (resolved.body.metrics as Array<{ status: string }>).every((m) => m.status === 'RESOLVED'),
    ).toBe(true);

    const networthBacklinks = await request(demoApp)
      .get(`/api/v1/notes/backlinks?workspace_id=${seeded.workspaceId}&target_type=networth`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect(networthBacklinks.body.backlinks.length).toBeGreaterThanOrEqual(1);

    // 2. Family Review Inbox exposes FLAGGED + NEEDS_REVIEW + REVIEWED items and partner comments
    const famInbox = await request(demoApp)
      .get(`/api/v1/collaboration/review-inbox?workspace_id=${seeded.familyWorkspaceId}&status=ALL`)
      .set('Authorization', `Bearer ${partnerToken}`)
      .expect(200);
    expect(famInbox.body.summary.flagged_count).toBeGreaterThanOrEqual(1);
    expect(famInbox.body.summary.needs_review_count).toBeGreaterThanOrEqual(1);
    expect(famInbox.body.summary.reviewed_count).toBeGreaterThanOrEqual(1);
    expect(famInbox.body.summary.commented_count).toBeGreaterThanOrEqual(2);
  });
});
