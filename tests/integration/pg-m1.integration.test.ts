import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const TEST_DATABASE_MIGRATION_URL = process.env['TEST_DATABASE_MIGRATION_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgIntegrationPassword#2026';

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

describePg('PostgreSQL 16 Real Integration Suite — M1 Ledger, Triggers, Concurrency & Least Privilege', () => {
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
      JWT_SECRET: 'PgIntegrationTestSecretKey!9876543210abcdefABCDEF',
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
        api: { maxRequests: 500, windowMs: 60_000 },
      },
    });
  });

  afterAll(async () => {
    if (pool !== undefined) {
      await pool.end();
    }
  });

  it('runs as least-privilege non-superuser qg_app and blocks schema_migrations access (QG-SEC-003)', async () => {
    const roleRes = await pool.query<{
      current_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT current_user, rolsuper, rolbypassrls
         FROM pg_roles
        WHERE rolname = current_user`,
    );

    const role = roleRes.rows[0];
    expect(role).toBeDefined();
    expect(role?.current_user).toBe('qg_app');
    expect(role?.rolsuper).toBe(false);
    expect(role?.rolbypassrls).toBe(false);

    // Runtime role MUST NOT be able to read or mutate schema_migrations
    await expectPgRejection(() => pool.query('SELECT * FROM public.schema_migrations'), ['42501']);

    // Readiness endpoint reports 200 ready against live PG16
    const readyRes = await request(app).get('/health/ready').expect(200);
    expect(readyRes.body).toEqual(
      expect.objectContaining({
        status: 'ready',
        checks: { database: 'up' },
      }),
    );
  });

  it('executes full HTTP flow, verifies DB-level immutability, handles concurrent duplicate Idempotency-Key without 25P02, and enforces reversal & trigger invariants', async () => {
    // 1. Register & Login User A
    const emailA = `pg.owner.${runSuffix}@example.com`;
    const regA = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: emailA,
        password: STRONG_PASSWORD,
        display_name: 'PG Owner',
      })
      .expect(201);

    const {
      user: { id: userAId },
      default_workspace: { id: wsId },
    } = regA.body as {
      user: { id: string };
      default_workspace: { id: string };
    };

    const loginA = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: emailA, password: STRONG_PASSWORD })
      .expect(200);
    const tokenA = (loginA.body as { access_token: string }).access_token;

    // 2. Create Accounts (BRL SHARED Asset/Expense/Liability + USD Asset)
    const createAcct = async (payload: {
      name: string;
      type: 'ASSET' | 'LIABILITY' | 'EXPENSE';
      currency?: string;
      visibility?: 'PRIVATE' | 'SHARED';
    }): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ workspace_id: wsId, ...payload })
        .expect(201);
      return (res.body as { id: string }).id;
    };

    const brlCheckingId = await createAcct({
      name: 'PG Checking',
      type: 'ASSET',
      visibility: 'SHARED',
    });
    const brlExpenseId = await createAcct({
      name: 'PG Groceries',
      type: 'EXPENSE',
      visibility: 'SHARED',
    });
    const brlCardId = await createAcct({
      name: 'PG Credit Card',
      type: 'LIABILITY',
      visibility: 'SHARED',
    });
    const usdWalletId = await createAcct({
      name: 'PG USD Wallet',
      type: 'ASSET',
      currency: 'USD',
      visibility: 'SHARED',
    });

    // 3. Post Balanced SHARED Transaction & Verify Balances
    const txRes = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('Idempotency-Key', `pg-tx-base-${runSuffix}`)
      .send({
        workspace_id: wsId,
        effective_date: '2026-03-15',
        description: 'PG groceries on card',
        visibility: 'SHARED',
        entries: [
          { account_id: brlExpenseId, amount_cents: 35_000, memo: 'Groceries' },
          { account_id: brlCardId, amount_cents: -35_000, memo: 'Card charge' },
        ],
      })
      .expect(201);
    const baseTxId = (txRes.body as { id: string }).id;

    const cardBal = await request(app)
      .get(`/api/v1/accounts/${brlCardId}/balance`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(cardBal.body).toEqual(
      expect.objectContaining({
        normal_side: 'CREDIT',
        balance_cents: 35_000,
        signed_balance_cents: -35_000,
        entry_count: 1,
      }),
    );

    // 4. Direct DB Immutability Checks as least-privilege qg_app (42501 privilege denied)
    await expectPgRejection(
      () =>
        pool.query(
          'UPDATE public.ledger_entries SET amount_cents = 999999 WHERE transaction_id = $1',
          [baseTxId],
        ),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.ledger_entries WHERE transaction_id = $1', [baseTxId]),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () =>
        pool.query("UPDATE public.ledger_transactions SET description = 'tampered' WHERE id = $1", [
          baseTxId,
        ]),
      ['42501', '23514'],
    );
    await expectPgRejection(
      () => pool.query('DELETE FROM public.ledger_transactions WHERE id = $1', [baseTxId]),
      ['42501', '23514'],
    );

    // If migrator connection URL is provided (e.g. CI), also prove immutability triggers block table owner (23514)
    if (TEST_DATABASE_MIGRATION_URL !== undefined && TEST_DATABASE_MIGRATION_URL.length > 0) {
      const migratorPool = new Pool({ connectionString: TEST_DATABASE_MIGRATION_URL, max: 2 });
      try {
        await expectPgRejection(
          () =>
            migratorPool.query(
              'UPDATE public.ledger_entries SET amount_cents = 999999 WHERE transaction_id = $1',
              [baseTxId],
            ),
          ['23514'],
        );
        await expectPgRejection(
          () =>
            migratorPool.query('DELETE FROM public.ledger_transactions WHERE id = $1', [baseTxId]),
          ['23514'],
        );
      } finally {
        await migratorPool.end();
      }
    }

    // 5. Concurrent Duplicate Idempotency-Key Race (`Promise.all`) -> ZERO 25P02 errors!
    const raceKey = `pg-concurrent-race-${runSuffix}`;
    const racePayload = {
      workspace_id: wsId,
      effective_date: '2026-03-16',
      description: 'Concurrent idempotent payment',
      visibility: 'SHARED',
      entries: [
        { account_id: brlCardId, amount_cents: 10_000 },
        { account_id: brlCheckingId, amount_cents: -10_000 },
      ],
    };

    const raceResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/v1/transactions')
          .set('Authorization', `Bearer ${tokenA}`)
          .set('Idempotency-Key', raceKey)
          .send(racePayload),
      ),
    );

    const statuses = raceResponses.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 200)).toBe(true);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(4);

    const raceTxIds = new Set(raceResponses.map((r) => (r.body as { id: string }).id));
    expect(raceTxIds.size).toBe(1);

    for (const res of raceResponses) {
      if (res.status === 200) {
        expect(res.headers['idempotency-replayed']).toBe('true');
      }
    }

    // Checking account debited/credited exactly once (-10_000)
    const checkingBal = await request(app)
      .get(`/api/v1/accounts/${brlCheckingId}/balance`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect((checkingBal.body as { balance_cents: number }).balance_cents).toBe(-10_000);

    // 6. Reversal Parity (PRIVATE reversal of SHARED rejected at HTTP & DB trigger levels)
    const illegalPrivateRev = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('Idempotency-Key', `pg-illegal-priv-rev-${runSuffix}`)
      .send({
        workspace_id: wsId,
        effective_date: '2026-03-17',
        description: 'Illegal private reversal of shared tx',
        visibility: 'PRIVATE',
        reversal_of_transaction_id: baseTxId,
        entries: [
          { account_id: brlExpenseId, amount_cents: -35_000 },
          { account_id: brlCardId, amount_cents: 35_000 },
        ],
      });
    expect(illegalPrivateRev.status).toBe(422);
    expect((illegalPrivateRev.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');

    // Valid SHARED reversal succeeds and zeroes groceries balance
    await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('Idempotency-Key', `pg-valid-shared-rev-${runSuffix}`)
      .send({
        workspace_id: wsId,
        effective_date: '2026-03-17',
        description: 'Valid shared reversal',
        visibility: 'SHARED',
        reversal_of_transaction_id: baseTxId,
        entries: [
          { account_id: brlCardId, amount_cents: 35_000 },
          { account_id: brlExpenseId, amount_cents: -35_000 },
        ],
      })
      .expect(201);

    const groceriesAfterRev = await request(app)
      .get(`/api/v1/accounts/${brlExpenseId}/balance`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(Object.is((groceriesAfterRev.body as { balance_cents: number }).balance_cents, 0)).toBe(
      true,
    );

    // 6b. Concurrent identical reversal retry (`Promise.all`) returns 1x 201 + 4x 200 Idempotency-Replayed: true
    //     with ZERO 409 TRANSACTION_ALREADY_REVERSED or 25P02 errors (QG-SEC-024)
    const revRaceTargetRes = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('Idempotency-Key', `pg-rev-race-target-${runSuffix}`)
      .send({
        workspace_id: wsId,
        effective_date: '2026-03-17',
        description: 'Target transaction for concurrent reversal retry test',
        visibility: 'SHARED',
        entries: [
          { account_id: brlExpenseId, amount_cents: 8_000 },
          { account_id: brlCheckingId, amount_cents: -8_000 },
        ],
      })
      .expect(201);
    const revRaceTargetId = (revRaceTargetRes.body as { id: string }).id;

    const concurrentRevKey = `pg-concurrent-rev-${runSuffix}`;
    const concurrentRevPayload = {
      workspace_id: wsId,
      effective_date: '2026-03-17',
      description: 'Concurrent identical reversal retry',
      visibility: 'SHARED',
      reversal_of_transaction_id: revRaceTargetId,
      entries: [
        { account_id: brlCheckingId, amount_cents: 8_000 },
        { account_id: brlExpenseId, amount_cents: -8_000 },
      ],
    };

    const revRaceResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/v1/transactions')
          .set('Authorization', `Bearer ${tokenA}`)
          .set('Idempotency-Key', concurrentRevKey)
          .send(concurrentRevPayload),
      ),
    );

    const revRaceStatuses = revRaceResponses.map((r) => r.status);
    expect(revRaceStatuses.every((s) => s === 201 || s === 200)).toBe(true);
    expect(revRaceStatuses.filter((s) => s === 201)).toHaveLength(1);
    expect(revRaceStatuses.filter((s) => s === 200)).toHaveLength(4);

    const revRaceIds = new Set(revRaceResponses.map((r) => (r.body as { id: string }).id));
    expect(revRaceIds.size).toBe(1);

    for (const res of revRaceResponses) {
      if (res.status === 200) {
        expect(res.headers['idempotency-replayed']).toBe('true');
      }
    }

    // Subsequent reversal with a DIFFERENT Idempotency-Key MUST still return 409 TRANSACTION_ALREADY_REVERSED
    const duplicateDistinctKeyRev = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('Idempotency-Key', `pg-distinct-dup-rev-${runSuffix}`)
      .send(concurrentRevPayload);
    expect(duplicateDistinctKeyRev.status).toBe(409);
    expect((duplicateDistinctKeyRev.body as { error: string }).error).toBe(
      'TRANSACTION_ALREADY_REVERSED',
    );

    // Confirm strictly 1 reversal persisted in PG16 and groceries balance returned cleanly to +0
    const revCountRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM public.ledger_transactions
        WHERE reversal_of_transaction_id = $1`,
      [revRaceTargetId],
    );
    expect(revCountRes.rows[0]?.cnt).toBe(1);

    const groceriesAfterRevRace = await request(app)
      .get(`/api/v1/accounts/${brlExpenseId}/balance`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(
      Object.is((groceriesAfterRevRace.body as { balance_cents: number }).balance_cents, 0),
    ).toBe(true);

    // 7. Direct PostgreSQL Trigger & Constraint Enforcement (bypassing HTTP/app validation)
    const dummyHash = 'a'.repeat(64);

    // 7a. Deferred zero-sum trigger rejects unbalanced transaction at COMMIT (23514)
    await expectPgRejection(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txIns = await client.query<{ id: string }>(
          `INSERT INTO public.ledger_transactions (
             workspace_id, owner_user_id, idempotency_key, request_hash,
             currency, effective_date, description, visibility
           )
           VALUES ($1, $2, $3, $4, 'BRL', '2026-03-18', 'DB unbalanced test', 'SHARED')
           RETURNING id`,
          [wsId, userAId, `db-unbalanced-${runSuffix}`, dummyHash],
        );
        const badTxId = txIns.rows[0]?.id;
        await client.query(
          `INSERT INTO public.ledger_entries (workspace_id, transaction_id, account_id, currency, amount_cents)
           VALUES ($1, $2, $3, 'BRL', 1001), ($1, $2, $4, 'BRL', -1000)`,
          [wsId, badTxId, brlExpenseId, brlCheckingId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }, ['23514']);

    // 7b. created_xid sealing prevents appending stray entry to an already-committed transaction (23514)
    await expectPgRejection(
      () =>
        pool.query(
          `INSERT INTO public.ledger_entries (workspace_id, transaction_id, account_id, currency, amount_cents)
           VALUES ($1, $2, $3, 'BRL', 100)`,
          [wsId, baseTxId, brlExpenseId],
        ),
      ['23514'],
    );

    // 7c. Composite currency FK rejects mixing USD account into a BRL transaction (23503)
    await expectPgRejection(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txIns = await client.query<{ id: string }>(
          `INSERT INTO public.ledger_transactions (
             workspace_id, owner_user_id, idempotency_key, request_hash,
             currency, effective_date, description, visibility
           )
           VALUES ($1, $2, $3, $4, 'BRL', '2026-03-18', 'DB mixed currency test', 'SHARED')
           RETURNING id`,
          [wsId, userAId, `db-fx-${runSuffix}`, dummyHash],
        );
        const fxTxId = txIns.rows[0]?.id;
        await client.query(
          `INSERT INTO public.ledger_entries (workspace_id, transaction_id, account_id, currency, amount_cents)
           VALUES ($1, $2, $3, 'BRL', 100)`,
          [wsId, fxTxId, usdWalletId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }, ['23503']);

    // 7d. Account visibility drift trigger blocks mutating visibility once ledger entries exist (QG-SEC-020)
    await expectPgRejection(
      () =>
        pool.query("UPDATE public.accounts SET visibility = 'PRIVATE' WHERE id = $1", [
          brlExpenseId,
        ]),
      ['23514'],
    );

    // 7e. DB-level reversal visibility parity trigger blocks direct PRIVATE reversal of SHARED tx (QG-SEC-018)
    await expectPgRejection(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO public.ledger_transactions (
             workspace_id, owner_user_id, idempotency_key, request_hash,
             currency, effective_date, description, visibility, reversal_of_transaction_id
           )
           VALUES ($1, $2, $3, $4, 'BRL', '2026-03-18', 'DB private rev of shared', 'PRIVATE', $5)`,
          [wsId, userAId, `db-priv-rev-${runSuffix}`, dummyHash, [...raceTxIds][0]],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }, ['23514']);
  }, 15_000);
});
