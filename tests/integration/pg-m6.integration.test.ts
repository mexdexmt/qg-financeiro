import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgPhase3APassword#2026';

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

describePg('PostgreSQL 16 Real Integration Suite — Phase 3A Family Wizard, Ledger Metadata & Unified Notes/Plans', () => {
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
      JWT_SECRET: 'PgPhase3AIntegrationSecretKey!0123456789abcdef',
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

  it('enforces migration 007 least-privilege grants, FAMILY triggers, immutable ledger metadata, faceted notes, sole-owner leave & audit logs on real PG16', async () => {
    // 1. Verify runtime role is non-superuser qg_app
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // 2. Register Owner (User A), Partner (User B), and Latecomer (User C)
    const emailA = `pg.p3a.owner.${runSuffix}@example.com`;
    const emailB = `pg.p3a.partner.${runSuffix}@example.com`;
    const emailC = `pg.p3a.late.${runSuffix}@example.com`;

    const regA = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: emailA, password: STRONG_PASSWORD, display_name: 'PG Phase3A Owner' })
      .expect(201);
    const regB = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: emailB, password: STRONG_PASSWORD, display_name: 'PG Phase3A Partner' })
      .expect(201);
    const regC = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: emailC, password: STRONG_PASSWORD, display_name: 'PG Phase3A Late' })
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
    const { access_token: tokenC } = regC.body as { access_token: string };

    // 3. DB trigger trg_family_workspace_settings_validate blocks inserting settings for PERSONAL workspace (23514)
    await expectPgRejection(
      () =>
        pool.query(
          `INSERT INTO public.family_workspace_settings (workspace_id) VALUES ($1)`,
          [personalWsAId],
        ),
      ['23514'],
    );

    // DB trigger trg_financial_notes_validate blocks inserting family-scoped note in PERSONAL workspace (23514)
    await expectPgRejection(
      () =>
        pool.query(
          `INSERT INTO public.financial_notes (
             workspace_id, author_user_id, scope, source_type, note_date, title, content
           ) VALUES ($1, $2, 'family', 'free', DATE '2026-03-20', 'Bad Scope', 'Blocked by trigger')`,
          [personalWsAId, userAId],
        ),
      ['23514'],
    );

    // 4. Full 4-Step Family Wizard (POST /api/v1/families) + Join (POST /api/v1/families/join)
    const wizardRes = await request(app)
      .post('/api/v1/families')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: `PG Family 3A ${runSuffix}`,
        default_currency: 'BRL',
        settings: {
          share_accounts: true,
          share_goals: true,
          share_notes: true,
          share_cards: true,
          members_can_edit_plans: true,
        },
        initial_invites: [{ email: emailB, role: 'PARTNER', expires_in_hours: 48 }],
        initial_setup: {
          create_shared_accounts: true,
          bucket_preset: '50_20_22_8',
          initial_goal: {
            name: 'PG Reserva Familiar',
            target_cents: 2_500_000,
            monthly_contribution_cents: 100_000,
          },
          initial_plan_note: {
            horizon: '5y',
            title: 'PG Plano 5 Anos',
            content: 'Construir reserva sólida em PostgreSQL 16.',
          },
        },
      })
      .expect(201);

    const wizBody = wizardRes.body as {
      workspace: { id: string };
      invites: Array<{ invite_token: string }>;
      starter_summary: {
        accounts_created: number;
        buckets_created: number;
        goals_created: number;
        plan_notes_created: number;
      };
    };
    const familyWsId = wizBody.workspace.id;
    const partnerInviteToken = wizBody.invites[0]?.invite_token ?? '';
    expect(wizBody.starter_summary).toEqual({
      accounts_created: 3,
      buckets_created: 4,
      goals_created: 1,
      plan_notes_created: 1,
    });

    await request(app)
      .post('/api/v1/families/join')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ token: partnerInviteToken })
      .expect(200);

    // 5. Post SHARED ledger transaction -> PATCH /api/v1/control/ledger/:id/metadata
    const acctsRes = await request(app)
      .get(`/api/v1/accounts?workspace_id=${familyWsId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const accts = (acctsRes.body as { accounts: Array<{ id: string; type: string }> }).accounts;
    const checkingAcct = accts.find((a) => a.type === 'ASSET')!;
    const expenseAcct = accts.find((a) => a.type === 'EXPENSE')!;

    const txRes = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('Idempotency-Key', `pg-p3a-tx-${runSuffix}`)
      .send({
        workspace_id: familyWsId,
        effective_date: '2026-03-18',
        description: 'Immutable PG Expense',
        visibility: 'SHARED',
        entries: [
          { account_id: expenseAcct.id, amount_cents: 32_500 },
          { account_id: checkingAcct.id, amount_cents: -32_500 },
        ],
      })
      .expect(201);
    const txId = (txRes.body as { id: string }).id;

    const metaRes = await request(app)
      .patch(`/api/v1/control/ledger/${txId}/metadata`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        description: '=\uFEFF=CMD|Supermercado PG',
        category: 'Alimentação',
        counterparty: 'Mercado PG',
        effective_date: '2026-03-19',
      })
      .expect(200);
    expect((metaRes.body as { custom_description: string }).custom_description).toBe(
      'CMD|Supermercado PG',
    );

    // Confirm immutable ledger_transactions row was NOT mutated
    const rawTxRow = await pool.query<{ description: string }>(
      'SELECT description FROM public.ledger_transactions WHERE id = $1',
      [txId],
    );
    expect(rawTxRow.rows[0]?.description).toBe('Immutable PG Expense');

    // 6. Notes CRUD + Live Facets (POST/GET/PATCH/DELETE /api/v1/notes)
    const noteCreateRes = await request(app)
      .post('/api/v1/notes')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        workspace_id: familyWsId,
        scope: 'family',
        source_type: 'transaction',
        source_id: txId,
        account_id: checkingAcct.id,
        category: 'Alimentação',
        note_date: '2026-03-19',
        title: 'PG Nota Extrato',
        content: 'Compras verificadas no banco.',
      })
      .expect(201);
    const noteId = (noteCreateRes.body as { id: string }).id;

    const notesListRes = await request(app)
      .get('/api/v1/notes?scope=family&category=Alimenta%C3%A7%C3%A3o')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    const notesBody = notesListRes.body as {
      total: number;
      facets: { source_type: Array<{ value: string; count: number }> };
    };
    expect(notesBody.total).toBe(1);
    expect(notesBody.facets.source_type).toEqual([{ value: 'transaction', count: 1 }]);

    // Verify enriched GET /api/v1/transactions reflects notes_count === 1 and direction === 'outflow'
    const enrichedTxRes = await request(app)
      .get(`/api/v1/transactions?workspace_id=${familyWsId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const enrichedTx = (
      enrichedTxRes.body as {
        transactions: Array<{
          id: string;
          custom_description: string | null;
          notes_count: number;
          direction: string;
        }>;
      }
    ).transactions.find((t) => t.id === txId);
    expect(enrichedTx?.custom_description).toBe('CMD|Supermercado PG');
    expect(enrichedTx?.notes_count).toBe(1);
    expect(enrichedTx?.direction).toBe('outflow');

    await request(app)
      .patch(`/api/v1/notes/${noteId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ title: 'PG Nota Extrato Editada' })
      .expect(200);

    const softDelRes = await request(app)
      .delete(`/api/v1/notes/${noteId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(softDelRes.body).toEqual({ id: noteId, is_active: false });

    const noteRowAfterDel = await pool.query<{ is_active: boolean }>(
      'SELECT is_active FROM public.financial_notes WHERE id = $1',
      [noteId],
    );
    expect(noteRowAfterDel.rows[0]?.is_active).toBe(false);

    // 7. Least-privilege qg_app grants: hard DELETE blocked (42501) on ALL 3 new tables
    await expectPgRejection(
      () =>
        pool.query('DELETE FROM public.family_workspace_settings WHERE workspace_id = $1', [
          familyWsId,
        ]),
      ['42501'],
    );
    await expectPgRejection(
      () =>
        pool.query('DELETE FROM public.transaction_metadata WHERE transaction_id = $1', [txId]),
      ['42501'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.financial_notes WHERE id = $1', [noteId]),
      ['42501'],
    );

    // 8. Leave lifecycle: Owner blocked while Partner active -> Partner leaves -> sole Owner leaves & auto-revokes pending invites
    await request(app)
      .delete(`/api/v1/families/${familyWsId}/leave`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(422);

    await request(app)
      .delete(`/api/v1/families/${familyWsId}/leave`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);

    const lateInviteRes = await request(app)
      .post(`/api/v1/workspaces/${familyWsId}/invites`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: emailC, role: 'PARTNER' })
      .expect(201);
    const {
      invite: { id: lateInviteId },
      invite_token: lateInviteToken,
    } = lateInviteRes.body as { invite: { id: string }; invite_token: string };

    await request(app)
      .delete(`/api/v1/families/${familyWsId}/leave`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    // Confirm lingering pending invite was atomically revoked in PG16
    const lateInvRow = await pool.query<{ status: string; revoked_at: string | null }>(
      'SELECT status, revoked_at FROM public.workspace_invitations WHERE id = $1',
      [lateInviteId],
    );
    expect(lateInvRow.rows[0]?.status).toBe('REVOKED');
    expect(lateInvRow.rows[0]?.revoked_at).not.toBeNull();

    await request(app)
      .post('/api/v1/families/join')
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ token: lateInviteToken })
      .expect(404);

    // 9. Verify Phase 3A security_audit_logs actions persisted with valid 64-hex ip_hash
    const auditRes = await pool.query<{ action: string; ip_hash: string | null }>(
      `SELECT action, ip_hash
         FROM public.security_audit_logs
        WHERE user_id = ANY($1::uuid[])`,
      [[userAId, userBId]],
    );
    const recordedActions = auditRes.rows.map((r) => r.action);
    expect(recordedActions).toEqual(
      expect.arrayContaining([
        'FAMILY_WIZARD_CREATED',
        'WORKSPACE_INVITE_ACCEPTED',
        'LEDGER_METADATA_UPDATED',
        'NOTE_CREATED',
        'NOTE_DELETED',
        'WORKSPACE_MEMBER_REVOKED',
      ]),
    );
    for (const row of auditRes.rows) {
      if (row.ip_hash !== null) {
        expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  }, 20_000);
});
