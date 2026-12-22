import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const TEST_DATABASE_MIGRATION_URL = process.env['TEST_DATABASE_MIGRATION_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgM3IntegrationPassword#2026';

// Skip cleanly during Docker-free local `npm test`; execute in CI `postgres-integration` job.
const describePg =
  TEST_DATABASE_URL !== undefined && TEST_DATABASE_URL.length > 0 ? describe : describe.skip;

interface PgErrorShape {
  readonly code?: string;
  readonly message?: string;
}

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

describePg('PostgreSQL 16 Real Integration Suite — Stage M3 Allocation Buckets, Split Concurrency & Savings Goals', () => {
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
      JWT_SECRET: 'PgM3IntegrationTestSecretKey!0123456789abcdef',
    });

    app = createApp({
      env,
      repositories: createPgM1Repositories(pool),
      checkDb: async () => {
        await pool.query('SELECT 1 AS ok');
        return true;
      },
      rateLimits: {
        register: { maxRequests: 100, windowMs: 60_000 },
        loginIp: { maxRequests: 100, windowMs: 60_000 },
        loginEmail: { maxRequests: 100, windowMs: 60_000 },
        preAuthIp: { maxRequests: 500, windowMs: 60_000 },
        api: { maxRequests: 500, windowMs: 60_000 },
      },
    });
  });

  afterAll(async () => {
    if (pool !== undefined) {
      await pool.end();
    }
  });

  it('executes full PG16 M3 lifecycle: least-privilege grants & triggers, PUT /buckets, 5-way concurrent apply-split race, zero-drift verification, and POST/PATCH/DELETE /goals', async () => {
    // 1. Verify runtime role is non-superuser qg_app
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // 2. Register user & create funded Checking source + 3 target ASSET accounts + LIABILITY account
    const email = `pg.m3.${runSuffix}@example.com`;
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ email, password: STRONG_PASSWORD, display_name: 'PG M3 Owner' })
      .expect(201);
    const {
      access_token: token,
      user: { id: userId },
      default_workspace: { id: wsId },
    } = regRes.body as {
      access_token: string;
      user: { id: string };
      default_workspace: { id: string };
    };

    const createAcct = async (
      name: string,
      type: 'ASSET' | 'EQUITY' | 'LIABILITY',
      subtype: string,
    ): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${token}`)
        .send({ workspace_id: wsId, name, type, subtype, visibility: 'PRIVATE' })
        .expect(201);
      return (res.body as { id: string }).id;
    };

    const checkingId = await createAcct('PG M3 Checking', 'ASSET', 'CHECKING');
    const emergencyId = await createAcct('PG M3 Emergency', 'ASSET', 'SAVINGS');
    const fixedId = await createAcct('PG M3 Fixed Income', 'ASSET', 'INVESTMENT');
    const variableId = await createAcct('PG M3 Variable Income', 'ASSET', 'INVESTMENT');
    const equityId = await createAcct('PG M3 Equity', 'EQUITY', 'OPENING_BALANCE');
    const liabilityId = await createAcct('PG M3 Liability', 'LIABILITY', 'CREDIT_CARD');

    // Fund Checking with R$ 10.000,00
    await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `pg-m3-seed-${runSuffix}`)
      .send({
        workspace_id: wsId,
        effective_date: '2026-03-01',
        description: 'Seed checking',
        visibility: 'PRIVATE',
        entries: [
          { account_id: checkingId, amount_cents: 1_000_000 },
          { account_id: equityId, amount_cents: -1_000_000 },
        ],
      })
      .expect(201);

    // 3. Configure 50% / 30% / 20% buckets linked to the 3 external ASSET accounts
    const putBucketsRes = await request(app)
      .put('/api/v1/buckets')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workspace_id: wsId,
        visibility: 'PRIVATE',
        currency: 'BRL',
        buckets: [
          {
            name: 'Emergency Reserve',
            category: 'EMERGENCY_RESERVE',
            target_bps: 5_000,
            linked_account_id: emergencyId,
          },
          {
            name: 'Fixed Income',
            category: 'FIXED_INCOME',
            target_bps: 3_000,
            linked_account_id: fixedId,
          },
          {
            name: 'Variable Income',
            category: 'VARIABLE_INCOME',
            target_bps: 2_000,
            linked_account_id: variableId,
          },
        ],
      })
      .expect(200);
    const emergencyBucketId = (
      putBucketsRes.body as { buckets: Array<{ id: string }> }
    ).buckets[0]?.id;
    if (!emergencyBucketId) {
      throw new Error('Expected emergency bucket id');
    }

    // 4. 5-way concurrent duplicate POST /api/v1/buckets/apply-split (`Promise.all`)
    //    MUST yield 1x 201 + 4x 200 Idempotency-Replayed: true with ZERO 25P02 / 42501 / 500!
    const splitKey = `pg-m3-split-race-${runSuffix}`;
    const splitPayload = {
      workspace_id: wsId,
      source_account_id: checkingId,
      total_cents: 500_000,
      effective_date: '2026-03-05',
      description: 'PG16 Concurrent Salary Allocation',
      visibility: 'PRIVATE',
    };

    const splitResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/v1/buckets/apply-split')
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', splitKey)
          .send(splitPayload),
      ),
    );

    const splitStatuses = splitResponses.map((r) => r.status);
    expect(splitStatuses.every((s) => s === 201 || s === 200)).toBe(true);
    expect(splitStatuses.filter((s) => s === 201)).toHaveLength(1);
    expect(splitStatuses.filter((s) => s === 200)).toHaveLength(4);

    const executionIds = new Set(
      splitResponses.map((r) => (r.body as { execution_id: string }).execution_id),
    );
    expect(executionIds.size).toBe(1);
    const executionId = [...executionIds][0];

    for (const res of splitResponses) {
      if (res.status === 200) {
        expect(res.headers['idempotency-replayed']).toBe('true');
      }
    }

    const execCountRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.bucket_split_executions WHERE id = $1`,
      [executionId],
    );
    expect(execCountRes.rows[0]?.cnt).toBe(1);

    // 5. Live PG16 GET /api/v1/buckets shows exact 0 drift after 50/30/20 split of 500_000
    const liveBucketsRes = await request(app)
      .get(`/api/v1/buckets?workspace_id=${wsId}&visibility=PRIVATE`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const liveBuckets = liveBucketsRes.body as {
      buckets: Array<{ actual_cents: number; drift_bps: number; rebalance_delta_cents: number }>;
      summary: { total_allocated_assets_cents: number; max_abs_drift_bps: number };
    };
    expect(liveBuckets.summary.total_allocated_assets_cents).toBe(500_000);
    expect(liveBuckets.summary.max_abs_drift_bps).toBe(0);
    expect(liveBuckets.buckets.map((b) => b.actual_cents)).toEqual([250_000, 150_000, 100_000]);
    expect(liveBuckets.buckets.every((b) => b.drift_bps === 0 && b.rebalance_delta_cents === 0)).toBe(
      true,
    );

    // 6. Live PG16 POST / PATCH / DELETE /api/v1/goals (linked to Emergency ASSET holding 250_000)
    const createGoalRes = await request(app)
      .post('/api/v1/goals')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workspace_id: wsId,
        name: 'PG Emergency Goal',
        target_cents: 1_000_000,
        target_date: '2026-12-31',
        monthly_contribution_cents: 100_000,
        allocation_bucket_id: emergencyBucketId,
        linked_account_id: emergencyId,
        visibility: 'PRIVATE',
      })
      .expect(201);
    const goalId = (createGoalRes.body as { id: string }).id;
    expect(createGoalRes.body).toEqual(
      expect.objectContaining({
        current_cents: 250_000,
        remaining_cents: 750_000,
        progress_bps: 2_500,
      }),
    );

    const patchGoalRes = await request(app)
      .patch(`/api/v1/goals/${goalId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        target_cents: 500_000,
        monthly_contribution_cents: 125_000,
      })
      .expect(200);
    expect(patchGoalRes.body).toEqual(
      expect.objectContaining({
        current_cents: 250_000,
        remaining_cents: 250_000,
        progress_bps: 5_000,
      }),
    );

    // 7. DB-level least-privilege & trigger assertions (`004_m3_buckets_and_goals.sql`)
    // 7a. bucket_split_executions is append-only (qg_app denied with 42501)
    await expectPgRejection(
      () =>
        pool.query('UPDATE public.bucket_split_executions SET total_cents = 1 WHERE id = $1', [
          executionId,
        ]),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.bucket_split_executions WHERE id = $1', [executionId]),
      ['42501', '23514'],
    );

    // 7b. Hard DELETE on allocation_buckets & savings_goals denied for qg_app (42501)
    await expectPgRejection(
      () =>
        pool.query('DELETE FROM public.allocation_buckets WHERE id = $1', [emergencyBucketId]),
      ['42501'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.savings_goals WHERE id = $1', [goalId]),
      ['42501'],
    );

    // 7c. Trigger trg_allocation_buckets_validate_account blocks linking LIABILITY account (23514)
    await expectPgRejection(
      () =>
        pool.query(
          `INSERT INTO public.allocation_buckets (
             workspace_id, owner_user_id, name, category, target_bps, currency,
             linked_account_id, visibility, is_active, sort_order
           )
           VALUES ($1, $2, $3, 'CUSTOM', 1000, 'BRL', $4, 'PRIVATE', true, 99)`,
          [wsId, userId, `bad-liab-bucket-${runSuffix}`, liabilityId],
        ),
      ['23514'],
    );

    // 7d. If migrator URL is available (CI), verify immutability trigger also blocks table owner (23514)
    if (TEST_DATABASE_MIGRATION_URL !== undefined && TEST_DATABASE_MIGRATION_URL.length > 0) {
      const migratorPool = new Pool({ connectionString: TEST_DATABASE_MIGRATION_URL, max: 2 });
      try {
        await expectPgRejection(
          () =>
            migratorPool.query(
              'UPDATE public.bucket_split_executions SET total_cents = 1 WHERE id = $1',
              [executionId],
            ),
          ['23514'],
        );
        await expectPgRejection(
          () =>
            migratorPool.query('DELETE FROM public.bucket_split_executions WHERE id = $1', [
              executionId,
            ]),
          ['23514'],
        );
      } finally {
        await migratorPool.end();
      }
    }

    // 8. HTTP soft-delete on savings_goals succeeds cleanly as least-privilege qg_app!
    const softDeleteGoalRes = await request(app)
      .delete(`/api/v1/goals/${goalId}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(softDeleteGoalRes.body).toEqual({ id: goalId, is_active: false });

    const goalsAfterDel = await request(app)
      .get(`/api/v1/goals?workspace_id=${wsId}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((goalsAfterDel.body as { count: number }).count).toBe(0);
  }, 20_000);
});
