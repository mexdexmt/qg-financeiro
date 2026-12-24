import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import {
  OPEN_FINANCE_ERROR_CODES,
  signOpenFinanceWebhookPayload,
} from '../../src/domain/open-finance';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';
import {
  createSandboxOpenFinanceAdapter,
  type SandboxOpenFinanceAdapter,
} from '../../src/security/open-finance-provider';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgOpenFinancePassword#2026';
const PG_JWT_SECRET = 'PgPhase5OpenFinanceSecretKey!0123456789abcdef';
const PG_IAM_ENCRYPTION_KEY =
  '4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c';
const PG_SANDBOX_WEBHOOK_SECRET = 'pg-m10-open-finance-sandbox-webhook-secret-2026';

// Skip cleanly during Docker-free local `npm test`; execute live against PG16 in CI `postgres-integration`.
const describePg =
  TEST_DATABASE_URL !== undefined && TEST_DATABASE_URL.length > 0 ? describe : describe.skip;

interface PgErrorShape {
  readonly code?: string;
  readonly message?: string;
}

const ALL_FOUR_OPEN_FINANCE_TABLES = [
  'open_finance_connections',
  'open_finance_linked_accounts',
  'open_finance_sync_events',
  'open_finance_external_transactions',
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

describePg('PostgreSQL 16 Real Integration Suite — Phase 5 / Stage 10 Open Finance Brasil (Migration 011)', () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;
  let sandboxAdapter: SandboxOpenFinanceAdapter;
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
      OPEN_FINANCE_SANDBOX_ENABLED: 'true',
      OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET: PG_SANDBOX_WEBHOOK_SECRET,
      OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS: '300',
    });

    sandboxAdapter = createSandboxOpenFinanceAdapter(env);

    app = createApp({
      env,
      repositories: createPgM1Repositories(pool),
      openFinanceProviders: {
        sandbox: sandboxAdapter,
      },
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
      openFinanceRateLimits: {
        syncUser: { maxRequests: 100, windowMs: 60_000 },
        webhookIp: { maxRequests: 100, windowMs: 60_000 },
      },
    });
  });

  afterAll(async () => {
    if (pool !== undefined) {
      await pool.end();
    }
  });

  it('verifies non-superuser qg_app role, Migration 011 schema, full Open Finance lifecycle (connect, complete, sync dedup, reserve mapping, signed/duplicate webhooks, renew, revoke with credentials_encrypted IS NULL), security_audit_logs actions, and 42501 DELETE/TRUNCATE denial on all 4 tables', async () => {
    // =========================================================================
    // 1. Verify runtime role is least-privilege non-superuser `qg_app`
    // =========================================================================
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // =========================================================================
    // 2. Verify Migration 011 schema (4 tables + uq_financial_notes_id_workspace)
    // =========================================================================
    const tablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = ANY($1::text[])`,
      [[...ALL_FOUR_OPEN_FINANCE_TABLES]],
    );
    expect(tablesRes.rows.map((r) => r.table_name).sort()).toEqual(
      [...ALL_FOUR_OPEN_FINANCE_TABLES].sort(),
    );

    const noteUqRes = await pool.query<{ conname: string }>(
      `SELECT conname
         FROM pg_catalog.pg_constraint
        WHERE conname = 'uq_financial_notes_id_workspace'
          AND conrelid = 'public.financial_notes'::regclass`,
    );
    expect(noteUqRes.rows).toHaveLength(1);

    // =========================================================================
    // 3. Register owner user, create Allocation Bucket & 1y Plan Note
    // =========================================================================
    const ownerEmail = `pg-m10-owner-${runSuffix}@qgbank.test`;
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: ownerEmail,
        password: STRONG_PASSWORD,
        display_name: 'PG16 Open Finance Owner',
      })
      .expect(201);

    const {
      access_token: accessToken,
      user: { id: userId },
      default_workspace: { id: workspaceId },
    } = regRes.body as {
      access_token: string;
      user: { id: string };
      default_workspace: { id: string };
    };

    const bucketRes = await request(app)
      .put('/api/v1/buckets')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        workspace_id: workspaceId,
        visibility: 'PRIVATE',
        currency: 'BRL',
        buckets: [
          { name: 'Reserva PG16', category: 'EMERGENCY_RESERVE', target_bps: 10_000 },
        ],
      })
      .expect(200);
    const bucketId = (bucketRes.body as { buckets: Array<{ id: string }> }).buckets[0]!.id;

    const noteRes = await request(app)
      .post('/api/v1/notes')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        workspace_id: workspaceId,
        scope: 'personal',
        source_type: 'plan',
        horizon: '1y',
        title: 'Plano 1 Ano PG16',
        content: 'Reserva de liquidez diária no Cofrinho Itaú.',
      })
      .expect(201);
    const planNoteId = (noteRes.body as { id: string }).id;

    // =========================================================================
    // 4. Connect Start -> Complete -> Idempotent Re-Sync -> Reserve Mapping
    // =========================================================================
    const startRes = await request(app)
      .post('/api/v1/open-finance/connect/start')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        workspace_id: workspaceId,
        institution_code: 'itau',
        visibility: 'PRIVATE',
        consent_days: 90,
      })
      .expect(201);

    const connectionId = (startRes.body as { connection: { id: string } }).connection.id;
    const sandboxItemId = (startRes.body as { sandbox_item_id: string }).sandbox_item_id;

    const pendingRow = await pool.query<{
      status: string;
      credentials_encrypted: string | null;
    }>(
      `SELECT status, credentials_encrypted
         FROM public.open_finance_connections
        WHERE id = $1`,
      [connectionId],
    );
    expect(pendingRow.rows[0]?.status).toBe('PENDING_CONSENT');
    expect(pendingRow.rows[0]?.credentials_encrypted).not.toBeNull();
    expect(pendingRow.rows[0]?.credentials_encrypted).not.toContain(sandboxItemId);

    const completeRes = await request(app)
      .post(`/api/v1/open-finance/connections/${connectionId}/complete`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ external_item_id: sandboxItemId })
      .expect(200);

    const completeBody = completeRes.body as {
      connection: {
        consent_expires_at: string;
        linked_accounts: Array<{ id: string; external_type: string }>;
      };
      sync_summary: {
        accounts_updated: number;
        reserves_updated: number;
        transactions_ingested: number;
        transactions_deduplicated: number;
      };
    };
    expect(completeBody.sync_summary).toEqual({
      accounts_updated: 3,
      reserves_updated: 1,
      transactions_ingested: 3,
      transactions_deduplicated: 0,
    });
    const expiresBeforeRenew = completeBody.connection.consent_expires_at;
    const reserveLinkedAccountId = completeBody.connection.linked_accounts.find(
      (a) => a.external_type === 'RESERVE_BOX',
    )!.id;

    // Verify zero-sum double-entry invariant in PG16 ledger_entries
    const ledgerSumRes = await pool.query<{
      tx_count: string;
      unbalanced_count: string;
    }>(
      `SELECT COUNT(*)::text AS tx_count,
              COUNT(*) FILTER (WHERE entry_sum <> 0)::text AS unbalanced_count
         FROM (
           SELECT lt.id, SUM(le.amount_cents) AS entry_sum
             FROM public.ledger_transactions lt
             JOIN public.ledger_entries le
               ON le.transaction_id = lt.id
              AND le.workspace_id = lt.workspace_id
            WHERE lt.workspace_id = $1
            GROUP BY lt.id
         ) s`,
      [workspaceId],
    );
    expect(Number(ledgerSumRes.rows[0]?.tx_count)).toBe(3);
    expect(Number(ledgerSumRes.rows[0]?.unbalanced_count)).toBe(0);

    // Idempotent re-sync -> 0 ingested, 3 deduplicated
    const resyncRes = await request(app)
      .post(`/api/v1/open-finance/connections/${connectionId}/sync`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({})
      .expect(200);
    expect((resyncRes.body as { sync_summary: Record<string, number> }).sync_summary).toEqual({
      accounts_updated: 3,
      reserves_updated: 1,
      transactions_ingested: 0,
      transactions_deduplicated: 3,
    });

    // Reserve mapping persisted in PG16
    await request(app)
      .patch(`/api/v1/open-finance/linked-accounts/${reserveLinkedAccountId}/mapping`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        mapped_bucket_id: bucketId,
        mapped_plan_note_id: planNoteId,
        mapped_plan_horizon: '1y',
      })
      .expect(200);

    const mappedRow = await pool.query<{
      mapped_bucket_id: string | null;
      mapped_plan_note_id: string | null;
      mapped_plan_horizon: string | null;
    }>(
      `SELECT mapped_bucket_id, mapped_plan_note_id, mapped_plan_horizon
         FROM public.open_finance_linked_accounts
        WHERE id = $1`,
      [reserveLinkedAccountId],
    );
    expect(mappedRow.rows[0]).toEqual({
      mapped_bucket_id: bucketId,
      mapped_plan_note_id: planNoteId,
      mapped_plan_horizon: '1y',
    });

    // =========================================================================
    // 5. Webhooks: Rejected Signature Audit, Signed Ingestion & Duplicate Delivery
    // =========================================================================
    const webhookSecret = sandboxAdapter.getWebhookSecret();
    sandboxAdapter.addSyntheticTransaction(sandboxItemId, {
      externalTxId: `${sandboxItemId}_pg_webhook_tx_01`,
      externalAccountId: `${sandboxItemId}_itau_checking`,
      postedDate: new Date().toISOString().slice(0, 10),
      amountCents: -11_250,
      currency: 'BRL',
      description: 'Compra Débito Webhook PG16',
      counterparty: 'Farmácia Central',
      category: 'Saúde',
      rawStatus: 'POSTED',
    });

    const webhookBody = JSON.stringify({
      event_id: `pg_evt_${runSuffix}_01`,
      event_type: 'TRANSACTIONS_CREATED',
      item_id: sandboxItemId,
    });
    const nowSec = Math.floor(Date.now() / 1_000);

    // Invalid signature -> 401 & records OPEN_FINANCE_WEBHOOK_REJECTED audit
    await request(app)
      .post('/api/v1/open-finance/webhooks/sandbox')
      .set('Content-Type', 'application/json')
      .set('X-OpenFinance-Timestamp', String(nowSec))
      .set('X-OpenFinance-Signature', 'sha256=' + '0'.repeat(64))
      .send(webhookBody)
      .expect(401);

    // Valid signed webhook -> 200 PROCESSED
    const validSig = signOpenFinanceWebhookPayload({
      secret: webhookSecret,
      timestampSeconds: nowSec,
      rawBody: webhookBody,
    });
    const whOkRes = await request(app)
      .post('/api/v1/open-finance/webhooks/sandbox')
      .set('Content-Type', 'application/json')
      .set('X-OpenFinance-Timestamp', String(nowSec))
      .set('X-OpenFinance-Signature', validSig)
      .send(webhookBody)
      .expect(200);
    expect(whOkRes.body).toEqual({
      received: true,
      status: 'PROCESSED',
      event_id: `pg_evt_${runSuffix}_01`,
      sync_summary: {
        accounts_updated: 3,
        reserves_updated: 1,
        transactions_ingested: 1,
        transactions_deduplicated: 3,
      },
    });

    // Duplicate webhook -> 200 IGNORED_DUPLICATE
    const whDupRes = await request(app)
      .post('/api/v1/open-finance/webhooks/sandbox')
      .set('Content-Type', 'application/json')
      .set('X-OpenFinance-Timestamp', String(nowSec))
      .set('X-OpenFinance-Signature', validSig)
      .send(webhookBody)
      .expect(200);
    expect(whDupRes.body).toEqual({
      received: true,
      status: 'IGNORED_DUPLICATE',
      event_id: `pg_evt_${runSuffix}_01`,
    });

    // =========================================================================
    // 6. Consent Renew & Consent Revoke (credentials_encrypted IS NULL)
    // =========================================================================
    const renewRes = await request(app)
      .post(`/api/v1/open-finance/connections/${connectionId}/renew`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ consent_days: 365 })
      .expect(200);
    const renewCompleteRes = await request(app)
      .post(`/api/v1/open-finance/connections/${connectionId}/complete`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ external_item_id: (renewRes.body as { sandbox_item_id: string }).sandbox_item_id })
      .expect(200);
    const expiresAfterRenew = (
      renewCompleteRes.body as { connection: { consent_expires_at: string } }
    ).connection.consent_expires_at;
    expect(Date.parse(expiresAfterRenew)).toBeGreaterThan(Date.parse(expiresBeforeRenew));

    // Revoke connection -> status = 'REVOKED', credentials_encrypted IS NULL, history preserved
    await request(app)
      .delete(`/api/v1/open-finance/connections/${connectionId}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);

    const revokedConnRow = await pool.query<{
      status: string;
      revoked_at: Date | null;
      revoke_reason: string | null;
      credentials_encrypted: string | null;
    }>(
      `SELECT status, revoked_at, revoke_reason, credentials_encrypted
         FROM public.open_finance_connections
        WHERE id = $1`,
      [connectionId],
    );
    expect(revokedConnRow.rows[0]?.status).toBe('REVOKED');
    expect(revokedConnRow.rows[0]?.revoked_at).not.toBeNull();
    expect(revokedConnRow.rows[0]?.revoke_reason).toBe('USER_REVOKED');
    expect(revokedConnRow.rows[0]?.credentials_encrypted).toBeNull();

    // Sync after revoke is rejected with 422 OPEN_FINANCE_CONNECTION_REVOKED
    const blockedSyncRes = await request(app)
      .post(`/api/v1/open-finance/connections/${connectionId}/sync`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({})
      .expect(422);
    expect((blockedSyncRes.body as { error: string }).error).toBe(
      OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_CONNECTION_REVOKED,
    );

    // =========================================================================
    // 7. Verify all 7 Open Finance audit actions persisted in security_audit_logs
    // =========================================================================
    const auditRes = await pool.query<{ action: string }>(
      `SELECT action
         FROM public.security_audit_logs
        WHERE user_id = $1`,
      [userId],
    );
    expect(auditRes.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'OPEN_FINANCE_CONSENT_STARTED',
        'OPEN_FINANCE_CONNECTED',
        'OPEN_FINANCE_SYNCED',
        'OPEN_FINANCE_MAPPING_UPDATED',
        'OPEN_FINANCE_CONSENT_REVOKED',
        'OPEN_FINANCE_WEBHOOK_PROCESSED',
        'OPEN_FINANCE_WEBHOOK_REJECTED',
      ]),
    );

    // =========================================================================
    // 8. Least-Privilege qg_app: 42501 on DELETE & TRUNCATE across ALL 4 tables
    // =========================================================================
    const sampleEventRow = await pool.query<{ id: string }>(
      `SELECT id FROM public.open_finance_sync_events WHERE connection_id = $1 LIMIT 1`,
      [connectionId],
    );
    const sampleExtTxRow = await pool.query<{ id: string }>(
      `SELECT id FROM public.open_finance_external_transactions WHERE workspace_id = $1 LIMIT 1`,
      [workspaceId],
    );
    const sampleEventId = sampleEventRow.rows[0]!.id;
    const sampleExtTxId = sampleExtTxRow.rows[0]!.id;

    const deleteTargets: ReadonlyArray<
      readonly [(typeof ALL_FOUR_OPEN_FINANCE_TABLES)[number], string]
    > = [
      ['open_finance_connections', connectionId],
      ['open_finance_linked_accounts', reserveLinkedAccountId],
      ['open_finance_sync_events', sampleEventId],
      ['open_finance_external_transactions', sampleExtTxId],
    ];

    expect(deleteTargets).toHaveLength(ALL_FOUR_OPEN_FINANCE_TABLES.length);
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
