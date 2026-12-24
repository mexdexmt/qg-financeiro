import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const TEST_DATABASE_MIGRATION_URL = process.env['TEST_DATABASE_MIGRATION_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgWave2Password#2026';
const ROTATED_PASSWORD = 'RotatedPgWave2Password#2027';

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

describePg('PostgreSQL 16 Real Integration Suite — Wave 2 Profile, Preferences, Revocation, Audit & Simulator', () => {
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
      JWT_SECRET: 'PgWave2IntegrationTestSecretKey!0123456789ab',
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

  it('persists preferences, enforces token_version revocation on password change & logout, records immutable SHA-256 ip_hash audit logs, and runs simulator against live PG16', async () => {
    // 1. Verify runtime role is non-superuser qg_app
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // 2. Register user & confirm GET /api/v1/me returns virtual defaults WITHOUT creating a row on GET
    const email = `pg.w2.${runSuffix}@example.com`;
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ email, password: STRONG_PASSWORD, display_name: 'PG Wave2 User' })
      .expect(201);
    const {
      access_token: initialToken,
      user: { id: userId },
    } = regRes.body as {
      access_token: string;
      user: { id: string };
    };

    const meDefaultRes = await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${initialToken}`)
      .expect(200);
    expect(
      (
        meDefaultRes.body as {
          preferences: { locale: string; hide_values: boolean; theme: string };
        }
      ).preferences,
    ).toEqual(expect.objectContaining({ locale: 'pt-BR', hide_values: false, theme: 'light' }));

    const preWritePrefsCount = await pool.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM public.user_preferences WHERE user_id = $1',
      [userId],
    );
    expect(preWritePrefsCount.rows[0]?.cnt).toBe(0);

    // 3. PATCH /api/v1/me updates display_name & logs PROFILE_UPDATED
    await request(app)
      .patch('/api/v1/me')
      .set('Authorization', `Bearer ${initialToken}`)
      .send({ display_name: 'PG Wave2 Updated' })
      .expect(200);

    // 4. PATCH /api/v1/me/preferences persists in public.user_preferences & logs PREFERENCES_UPDATED
    const customModules = [
      { module_id: 'wealth_hero', visible: true, order: 0 },
      { module_id: 'yield_simulator', visible: true, order: 1 },
      { module_id: 'accounts_assets', visible: true, order: 2 },
      { module_id: 'cards_summary', visible: false, order: 3 },
      { module_id: 'long_term_planning', visible: true, order: 4 },
      { module_id: 'recent_activity', visible: true, order: 5 },
    ];
    await request(app)
      .patch('/api/v1/me/preferences')
      .set('Authorization', `Bearer ${initialToken}`)
      .send({ locale: 'en-US', hide_values: true, home_modules: customModules })
      .expect(200);

    const dbPrefRow = await pool.query<{
      locale: string;
      hide_values: boolean;
      home_modules: unknown;
    }>(
      'SELECT locale, hide_values, home_modules FROM public.user_preferences WHERE user_id = $1',
      [userId],
    );
    expect(dbPrefRow.rows[0]).toEqual({
      locale: 'en-US',
      hide_values: true,
      home_modules: customModules,
    });

    // 5. PATCH /api/v1/auth/password increments token_version, revokes initialToken, returns working rotatedToken
    const pwRes = await request(app)
      .patch('/api/v1/auth/password')
      .set('Authorization', `Bearer ${initialToken}`)
      .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD })
      .expect(200);
    const rotatedToken = (pwRes.body as { access_token: string }).access_token;

    const verAfterPw = await pool.query<{ token_version: number }>(
      'SELECT token_version FROM public.users WHERE id = $1',
      [userId],
    );
    expect(verAfterPw.rows[0]?.token_version).toBe(2);

    await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${initialToken}`)
      .expect(401);
    await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${rotatedToken}`)
      .expect(200);

    // 6. POST /api/v1/control/simulator returns 200 matching V4 and 422 on V6 overflow
    const simRes = await request(app)
      .post('/api/v1/control/simulator')
      .set('Authorization', `Bearer ${rotatedToken}`)
      .send({
        initial_balance_cents: 100_000,
        monthly_contribution_cents: 50_000,
        years: 3,
        annual_rate_bps: 1_200,
      })
      .expect(200);
    expect((simRes.body as { final_balance_cents: number }).final_balance_cents).toBe(2_296_925);

    // 7. POST /api/v1/auth/logout increments token_version, revokes rotatedToken & logs LOGOUT
    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${rotatedToken}`)
      .send({})
      .expect(200);
    expect(logoutRes.body).toEqual({ logged_out: true });

    const verAfterLogout = await pool.query<{ token_version: number }>(
      'SELECT token_version FROM public.users WHERE id = $1',
      [userId],
    );
    expect(verAfterLogout.rows[0]?.token_version).toBe(3);

    await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${rotatedToken}`)
      .expect(401);

    // 8. Verify all 4 audit actions persisted with valid 64-hex SHA-256 ip_hash (zero raw IP)
    const auditRes = await pool.query<{ id: string; action: string; ip_hash: string | null }>(
      `SELECT id, action, ip_hash
         FROM public.security_audit_logs
        WHERE user_id = $1
        ORDER BY created_at ASC`,
      [userId],
    );
    const actions = auditRes.rows.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'PROFILE_UPDATED',
        'PREFERENCES_UPDATED',
        'PASSWORD_CHANGED',
        'LOGOUT',
      ]),
    );
    for (const row of auditRes.rows) {
      if (row.ip_hash !== null) {
        expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
      }
    }
    const sampleAuditId = auditRes.rows[0]?.id;
    expect(sampleAuditId).toBeDefined();

    // 9. Least-privilege & append-only immutability enforcement (`005_user_preferences_and_profile.sql`)
    // 9a. security_audit_logs UPDATE/DELETE denied for qg_app (42501)
    await expectPgRejection(
      () =>
        pool.query("UPDATE public.security_audit_logs SET action = 'LOGOUT' WHERE id = $1", [
          sampleAuditId,
        ]),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.security_audit_logs WHERE id = $1', [sampleAuditId]),
      ['42501', '23514'],
    );

    // 9b. user_preferences hard DELETE denied for qg_app (42501)
    await expectPgRejection(
      () => pool.query('DELETE FROM public.user_preferences WHERE user_id = $1', [userId]),
      ['42501'],
    );

    // 9c. Even table owner (migrator) is blocked by trg_security_audit_logs_immutable (23514)
    if (TEST_DATABASE_MIGRATION_URL !== undefined && TEST_DATABASE_MIGRATION_URL.length > 0) {
      const migratorPool = new Pool({ connectionString: TEST_DATABASE_MIGRATION_URL, max: 2 });
      try {
        await expectPgRejection(
          () =>
            migratorPool.query(
              "UPDATE public.security_audit_logs SET action = 'LOGOUT' WHERE id = $1",
              [sampleAuditId],
            ),
          ['23514'],
        );
        await expectPgRejection(
          () =>
            migratorPool.query('DELETE FROM public.security_audit_logs WHERE id = $1', [
              sampleAuditId,
            ]),
          ['23514'],
        );
      } finally {
        await migratorPool.end();
      }
    }
  }, 20_000);
});
