import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgPhase12APass#2026';
const PG_JWT_SECRET = 'PgPhase7ALivingNotesFamilyInboxSecret!0123456789abcdef';
const PG_IAM_ENCRYPTION_KEY =
  '3f4e5d6c7b8a9012b1c2d3e4f5a607183f4e5d6c7b8a9012b1c2d3e4f5a60718';

// Skip cleanly during Docker-free local `npm test`; execute live against PG16 in CI `postgres-integration`.
const describePg =
  TEST_DATABASE_URL !== undefined && TEST_DATABASE_URL.length > 0 ? describe : describe.skip;

interface PgErrorShape {
  readonly code?: string;
  readonly message?: string;
}

const PHASE7A_TABLES = [
  'financial_note_references',
  'transaction_reviews',
  'transaction_comments',
] as const;

async function expectPgRejection(
  fn: () => Promise<unknown>,
  allowedCodes: readonly string[],
): Promise<PgErrorShape> {
  let caught: unknown;
  try {
    await fn();
  } catch (err: unknown) {
    caught = err;
  }

  expect(caught).toBeDefined();
  const pgErr = caught as PgErrorShape;
  expect(allowedCodes).toContain(pgErr.code);
  return pgErr;
}

describePg('PostgreSQL 16 Real Integration Suite — Phase 7A / Stage 12A Living Notes & Family Review Inbox (Migration 014, INV-1201..INV-1208)', () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;
  const runSuffix = crypto.randomUUID().slice(0, 8);

  beforeAll(() => {
    if (TEST_DATABASE_URL === undefined || TEST_DATABASE_URL.length === 0) {
      throw new Error('TEST_DATABASE_URL must be defined for PostgreSQL integration tests');
    }

    pool = new Pool({
      connectionString: TEST_DATABASE_URL,
      max: 10,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
    });

    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: TEST_DATABASE_URL,
      ALLOW_PUBLIC_REGISTRATION: 'true',
      JWT_SECRET: PG_JWT_SECRET,
      IAM_ENCRYPTION_KEY: PG_IAM_ENCRYPTION_KEY,
    });
    app = createApp({
      env,
      repositories: createPgM1Repositories(pool),
      rateLimits: {
        register: { maxRequests: 100, windowMs: 60_000 },
        loginIp: { maxRequests: 100, windowMs: 60_000 },
        loginEmail: { maxRequests: 100, windowMs: 60_000 },
        preAuthIp: { maxRequests: 5_000, windowMs: 60_000 },
        api: { maxRequests: 5_000, windowMs: 60_000 },
      },
    });
  });

  afterAll(async () => {
    if (pool !== undefined) {
      await pool.end();
    }
  });

  it('rejects DELETE and TRUNCATE on all 3 Migration 014 tables as least-privilege qg_app (PG 42501)', async () => {
    for (const table of PHASE7A_TABLES) {
      await expectPgRejection(
        () => pool.query(`DELETE FROM public.${table} WHERE false`),
        ['42501'],
      );
      await expectPgRejection(
        () => pool.query(`TRUNCATE TABLE public.${table}`),
        ['42501'],
      );
    }
  });

  it('persists Living Notes backlinks, zero-BOLA resolver, Family Review Inbox, ownership filters, comments, soft-delete, and audit actions end-to-end on PG16', async () => {
    const ownerRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `pg13-owner-${runSuffix}@qg.local`,
        password: STRONG_PASSWORD,
        display_name: 'PG Owner',
      })
      .expect(201);
    const ownerToken = ownerRes.body.access_token as string;
    const ownerId = ownerRes.body.user.id as string;

    const partnerRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `pg13-partner-${runSuffix}@qg.local`,
        password: STRONG_PASSWORD,
        display_name: 'PG Partner',
      })
      .expect(201);
    const partnerToken = partnerRes.body.access_token as string;
    const partnerEmail = `pg13-partner-${runSuffix}@qg.local`;

    // Create FAMILY workspace & invite partner
    const famRes = await request(app)
      .post('/api/v1/families')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: `PG Família ${runSuffix}`,
        default_currency: 'BRL',
        settings: {
          share_accounts: true,
          share_goals: true,
          share_notes: true,
          share_cards: true,
          members_can_edit_plans: true,
        },
        initial_invites: [{ email: partnerEmail, role: 'PARTNER', expires_in_hours: 48 }],
        initial_setup: {
          create_shared_accounts: true,
          bucket_preset: 'none',
          custom_buckets: [],
          initial_goal: null,
          initial_plan_note: null,
        },
      })
      .expect(201);
    const familyWsId = famRes.body.workspace.id as string;
    const inviteToken = famRes.body.invites[0].invite_token as string;

    await request(app)
      .post('/api/v1/families/join')
      .set('Authorization', `Bearer ${partnerToken}`)
      .send({ token: inviteToken })
      .expect(200);

    const acctsRes = await request(app)
      .get(`/api/v1/accounts?workspace_id=${familyWsId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const checking = (acctsRes.body.accounts as Array<{ id: string; type: string }>).find(
      (a) => a.type === 'ASSET',
    )!;
    const expense = (acctsRes.body.accounts as Array<{ id: string; type: string }>).find(
      (a) => a.type === 'EXPENSE',
    )!;

    // Create private account for owner inside family workspace
    const privateAcctRes = await request(app)
      .post('/api/v1/accounts')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: familyWsId,
        name: 'Cofre Privado PG',
        type: 'ASSET',
        subtype: 'SAVINGS',
        currency: 'BRL',
        visibility: 'PRIVATE',
      })
      .expect(201);
    const privateAcctId = privateAcctRes.body.id as string;

    // 1. Living Financial Note creates active backlink rows, updates soft-deactivate old ones
    const noteRes = await request(app)
      .post('/api/v1/notes')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: familyWsId,
        scope: 'family',
        source_type: 'plan',
        horizon: '1y',
        title: 'Plano PG Vivo',
        content: `Saldo em {{account:${checking.id}}} e {{networth}}.`,
      })
      .expect(201);
    const noteId = noteRes.body.id as string;

    const backlinksRes = await request(app)
      .get(
        `/api/v1/notes/backlinks?workspace_id=${familyWsId}&target_type=account&target_id=${checking.id}`,
      )
      .set('Authorization', `Bearer ${partnerToken}`)
      .expect(200);
    expect(backlinksRes.body.backlinks).toHaveLength(1);
    expect(backlinksRes.body.backlinks[0].id).toBe(noteId);

    // Zero-BOLA check: PRIVATE account resolves strictly to RESTRICTED in family scope
    const resolveRes = await request(app)
      .post('/api/v1/notes/resolve-metrics')
      .set('Authorization', `Bearer ${partnerToken}`)
      .send({
        workspace_id: familyWsId,
        scope: 'family',
        content: `{{account:${checking.id}}} {{account:${privateAcctId}}}`,
      })
      .expect(200);
    expect(resolveRes.body.metrics[0].status).toBe('RESOLVED');
    expect(resolveRes.body.metrics[1]).toMatchObject({
      status: 'RESTRICTED',
      label: null,
      primary_cents: null,
    });

    // Update note removes account link via UPDATE is_active = false (zero SQL DELETE)
    await request(app)
      .patch(`/api/v1/notes/${noteId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ content: 'Apenas {{networth}} agora.' })
      .expect(200);

    const afterUpd = await request(app)
      .get(
        `/api/v1/notes/backlinks?workspace_id=${familyWsId}&target_type=account&target_id=${checking.id}`,
      )
      .set('Authorization', `Bearer ${partnerToken}`)
      .expect(200);
    expect(afterUpd.body.backlinks).toHaveLength(0);

    // 2. Family Review Inbox, ownership=partner, comments & soft-delete on PG16
    const txRes = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${partnerToken}`)
      .set('Idempotency-Key', `pg13-tx-${runSuffix}`)
      .send({
        workspace_id: familyWsId,
        effective_date: '2026-06-12',
        description: 'Supermercado PG',
        visibility: 'SHARED',
        entries: [
          { account_id: expense.id, amount_cents: 55_000 },
          { account_id: checking.id, amount_cents: -55_000 },
        ],
      })
      .expect(201);
    const txId = txRes.body.id as string;

    const ownerPartnerFilter = await request(app)
      .get(`/api/v1/transactions?workspace_id=${familyWsId}&ownership=partner`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((ownerPartnerFilter.body.transactions as Array<{ id: string }>).map((t) => t.id)).toEqual([
      txId,
    ]);

    const commentRes = await request(app)
      .post(`/api/v1/collaboration/transactions/${txId}/comments`)
      .set('Authorization', `Bearer ${partnerToken}`)
      .send({
        workspace_id: familyWsId,
        body: 'Dividir 50/50 na revisão da casa?',
        reaction_tag: 'QUESTION',
        auto_flag_on_question: true,
      })
      .expect(201);
    const commentId = commentRes.body.comment.id as string;
    expect(commentRes.body.review.review_status).toBe('FLAGGED');

    await request(app)
      .post('/api/v1/collaboration/transactions/bulk-review')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: familyWsId,
        transaction_ids: [txId],
        review_status: 'REVIEWED',
      })
      .expect(200);

    await request(app)
      .delete(`/api/v1/collaboration/transactions/${txId}/comments/${commentId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    // Verify all 3 new audit actions persisted cleanly in security_audit_logs
    const auditRes = await pool.query<{ action: string }>(
      `SELECT DISTINCT action
         FROM public.security_audit_logs
        WHERE action IN (
          'TRANSACTION_REVIEW_UPDATED',
          'TRANSACTION_COMMENT_CREATED',
          'TRANSACTION_COMMENT_DELETED'
        )
          AND user_id IN ($1, $2)`,
      [ownerId, partnerRes.body.user.id],
    );
    expect(auditRes.rows.map((r) => r.action).sort()).toEqual([
      'TRANSACTION_COMMENT_CREATED',
      'TRANSACTION_COMMENT_DELETED',
      'TRANSACTION_REVIEW_UPDATED',
    ]);
  });
});
