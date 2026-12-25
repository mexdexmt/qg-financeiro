import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgReconciliationPass#2026';
const PG_JWT_SECRET = 'PgPhase6AReconciliationSecretKey!0123456789abcdef';
const PG_IAM_ENCRYPTION_KEY =
  '6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e';

// Skip cleanly during Docker-free local `npm test`; execute live against PG16 in CI `postgres-integration`.
const describePg =
  TEST_DATABASE_URL !== undefined && TEST_DATABASE_URL.length > 0 ? describe : describe.skip;

interface PgErrorShape {
  readonly code?: string;
  readonly message?: string;
}

const ALL_FIVE_PHASE6A_TABLES = [
  'internal_transfer_links',
  'transaction_rules',
  'benchmark_series',
  'detected_subscriptions',
  'category_budgets',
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

describePg('PostgreSQL 16 Real Integration Suite — Phase 6A / Stage 11A Reconciliation, Rules, Benchmarks, Subscriptions & Rollover Budgets (Migration 012, INV-1108..INV-1114)', () => {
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

  it('verifies non-superuser qg_app, seeded CDI/IPCA benchmark_series, full Phase 6A lifecycle, all 6 new audit actions, and 42501 DELETE/TRUNCATE denial on all 5 new tables', async () => {
    // =========================================================================
    // 1. Verify runtime role is least-privilege non-superuser `qg_app`
    // =========================================================================
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, r.rolsuper
         FROM pg_catalog.pg_roles r
        WHERE r.rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // =========================================================================
    // 2. Verify idempotent CDI & IPCA rows seeded in public.benchmark_series
    // =========================================================================
    const benchCountRes = await pool.query<{ index_code: string; cnt: number }>(
      `SELECT index_code, COUNT(*)::int AS cnt
         FROM public.benchmark_series
        WHERE year_month BETWEEN '2025-01' AND '2026-12'
        GROUP BY index_code
        ORDER BY index_code ASC`,
    );
    expect(benchCountRes.rows).toEqual([
      { index_code: 'CDI', cnt: 24 },
      { index_code: 'IPCA', cnt: 24 },
    ]);

    const benchSampleRes = await pool.query<{
      id: string;
      index_code: string;
      year_month: string;
      monthly_rate_bps: number;
    }>(
      `SELECT id, index_code, year_month, monthly_rate_bps
         FROM public.benchmark_series
        WHERE (index_code = 'CDI' AND year_month = '2026-06')
           OR (index_code = 'IPCA' AND year_month = '2026-06')
        ORDER BY index_code ASC`,
    );
    expect(benchSampleRes.rows).toHaveLength(2);
    expect(benchSampleRes.rows[0]?.monthly_rate_bps).toBe(90);
    expect(benchSampleRes.rows[1]?.monthly_rate_bps).toBe(21);
    const sampleBenchmarkId = benchSampleRes.rows[0]!.id;

    // =========================================================================
    // 3. Register owner + viewer, create workspace, accounts & ledger data
    // =========================================================================
    const ownerRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `pg-m11-owner-${runSuffix}@qgbank.test`,
        password: STRONG_PASSWORD,
        display_name: 'PG Phase 6A Owner',
      })
      .expect(201);
    const ownerToken = (ownerRes.body as { access_token: string }).access_token;
    const ownerId = (ownerRes.body as { user: { id: string } }).user.id;
    const workspaceId = (ownerRes.body as { default_workspace: { id: string } }).default_workspace.id;

    const createAccount = async (payload: Record<string, unknown>): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ workspace_id: workspaceId, ...payload })
        .expect(201);
      return (res.body as { id: string }).id;
    };

    const postTx = async (payload: Record<string, unknown>): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('Idempotency-Key', `pg-m11-${runSuffix}-${crypto.randomUUID()}`)
        .send({ workspace_id: workspaceId, ...payload })
        .expect(201);
      return (res.body as { id: string }).id;
    };

    const checkingId = await createAccount({
      name: 'Conta Corrente PG',
      type: 'ASSET',
      subtype: 'CHECKING',
    });
    const cdbId = await createAccount({
      name: 'CDB Liquidez PG',
      type: 'ASSET',
      subtype: 'INVESTMENT',
    });
    const equityId = await createAccount({
      name: 'Saldo Inicial PG',
      type: 'EQUITY',
      subtype: 'OPENING_BALANCE',
    });
    const yieldIncomeId = await createAccount({
      name: 'Rendimentos PG',
      type: 'INCOME',
      subtype: 'OTHER',
    });
    const foodExpenseId = await createAccount({
      name: 'Alimentação',
      type: 'EXPENSE',
      subtype: 'OPERATING_EXPENSE',
    });
    const transportExpenseId = await createAccount({
      name: 'Transporte',
      type: 'EXPENSE',
      subtype: 'OPERATING_EXPENSE',
    });
    const subExpenseId = await createAccount({
      name: 'Assinaturas',
      type: 'EXPENSE',
      subtype: 'OPERATING_EXPENSE',
    });
    const xferExpenseId = await createAccount({
      name: 'Saída Conciliar PG',
      type: 'EXPENSE',
      subtype: 'OTHER',
    });
    const xferIncomeId = await createAccount({
      name: 'Entrada Conciliar PG',
      type: 'INCOME',
      subtype: 'OTHER',
    });

    // Opening balances & yields for profitability
    await postTx({
      effective_date: '2025-12-20',
      description: 'Saldo Inicial PG',
      entries: [
        { account_id: checkingId, amount_cents: 800_000 },
        { account_id: cdbId, amount_cents: 5_000_000 },
        { account_id: equityId, amount_cents: -5_800_000 },
      ],
    });
    for (const dt of ['2026-04-25', '2026-05-25', '2026-06-15']) {
      await postTx({
        effective_date: dt,
        description: 'Rendimento Mensal CDB',
        entries: [
          { account_id: cdbId, amount_cents: 55_000 },
          { account_id: yieldIncomeId, amount_cents: -55_000 },
        ],
      });
    }

    // Internal transfer pair (R$ 1.500,00 Checking -> CDB)
    const xferOutTxId = await postTx({
      effective_date: '2026-06-10',
      description: 'PIX Enviado - Aplicação CDB',
      entries: [
        { account_id: xferExpenseId, amount_cents: 150_000 },
        { account_id: checkingId, amount_cents: -150_000 },
      ],
    });
    const xferInTxId = await postTx({
      effective_date: '2026-06-10',
      description: 'PIX Recebido - Aplicação CDB',
      entries: [
        { account_id: cdbId, amount_cents: 150_000 },
        { account_id: xferIncomeId, amount_cents: -150_000 },
      ],
    });

    // Uncategorized Uber transaction for rules apply
    const uberTxId = await postTx({
      effective_date: '2026-06-12',
      description: 'UBER *TRIP Aeroporto',
      entries: [
        { account_id: transportExpenseId, amount_cents: 6_500 },
        { account_id: checkingId, amount_cents: -6_500 },
      ],
    });

    // 3 monthly subscription charges with price hike (R$ 34,90 -> R$ 49,90)
    for (const [dt, amt] of [
      ['2026-04-08', 3_490],
      ['2026-05-08', 3_490],
      ['2026-06-08', 4_990],
    ] as const) {
      await postTx({
        effective_date: dt,
        description: 'PAG*Cloud Pro PG',
        entries: [
          { account_id: subExpenseId, amount_cents: amt },
          { account_id: checkingId, amount_cents: -amt },
        ],
      });
    }

    // Prior-month & current-month food spends for rollover budget
    await postTx({
      effective_date: '2026-05-10',
      description: 'Supermercado Maio',
      entries: [
        { account_id: foodExpenseId, amount_cents: 120_000 },
        { account_id: checkingId, amount_cents: -120_000 },
      ],
    });
    await postTx({
      effective_date: '2026-06-11',
      description: 'Supermercado Junho',
      entries: [
        { account_id: foodExpenseId, amount_cents: 170_000 },
        { account_id: checkingId, amount_cents: -170_000 },
      ],
    });

    // =========================================================================
    // 4. Transfer Reconciliation Lifecycle & Ledger Immutability
    // =========================================================================
    const transfersBefore = await request(app)
      .get(`/api/v1/reconciliation/transfers?workspace_id=${workspaceId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect(transfersBefore.body).toMatchObject({
      confirmed_count: 0,
      suggested_count: 1,
    });

    const confirmRes = await request(app)
      .post('/api/v1/reconciliation/transfers/confirm')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: workspaceId,
        outflow_transaction_id: xferOutTxId,
        inflow_transaction_id: xferInTxId,
        action: 'CONFIRM',
      })
      .expect(200);
    const transferLinkId = (confirmRes.body as { transfer: { id: string; status: string } }).transfer
      .id;
    expect((confirmRes.body as { transfer: { status: string } }).transfer.status).toBe('CONFIRMED');

    // Verify ledger rows remain untouched in PostgreSQL
    const ledgerCountRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM public.ledger_transactions
        WHERE id = ANY($1::uuid[])`,
      [[xferOutTxId, xferInTxId]],
    );
    expect(ledgerCountRes.rows[0]?.cnt).toBe(2);

    // =========================================================================
    // 5. Rules CRUD, dry_run vs persist & Soft-Revoke (Zero SQL DELETE)
    // =========================================================================
    const createRuleRes = await request(app)
      .post('/api/v1/reconciliation/rules')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: workspaceId,
        name: 'Regra Uber PG',
        priority: 10,
        match_field: 'DESCRIPTION',
        match_operator: 'CONTAINS',
        match_pattern: 'UBER *TRIP',
        direction_filter: 'OUTFLOW',
        target_category: 'Mobilidade',
        target_counterparty: 'Uber Brasil',
      })
      .expect(201);
    const ruleId = (createRuleRes.body as { rule: { id: string } }).rule.id;

    await request(app)
      .patch(`/api/v1/reconciliation/rules/${ruleId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ priority: 5, target_category: 'Transporte PG' })
      .expect(200);

    // Dry-run applies 0 updates
    const dryRes = await request(app)
      .post('/api/v1/reconciliation/rules/apply')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ workspace_id: workspaceId, dry_run: true })
      .expect(200);
    expect(dryRes.body).toMatchObject({ dry_run: true, matched_count: 1, updated_count: 0 });

    // Real apply updates transaction_metadata & increments times_applied
    const applyRes = await request(app)
      .post('/api/v1/reconciliation/rules/apply')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ workspace_id: workspaceId, dry_run: false })
      .expect(200);
    expect(applyRes.body).toMatchObject({ dry_run: false, matched_count: 1, updated_count: 1 });

    const metaRow = await pool.query<{ category: string; counterparty: string }>(
      `SELECT category, counterparty FROM public.transaction_metadata WHERE transaction_id = $1`,
      [uberTxId],
    );
    expect(metaRow.rows[0]).toEqual({
      category: 'Transporte PG',
      counterparty: 'Uber Brasil',
    });

    // Soft-revoke rule (row preserved with revoked_at IS NOT NULL)
    await request(app)
      .delete(`/api/v1/reconciliation/rules/${ruleId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    const revokedRuleRow = await pool.query<{
      is_active: boolean;
      revoked_at: Date | null;
      times_applied: number;
    }>(
      `SELECT is_active, revoked_at, times_applied FROM public.transaction_rules WHERE id = $1`,
      [ruleId],
    );
    expect(revokedRuleRow.rows[0]?.is_active).toBe(false);
    expect(revokedRuleRow.rows[0]?.revoked_at).not.toBeNull();
    expect(revokedRuleRow.rows[0]?.times_applied).toBe(1);

    // =========================================================================
    // 6. Subscriptions Radar & Rollover Category Budgets & Unified Overview
    // =========================================================================
    const subsRes = await request(app)
      .get(`/api/v1/reconciliation/subscriptions?workspace_id=${workspaceId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((subsRes.body as { price_hikes_count: number }).price_hikes_count).toBe(1);
    const subscriptionId = (subsRes.body as { subscriptions: Array<{ id: string }> })
      .subscriptions[0]!.id;

    await request(app)
      .patch(`/api/v1/reconciliation/subscriptions/${subscriptionId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ status: 'CONFIRMED', display_name: 'Cloud Pro Confirmado' })
      .expect(200);

    // Upsert rollover budget: limit 160_000, prior spent 120_000 -> +40_000 carryover -> effective 200_000 vs 170_000 spent
    const budgetPutRes = await request(app)
      .put('/api/v1/reconciliation/budgets')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: workspaceId,
        category: 'Alimentação',
        monthly_limit_cents: 160_000,
        rollover_enabled: true,
        rollover_cap_cents: 60_000,
        effective_from_month: '2026-05',
      })
      .expect(200);
    const budgetId = (budgetPutRes.body as { budget: { id: string } }).budget.id;

    const budgetsGetRes = await request(app)
      .get(`/api/v1/reconciliation/budgets?workspace_id=${workspaceId}&month=2026-06`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect(
      (
        budgetsGetRes.body as {
          budgets: Array<{
            rollover_carryover_cents: number;
            effective_limit_cents: number;
            spent_cents: number;
          }>;
        }
      ).budgets[0],
    ).toMatchObject({
      rollover_carryover_cents: 40_000,
      effective_limit_cents: 200_000,
      spent_cents: 170_000,
    });

    // Overview verifies safe_to_spend, profitability vs DB CDI/IPCA benchmarks, alerts, and KPIs
    const ovRes = await request(app)
      .get(`/api/v1/reconciliation/overview?workspace_id=${workspaceId}&month=2026-06&months=6`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const ov = ovRes.body as {
      safe_to_spend: { safe_to_spend_cents: number };
      profitability: {
        net_deposits_cents: number;
        effective_return_cents: number;
        cdi_benchmark_bps: number;
        ipca_benchmark_bps: number;
      };
      kpis: { deduplicated_transfers_count: number; price_hikes_count: number };
    };
    expect(ov.kpis.deduplicated_transfers_count).toBe(1);
    expect(ov.kpis.price_hikes_count).toBe(1);
    expect(ov.profitability.net_deposits_cents).toBe(150_000);
    expect(ov.profitability.effective_return_cents).toBe(165_000);
    expect(ov.profitability.cdi_benchmark_bps).toBeGreaterThan(500);
    expect(ov.profitability.ipca_benchmark_bps).toBeGreaterThan(150);
    expect(Number.isSafeInteger(ov.safe_to_spend.safe_to_spend_cents)).toBe(true);

    // =========================================================================
    // 7. Verify ALL 6 new Phase 6A audit actions persisted in security_audit_logs
    // =========================================================================
    const auditRes = await pool.query<{ action: string }>(
      `SELECT action
         FROM public.security_audit_logs
        WHERE user_id = $1`,
      [ownerId],
    );
    expect(auditRes.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'RECONCILIATION_UPDATED',
        'TRANSACTION_RULE_CREATED',
        'TRANSACTION_RULE_UPDATED',
        'TRANSACTION_RULE_DELETED',
        'SUBSCRIPTION_UPDATED',
        'CATEGORY_BUDGET_UPDATED',
      ]),
    );

    // =========================================================================
    // 8. Least-Privilege qg_app: 42501 on DELETE & TRUNCATE across ALL 5 tables
    // =========================================================================
    const deleteTargets: ReadonlyArray<
      readonly [(typeof ALL_FIVE_PHASE6A_TABLES)[number], string]
    > = [
      ['internal_transfer_links', transferLinkId],
      ['transaction_rules', ruleId],
      ['benchmark_series', sampleBenchmarkId],
      ['detected_subscriptions', subscriptionId],
      ['category_budgets', budgetId],
    ];

    expect(deleteTargets).toHaveLength(ALL_FIVE_PHASE6A_TABLES.length);
    for (const [tableName, rowId] of deleteTargets) {
      await expectPgRejection(
        () => pool.query(`DELETE FROM public.${tableName} WHERE id = $1`, [rowId]),
        ['42501'],
      );
      await expectPgRejection(
        () => pool.query(`TRUNCATE public.${tableName}`),
        ['42501'],
      );
    }
  }, 30_000);
});
