import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const TEST_DATABASE_MIGRATION_URL = process.env['TEST_DATABASE_MIGRATION_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgM2IntegrationPassword#2026';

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

describePg('PostgreSQL 16 Real Integration Suite — Stage M2 Cards, Installments, Concurrency & Forecast', () => {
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
      JWT_SECRET: 'PgM2IntegrationTestSecretKey!0123456789abcdef',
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

  it('executes full PG16 M2 lifecycle: card provisioning, 5-way concurrent duplicate purchase & payment, credit-limit race, least-privilege triggers, and 12-month cash-flow forecast', async () => {
    // 1. Verify runtime role is non-superuser qg_app
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // 2. Register user & create funded Checking (ASSET), Equity, and Electronics (EXPENSE)
    const email = `pg.m2.${runSuffix}@example.com`;
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ email, password: STRONG_PASSWORD, display_name: 'PG M2 Owner' })
      .expect(201);
    const {
      access_token: token,
      default_workspace: { id: wsId },
    } = regRes.body as {
      access_token: string;
      default_workspace: { id: string };
    };

    const createAcct = async (
      name: string,
      type: 'ASSET' | 'EQUITY' | 'EXPENSE',
      subtype: string,
    ): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${token}`)
        .send({ workspace_id: wsId, name, type, subtype, visibility: 'PRIVATE' })
        .expect(201);
      return (res.body as { id: string }).id;
    };

    const checkingId = await createAcct('PG M2 Checking', 'ASSET', 'CHECKING');
    const equityId = await createAcct('PG M2 Opening', 'EQUITY', 'OPENING_BALANCE');
    const expenseId = await createAcct('PG M2 Electronics', 'EXPENSE', 'OPERATING_EXPENSE');

    // Seed R$ 10.000,00 liquid balance
    await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `pg-m2-seed-${runSuffix}`)
      .send({
        workspace_id: wsId,
        effective_date: '2026-01-01',
        description: 'Initial balance',
        visibility: 'PRIVATE',
        entries: [
          { account_id: checkingId, amount_cents: 1_000_000 },
          { account_id: equityId, amount_cents: -1_000_000 },
        ],
      })
      .expect(201);

    // 3. Provision credit card with auto_create_account (closing_day=31, due_day=10, limit=500_000)
    const cardRes = await request(app)
      .post('/api/v1/cards')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workspace_id: wsId,
        name: 'PG M2 Visa Black',
        last_four: '7744',
        currency: 'BRL',
        credit_limit_cents: 500_000,
        closing_day: 31,
        due_day: 10,
        visibility: 'PRIVATE',
        auto_create_account: true,
      })
      .expect(201);
    const cardId = (cardRes.body as { id: string }).id;

    // 4. 5-way concurrent duplicate purchase (`Promise.all`) -> 1x 201 + 4x 200 Idempotency-Replayed: true, zero 25P02!
    const purchaseKey = `pg-m2-purch-race-${runSuffix}`;
    const purchasePayload = {
      description: 'Workstation 3x',
      purchase_date: '2026-01-15',
      total_cents: 100_000,
      installment_count: 3,
      expense_account_id: expenseId,
      remainder_strategy: 'FIRST',
    };

    const purchaseResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/v1/cards/${cardId}/purchases`)
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', purchaseKey)
          .send(purchasePayload),
      ),
    );

    const purchaseStatuses = purchaseResponses.map((r) => r.status);
    expect(purchaseStatuses.every((s) => s === 201 || s === 200)).toBe(true);
    expect(purchaseStatuses.filter((s) => s === 201)).toHaveLength(1);
    expect(purchaseStatuses.filter((s) => s === 200)).toHaveLength(4);

    const purchasePlanIds = new Set(purchaseResponses.map((r) => (r.body as { id: string }).id));
    expect(purchasePlanIds.size).toBe(1);
    for (const res of purchaseResponses) {
      if (res.status === 200) {
        expect(res.headers['idempotency-replayed']).toBe('true');
      }
    }

    const winningPlan = purchaseResponses[0]?.body as {
      items: Array<{
        card_statement_id: string;
        amount_cents: number;
        statement_month: string;
        closing_date: string;
      }>;
    };
    expect(winningPlan.items.map((i) => i.amount_cents)).toEqual([33_334, 33_333, 33_333]);
    expect(winningPlan.items.map((i) => i.closing_date)).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
    ]);

    const febStatementId = winningPlan.items[0]?.card_statement_id;
    if (!febStatementId) {
      throw new Error('Expected Feb statement ID');
    }

    // 5. Concurrent credit-limit race (remaining limit = 400_000; two 300_000 purchases -> 1x 201 + 1x 422 CREDIT_LIMIT_EXCEEDED)
    const limitRaceResponses = await Promise.all([
      request(app)
        .post(`/api/v1/cards/${cardId}/purchases`)
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `pg-m2-limit-race-a-${runSuffix}`)
        .send({
          description: 'Limit Race A',
          purchase_date: '2026-02-15',
          total_cents: 300_000,
          installment_count: 1,
          expense_account_id: expenseId,
        }),
      request(app)
        .post(`/api/v1/cards/${cardId}/purchases`)
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `pg-m2-limit-race-b-${runSuffix}`)
        .send({
          description: 'Limit Race B',
          purchase_date: '2026-02-15',
          total_cents: 300_000,
          installment_count: 1,
          expense_account_id: expenseId,
        }),
    ]);
    expect(limitRaceResponses.map((r) => r.status).sort()).toEqual([201, 422]);

    // 6. 5-way concurrent identical statement payment (`Promise.all`) -> 1x 201 + 4x 200 Idempotency-Replayed: true, zero 25P02/409!
    const payKey = `pg-m2-pay-race-${runSuffix}`;
    const payPayload = {
      source_account_id: checkingId,
      amount_cents: 33_334,
      effective_date: '2026-02-10',
    };

    const payResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/v1/cards/${cardId}/statements/${febStatementId}/pay`)
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', payKey)
          .send(payPayload),
      ),
    );

    const payStatuses = payResponses.map((r) => r.status);
    expect(payStatuses.every((s) => s === 201 || s === 200)).toBe(true);
    expect(payStatuses.filter((s) => s === 201)).toHaveLength(1);
    expect(payStatuses.filter((s) => s === 200)).toHaveLength(4);

    const paymentIds = new Set(payResponses.map((r) => (r.body as { payment_id: string }).payment_id));
    expect(paymentIds.size).toBe(1);
    const paymentId = [...paymentIds][0];

    for (const res of payResponses) {
      if (res.status === 200) {
        expect(res.headers['idempotency-replayed']).toBe('true');
      }
    }

    // 7. DB-level least-privilege & immutability verification (`003_m2_cards_forecast.sql`)
    await expectPgRejection(
      () =>
        pool.query('UPDATE public.statement_payments SET amount_cents = 1 WHERE id = $1', [
          paymentId,
        ]),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.statement_payments WHERE id = $1', [paymentId]),
      ['42501', '23514'],
    );

    if (TEST_DATABASE_MIGRATION_URL !== undefined && TEST_DATABASE_MIGRATION_URL.length > 0) {
      const migratorPool = new Pool({ connectionString: TEST_DATABASE_MIGRATION_URL, max: 2 });
      try {
        // Even table owner is blocked by trg_statement_payments_immutable (23514)
        await expectPgRejection(
          () =>
            migratorPool.query(
              'UPDATE public.statement_payments SET amount_cents = 1 WHERE id = $1',
              [paymentId],
            ),
          ['23514'],
        );
        await expectPgRejection(
          () => migratorPool.query('DELETE FROM public.statement_payments WHERE id = $1', [paymentId]),
          ['23514'],
        );
      } finally {
        await migratorPool.end();
      }
    }

    // 8. Recurring cash-flows soft-delete as qg_app + direct DELETE rejected (42501)
    const recRes = await request(app)
      .post('/api/v1/forecast/recurring')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workspace_id: wsId,
        name: 'PG Salary',
        direction: 'INCOME',
        amount_cents: 600_000,
        currency: 'BRL',
        day_of_month: 5,
        visibility: 'PRIVATE',
      })
      .expect(201);
    const salaryRecId = (recRes.body as { id: string }).id;

    const tempRecRes = await request(app)
      .post('/api/v1/forecast/recurring')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workspace_id: wsId,
        name: 'PG Temp Subscription',
        direction: 'EXPENSE',
        amount_cents: 50_000,
        currency: 'BRL',
        day_of_month: 15,
        visibility: 'PRIVATE',
      })
      .expect(201);
    const tempRecId = (tempRecRes.body as { id: string }).id;

    // Hard DELETE on recurring_cashflows MUST be denied for qg_app (42501)
    await expectPgRejection(
      () => pool.query('DELETE FROM public.recurring_cashflows WHERE id = $1', [tempRecId]),
      ['42501'],
    );

    // HTTP soft-delete succeeds via UPDATE is_active = false
    const softDelRes = await request(app)
      .delete(`/api/v1/forecast/recurring/${tempRecId}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(softDelRes.body).toEqual({ id: tempRecId, is_active: false });

    // 9. Live PG16 12-month cash-flow forecast excludes paid Feb statement & soft-deleted subscription
    const forecastRes = await request(app)
      .get(`/api/v1/forecast/cashflow?workspace_id=${wsId}&from_month=2026-02&months=12`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const forecast = forecastRes.body as {
      months_count: number;
      starting_liquid_balance_cents: number;
      baseline_source: {
        expected_monthly_income_cents: number;
        expected_monthly_fixed_expenses_cents: number;
      };
      months: Array<{
        month: string;
        card_statements_due_cents: number;
        projected_ending_balance_cents: number;
      }>;
      summary: { total_committed_card_cents: number; deficit_months_count: number };
    };

    expect(forecast.months_count).toBe(12);
    expect(forecast.starting_liquid_balance_cents).toBe(1_000_000 - 33_334);
    expect(forecast.baseline_source.expected_monthly_income_cents).toBe(600_000);
    expect(forecast.baseline_source.expected_monthly_fixed_expenses_cents).toBe(0);
    // Feb statement was paid in full -> 0 remaining due in 2026-02!
    expect(forecast.months[0]?.month).toBe('2026-02');
    expect(forecast.months[0]?.card_statements_due_cents).toBe(0);
    // Remaining committed debt = 33_333 (Mar) + 300_000 (Mar limit race winner) + 33_333 (Apr) = 366_666
    expect(forecast.summary.total_committed_card_cents).toBe(366_666);
    expect(forecast.summary.deficit_months_count).toBe(0);
    expect(salaryRecId).toBeDefined();

    // INV-207 telescope check on live PG16 result
    const finalMonth = forecast.months[11];
    expect(finalMonth?.projected_ending_balance_cents).toBe(
      forecast.starting_liquid_balance_cents + 12 * 600_000 - 366_666,
    );
  }, 20_000);
});
