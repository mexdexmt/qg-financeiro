import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const TEST_DATABASE_MIGRATION_URL = process.env['TEST_DATABASE_MIGRATION_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgPhase2Password#2026';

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

describePg('PostgreSQL 16 Real Integration Suite — Phase 2 Family Workspaces, Invites & Hardened Statement Imports', () => {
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
      JWT_SECRET: 'PgPhase2IntegrationTestSecretKey!0123456789ab',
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

  it('executes full PG16 Phase 2 lifecycle: Family invite/accept/role/revoke, 5-way concurrent import commit race, DB triggers, least-privilege grants & audit logs', async () => {
    // 1. Verify runtime role is non-superuser qg_app
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // 2. Register Owner (User A) and Partner (User B)
    const emailA = `pg.p2.owner.${runSuffix}@example.com`;
    const emailB = `pg.p2.partner.${runSuffix}@example.com`;
    const regA = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: emailA, password: STRONG_PASSWORD, display_name: 'PG Phase2 Owner' })
      .expect(201);
    const regB = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: emailB, password: STRONG_PASSWORD, display_name: 'PG Phase2 Partner' })
      .expect(201);

    const {
      access_token: tokenA,
      user: { id: userAId },
      default_workspace: { id: personalWsAId },
    } = regA.body as {
      access_token: string;
      user: { id: string };
      default_workspace: { id: string };
    };
    const {
      access_token: tokenB,
      user: { id: userBId },
    } = regB.body as {
      access_token: string;
      user: { id: string };
    };

    // 3. DB trigger trg_workspace_invitations_validate blocks inserting invite into PERSONAL workspace (23514)
    await expectPgRejection(
      () =>
        pool.query(
          `INSERT INTO public.workspace_invitations (
             workspace_id, invited_by_user_id, invitee_email, role, token_hash, expires_at
           )
           VALUES ($1, $2, $3, 'PARTNER', $4, now() + interval '1 day')`,
          [personalWsAId, userAId, emailB, 'b'.repeat(64)],
        ),
      ['23514'],
    );

    // 4. Create FAMILY workspace -> invite User B -> verify SHA-256 token_hash only -> accept -> role update -> revoke
    const wsRes = await request(app)
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: `PG Family ${runSuffix}`, default_currency: 'BRL' })
      .expect(201);
    const familyWsId = (wsRes.body as { workspace: { id: string } }).workspace.id;

    const invRes = await request(app)
      .post(`/api/v1/workspaces/${familyWsId}/invites`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: emailB, role: 'PARTNER', expires_in_hours: 48 })
      .expect(201);
    const { invite: createdInvite, invite_token: rawInviteToken } = invRes.body as {
      invite: { id: string };
      invite_token: string;
    };

    // Confirm DB stores SHA-256 hex token_hash, never raw token
    const invRow = await pool.query<{ token_hash: string }>(
      'SELECT token_hash FROM public.workspace_invitations WHERE id = $1',
      [createdInvite.id],
    );
    const expectedHash = crypto.createHash('sha256').update(rawInviteToken, 'utf8').digest('hex');
    expect(invRow.rows[0]?.token_hash).toBe(expectedHash);

    // Hard DELETE on workspace_invitations denied for qg_app (42501)
    await expectPgRejection(
      () => pool.query('DELETE FROM public.workspace_invitations WHERE id = $1', [createdInvite.id]),
      ['42501'],
    );

    await request(app)
      .post('/api/v1/workspaces/invites/accept')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ token: rawInviteToken })
      .expect(200);

    await request(app)
      .patch(`/api/v1/workspaces/${familyWsId}/members/${userBId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ role: 'VIEWER' })
      .expect(200);

    await request(app)
      .delete(`/api/v1/workspaces/${familyWsId}/members/${userBId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    // Revoked member immediately locked out (404)
    await request(app)
      .get(`/api/v1/workspaces/${familyWsId}/members`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);

    // 5. Statement Import + 5-way concurrent duplicate POST /imports/commit race (`Promise.all`)
    const createAcct = async (
      name: string,
      type: 'ASSET' | 'INCOME' | 'EXPENSE',
      subtype: string,
    ): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ workspace_id: familyWsId, name, type, subtype, visibility: 'SHARED' })
        .expect(201);
      return (res.body as { id: string }).id;
    };

    const checkingId = await createAcct('PG P2 Checking', 'ASSET', 'CHECKING');
    const incomeId = await createAcct('PG P2 Income', 'INCOME', 'SALARY');
    const expenseId = await createAcct('PG P2 Expense', 'EXPENSE', 'OPERATING_EXPENSE');

    const csvContent = [
      'Data;Descricao;Valor',
      '15/03/2026;Supermercado PG;-250,00',
      '16/03/2026;Salario PG;5.000,00',
    ].join('\n');

    const previewRes = await request(app)
      .post('/api/v1/imports/preview')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        workspace_id: familyWsId,
        target_account_id: checkingId,
        format: 'CSV',
        content: csvContent,
      })
      .expect(200);

    const previewRows = (
      previewRes.body as {
        rows: Array<{
          external_fingerprint: string;
          effective_date: string;
          amount_cents: number;
          description: string;
        }>;
      }
    ).rows;
    expect(previewRows).toHaveLength(2);

    const commitKey = `pg-p2-import-race-${runSuffix}`;
    const commitPayload = {
      workspace_id: familyWsId,
      target_account_id: checkingId,
      default_income_account_id: incomeId,
      default_expense_account_id: expenseId,
      visibility: 'SHARED',
      format: 'CSV',
      filename: 'extrato-pg16.csv',
      rows: previewRows,
    };

    const raceResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/v1/imports/commit')
          .set('Authorization', `Bearer ${tokenA}`)
          .set('Idempotency-Key', commitKey)
          .send(commitPayload),
      ),
    );

    const statuses = raceResponses.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 200)).toBe(true);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(4);

    const batchIds = new Set(raceResponses.map((r) => (r.body as { batch_id: string }).batch_id));
    expect(batchIds.size).toBe(1);
    const batchId = [...batchIds][0];

    for (const res of raceResponses) {
      if (res.status === 200) {
        expect(res.headers['idempotency-replayed']).toBe('true');
      }
    }

    // Confirm strictly 1 batch, 2 imported rows, and exact balance (+475_000)
    const batchCount = await pool.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM public.statement_import_batches WHERE id = $1',
      [batchId],
    );
    expect(batchCount.rows[0]?.cnt).toBe(1);

    const rowRes = await pool.query<{ id: string }>(
      'SELECT id FROM public.imported_statement_rows WHERE batch_id = $1',
      [batchId],
    );
    expect(rowRes.rows).toHaveLength(2);
    const sampleImportedRowId = rowRes.rows[0]?.id;

    const balRes = await request(app)
      .get(`/api/v1/accounts/${checkingId}/balance`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect((balRes.body as { balance_cents: number }).balance_cents).toBe(475_000);

    // 6. Append-only immutability on statement_import_batches & imported_statement_rows
    await expectPgRejection(
      () =>
        pool.query("UPDATE public.statement_import_batches SET filename = 'x.csv' WHERE id = $1", [
          batchId,
        ]),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.statement_import_batches WHERE id = $1', [batchId]),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () =>
        pool.query('UPDATE public.imported_statement_rows SET amount_cents = 1 WHERE id = $1', [
          sampleImportedRowId,
        ]),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () =>
        pool.query('DELETE FROM public.imported_statement_rows WHERE id = $1', [
          sampleImportedRowId,
        ]),
      ['42501', '23514'],
    );

    if (TEST_DATABASE_MIGRATION_URL !== undefined && TEST_DATABASE_MIGRATION_URL.length > 0) {
      const migratorPool = new Pool({ connectionString: TEST_DATABASE_MIGRATION_URL, max: 2 });
      try {
        await expectPgRejection(
          () =>
            migratorPool.query(
              "UPDATE public.statement_import_batches SET filename = 'x.csv' WHERE id = $1",
              [batchId],
            ),
          ['23514'],
        );
        await expectPgRejection(
          () =>
            migratorPool.query('DELETE FROM public.imported_statement_rows WHERE id = $1', [
              sampleImportedRowId,
            ]),
          ['23514'],
        );
      } finally {
        await migratorPool.end();
      }
    }

    // 7. Verify Phase 2 security_audit_logs actions persisted with 64-hex ip_hash
    const auditRes = await pool.query<{ action: string; ip_hash: string | null }>(
      `SELECT action, ip_hash
         FROM public.security_audit_logs
        WHERE user_id = ANY($1::uuid[])`,
      [[userAId, userBId]],
    );
    const recordedActions = auditRes.rows.map((r) => r.action);
    expect(recordedActions).toEqual(
      expect.arrayContaining([
        'WORKSPACE_CREATED',
        'WORKSPACE_INVITE_CREATED',
        'WORKSPACE_INVITE_ACCEPTED',
        'WORKSPACE_MEMBER_UPDATED',
        'WORKSPACE_MEMBER_REVOKED',
        'STATEMENT_IMPORTED',
      ]),
    );
    for (const row of auditRes.rows) {
      if (row.ip_hash !== null) {
        expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  }, 20_000);
});
