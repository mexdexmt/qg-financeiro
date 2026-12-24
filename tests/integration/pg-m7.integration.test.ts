import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgPhase3BPassword#2026';

// Skip cleanly during Docker-free local `npm test`; execute live against PG16 in CI `postgres-integration`.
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

describePg('PostgreSQL 16 Real Integration Suite — Phase 3B Card Skins, Invoices, Containment & Credit Exit Plans', () => {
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
      JWT_SECRET: 'PgPhase3BIntegrationSecretKey!0123456789abcdef',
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

  it('enforces migration 008 least-privilege grants, card appearance, horizontal invoices, containment/exit plans, card notes & audit logs on real PG16', async () => {
    // 1. Verify runtime role is non-superuser qg_app
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // 2. Register Owner and create starter accounts + credit card
    const emailA = `pg.p3b.owner.${runSuffix}@example.com`;
    const regA = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: emailA, password: STRONG_PASSWORD, display_name: 'PG Phase3B Owner' })
      .expect(201);

    const {
      access_token: tokenA,
      user: { id: userAId },
      default_workspace: { id: personalWsId },
    } = regA.body as {
      access_token: string;
      user: { id: string };
      default_workspace: { id: string };
    };

    const expRes = await request(app)
      .post('/api/v1/accounts')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        workspace_id: personalWsId,
        name: 'PG Card Expenses',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      })
      .expect(201);
    const expenseAcctId = (expRes.body as { id: string }).id;

    const cardRes = await request(app)
      .post('/api/v1/cards')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        workspace_id: personalWsId,
        name: 'PG Primary Card',
        last_four: '1234',
        credit_limit_cents: 1_000_000,
        closing_day: 10,
        due_day: 17,
        visibility: 'PRIVATE',
        auto_create_account: true,
      })
      .expect(201);
    const cardId = (cardRes.body as { id: string }).id;

    // 3. PATCH /api/v1/cards/:cardId/appearance -> persists skin & last_four in PG16
    const appearRes = await request(app)
      .patch(`/api/v1/cards/${cardId}/appearance`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ skin: 'qg_orange', last_four: '4829' })
      .expect(200);
    expect(appearRes.body).toEqual(
      expect.objectContaining({ id: cardId, skin: 'qg_orange', last_four: '4829' }),
    );

    const cardDbRow = await pool.query<{ skin: string; last_four: string }>(
      'SELECT skin, last_four FROM public.credit_cards WHERE id = $1',
      [cardId],
    );
    expect(cardDbRow.rows[0]?.skin).toBe('qg_orange');
    expect(cardDbRow.rows[0]?.last_four).toBe('4829');

    // 4. Post 3-installment purchase (300_000 = 100_000 x 3 across 2026-04..2026-06) & verify GET /cards/invoices
    await request(app)
      .post(`/api/v1/cards/${cardId}/purchases`)
      .set('Authorization', `Bearer ${tokenA}`)
      .set('Idempotency-Key', `pg-p3b-purchase-${runSuffix}`)
      .send({
        description: 'PG Laptop 3x',
        purchase_date: '2026-04-05',
        total_cents: 300_000,
        installment_count: 3,
        expense_account_id: expenseAcctId,
      })
      .expect(201);

    const invoicesRes = await request(app)
      .get(`/api/v1/cards/invoices?workspace_id=${personalWsId}&from_month=2026-04&months=6`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const invoicesBody = invoicesRes.body as {
      months_count: number;
      invoices: Array<{ month: string; total_cents: number; per_card: Array<{ skin: string }> }>;
    };
    expect(invoicesBody.months_count).toBe(6);
    expect(invoicesBody.invoices[0]?.month).toBe('2026-04');
    expect(invoicesBody.invoices[0]?.total_cents).toBe(100_000);
    expect(invoicesBody.invoices[0]?.per_card[0]?.skin).toBe('qg_orange');

    // 5. PUT & GET /api/v1/cards/containment-plan
    const contRes = await request(app)
      .put('/api/v1/cards/containment-plan')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        workspace_id: personalWsId,
        visibility: 'PRIVATE',
        month: '2026-04',
        global_monthly_ceiling_cents: 99_999,
        card_ceilings: [{ card_id: cardId, monthly_ceiling_cents: 99_999 }],
      })
      .expect(200);
    const containmentPlanId = (contRes.body as { plan: { id: string } }).plan.id;
    expect(
      (contRes.body as { evaluation: { global_status: string; remaining_global_cents: number } })
        .evaluation,
    ).toEqual(expect.objectContaining({ global_status: 'EXCEEDED', remaining_global_cents: -1 }));

    const getContRes = await request(app)
      .get(`/api/v1/cards/containment-plan?workspace_id=${personalWsId}&month=2026-04`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect((getContRes.body as { is_configured: boolean }).is_configured).toBe(true);

    // 6. PUT & GET /api/v1/cards/credit-exit-plan
    const exitRes = await request(app)
      .put('/api/v1/cards/credit-exit-plan')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        workspace_id: personalWsId,
        visibility: 'PRIVATE',
        monthly_credit_cap_cents: 50_000,
        target_months: 6,
        start_month: '2026-04',
      })
      .expect(200);
    const exitPlanId = (exitRes.body as { plan: { id: string } }).plan.id;
    expect(
      (exitRes.body as { evaluation: { summary: { plan_status: string } } }).evaluation.summary
        .plan_status,
    ).toBe('COMPROMISED');

    const getExitRes = await request(app)
      .get(`/api/v1/cards/credit-exit-plan?workspace_id=${personalWsId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect((getExitRes.body as { is_configured: boolean }).is_configured).toBe(true);

    // 7. POST & GET /api/v1/notes?source_type=card sync
    await request(app)
      .post('/api/v1/notes')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        workspace_id: personalWsId,
        scope: 'personal',
        source_type: 'card',
        source_id: cardId,
        note_date: '2026-04-06',
        title: 'PG Card Note',
        content: 'Monitorar limite mensal do cartão principal.',
      })
      .expect(201);

    const cardNotesRes = await request(app)
      .get(`/api/v1/notes?source_type=card&source_id=${cardId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect((cardNotesRes.body as { total: number }).total).toBe(1);

    // 8. Least-privilege qg_app grants: hard DELETE blocked (42501) on BOTH new tables
    await expectPgRejection(
      () =>
        pool.query('DELETE FROM public.credit_containment_plans WHERE id = $1', [
          containmentPlanId,
        ]),
      ['42501'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.credit_exit_plans WHERE id = $1', [exitPlanId]),
      ['42501'],
    );

    // 9. Verify all 3 new Phase 3B security_audit_logs actions persisted with valid 64-hex ip_hash
    const auditRes = await pool.query<{ action: string; ip_hash: string | null }>(
      `SELECT action, ip_hash
         FROM public.security_audit_logs
        WHERE user_id = $1`,
      [userAId],
    );
    const recordedActions = auditRes.rows.map((r) => r.action);
    expect(recordedActions).toEqual(
      expect.arrayContaining([
        'CARD_APPEARANCE_UPDATED',
        'CONTAINMENT_PLAN_UPDATED',
        'CREDIT_EXIT_PLAN_UPDATED',
      ]),
    );
    for (const row of auditRes.rows) {
      if (row.ip_hash !== null) {
        expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  }, 20_000);
});
