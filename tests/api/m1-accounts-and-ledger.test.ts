import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';

const STRONG_PASSWORD = 'StrongBankingPassword#2026';

interface RegisteredActor {
  readonly userId: string;
  readonly token: string;
  readonly personalWorkspaceId: string;
}

function buildApp(): {
  readonly repos: InMemoryM1Repositories;
  readonly app: ReturnType<typeof createApp>;
} {
  const env = loadEnv({
    NODE_ENV: 'test',
    ALLOW_PUBLIC_REGISTRATION: 'true',
    JWT_SECRET: 'LedgerTestSuiteSecretKey!0123456789abcdefABCDEF',
  });
  const repos = createInMemoryM1Repositories();
  const app = createApp({
    env,
    repositories: repos,
    rateLimits: {
      register: { maxRequests: 100, windowMs: 60_000 },
      loginIp: { maxRequests: 100, windowMs: 60_000 },
      loginEmail: { maxRequests: 100, windowMs: 60_000 },
      api: { maxRequests: 500, windowMs: 60_000 },
    },
  });
  return { repos, app };
}

async function registerActor(
  app: ReturnType<typeof createApp>,
  email: string,
  displayName: string,
): Promise<RegisteredActor> {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: STRONG_PASSWORD, display_name: displayName })
    .expect(201);

  const body = res.body as {
    access_token: string;
    user: { id: string };
    default_workspace: { id: string };
  };

  return {
    userId: body.user.id,
    token: body.access_token,
    personalWorkspaceId: body.default_workspace.id,
  };
}

async function createAccount(
  app: ReturnType<typeof createApp>,
  token: string,
  payload: {
    readonly workspace_id: string;
    readonly name: string;
    readonly type: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
    readonly subtype?: string;
    readonly currency?: string;
    readonly visibility?: 'PRIVATE' | 'SHARED';
  },
): Promise<{ readonly id: string; readonly currency: string; readonly visibility: string }> {
  const res = await request(app)
    .post('/api/v1/accounts')
    .set('Authorization', `Bearer ${token}`)
    .send(payload)
    .expect(201);

  return res.body as { id: string; currency: string; visibility: string };
}

describe('M1 Accounts & Immutable Double-Entry Ledger API (INV-02..INV-07, INV-17)', () => {
  describe('Accounts, Normal-Side Balances, JS -0 Normalization & as_of Historical Queries', () => {
    it('computes normal-side balances across all 5 account types, normalizes -0 to +0, preserves workspace trial balance = 0, and supports as_of', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'ledger.owner@example.com', 'Ledger Owner');
      const wsId = owner.personalWorkspaceId;

      // Mass-assignment guard (.strict()) rejects client-supplied owner_user_id
      const massAssignRes = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Injected Owner',
          type: 'ASSET',
          owner_user_id: crypto.randomUUID(),
        });
      expect(massAssignRes.status).toBe(400);
      expect((massAssignRes.body as { error: string }).error).toBe('VALIDATION_ERROR');

      const checking = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Conta Corrente',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const creditCard = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Cartao Principal',
        type: 'LIABILITY',
        subtype: 'CREDIT_CARD',
      });
      const salary = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Salario',
        type: 'INCOME',
        subtype: 'SALARY',
      });
      const groceries = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Alimentacao',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });
      const openingEquity = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Saldo Inicial',
        type: 'EQUITY',
        subtype: 'OPENING_BALANCE',
      });

      // Duplicate active account name in same scope -> 409 ACCOUNT_NAME_CONFLICT
      const dupAccount = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: '  conta corrente  ',
          type: 'ASSET',
        });
      expect(dupAccount.status).toBe(409);
      expect((dupAccount.body as { error: string }).error).toBe('ACCOUNT_NAME_CONFLICT');

      // Zero-entry CREDIT-normal accounts MUST normalize balance_cents to positive 0 (never -0)
      for (const creditAcct of [creditCard, salary, openingEquity]) {
        const zeroRes = await request(app)
          .get(`/api/v1/accounts/${creditAcct.id}/balance`)
          .set('Authorization', `Bearer ${owner.token}`)
          .expect(200);
        const zeroBody = zeroRes.body as {
          normal_side: string;
          balance_cents: number;
          signed_balance_cents: number;
          entry_count: number;
        };
        expect(zeroBody.normal_side).toBe('CREDIT');
        expect(Object.is(zeroBody.balance_cents, 0)).toBe(true);
        expect(Object.is(zeroBody.signed_balance_cents, 0)).toBe(true);
        expect(zeroBody.entry_count).toBe(0);
      }

      // Tx 1 (2026-03-01): Opening equity R$ 2.000,00 -> Debit ASSET +200_000, Credit EQUITY -200_000
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'tx-opening-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-01',
          description: 'Opening balance',
          visibility: 'PRIVATE',
          entries: [
            { account_id: checking.id, amount_cents: 200_000 },
            { account_id: openingEquity.id, amount_cents: -200_000 },
          ],
        })
        .expect(201);

      // Tx 2 (2026-03-05): Salary R$ 5.000,00 -> Debit ASSET +500_000, Credit INCOME -500_000
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'tx-salary-002')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-05',
          description: 'Monthly salary',
          visibility: 'PRIVATE',
          entries: [
            { account_id: checking.id, amount_cents: 500_000 },
            { account_id: salary.id, amount_cents: -500_000 },
          ],
        })
        .expect(201);

      // Tx 3 (2026-03-15): Card purchase R$ 1.000,00 -> Debit EXPENSE +100_000, Credit LIABILITY -100_000
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'tx-card-003')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-15',
          description: 'Supermarket',
          visibility: 'PRIVATE',
          entries: [
            { account_id: groceries.id, amount_cents: 100_000 },
            { account_id: creditCard.id, amount_cents: -100_000 },
          ],
        })
        .expect(201);

      // Verify normal-side presentation across all 5 accounts + Workspace Trial Balance === 0 (INV-04)
      const expectedBalances: Array<{
        id: string;
        normalSide: 'DEBIT' | 'CREDIT';
        balance: number;
        signed: number;
      }> = [
        { id: checking.id, normalSide: 'DEBIT', balance: 700_000, signed: 700_000 },
        { id: groceries.id, normalSide: 'DEBIT', balance: 100_000, signed: 100_000 },
        { id: creditCard.id, normalSide: 'CREDIT', balance: 100_000, signed: -100_000 },
        { id: salary.id, normalSide: 'CREDIT', balance: 500_000, signed: -500_000 },
        { id: openingEquity.id, normalSide: 'CREDIT', balance: 200_000, signed: -200_000 },
      ];

      let workspaceSignedSum = 0;
      for (const expected of expectedBalances) {
        const res = await request(app)
          .get(`/api/v1/accounts/${expected.id}/balance`)
          .set('Authorization', `Bearer ${owner.token}`)
          .expect(200);
        const b = res.body as {
          normal_side: string;
          balance_cents: number;
          signed_balance_cents: number;
        };
        expect(b.normal_side).toBe(expected.normalSide);
        expect(b.balance_cents).toBe(expected.balance);
        expect(b.signed_balance_cents).toBe(expected.signed);
        workspaceSignedSum += b.signed_balance_cents;
      }
      expect(workspaceSignedSum).toBe(0);

      // Historical as_of balance checks
      const beforeAll = await request(app)
        .get(`/api/v1/accounts/${checking.id}/balance?as_of=2026-02-28`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(beforeAll.body).toEqual(
        expect.objectContaining({ balance_cents: 0, entry_count: 0, as_of: '2026-02-28' }),
      );

      const asOfMar01 = await request(app)
        .get(`/api/v1/accounts/${checking.id}/balance?as_of=2026-03-01`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(asOfMar01.body).toEqual(
        expect.objectContaining({ balance_cents: 200_000, entry_count: 1, as_of: '2026-03-01' }),
      );

      const asOfMar05 = await request(app)
        .get(`/api/v1/accounts/${checking.id}/balance?as_of=2026-03-05`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(asOfMar05.body).toEqual(
        expect.objectContaining({ balance_cents: 700_000, entry_count: 2, as_of: '2026-03-05' }),
      );

      // Invalid as_of date -> 400 VALIDATION_ERROR
      await request(app)
        .get(`/api/v1/accounts/${checking.id}/balance?as_of=2026-02-29`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(400);
    });
  });

  describe('RBAC, Cross-Workspace Isolation & Private Visibility Stealth 404 (INV-17, BR-106/107/111)', () => {
    it('blocks VIEWER writes with 403 and enforces stealth 404 across workspaces and foreign PRIVATE accounts', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'rbac.owner@example.com', 'Owner');
      const partner = await registerActor(app, 'rbac.partner@example.com', 'Partner');
      const viewer = await registerActor(app, 'rbac.viewer@example.com', 'Viewer');
      const outsider = await registerActor(app, 'rbac.outsider@example.com', 'Outsider');

      const familyWs = repos.createWorkspace({
        name: 'Family Vault',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: viewer.userId, role: 'VIEWER' });

      const sharedAsset = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Joint Account',
        type: 'ASSET',
        visibility: 'SHARED',
      });
      const sharedExpense = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Bills',
        type: 'EXPENSE',
        visibility: 'SHARED',
      });
      const ownerPrivate = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Owner Secret Account',
        type: 'ASSET',
        visibility: 'PRIVATE',
      });
      const partnerPrivate = await createAccount(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Partner Secret Account',
        type: 'ASSET',
        visibility: 'PRIVATE',
      });
      const ownerPersonalAcct = await createAccount(app, owner.token, {
        workspace_id: owner.personalWorkspaceId,
        name: 'Personal Only',
        type: 'ASSET',
        visibility: 'PRIVATE',
      });

      // VIEWER cannot create accounts (403 INSUFFICIENT_ROLE)
      const viewerCreateAcct = await request(app)
        .post('/api/v1/accounts')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Blocked Viewer Account',
          type: 'ASSET',
          visibility: 'SHARED',
        });
      expect(viewerCreateAcct.status).toBe(403);
      expect(viewerCreateAcct.body).toEqual({
        error: 'INSUFFICIENT_ROLE',
        message: expect.any(String),
      });

      // VIEWER cannot post transactions (403 INSUFFICIENT_ROLE)
      const viewerPostTx = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${viewer.token}`)
        .set('Idempotency-Key', 'viewer-blocked-tx')
        .send({
          workspace_id: familyWs.id,
          effective_date: '2026-03-10',
          description: 'Unauthorized write',
          visibility: 'SHARED',
          entries: [
            { account_id: sharedExpense.id, amount_cents: 1_000 },
            { account_id: sharedAsset.id, amount_cents: -1_000 },
          ],
        });
      expect(viewerPostTx.status).toBe(403);
      expect((viewerPostTx.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');

      // VIEWER CAN read SHARED accounts & balance, NEVER sees PRIVATE accounts
      const viewerAccountsRes = await request(app)
        .get(`/api/v1/accounts?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);
      const viewerAccountIds = (
        viewerAccountsRes.body as { accounts: Array<{ id: string }> }
      ).accounts.map((a) => a.id);
      expect(viewerAccountIds.sort()).toEqual([sharedAsset.id, sharedExpense.id].sort());

      await request(app)
        .get(`/api/v1/accounts/${sharedAsset.id}/balance`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);

      // Even FAMILY OWNER receives stealth 404 on PARTNER's PRIVATE account balance
      const ownerReadsPartnerPrivate = await request(app)
        .get(`/api/v1/accounts/${partnerPrivate.id}/balance`)
        .set('Authorization', `Bearer ${owner.token}`);
      expect(ownerReadsPartnerPrivate.status).toBe(404);
      expect((ownerReadsPartnerPrivate.body as { error: string }).error).toBe('ACCOUNT_NOT_FOUND');

      // OWNER listing accounts sees SHARED + own PRIVATE, never PARTNER's PRIVATE
      const ownerAccountsRes = await request(app)
        .get(`/api/v1/accounts?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const ownerAccountIds = (
        ownerAccountsRes.body as { accounts: Array<{ id: string }> }
      ).accounts.map((a) => a.id);
      expect(ownerAccountIds).toContain(ownerPrivate.id);
      expect(ownerAccountIds).not.toContain(partnerPrivate.id);

      // Outsider receives stealth 404 on foreign workspace and foreign account balance
      await request(app)
        .get(`/api/v1/accounts?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);
      await request(app)
        .get(`/api/v1/accounts/${sharedAsset.id}/balance`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);

      // Cross-workspace ledger transaction attempt -> stealth 404 ACCOUNT_NOT_FOUND
      const crossWsTx = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'cross-workspace-tx')
        .send({
          workspace_id: familyWs.id,
          effective_date: '2026-03-10',
          description: 'Illegal cross-workspace transfer',
          visibility: 'PRIVATE',
          entries: [
            { account_id: ownerPrivate.id, amount_cents: 5_000 },
            { account_id: ownerPersonalAcct.id, amount_cents: -5_000 },
          ],
        });
      expect(crossWsTx.status).toBe(404);
      expect((crossWsTx.body as { error: string }).error).toBe('ACCOUNT_NOT_FOUND');
    });
  });

  describe('Double-Entry Validation Bounds, Single-Currency, Archived Accounts & Reversal Parity', () => {
    it('enforces zero-sum, 2..50 entry bounds, magnitude cap (10_000_000_000_000), effective_date 1970..2100, currency, archived, and visibility rules', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'rules.owner@example.com', 'Rules Owner');
      const wsId = owner.personalWorkspaceId;

      const brlAsset = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'BRL Checking',
        type: 'ASSET',
        currency: 'BRL',
        visibility: 'SHARED',
      });
      const brlExpense = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'BRL Expense',
        type: 'EXPENSE',
        currency: 'BRL',
        visibility: 'SHARED',
      });
      const usdAsset = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'USD Checking',
        type: 'ASSET',
        currency: 'USD',
        visibility: 'SHARED',
      });
      const privateAsset = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Private Reserve',
        type: 'ASSET',
        currency: 'BRL',
        visibility: 'PRIVATE',
      });
      const archivedAsset = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Closed Bank',
        type: 'ASSET',
        currency: 'BRL',
        visibility: 'SHARED',
      });
      repos.setAccountArchived(archivedAsset.id, true);

      // Missing Idempotency-Key -> 400 VALIDATION_ERROR
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'No key',
          entries: [
            { account_id: brlExpense.id, amount_cents: 100 },
            { account_id: brlAsset.id, amount_cents: -100 },
          ],
        })
        .expect(400);

      // Unbalanced entries -> 422 UNBALANCED_LEDGER_ENTRIES
      const unbalancedRes = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'unbalanced-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Unbalanced by 1 cent',
          visibility: 'SHARED',
          entries: [
            { account_id: brlExpense.id, amount_cents: 1_001 },
            { account_id: brlAsset.id, amount_cents: -1_000 },
          ],
        });
      expect(unbalancedRes.status).toBe(422);
      expect((unbalancedRes.body as { error: string }).error).toBe('UNBALANCED_LEDGER_ENTRIES');

      // 1 entry -> 400 VALIDATION_ERROR
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'one-entry-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Single leg',
          entries: [{ account_id: brlAsset.id, amount_cents: 100 }],
        })
        .expect(400);

      // 50 balanced entries -> 201 Created (exact upper bound)
      const fiftyEntries = Array.from({ length: 50 }, (_, idx) => ({
        account_id: idx % 2 === 0 ? brlExpense.id : brlAsset.id,
        amount_cents: idx % 2 === 0 ? 100 : -100,
      }));
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'fifty-entries-ok')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Exact 50 entries boundary',
          visibility: 'SHARED',
          entries: fiftyEntries,
        })
        .expect(201);

      // 51 entries -> 400 VALIDATION_ERROR
      const fiftyOneEntries = [
        ...fiftyEntries.slice(0, 48),
        { account_id: brlExpense.id, amount_cents: 100 },
        { account_id: brlExpense.id, amount_cents: 100 },
        { account_id: brlAsset.id, amount_cents: -200 },
      ];
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'fifty-one-entries-fail')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Exceeds 50 entries',
          visibility: 'SHARED',
          entries: fiftyOneEntries,
        })
        .expect(400);

      // Magnitude cap boundary: |amount_cents| === 10_000_000_000_000 succeeds; +1 fails with 400
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'cap-exact-ok')
        .send({
          workspace_id: wsId,
          effective_date: '1970-01-01',
          description: 'Exact cap + min effective_date',
          visibility: 'SHARED',
          entries: [
            { account_id: brlExpense.id, amount_cents: 10_000_000_000_000 },
            { account_id: brlAsset.id, amount_cents: -10_000_000_000_000 },
          ],
        })
        .expect(201);

      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'cap-exceeded-fail')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Exceeds magnitude cap',
          visibility: 'SHARED',
          entries: [
            { account_id: brlExpense.id, amount_cents: 10_000_000_000_001 },
            { account_id: brlAsset.id, amount_cents: -10_000_000_000_001 },
          ],
        })
        .expect(400);

      // effective_date bounds: 2100-12-31 ok; 1969-12-31 & 2101-01-01 rejected
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'max-date-ok')
        .send({
          workspace_id: wsId,
          effective_date: '2100-12-31',
          description: 'Max effective_date',
          visibility: 'SHARED',
          entries: [
            { account_id: brlExpense.id, amount_cents: 100 },
            { account_id: brlAsset.id, amount_cents: -100 },
          ],
        })
        .expect(201);

      for (const badDate of ['1969-12-31', '2101-01-01', '2026-02-29']) {
        await request(app)
          .post('/api/v1/transactions')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Idempotency-Key', `bad-date-${badDate}`)
          .send({
            workspace_id: wsId,
            effective_date: badDate,
            description: 'Out of bounds date',
            visibility: 'SHARED',
            entries: [
              { account_id: brlExpense.id, amount_cents: 100 },
              { account_id: brlAsset.id, amount_cents: -100 },
            ],
          })
          .expect(400);
      }

      // Single-currency enforcement: +100 USD / -100 BRL -> 422 CURRENCY_MISMATCH
      const fxMismatch = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'fx-mismatch-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Mixed USD and BRL',
          visibility: 'SHARED',
          entries: [
            { account_id: usdAsset.id, amount_cents: 100 },
            { account_id: brlAsset.id, amount_cents: -100 },
          ],
        });
      expect(fxMismatch.status).toBe(422);
      expect((fxMismatch.body as { error: string }).error).toBe('CURRENCY_MISMATCH');

      // Archived account rejected -> 422 ARCHIVED_ACCOUNT
      const archivedRes = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'archived-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Post to archived',
          visibility: 'SHARED',
          entries: [
            { account_id: brlExpense.id, amount_cents: 500 },
            { account_id: archivedAsset.id, amount_cents: -500 },
          ],
        });
      expect(archivedRes.status).toBe(422);
      expect((archivedRes.body as { error: string }).error).toBe('ARCHIVED_ACCOUNT');

      // SHARED transaction touching PRIVATE account -> 422 VISIBILITY_MISMATCH
      const visMismatch = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'vis-mismatch-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Shared touching private',
          visibility: 'SHARED',
          entries: [
            { account_id: brlExpense.id, amount_cents: 500 },
            { account_id: privateAsset.id, amount_cents: -500 },
          ],
        });
      expect(visMismatch.status).toBe(422);
      expect((visMismatch.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');
    });

    it('enforces reversal visibility parity, exact entry negation, single-reversal, and blocks reversal-of-reversal (INV-06, QG-SEC-018)', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'reversal.owner@example.com', 'Reversal Owner');
      const wsId = owner.personalWorkspaceId;

      const sharedAsset = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Shared Bank',
        type: 'ASSET',
        visibility: 'SHARED',
      });
      const sharedExpense = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Shared Utilities',
        type: 'EXPENSE',
        visibility: 'SHARED',
      });

      const originalRes = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'rev-original-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-10',
          description: 'Electric bill',
          visibility: 'SHARED',
          entries: [
            { account_id: sharedExpense.id, amount_cents: 25_000 },
            { account_id: sharedAsset.id, amount_cents: -25_000 },
          ],
        })
        .expect(201);
      const originalId = (originalRes.body as { id: string }).id;

      // PRIVATE reversal of SHARED tx -> 422 VISIBILITY_MISMATCH (QG-SEC-018)
      const privateRevOfShared = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'rev-private-of-shared')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-11',
          description: 'Illegal private reversal',
          visibility: 'PRIVATE',
          reversal_of_transaction_id: originalId,
          entries: [
            { account_id: sharedExpense.id, amount_cents: -25_000 },
            { account_id: sharedAsset.id, amount_cents: 25_000 },
          ],
        });
      expect(privateRevOfShared.status).toBe(422);
      expect((privateRevOfShared.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');

      // Wrong reversal amounts -> 422 INVALID_REVERSAL_ENTRIES
      const wrongAmountsRev = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'rev-wrong-amounts')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-11',
          description: 'Partial reversal disallowed',
          visibility: 'SHARED',
          reversal_of_transaction_id: originalId,
          entries: [
            { account_id: sharedExpense.id, amount_cents: -10_000 },
            { account_id: sharedAsset.id, amount_cents: 10_000 },
          ],
        });
      expect(wrongAmountsRev.status).toBe(422);
      expect((wrongAmountsRev.body as { error: string }).error).toBe('INVALID_REVERSAL_ENTRIES');

      // Valid SHARED reversal (even with entries listed in reversed order -> multiset match)
      const validRevRes = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'rev-valid-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-11',
          description: 'Reversal of electric bill',
          visibility: 'SHARED',
          reversal_of_transaction_id: originalId,
          entries: [
            { account_id: sharedAsset.id, amount_cents: 25_000 },
            { account_id: sharedExpense.id, amount_cents: -25_000 },
          ],
        })
        .expect(201);
      const reversalId = (validRevRes.body as { id: string }).id;

      // Exact balance cancellation back to +0
      const balRes = await request(app)
        .get(`/api/v1/accounts/${sharedExpense.id}/balance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(Object.is((balRes.body as { balance_cents: number }).balance_cents, 0)).toBe(true);

      // Double reversal -> 409 TRANSACTION_ALREADY_REVERSED
      const doubleRevRes = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'rev-double-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-12',
          description: 'Second reversal',
          visibility: 'SHARED',
          reversal_of_transaction_id: originalId,
          entries: [
            { account_id: sharedAsset.id, amount_cents: 25_000 },
            { account_id: sharedExpense.id, amount_cents: -25_000 },
          ],
        });
      expect(doubleRevRes.status).toBe(409);
      expect((doubleRevRes.body as { error: string }).error).toBe('TRANSACTION_ALREADY_REVERSED');

      // Reversal of a reversal -> 422 REVERSAL_OF_REVERSAL_FORBIDDEN
      const revOfRevRes = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'rev-of-rev-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-12',
          description: 'Reversing a reversal',
          visibility: 'SHARED',
          reversal_of_transaction_id: reversalId,
          entries: [
            { account_id: sharedExpense.id, amount_cents: 25_000 },
            { account_id: sharedAsset.id, amount_cents: -25_000 },
          ],
        });
      expect(revOfRevRes.status).toBe(422);
      expect((revOfRevRes.body as { error: string }).error).toBe('REVERSAL_OF_REVERSAL_FORBIDDEN');
    });
  });

  describe('Family-Safe User-Scoped Idempotency & GET /transactions Pagination/Stealth Filter (QG-SEC-004, INV-07)', () => {
    it('supports 201 -> 200 replay -> 409 conflict AND isolates identical Idempotency-Keys between FAMILY members', async () => {
      const { repos, app } = buildApp();
      const userA = await registerActor(app, 'idem.usera@example.com', 'User A');
      const userB = await registerActor(app, 'idem.userb@example.com', 'User B');

      const familyWs = repos.createWorkspace({
        name: 'Shared Family HQ',
        type: 'FAMILY',
        ownerUserId: userA.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: userB.userId, role: 'PARTNER' });

      const sharedBank = await createAccount(app, userA.token, {
        workspace_id: familyWs.id,
        name: 'Joint Bank',
        type: 'ASSET',
        visibility: 'SHARED',
      });
      const sharedGroceries = await createAccount(app, userA.token, {
        workspace_id: familyWs.id,
        name: 'Joint Groceries',
        type: 'EXPENSE',
        visibility: 'SHARED',
      });
      const userBPrivateAsset = await createAccount(app, userB.token, {
        workspace_id: familyWs.id,
        name: 'User B Private Wallet',
        type: 'ASSET',
        visibility: 'PRIVATE',
      });
      const userBPrivateExpense = await createAccount(app, userB.token, {
        workspace_id: familyWs.id,
        name: 'User B Private Coffee',
        type: 'EXPENSE',
        visibility: 'PRIVATE',
      });

      const sharedKey = 'family-reused-idempotency-key-001';
      const userAPayload = {
        workspace_id: familyWs.id,
        effective_date: '2026-03-10',
        description: 'User A weekly groceries',
        visibility: 'SHARED' as const,
        entries: [
          { account_id: sharedGroceries.id, amount_cents: 15_000 },
          { account_id: sharedBank.id, amount_cents: -15_000 },
        ],
      };

      // 1. User A first post -> 201 Created
      const firstA = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${userA.token}`)
        .set('Idempotency-Key', sharedKey)
        .send(userAPayload)
        .expect(201);
      expect(firstA.headers['idempotency-replayed']).toBeUndefined();
      const txIdA = (firstA.body as { id: string }).id;

      // 2. User A exact replay -> 200 OK + Idempotency-Replayed: true + exact same tx ID
      const replayA = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${userA.token}`)
        .set('Idempotency-Key', sharedKey)
        .send(userAPayload)
        .expect(200);
      expect(replayA.headers['idempotency-replayed']).toBe('true');
      expect((replayA.body as { id: string }).id).toBe(txIdA);

      // 3. User A same key + modified payload -> 409 IDEMPOTENCY_KEY_CONFLICT
      const conflictA = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${userA.token}`)
        .set('Idempotency-Key', sharedKey)
        .send({ ...userAPayload, description: 'Tampered description' });
      expect(conflictA.status).toBe(409);
      expect((conflictA.body as { error: string }).error).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // 4. User B in the SAME FAMILY workspace reuses the EXACT SAME Idempotency-Key -> 201 Created!
      //    Zero collision and zero leak of User A's transaction (QG-SEC-004)
      const firstB = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${userB.token}`)
        .set('Idempotency-Key', sharedKey)
        .send({
          workspace_id: familyWs.id,
          effective_date: '2026-03-11',
          description: 'User B private coffee',
          visibility: 'PRIVATE',
          entries: [
            { account_id: userBPrivateExpense.id, amount_cents: 1_200 },
            { account_id: userBPrivateAsset.id, amount_cents: -1_200 },
          ],
        })
        .expect(201);
      expect(firstB.headers['idempotency-replayed']).toBeUndefined();
      const txIdB = (firstB.body as { id: string }).id;
      expect(txIdB).not.toBe(txIdA);

      // Verify User A's balance reflects only 15_000 (replay did NOT double-post)
      const balRes = await request(app)
        .get(`/api/v1/accounts/${sharedGroceries.id}/balance`)
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      expect((balRes.body as { balance_cents: number }).balance_cents).toBe(15_000);

      // Pagination & Stealth account_id filter on GET /api/v1/transactions
      for (const day of ['01', '02', '03', '04']) {
        await request(app)
          .post('/api/v1/transactions')
          .set('Authorization', `Bearer ${userA.token}`)
          .set('Idempotency-Key', `page-tx-${day}`)
          .send({
            workspace_id: familyWs.id,
            effective_date: `2026-03-${day}`,
            description: `Day ${day}`,
            visibility: 'SHARED',
            entries: [
              { account_id: sharedGroceries.id, amount_cents: 500 },
              { account_id: sharedBank.id, amount_cents: -500 },
            ],
          })
          .expect(201);
      }

      // User A sees 5 SHARED transactions (never User B's PRIVATE tx), paginated newest-first
      const page1 = await request(app)
        .get(`/api/v1/transactions?workspace_id=${familyWs.id}&limit=2&offset=0`)
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      const page1Body = page1.body as {
        transactions: Array<{ id: string; effective_date: string }>;
        pagination: { limit: number; offset: number; total: number; has_more: boolean };
      };
      expect(page1Body.pagination).toEqual({ limit: 2, offset: 0, total: 5, has_more: true });
      expect(page1Body.transactions).toHaveLength(2);
      expect(page1Body.transactions.map((t) => t.effective_date)).toEqual(['2026-03-10', '2026-03-04']);
      expect(page1Body.transactions.map((t) => t.id)).not.toContain(txIdB);

      const page3 = await request(app)
        .get(`/api/v1/transactions?workspace_id=${familyWs.id}&limit=2&offset=4`)
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      expect((page3.body as { pagination: { has_more: boolean } }).pagination.has_more).toBe(false);
      expect((page3.body as { transactions: unknown[] }).transactions).toHaveLength(1);

      // Foreign PRIVATE account_id filter returns stealth 404 ACCOUNT_NOT_FOUND
      const stealthFilter = await request(app)
        .get(
          `/api/v1/transactions?workspace_id=${familyWs.id}&account_id=${userBPrivateAsset.id}`,
        )
        .set('Authorization', `Bearer ${userA.token}`);
      expect(stealthFilter.status).toBe(404);
      expect((stealthFilter.body as { error: string }).error).toBe('ACCOUNT_NOT_FOUND');

      // Invalid date range from_date > to_date -> 400 VALIDATION_ERROR
      await request(app)
        .get(
          `/api/v1/transactions?workspace_id=${familyWs.id}&from_date=2026-03-15&to_date=2026-03-01`,
        )
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(400);
    });
  });
});
