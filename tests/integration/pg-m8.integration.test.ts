import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgPhase3CPassword#2026';

// Skip cleanly during Docker-free local `npm test`; execute live against PG16 in CI `postgres-integration`.
const describePg =
  TEST_DATABASE_URL !== undefined && TEST_DATABASE_URL.length > 0 ? describe : describe.skip;

interface PgErrorShape {
  readonly code?: string;
  readonly message?: string;
}

interface AccountPocketDto {
  readonly id: string;
  readonly account_id: string;
  readonly name: string;
  readonly allocated_cents: number;
  readonly target_cents: number | null;
  readonly note: string | null;
  readonly sort_order: number;
}

interface AccountDto {
  readonly id: string;
  readonly name: string;
  readonly subtype: string;
  readonly visibility: 'PRIVATE' | 'SHARED';
  readonly pockets: AccountPocketDto[];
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

describePg('PostgreSQL 16 Real Integration Suite — Phase 3C Theme, Extended Notes (20k) & Account Pockets (Migration 009)', () => {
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
      JWT_SECRET: 'PgPhase3CIntegrationSecretKey!0123456789abcdef',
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

  it('verifies migration 009 objects, persists theme & 15,000-char document note, executes atomic account pocket lifecycle (create/update/A<->B swap/soft-delete), locks visibility without FOR UPDATE on ledger_entries, and blocks qg_app DELETE on account_pockets', async () => {
    // 1. Verify runtime role is non-superuser qg_app
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // 2. Verify Migration 009 schema objects, constraints, indexes, and triggers exist cleanly
    const constraintsRes = await pool.query<{ conname: string }>(
      `SELECT conname
         FROM pg_catalog.pg_constraint
        WHERE conname = ANY($1::text[])`,
      [
        [
          'chk_user_preferences_theme',
          'chk_financial_notes_format',
          'chk_financial_notes_content_length',
          'chk_security_audit_logs_action',
          'fk_account_pockets_account_workspace',
        ],
      ],
    );
    expect(constraintsRes.rows.map((r) => r.conname)).toEqual(
      expect.arrayContaining([
        'chk_user_preferences_theme',
        'chk_financial_notes_format',
        'chk_financial_notes_content_length',
        'chk_security_audit_logs_action',
        'fk_account_pockets_account_workspace',
      ]),
    );

    const indexesRes = await pool.query<{ indexname: string }>(
      `SELECT indexname
         FROM pg_catalog.pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'account_pockets'`,
    );
    expect(indexesRes.rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining([
        'uq_account_pockets_account_name_active',
        'idx_account_pockets_account_active_order',
      ]),
    );

    // Verify QG-SEC-037 trigger coverage on public.family_workspace_settings
    const triggerRes = await pool.query<{ tgname: string }>(
      `SELECT tgname
         FROM pg_catalog.pg_trigger
        WHERE tgrelid = 'public.family_workspace_settings'::regclass
          AND tgname = 'trg_family_workspace_settings_validate'
          AND NOT tgisinternal`,
    );
    expect(triggerRes.rows).toHaveLength(1);

    // 3. Register Owner and verify user_preferences.theme defaults & PG16 persistence
    const email = `pg.p3c.owner.${runSuffix}@example.com`;
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ email, password: STRONG_PASSWORD, display_name: 'PG Phase3C Owner' })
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

    const meDefault = await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((meDefault.body as { preferences: { theme: string } }).preferences.theme).toBe('light');

    await request(app)
      .patch('/api/v1/me/preferences')
      .set('Authorization', `Bearer ${token}`)
      .send({ theme: 'dark' })
      .expect(200);

    const themeRow = await pool.query<{ theme: string }>(
      'SELECT theme FROM public.user_preferences WHERE user_id = $1',
      [userId],
    );
    expect(themeRow.rows[0]?.theme).toBe('dark');

    // Direct DB CHECK constraint guard on user_preferences.theme (23514)
    await expectPgRejection(
      () =>
        pool.query("UPDATE public.user_preferences SET theme = 'neon' WHERE user_id = $1", [
          userId,
        ]),
      ['23514'],
    );

    // 4. Persist 15,000-char structured Markdown 'document' note on PG16 (with QG-SEC-037 stripping)
    const mdPrefix =
      '## Plano Estratégico 5 Anos PG16\n\t- [ ] Meta patrimonial\n- [x] Fundo líquido\n';
    const docBodyClean = mdPrefix + 'P'.repeat(15_000 - mdPrefix.length);
    const docBodyDirty = `${docBodyClean.slice(0, 100)}\u202E\u0085${docBodyClean.slice(100)}`;

    const noteRes = await request(app)
      .post('/api/v1/notes')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workspace_id: wsId,
        scope: 'personal',
        source_type: 'plan',
        horizon: '5y',
        title: 'PG Plano 15k',
        content: docBodyDirty,
      })
      .expect(201);

    const noteId = (noteRes.body as { id: string }).id;
    expect((noteRes.body as { format: string }).format).toBe('document');

    const noteDbRow = await pool.query<{ format: string; content_len: number; content: string }>(
      'SELECT format, char_length(content)::int AS content_len, content FROM public.financial_notes WHERE id = $1',
      [noteId],
    );
    expect(noteDbRow.rows[0]?.format).toBe('document');
    expect(noteDbRow.rows[0]?.content_len).toBe(15_000);
    expect(noteDbRow.rows[0]?.content).toBe(docBodyClean);

    // Toggle format via PATCH on PG16
    await request(app)
      .patch(`/api/v1/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ format: 'sticky' })
      .expect(200);
    const noteAfterToggle = await pool.query<{ format: string }>(
      'SELECT format FROM public.financial_notes WHERE id = $1',
      [noteId],
    );
    expect(noteAfterToggle.rows[0]?.format).toBe('sticky');

    // 5. Atomic PATCH /api/v1/accounts/:accountId: create, update, A<->B name swap, soft-delete on PG16
    const checkingRes = await request(app)
      .post('/api/v1/accounts')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workspace_id: wsId,
        name: 'PG Checking Pockets',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'PRIVATE',
      })
      .expect(201);
    const checkingAcct = checkingRes.body as AccountDto;
    expect(checkingAcct.pockets).toEqual([]);

    const incomeRes = await request(app)
      .post('/api/v1/accounts')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workspace_id: wsId,
        name: 'PG Salary Source',
        type: 'INCOME',
        subtype: 'SALARY',
        visibility: 'SHARED',
      })
      .expect(201);
    const incomeAcctId = (incomeRes.body as { id: string }).id;

    // 5a. Initial create + account metadata update (visibility PRIVATE -> SHARED while zero ledger entries)
    const exact280Note = 'N'.repeat(280);
    const patchCreateRes = await request(app)
      .patch(`/api/v1/accounts/${checkingAcct.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'PG Checking Principal',
        subtype: 'SAVINGS',
        visibility: 'SHARED',
        pockets: [
          {
            name: 'Alpha',
            allocated_cents: 150_000,
            target_cents: 300_000,
            note: exact280Note,
            sort_order: 2,
          },
          {
            name: 'Beta',
            allocated_cents: 50_000,
            target_cents: null,
            note: null,
            sort_order: 1,
          },
        ],
      })
      .expect(200);
    const afterCreate = patchCreateRes.body as AccountDto;
    expect(afterCreate.name).toBe('PG Checking Principal');
    expect(afterCreate.visibility).toBe('SHARED');
    expect(afterCreate.pockets.map((p) => p.name)).toEqual(['Beta', 'Alpha']);
    const betaPocketId = afterCreate.pockets[0]!.id;
    const alphaPocketId = afterCreate.pockets[1]!.id;
    expect(afterCreate.pockets[1]?.note).toHaveLength(280);

    // 5b. Collision-free A <-> B pocket name swap in ONE atomic PATCH (zero 23505 on uq_account_pockets_account_name_active)
    const patchSwapRes = await request(app)
      .patch(`/api/v1/accounts/${checkingAcct.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        pockets: [
          {
            id: alphaPocketId,
            name: 'Beta',
            allocated_cents: 175_000,
            target_cents: 300_000,
            note: 'Swapped Alpha -> Beta',
            sort_order: 0,
          },
          {
            id: betaPocketId,
            name: 'Alpha',
            allocated_cents: 60_000,
            target_cents: 100_000,
            note: 'Swapped Beta -> Alpha',
            sort_order: 1,
          },
        ],
      })
      .expect(200);
    const afterSwap = patchSwapRes.body as AccountDto;
    expect(afterSwap.pockets[0]?.id).toBe(alphaPocketId);
    expect(afterSwap.pockets[0]?.name).toBe('Beta');
    expect(afterSwap.pockets[1]?.id).toBe(betaPocketId);
    expect(afterSwap.pockets[1]?.name).toBe('Alpha');

    // 5c. Soft-delete betaPocketId ('Alpha') and create brand-new pocket reusing name 'Alpha' in ONE PATCH
    const patchSoftDeleteRes = await request(app)
      .patch(`/api/v1/accounts/${checkingAcct.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        pockets: [
          {
            id: alphaPocketId,
            name: 'Beta',
            allocated_cents: 175_000,
            target_cents: 300_000,
            note: 'Retained pocket',
            sort_order: 0,
          },
          {
            name: 'Alpha',
            allocated_cents: 90_000,
            target_cents: 200_000,
            note: 'Fresh pocket reusing soft-deleted name',
            sort_order: 1,
          },
        ],
      })
      .expect(200);
    const afterSoftDelete = patchSoftDeleteRes.body as AccountDto;
    expect(afterSoftDelete.pockets).toHaveLength(2);
    expect(afterSoftDelete.pockets[1]?.id).not.toBe(betaPocketId);
    expect(afterSoftDelete.pockets[1]?.name).toBe('Alpha');

    // Verify omitted pocket row still exists in PostgreSQL with is_active = false (soft-delete only!)
    const softDeletedDbRow = await pool.query<{ is_active: boolean }>(
      'SELECT is_active FROM public.account_pockets WHERE id = $1',
      [betaPocketId],
    );
    expect(softDeletedDbRow.rows[0]?.is_active).toBe(false);

    // 6. Ledger immutability & ACCOUNT_VISIBILITY_LOCKED (verifies zero FOR UPDATE on append-only ledger_entries)
    await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `pg-p3c-vis-lock-${runSuffix}`)
      .send({
        workspace_id: wsId,
        effective_date: '2026-04-12',
        description: 'PG Opening Balance',
        visibility: 'SHARED',
        entries: [
          { account_id: checkingAcct.id, amount_cents: 250_000 },
          { account_id: incomeAcctId, amount_cents: -250_000 },
        ],
      })
      .expect(201);

    // Changing visibility now returns 422 ACCOUNT_VISIBILITY_LOCKED cleanly under least-privilege qg_app
    const visLockedRes = await request(app)
      .patch(`/api/v1/accounts/${checkingAcct.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ visibility: 'PRIVATE' });
    expect(visLockedRes.status).toBe(422);
    expect((visLockedRes.body as { error: string }).error).toBe('ACCOUNT_VISIBILITY_LOCKED');

    // Updating name and pockets on the locked-visibility account still succeeds and preserves ledger balance
    await request(app)
      .patch(`/api/v1/accounts/${checkingAcct.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'PG Checking Principal Final',
        pockets: [
          {
            id: alphaPocketId,
            name: 'Beta',
            allocated_cents: 180_000,
            target_cents: 300_000,
            note: 'Updated after ledger entries',
            sort_order: 0,
          },
        ],
      })
      .expect(200);

    const balRes = await request(app)
      .get(`/api/v1/accounts/${checkingAcct.id}/balance`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((balRes.body as { balance_cents: number }).balance_cents).toBe(250_000);

    // 6b. Verify PostgreSQL SQL direction filter (?direction=inflow|outflow) matches deriveTransactionDirection
    const pgInflows = await request(app)
      .get(`/api/v1/transactions?workspace_id=${wsId}&direction=inflow`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((pgInflows.body as { pagination: { total: number } }).pagination.total).toBe(1);
    expect((pgInflows.body as { transactions: Array<{ direction: string }> }).transactions[0]?.direction).toBe('inflow');

    const pgOutflows = await request(app)
      .get(`/api/v1/transactions?workspace_id=${wsId}&direction=outflow`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((pgOutflows.body as { pagination: { total: number } }).pagination.total).toBe(0);

    // 7. Least-privilege qg_app enforcement: direct DELETE and TRUNCATE on public.account_pockets fail with 42501
    await expectPgRejection(
      () => pool.query('DELETE FROM public.account_pockets WHERE id = $1', [alphaPocketId]),
      ['42501'],
    );
    await expectPgRejection(() => pool.query('TRUNCATE public.account_pockets'), ['42501']);

    // 8. Verify ACCOUNT_UPDATED & PREFERENCES_UPDATED audit trail with valid 64-hex ip_hash
    const auditRes = await pool.query<{ action: string; ip_hash: string | null }>(
      `SELECT action, ip_hash
         FROM public.security_audit_logs
        WHERE user_id = $1`,
      [userId],
    );
    const actions = auditRes.rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['PREFERENCES_UPDATED', 'ACCOUNT_UPDATED']));
    for (const row of auditRes.rows) {
      if (row.ip_hash !== null) {
        expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  }, 20_000);
});
