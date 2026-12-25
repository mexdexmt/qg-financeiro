import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { BASIS_POINTS_TOTAL } from '../../src/domain/money';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgPhase11BPass#2026';
const PG_JWT_SECRET = 'PgPhase6BSalarySankeyWheelSecret!0123456789abcdef';
const PG_IAM_ENCRYPTION_KEY =
  '2f3e4d5c6b7a8990a1b2c3d4e5f607182f3e4d5c6b7a8990a1b2c3d4e5f60718';

// Skip cleanly during Docker-free local `npm test`; execute live against PG16 in CI `postgres-integration`.
const describePg =
  TEST_DATABASE_URL !== undefined && TEST_DATABASE_URL.length > 0 ? describe : describe.skip;

interface PgErrorShape {
  readonly code?: string;
  readonly message?: string;
}

const PHASE6B_TABLES = ['payday_rules', 'payday_sort_suggestions'] as const;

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

describePg('PostgreSQL 16 Real Integration Suite — Phase 6B / Stage 11B Salary Sorter, Cash-Flow Sankey & Card Payment Wheel (Migration 013, INV-1155..INV-1161)', () => {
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

  it('verifies non-superuser qg_app, full Phase 11B lifecycle (rule -> detect -> idempotent apply -> dismiss -> transfer-excluded Sankey -> zero-mutation card simulation), all 3 new audit actions, and 42501 DELETE/TRUNCATE denial on both Phase 6B tables', async () => {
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
    // 2. Register owner + viewer, create SHARED family workspace, accounts, buckets & card
    // =========================================================================
    const ownerRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `pg-m12-owner-${runSuffix}@qgbank.test`,
        password: STRONG_PASSWORD,
        display_name: 'PG Phase 6B Owner',
      })
      .expect(201);
    const ownerToken = (ownerRes.body as { access_token: string }).access_token;
    const ownerId = (ownerRes.body as { user: { id: string } }).user.id;

    const viewerRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `pg-m12-viewer-${runSuffix}@qgbank.test`,
        password: STRONG_PASSWORD,
        display_name: 'PG Phase 6B Viewer',
      })
      .expect(201);
    const viewerToken = (viewerRes.body as { access_token: string }).access_token;
    const viewerEmail = (viewerRes.body as { user: { email: string } }).user.email;

    const famRes = await request(app)
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: `PG Phase 6B Family ${runSuffix}`, default_currency: 'BRL' })
      .expect(201);
    const workspaceId = (famRes.body as { workspace: { id: string } }).workspace.id;

    const invRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: viewerEmail, role: 'VIEWER', expires_in_hours: 24 })
      .expect(201);
    await request(app)
      .post('/api/v1/workspaces/invites/accept')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ token: (invRes.body as { invite_token: string }).invite_token })
      .expect(200);

    const createAccount = async (payload: Record<string, unknown>): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ workspace_id: workspaceId, visibility: 'SHARED', ...payload })
        .expect(201);
      return (res.body as { id: string }).id;
    };

    const postTx = async (payload: Record<string, unknown>): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('Idempotency-Key', `pg-m12-${runSuffix}-${crypto.randomUUID()}`)
        .send({ workspace_id: workspaceId, visibility: 'SHARED', ...payload })
        .expect(201);
      return (res.body as { id: string }).id;
    };

    const checkingId = await createAccount({
      name: 'Conta Corrente PG12',
      type: 'ASSET',
      subtype: 'CHECKING',
    });
    const emergencyId = await createAccount({
      name: 'Reserva CDB PG12',
      type: 'ASSET',
      subtype: 'SAVINGS',
    });
    const investId = await createAccount({
      name: 'Tesouro IPCA PG12',
      type: 'ASSET',
      subtype: 'INVESTMENT',
    });
    const equityId = await createAccount({
      name: 'Saldo Inicial PG12',
      type: 'EQUITY',
      subtype: 'OPENING_BALANCE',
    });
    const salaryIncomeId = await createAccount({
      name: 'Salário PG12',
      type: 'INCOME',
      subtype: 'SALARY',
    });
    const rentExpenseId = await createAccount({
      name: 'Moradia PG12',
      type: 'EXPENSE',
      subtype: 'OPERATING_EXPENSE',
    });
    const xferExpenseId = await createAccount({
      name: 'Saída Transferência PG12',
      type: 'EXPENSE',
      subtype: 'OTHER',
    });
    const xferIncomeId = await createAccount({
      name: 'Entrada Transferência PG12',
      type: 'INCOME',
      subtype: 'OTHER',
    });

    // Configure 3 SHARED buckets (50/30/20)
    await request(app)
      .put('/api/v1/buckets')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: workspaceId,
        visibility: 'SHARED',
        currency: 'BRL',
        buckets: [
          {
            name: 'Essenciais PG12',
            category: 'ESSENTIALS',
            target_bps: 5_000,
            linked_account_id: checkingId,
          },
          {
            name: 'Reserva PG12',
            category: 'EMERGENCY_RESERVE',
            target_bps: 3_000,
            linked_account_id: emergencyId,
          },
          {
            name: 'Investimentos PG12',
            category: 'FIXED_INCOME',
            target_bps: 2_000,
            linked_account_id: investId,
          },
        ],
      })
      .expect(200);

    // Opening balances with strong drift (90% Checking, 5% Emergency, 5% Investments)
    await postTx({
      effective_date: '2026-05-01',
      description: 'Abertura Patrimônio PG12',
      entries: [
        { account_id: checkingId, amount_cents: 900_000 },
        { account_id: emergencyId, amount_cents: 50_000 },
        { account_id: investId, amount_cents: 50_000 },
        { account_id: equityId, amount_cents: -1_000_000 },
      ],
    });

    // Two salary inflows + regular rent expense + internal transfer pair
    const salaryApplyTxId = await postTx({
      effective_date: '2026-06-05',
      description: 'Crédito Salário PG12 Principal',
      entries: [
        { account_id: checkingId, amount_cents: 1_350_007 },
        { account_id: salaryIncomeId, amount_cents: -1_350_007 },
      ],
    });
    const salaryDismissTxId = await postTx({
      effective_date: '2026-06-07',
      description: 'Crédito Salário PG12 Bônus',
      entries: [
        { account_id: checkingId, amount_cents: 400_000 },
        { account_id: salaryIncomeId, amount_cents: -400_000 },
      ],
    });
    await postTx({
      effective_date: '2026-06-08',
      description: 'Aluguel Junho PG12',
      entries: [
        { account_id: rentExpenseId, amount_cents: 310_000 },
        { account_id: checkingId, amount_cents: -310_000 },
      ],
    });

    const xferOutTxId = await postTx({
      effective_date: '2026-06-10',
      description: 'PIX Enviado Aplicação CDB PG12',
      entries: [
        { account_id: xferExpenseId, amount_cents: 200_000 },
        { account_id: checkingId, amount_cents: -200_000 },
      ],
    });
    const xferInTxId = await postTx({
      effective_date: '2026-06-10',
      description: 'PIX Recebido Aplicação CDB PG12',
      entries: [
        { account_id: investId, amount_cents: 200_000 },
        { account_id: xferIncomeId, amount_cents: -200_000 },
      ],
    });

    // =========================================================================
    // 3. Payday Rule Upsert -> Detect -> Idempotent Apply -> Dismiss
    // =========================================================================
    const ruleRes = await request(app)
      .put('/api/v1/reconciliation/payday-rules')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: workspaceId,
        visibility: 'SHARED',
        name: 'Salário PG12',
        match_pattern: 'SALARIO PG12',
        min_amount_cents: 250_000,
        source_account_id: checkingId,
        prioritize_drift: true,
      })
      .expect(200);
    const paydayRuleId = (ruleRes.body as { rule: { id: string } }).rule.id;

    const listBefore = await request(app)
      .get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${workspaceId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect(
      (listBefore.body as { suggestions: Array<{ transaction_id: string }> }).suggestions.map(
        (s) => s.transaction_id,
      ),
    ).toEqual(expect.arrayContaining([salaryApplyTxId, salaryDismissTxId]));

    // Count ledger transactions before apply
    const txCountBefore = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.ledger_transactions WHERE workspace_id = $1`,
      [workspaceId],
    );

    // Apply first salary with drift priority
    const applyRes = await request(app)
      .post(`/api/v1/reconciliation/payday-suggestions/${salaryApplyTxId}/apply`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', `pg-m12-apply-${runSuffix}`)
      .send({
        workspace_id: workspaceId,
        prioritize_drift: true,
        save_as_default_rule: false,
      })
      .expect(200);
    const applyBody = applyRes.body as {
      suggestion: { id: string; status: string };
      applied_allocations: Array<{ allocated_cents: number; effective_bps: number }>;
      execution_id: string;
      replayed: boolean;
    };
    expect(applyBody.replayed).toBe(false);
    expect(applyBody.suggestion.status).toBe('APPLIED');
    expect(applyBody.applied_allocations.reduce((s, a) => s + a.allocated_cents, 0)).toBe(1_350_007);
    expect(applyBody.applied_allocations.reduce((s, a) => s + a.effective_bps, 0)).toBe(
      BASIS_POINTS_TOTAL,
    );
    const appliedSuggestionId = applyBody.suggestion.id;

    const txCountAfterApply = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.ledger_transactions WHERE workspace_id = $1`,
      [workspaceId],
    );
    expect(txCountAfterApply.rows[0]?.cnt).toBe((txCountBefore.rows[0]?.cnt ?? 0) + 1);

    // Idempotent replay produces replayed: true and ZERO new ledger rows
    const replayRes = await request(app)
      .post(`/api/v1/reconciliation/payday-suggestions/${salaryApplyTxId}/apply`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', `pg-m12-apply-${runSuffix}`)
      .send({
        workspace_id: workspaceId,
        prioritize_drift: true,
      })
      .expect(200);
    expect((replayRes.body as { replayed: boolean; execution_id: string }).replayed).toBe(true);
    expect((replayRes.body as { execution_id: string }).execution_id).toBe(applyBody.execution_id);

    const txCountAfterReplay = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.ledger_transactions WHERE workspace_id = $1`,
      [workspaceId],
    );
    expect(txCountAfterReplay.rows[0]?.cnt).toBe(txCountAfterApply.rows[0]?.cnt);

    // Dismiss second salary
    const dismissRes = await request(app)
      .post(`/api/v1/reconciliation/payday-suggestions/${salaryDismissTxId}/dismiss`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ workspace_id: workspaceId })
      .expect(200);
    expect((dismissRes.body as { suggestion: { status: string } }).suggestion.status).toBe(
      'DISMISSED',
    );

    // Default list has 0 PENDING; include_history=true shows both APPLIED & DISMISSED
    const pendingAfter = await request(app)
      .get(`/api/v1/reconciliation/payday-suggestions?workspace_id=${workspaceId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((pendingAfter.body as { suggestions: unknown[] }).suggestions).toHaveLength(0);

    const historyAfter = await request(app)
      .get(
        `/api/v1/reconciliation/payday-suggestions?workspace_id=${workspaceId}&include_history=true`,
      )
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((historyAfter.body as { suggestions: unknown[] }).suggestions).toHaveLength(2);

    // VIEWER blocked (403) on payday rule & suggestion mutations
    await request(app)
      .put('/api/v1/reconciliation/payday-rules')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({
        workspace_id: workspaceId,
        visibility: 'SHARED',
        name: 'Viewer Blocked',
        min_amount_cents: 100_000,
        prioritize_drift: false,
      })
      .expect(403);

    // =========================================================================
    // 4. Transfer-Excluded Cash-Flow Sankey
    // =========================================================================
    const sankeyBefore = await request(app)
      .get(`/api/v1/reconciliation/sankey?workspace_id=${workspaceId}&from=2026-06-01&to=2026-06-30`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((sankeyBefore.body as { excluded_transfers_count: number }).excluded_transfers_count).toBe(
      0,
    );

    await request(app)
      .post('/api/v1/reconciliation/transfers/confirm')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: workspaceId,
        outflow_transaction_id: xferOutTxId,
        inflow_transaction_id: xferInTxId,
        action: 'CONFIRM',
      })
      .expect(200);

    const sankeyAfter = await request(app)
      .get(`/api/v1/reconciliation/sankey?workspace_id=${workspaceId}&from=2026-06-01&to=2026-06-30`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const sankeyAfterBody = sankeyAfter.body as {
      total_inflow_cents: number;
      total_outflow_cents: number;
      excluded_transfers_count: number;
      nodes: Array<{ column: number; share_bps: number }>;
    };
    expect(sankeyAfterBody.excluded_transfers_count).toBe(2);
    expect(sankeyAfterBody.total_inflow_cents).toBe(
      (sankeyBefore.body as { total_inflow_cents: number }).total_inflow_cents - 200_000,
    );
    expect(
      sankeyAfterBody.nodes.filter((n) => n.column === 0).reduce((s, n) => s + n.share_bps, 0),
    ).toBe(BASIS_POINTS_TOTAL);
    expect(
      sankeyAfterBody.nodes.filter((n) => n.column === 2).reduce((s, n) => s + n.share_bps, 0),
    ).toBe(BASIS_POINTS_TOTAL);

    // =========================================================================
    // 5. Zero-Mutation Card Statement Payment Simulation (Owner + Viewer)
    // =========================================================================
    const cardRes = await request(app)
      .post('/api/v1/cards')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        workspace_id: workspaceId,
        name: 'Nubank PG12',
        last_four: '1234',
        credit_limit_cents: 1_000_000,
        closing_day: 25,
        due_day: 5,
        visibility: 'SHARED',
        auto_create_account: true,
      })
      .expect(201);
    const cardId = (cardRes.body as { id: string }).id;

    await request(app)
      .post(`/api/v1/cards/${cardId}/purchases`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', `pg-m12-card-buy-${runSuffix}`)
      .send({
        description: 'Monitor 4K PG12',
        purchase_date: '2026-06-10',
        total_cents: 400_000,
        installment_count: 1,
        expense_account_id: rentExpenseId,
      })
      .expect(201);

    const stmtsRes = await request(app)
      .get(`/api/v1/cards/${cardId}/statements`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const stmtId = (stmtsRes.body as { statements: Array<{ id: string }> }).statements[0]!.id;

    const stmtDbBefore = await pool.query<{
      total_cents: string;
      paid_cents: string;
      status: string;
    }>(
      `SELECT total_cents::text, paid_cents::text, status
         FROM public.card_statements
        WHERE id = $1`,
      [stmtId],
    );

    const simPartial = await request(app)
      .post(`/api/v1/cards/${cardId}/statements/${stmtId}/simulate-payment`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ proposed_payment_cents: 200_000 })
      .expect(200);
    expect(simPartial.body).toMatchObject({
      card_id: cardId,
      statement_id: stmtId,
      unpaid_balance_cents: 200_000,
      next_cycle_revolving_interest_cents: 29_000,
      interest_avoided_vs_minimum_cents: 20_300,
      risk_zone: 'PARTIAL_HIGH_INTEREST',
    });

    const simFull = await request(app)
      .post(`/api/v1/cards/${cardId}/statements/${stmtId}/simulate-payment`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ proposed_payment_cents: 400_000 })
      .expect(200);
    expect(simFull.body).toMatchObject({
      next_cycle_revolving_interest_cents: 0,
      risk_zone: 'FULL_ZERO_INTEREST',
    });

    const stmtDbAfter = await pool.query<{
      total_cents: string;
      paid_cents: string;
      status: string;
    }>(
      `SELECT total_cents::text, paid_cents::text, status
         FROM public.card_statements
        WHERE id = $1`,
      [stmtId],
    );
    expect(stmtDbAfter.rows[0]).toEqual(stmtDbBefore.rows[0]);

    // =========================================================================
    // 6. Verify ALL 3 new Phase 6B audit actions persisted in security_audit_logs
    // =========================================================================
    const auditRes = await pool.query<{ action: string }>(
      `SELECT action
         FROM public.security_audit_logs
        WHERE user_id = $1`,
      [ownerId],
    );
    expect(auditRes.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'PAYDAY_RULE_SAVED',
        'PAYDAY_SORT_APPLIED',
        'PAYDAY_SORT_DISMISSED',
      ]),
    );

    // =========================================================================
    // 7. Least-Privilege qg_app: 42501 on DELETE & TRUNCATE across BOTH Phase 6B tables
    // =========================================================================
    const deleteTargets: ReadonlyArray<readonly [(typeof PHASE6B_TABLES)[number], string]> = [
      ['payday_rules', paydayRuleId],
      ['payday_sort_suggestions', appliedSuggestionId],
    ];

    expect(deleteTargets).toHaveLength(PHASE6B_TABLES.length);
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
