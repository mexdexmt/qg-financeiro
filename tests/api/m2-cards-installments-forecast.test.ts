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
    JWT_SECRET: 'M2CardsForecastTestSecretKey!0123456789abcdef',
  });
  const repos = createInMemoryM1Repositories();
  const app = createApp({
    env,
    repositories: repos,
    rateLimits: {
      register: { maxRequests: 100, windowMs: 60_000 },
      loginIp: { maxRequests: 100, windowMs: 60_000 },
      loginEmail: { maxRequests: 100, windowMs: 60_000 },
      preAuthIp: { maxRequests: 500, windowMs: 60_000 },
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
): Promise<{ readonly id: string }> {
  const res = await request(app)
    .post('/api/v1/accounts')
    .set('Authorization', `Bearer ${token}`)
    .send(payload)
    .expect(201);
  return res.body as { id: string };
}

describe('Stage M2 API — Credit Cards, Installments (Parcelas) & 6-12 Month Cash-Flow Forecast', () => {
  describe('POST/GET /api/v1/cards (US-201, US-202, BR-201..BR-204)', () => {
    it('supports auto_create_account and linking existing LIABILITY account, rejects invalid account types/modes, and reports live limit utilization', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'cards.owner@example.com', 'Cards Owner');
      const wsId = owner.personalWorkspaceId;

      // 1. Auto-create linked LIABILITY account
      const autoCardRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Cartao Principal Black',
          last_four: '4821',
          currency: 'BRL',
          credit_limit_cents: 500_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'PRIVATE',
          auto_create_account: true,
        })
        .expect(201);

      const autoCard = autoCardRes.body as {
        id: string;
        liability_account_id: string;
        used_limit_cents: number;
        available_limit_cents: number;
      };
      expect(autoCard.used_limit_cents).toBe(0);
      expect(autoCard.available_limit_cents).toBe(500_000);

      // Confirm auto-created LIABILITY account exists in Chart of Accounts
      const accountsRes = await request(app)
        .get(`/api/v1/accounts?workspace_id=${wsId}&type=LIABILITY`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const liabilityAccounts = (
        accountsRes.body as { accounts: Array<{ id: string; subtype: string }> }
      ).accounts;
      expect(liabilityAccounts.find((a) => a.id === autoCard.liability_account_id)?.subtype).toBe(
        'CREDIT_CARD',
      );

      // 2. Link existing LIABILITY account
      const existingLiability = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Fatura Cartao Gold',
        type: 'LIABILITY',
        subtype: 'CREDIT_CARD',
        visibility: 'PRIVATE',
      });
      const linkedCardRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Cartao Gold',
          last_four: '9012',
          currency: 'BRL',
          credit_limit_cents: 300_000,
          closing_day: 25,
          due_day: 5,
          visibility: 'PRIVATE',
          liability_account_id: existingLiability.id,
        })
        .expect(201);
      expect((linkedCardRes.body as { liability_account_id: string }).liability_account_id).toBe(
        existingLiability.id,
      );

      // Re-linking the same LIABILITY account -> 409 LIABILITY_ACCOUNT_ALREADY_LINKED
      const relinkRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Duplicate Link Card',
          currency: 'BRL',
          credit_limit_cents: 100_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'PRIVATE',
          liability_account_id: existingLiability.id,
        });
      expect(relinkRes.status).toBe(409);
      expect((relinkRes.body as { error: string }).error).toBe('LIABILITY_ACCOUNT_ALREADY_LINKED');

      // 3. Linking non-LIABILITY (ASSET) account -> 422 INVALID_ACCOUNT_TYPE
      const checkingAcct = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Checking Asset',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const wrongTypeRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Wrong Account Type Card',
          currency: 'BRL',
          credit_limit_cents: 100_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'PRIVATE',
          liability_account_id: checkingAcct.id,
        });
      expect(wrongTypeRes.status).toBe(422);
      expect((wrongTypeRes.body as { error: string }).error).toBe('INVALID_ACCOUNT_TYPE');

      // 4. Reject mutually exclusive mode violations (both or neither) & PAN/CVV mass-assignment (.strict())
      await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Neither Mode',
          credit_limit_cents: 100_000,
          closing_day: 10,
          due_day: 17,
        })
        .expect(400);

      await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Both Modes',
          credit_limit_cents: 100_000,
          closing_day: 10,
          due_day: 17,
          auto_create_account: true,
          liability_account_id: existingLiability.id,
        })
        .expect(400);

      await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Illegal Sensitive Fields',
          last_four: '1234',
          cvv: '999',
          credit_limit_cents: 100_000,
          closing_day: 10,
          due_day: 17,
          auto_create_account: true,
        })
        .expect(400);

      // 5. GET /api/v1/cards returns both cards with live utilization and empty next statement
      const listRes = await request(app)
        .get(`/api/v1/cards?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const listBody = listRes.body as {
        count: number;
        cards: Array<{
          id: string;
          used_limit_cents: number;
          available_limit_cents: number;
          next_statement_month: string | null;
          next_statement_remaining_cents: number;
          active_installment_plans_count: number;
        }>;
      };
      expect(listBody.count).toBe(2);
      const blackSummary = listBody.cards.find((c) => c.id === autoCard.id);
      expect(blackSummary).toEqual(
        expect.objectContaining({
          used_limit_cents: 0,
          available_limit_cents: 500_000,
          next_statement_month: null,
          next_statement_remaining_cents: 0,
          active_installment_plans_count: 0,
        }),
      );
    });
  });

  describe('POST /api/v1/cards/:cardId/purchases — Splits, Clamping, Limits, Trial Balance & Idempotency (INV-201..INV-204, INV-210)', () => {
    it('splits 3x/7x/12x cleanly, clamps Feb & snaps back Mar, posts balanced ledger tx, enforces credit limit & 121-count guard, and isolates family idempotency', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'purch.owner@example.com', 'Owner');
      const partner = await registerActor(app, 'purch.partner@example.com', 'Partner');

      const familyWs = repos.createWorkspace({
        name: 'Household Cards',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });

      const sharedExpense = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Electronics',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'SHARED',
      });
      const privateExpense = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Private Hobbies',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'PRIVATE',
      });

      const cardRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Shared Household Visa',
          last_four: '3110',
          currency: 'BRL',
          credit_limit_cents: 250_000,
          closing_day: 31,
          due_day: 10,
          visibility: 'SHARED',
          auto_create_account: true,
        })
        .expect(201);
      const card = cardRes.body as { id: string; liability_account_id: string };

      // 1. 3x purchase of 100_000 on 2026-01-15 with closing_day=31 -> Feb 28 clamp + Mar 31 snap-back
      const purchase3xPayload = {
        description: 'Monitor Ultrawide',
        purchase_date: '2026-01-15',
        total_cents: 100_000,
        installment_count: 3,
        expense_account_id: sharedExpense.id,
        remainder_strategy: 'FIRST',
      };

      const p3Res = await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'shared-purchase-key-001')
        .send(purchase3xPayload)
        .expect(201);

      const p3 = p3Res.body as {
        id: string;
        ledger_transaction_id: string;
        items: Array<{
          installment_number: number;
          amount_cents: number;
          statement_month: string;
          closing_date: string;
          due_date: string;
          status: string;
        }>;
      };
      expect(p3.items.map((i) => i.amount_cents)).toEqual([33_334, 33_333, 33_333]);
      expect(p3.items.map((i) => i.statement_month)).toEqual(['2026-02', '2026-03', '2026-04']);
      expect(p3.items.map((i) => i.closing_date)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
      expect(p3.items.map((i) => i.due_date)).toEqual(['2026-02-10', '2026-03-10', '2026-04-10']);

      // Verify exact double-entry trial balance === 0 (INV-202)
      const expBal = await request(app)
        .get(`/api/v1/accounts/${sharedExpense.id}/balance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const liabBal = await request(app)
        .get(`/api/v1/accounts/${card.liability_account_id}/balance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect((expBal.body as { signed_balance_cents: number }).signed_balance_cents).toBe(100_000);
      expect((liabBal.body as { signed_balance_cents: number }).signed_balance_cents).toBe(-100_000);
      expect(
        (expBal.body as { signed_balance_cents: number }).signed_balance_cents +
          (liabBal.body as { signed_balance_cents: number }).signed_balance_cents,
      ).toBe(0);

      // 2. Idempotency replay (200 + Idempotency-Replayed: true) and conflict (409)
      const replayRes = await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'shared-purchase-key-001')
        .send(purchase3xPayload)
        .expect(200);
      expect(replayRes.headers['idempotency-replayed']).toBe('true');
      expect((replayRes.body as { id: string }).id).toBe(p3.id);

      const conflictRes = await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'shared-purchase-key-001')
        .send({ ...purchase3xPayload, total_cents: 99_999 });
      expect(conflictRes.status).toBe(409);
      expect((conflictRes.body as { error: string }).error).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // 3. Family-safe user-scoped idempotency: Partner reuses SAME Idempotency-Key -> 201 Created (7x LAST split)
      const partner7xRes = await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${partner.token}`)
        .set('Idempotency-Key', 'shared-purchase-key-001')
        .send({
          description: 'Coffee Machine 7x',
          purchase_date: '2026-01-20',
          total_cents: 10_000,
          installment_count: 7,
          expense_account_id: sharedExpense.id,
          remainder_strategy: 'LAST',
        })
        .expect(201);
      const p7 = partner7xRes.body as { id: string; items: Array<{ amount_cents: number }> };
      expect(p7.id).not.toBe(p3.id);
      expect(p7.items.map((i) => i.amount_cents)).toEqual([
        1_428, 1_428, 1_428, 1_429, 1_429, 1_429, 1_429,
      ]);

      // 4. 12x purchase within remaining limit (used=110_000, available=140_000)
      const p12Res = await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'purchase-12x-001')
        .send({
          description: 'Annual Software 12x',
          purchase_date: '2026-01-25',
          total_cents: 100_000,
          installment_count: 12,
          expense_account_id: sharedExpense.id,
        })
        .expect(201);
      const p12Items = (p12Res.body as { items: Array<{ amount_cents: number }> }).items;
      expect(p12Items).toHaveLength(12);
      expect(p12Items.reduce((acc, item) => acc + item.amount_cents, 0)).toBe(100_000);

      // 5. Credit limit enforcement: used=210_000, available=40_000 -> 50_000 rejected with 422 CREDIT_LIMIT_EXCEEDED
      const overLimitBlocked = await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'over-limit-blocked')
        .send({
          description: 'Too Expensive',
          purchase_date: '2026-01-26',
          total_cents: 50_000,
          installment_count: 1,
          expense_account_id: sharedExpense.id,
        });
      expect(overLimitBlocked.status).toBe(422);
      expect((overLimitBlocked.body as { error: string }).error).toBe('CREDIT_LIMIT_EXCEEDED');

      // With allow_over_limit: true -> 201 Created and available_limit_cents becomes -10_000
      await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'over-limit-allowed')
        .send({
          description: 'Approved Over-Limit Emergency',
          purchase_date: '2026-01-26',
          total_cents: 50_000,
          installment_count: 1,
          expense_account_id: sharedExpense.id,
          allow_over_limit: true,
        })
        .expect(201);

      const cardsAfter = await request(app)
        .get(`/api/v1/cards?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const summary = (
        cardsAfter.body as {
          cards: Array<{ id: string; used_limit_cents: number; available_limit_cents: number }>;
        }
      ).cards[0];
      expect(summary?.used_limit_cents).toBe(260_000);
      expect(summary?.available_limit_cents).toBe(-10_000);

      // 6. 121 installments rejected (400 VALIDATION_ERROR; QG-SEC-009)
      const count121Res = await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'purchase-121x-fail')
        .send({
          description: 'Too Many Installments',
          purchase_date: '2026-01-26',
          total_cents: 121_000,
          installment_count: 121,
          expense_account_id: sharedExpense.id,
          allow_over_limit: true,
        });
      expect(count121Res.status).toBe(400);
      expect((count121Res.body as { error: string }).error).toBe('VALIDATION_ERROR');

      // 7. SHARED card cannot use PRIVATE expense account -> 422 VISIBILITY_MISMATCH
      const visFailRes = await request(app)
        .post(`/api/v1/cards/${card.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'shared-card-private-expense')
        .send({
          description: 'Leaked Private Expense',
          purchase_date: '2026-01-26',
          total_cents: 1_000,
          installment_count: 1,
          expense_account_id: privateExpense.id,
          allow_over_limit: true,
        });
      expect(visFailRes.status).toBe(422);
      expect((visFailRes.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');
    });
  });

  describe('Statement Payments, Plan Completion, Re-Opening Paid Statements & Forecast Invariance (INV-205..INV-209)', () => {
    it('executes partial -> full payment, enforces overpayment/already-paid guards, completes plan, re-opens early-paid statement to PARTIAL, and keeps forecast zero-double-counted', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'pay.owner@example.com', 'Payment Owner');
      const wsId = owner.personalWorkspaceId;

      const checking = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const equity = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Opening Equity',
        type: 'EQUITY',
        subtype: 'OPENING_BALANCE',
      });
      const expense = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Equipment',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });

      // Seed R$ 5.000,00 liquid balance in checking
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'seed-checking-001')
        .send({
          workspace_id: wsId,
          effective_date: '2026-03-01',
          description: 'Initial liquid funding',
          visibility: 'PRIVATE',
          entries: [
            { account_id: checking.id, amount_cents: 500_000 },
            { account_id: equity.id, amount_cents: -500_000 },
          ],
        })
        .expect(201);

      // Register card A and card B (for cross-card statement hijack check)
      const cardARes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Card A',
          credit_limit_cents: 500_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'PRIVATE',
          auto_create_account: true,
        })
        .expect(201);
      const cardA = cardARes.body as { id: string; liability_account_id: string };

      const cardBRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Card B',
          credit_limit_cents: 200_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'PRIVATE',
          auto_create_account: true,
        })
        .expect(201);
      const cardB = cardBRes.body as { id: string };

      // 2x purchase of 60_000 on 2026-03-05 -> 2026-03 (30_000) & 2026-04 (30_000)
      const planRes = await request(app)
        .post(`/api/v1/cards/${cardA.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'pay-plan-001')
        .send({
          description: 'Desk Lamp 2x',
          purchase_date: '2026-03-05',
          total_cents: 60_000,
          installment_count: 2,
          expense_account_id: expense.id,
        })
        .expect(201);
      const planId = (planRes.body as { id: string }).id;

      // Save recurring cash-flows (800_000 income, 500_000 fixed expense)
      const recIncomeRes = await request(app)
        .post('/api/v1/forecast/recurring')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Monthly Salary',
          direction: 'INCOME',
          amount_cents: 800_000,
          currency: 'BRL',
          day_of_month: 5,
          visibility: 'PRIVATE',
        })
        .expect(201);
      const recIncomeId = (recIncomeRes.body as { id: string }).id;

      await request(app)
        .post('/api/v1/forecast/recurring')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          name: 'Monthly Rent',
          direction: 'EXPENSE',
          amount_cents: 500_000,
          currency: 'BRL',
          day_of_month: 10,
          visibility: 'PRIVATE',
        })
        .expect(201);

      // Snapshot 6-month forecast BEFORE paying March statement (for INV-208 invariance proof)
      const forecastBeforeRes = await request(app)
        .get(`/api/v1/forecast/cashflow?workspace_id=${wsId}&from_month=2026-03&months=6`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const forecastBefore = forecastBeforeRes.body as {
        starting_liquid_balance_cents: number;
        months: Array<{
          month: string;
          card_statements_due_cents: number;
          projected_ending_balance_cents: number;
        }>;
      };
      expect(forecastBefore.starting_liquid_balance_cents).toBe(500_000);
      expect(forecastBefore.months[0]?.card_statements_due_cents).toBe(30_000);

      // Fetch statements for Card A
      const stmtsRes = await request(app)
        .get(`/api/v1/cards/${cardA.id}/statements`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const statements = (
        stmtsRes.body as {
          statements: Array<{
            id: string;
            statement_month: string;
            status: string;
            total_cents: number;
            paid_cents: number;
            remaining_cents: number;
          }>;
        }
      ).statements;
      expect(statements).toHaveLength(2);
      const marStmt = statements[0];
      const aprStmt = statements[1];
      if (!marStmt || !aprStmt) {
        throw new Error('Expected March and April statements');
      }

      // Cross-card statement hijack attempt (Card A's statement under Card B URL) -> 404 STATEMENT_NOT_FOUND
      await request(app)
        .post(`/api/v1/cards/${cardB.id}/statements/${marStmt.id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'cross-card-hijack')
        .send({ source_account_id: checking.id, amount_cents: 10_000 })
        .expect(404);

      // Partial payment of 10_000 -> status PARTIAL, remaining 20_000
      const partialRes = await request(app)
        .post(`/api/v1/cards/${cardA.id}/statements/${marStmt.id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'pay-mar-partial-001')
        .send({
          source_account_id: checking.id,
          amount_cents: 10_000,
          effective_date: '2026-03-08',
        })
        .expect(201);
      expect(
        (partialRes.body as { statement: { status: string; paid_cents: number; remaining_cents: number } })
          .statement,
      ).toEqual(expect.objectContaining({ status: 'PARTIAL', paid_cents: 10_000, remaining_cents: 20_000 }));

      // Overpayment (20_001 > remaining 20_000) -> 422 PAYMENT_EXCEEDS_STATEMENT_DUE
      const overpayRes = await request(app)
        .post(`/api/v1/cards/${cardA.id}/statements/${marStmt.id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'pay-mar-overpay')
        .send({
          source_account_id: checking.id,
          amount_cents: 20_001,
          effective_date: '2026-03-08',
        });
      expect(overpayRes.status).toBe(422);
      expect((overpayRes.body as { error: string }).error).toBe('PAYMENT_EXCEEDS_STATEMENT_DUE');

      // Remaining full payment (omitting amount_cents auto-pays 20_000) -> status PAID
      const finalMarPayload = {
        source_account_id: checking.id,
        effective_date: '2026-03-08',
      };
      const finalMarRes = await request(app)
        .post(`/api/v1/cards/${cardA.id}/statements/${marStmt.id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'pay-mar-final-001')
        .send(finalMarPayload)
        .expect(201);
      const finalMarBody = finalMarRes.body as {
        payment_id: string;
        amount_cents: number;
        statement: { status: string; paid_cents: number; remaining_cents: number };
      };
      expect(finalMarBody.amount_cents).toBe(20_000);
      expect(finalMarBody.statement).toEqual(
        expect.objectContaining({ status: 'PAID', paid_cents: 30_000, remaining_cents: 0 }),
      );

      // Identical payment replay returns 200 Idempotency-Replayed: true (NOT 409 STATEMENT_ALREADY_PAID)
      const replayPay = await request(app)
        .post(`/api/v1/cards/${cardA.id}/statements/${marStmt.id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'pay-mar-final-001')
        .send(finalMarPayload)
        .expect(200);
      expect(replayPay.headers['idempotency-replayed']).toBe('true');
      expect((replayPay.body as { payment_id: string }).payment_id).toBe(finalMarBody.payment_id);

      // Conflicting payload with same payment Idempotency-Key -> 409 IDEMPOTENCY_KEY_CONFLICT
      const conflictPay = await request(app)
        .post(`/api/v1/cards/${cardA.id}/statements/${marStmt.id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'pay-mar-final-001')
        .send({ ...finalMarPayload, memo: 'Different memo' });
      expect(conflictPay.status).toBe(409);
      expect((conflictPay.body as { error: string }).error).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // New payment attempt against PAID statement -> 409 STATEMENT_ALREADY_PAID
      const alreadyPaidRes = await request(app)
        .post(`/api/v1/cards/${cardA.id}/statements/${marStmt.id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'pay-mar-again-fail')
        .send({ source_account_id: checking.id, amount_cents: 1_000 });
      expect(alreadyPaidRes.status).toBe(409);
      expect((alreadyPaidRes.body as { error: string }).error).toBe('STATEMENT_ALREADY_PAID');

      // INV-208: Forecast AFTER paying March statement MUST have IDENTICAL projected_ending_balance_cents!
      const forecastAfterRes = await request(app)
        .get(`/api/v1/forecast/cashflow?workspace_id=${wsId}&from_month=2026-03&months=6`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const forecastAfter = forecastAfterRes.body as {
        starting_liquid_balance_cents: number;
        months: Array<{
          month: string;
          card_statements_due_cents: number;
          projected_ending_balance_cents: number;
        }>;
      };
      expect(forecastAfter.starting_liquid_balance_cents).toBe(470_000);
      expect(forecastAfter.months[0]?.card_statements_due_cents).toBe(0);
      expect(forecastAfter.months.map((m) => m.projected_ending_balance_cents)).toEqual(
        forecastBefore.months.map((m) => m.projected_ending_balance_cents),
      );

      // Pay April statement -> installment_items become PAID and installment_plan transitions to COMPLETED (INV-206)
      await request(app)
        .post(`/api/v1/cards/${cardA.id}/statements/${aprStmt.id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'pay-apr-final-001')
        .send({ source_account_id: checking.id, effective_date: '2026-04-17' })
        .expect(201);

      const completedPlansRes = await request(app)
        .get(`/api/v1/cards/${cardA.id}/installments?status=COMPLETED`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const completedPlans = (
        completedPlansRes.body as {
          installment_plans: Array<{
            id: string;
            status: string;
            paid_installments_count: number;
            remaining_cents: number;
            items: Array<{ status: string }>;
          }>;
        }
      ).installment_plans;
      expect(completedPlans).toHaveLength(1);
      expect(completedPlans[0]).toEqual(
        expect.objectContaining({
          id: planId,
          status: 'COMPLETED',
          paid_installments_count: 2,
          remaining_cents: 0,
        }),
      );
      expect(completedPlans[0]?.items.every((i) => i.status === 'PAID')).toBe(true);

      // Early-paid statement re-opens from PAID -> PARTIAL when a new charge lands in 2026-03 (BR-208)
      await request(app)
        .post(`/api/v1/cards/${cardA.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'early-reopen-charge')
        .send({
          description: 'Additional March Charge',
          purchase_date: '2026-03-09',
          total_cents: 5_000,
          installment_count: 1,
          expense_account_id: expense.id,
        })
        .expect(201);

      const reopenedStmtsRes = await request(app)
        .get(`/api/v1/cards/${cardA.id}/statements?from_month=2026-03&to_month=2026-03`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const reopenedMar = (
        reopenedStmtsRes.body as {
          statements: Array<{
            status: string;
            total_cents: number;
            paid_cents: number;
            remaining_cents: number;
          }>;
        }
      ).statements[0];
      expect(reopenedMar).toEqual(
        expect.objectContaining({
          status: 'PARTIAL',
          total_cents: 35_000,
          paid_cents: 30_000,
          remaining_cents: 5_000,
        }),
      );

      // Soft-delete recurring income -> removes from GET /recurring and triggers deficit in 12-month forecast!
      const delRes = await request(app)
        .delete(`/api/v1/forecast/recurring/${recIncomeId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(delRes.body).toEqual({ id: recIncomeId, is_active: false });

      // Deleting an already soft-deleted recurring item -> 404 RECURRING_CASHFLOW_NOT_FOUND
      await request(app)
        .delete(`/api/v1/forecast/recurring/${recIncomeId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);

      const deficitForecastRes = await request(app)
        .get(`/api/v1/forecast/cashflow?workspace_id=${wsId}&from_month=2026-03&months=12`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const deficitForecast = deficitForecastRes.body as {
        months_count: number;
        baseline_source: { expected_monthly_income_cents: number; expected_monthly_fixed_expenses_cents: number };
        summary: { deficit_months_count: number; first_deficit_month: string | null; min_projected_balance_cents: number };
      };
      expect(deficitForecast.months_count).toBe(12);
      expect(deficitForecast.baseline_source.expected_monthly_income_cents).toBe(0);
      expect(deficitForecast.baseline_source.expected_monthly_fixed_expenses_cents).toBe(500_000);
      expect(deficitForecast.summary.deficit_months_count).toBeGreaterThan(0);
      expect(deficitForecast.summary.first_deficit_month).toBe('2026-03');
      expect(deficitForecast.summary.min_projected_balance_cents).toBeLessThan(0);
    });
  });

  describe('M2 RBAC & BOLA Privacy Matrix (INV-211, §4.3)', () => {
    it('blocks VIEWER writes with 403 INSUFFICIENT_ROLE and enforces stealth 404 for foreign PRIVATE cards, statements, and recurring items', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'm2rbac.owner@example.com', 'Owner');
      const partner = await registerActor(app, 'm2rbac.partner@example.com', 'Partner');
      const viewer = await registerActor(app, 'm2rbac.viewer@example.com', 'Viewer');
      const outsider = await registerActor(app, 'm2rbac.outsider@example.com', 'Outsider');

      const familyWs = repos.createWorkspace({
        name: 'Family M2 RBAC',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: viewer.userId, role: 'VIEWER' });

      const sharedAsset = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Bank',
        type: 'ASSET',
        visibility: 'SHARED',
      });
      const sharedExpense = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Expense',
        type: 'EXPENSE',
        visibility: 'SHARED',
      });
      const partnerPrivateExpense = await createAccount(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Partner Private Expense',
        type: 'EXPENSE',
        visibility: 'PRIVATE',
      });

      const sharedCardRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Shared Family Card',
          credit_limit_cents: 400_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'SHARED',
          auto_create_account: true,
        })
        .expect(201);
      const sharedCardId = (sharedCardRes.body as { id: string }).id;

      const sharedPurchRes = await request(app)
        .post(`/api/v1/cards/${sharedCardId}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'rbac-shared-purchase')
        .send({
          description: 'Shared Purchase',
          purchase_date: '2026-03-05',
          total_cents: 20_000,
          installment_count: 1,
          expense_account_id: sharedExpense.id,
        })
        .expect(201);
      const sharedStmtId = (
        sharedPurchRes.body as { items: Array<{ card_statement_id: string }> }
      ).items[0]?.card_statement_id;
      if (!sharedStmtId) {
        throw new Error('Expected shared statement id');
      }

      const sharedRecRes = await request(app)
        .post('/api/v1/forecast/recurring')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Shared Rent',
          direction: 'EXPENSE',
          amount_cents: 200_000,
          day_of_month: 5,
          visibility: 'SHARED',
        })
        .expect(201);
      const sharedRecId = (sharedRecRes.body as { id: string }).id;

      // Partner creates a PRIVATE card, purchase, and recurring item in the same FAMILY workspace
      const partnerCardRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Partner Secret Card',
          credit_limit_cents: 300_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'PRIVATE',
          auto_create_account: true,
        })
        .expect(201);
      const partnerCardId = (partnerCardRes.body as { id: string }).id;

      const partnerPurchRes = await request(app)
        .post(`/api/v1/cards/${partnerCardId}/purchases`)
        .set('Authorization', `Bearer ${partner.token}`)
        .set('Idempotency-Key', 'partner-private-purchase')
        .send({
          description: 'Secret Gift',
          purchase_date: '2026-03-05',
          total_cents: 75_000,
          installment_count: 1,
          expense_account_id: partnerPrivateExpense.id,
        })
        .expect(201);
      const partnerStmtId = (
        partnerPurchRes.body as { items: Array<{ card_statement_id: string }> }
      ).items[0]?.card_statement_id;
      if (!partnerStmtId) {
        throw new Error('Expected partner private statement id');
      }

      const partnerRecRes = await request(app)
        .post('/api/v1/forecast/recurring')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Partner Private Salary',
          direction: 'INCOME',
          amount_cents: 900_000,
          day_of_month: 1,
          visibility: 'PRIVATE',
        })
        .expect(201);
      const partnerRecId = (partnerRecRes.body as { id: string }).id;

      // 1. VIEWER blocked with 403 INSUFFICIENT_ROLE on all M2 mutating endpoints
      await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Blocked Card',
          credit_limit_cents: 100_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'SHARED',
          auto_create_account: true,
        })
        .expect(403);

      await request(app)
        .post(`/api/v1/cards/${sharedCardId}/purchases`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .set('Idempotency-Key', 'viewer-blocked-purchase')
        .send({
          description: 'Blocked Purchase',
          purchase_date: '2026-03-05',
          total_cents: 1_000,
          installment_count: 1,
          expense_account_id: sharedExpense.id,
        })
        .expect(403);

      await request(app)
        .post(`/api/v1/cards/${sharedCardId}/statements/${sharedStmtId}/pay`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .set('Idempotency-Key', 'viewer-blocked-pay')
        .send({ source_account_id: sharedAsset.id, amount_cents: 1_000 })
        .expect(403);

      await request(app)
        .post('/api/v1/forecast/recurring')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Blocked Recurring',
          direction: 'EXPENSE',
          amount_cents: 1_000,
          day_of_month: 5,
          visibility: 'SHARED',
        })
        .expect(403);

      await request(app)
        .delete(`/api/v1/forecast/recurring/${sharedRecId}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(403);

      // VIEWER CAN read SHARED cards, statements, installments, recurring, and cashflow forecast
      await request(app)
        .get(`/api/v1/cards?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);
      await request(app)
        .get(`/api/v1/cards/${sharedCardId}/statements`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);
      await request(app)
        .get(`/api/v1/cards/${sharedCardId}/installments`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);

      // 2. FAMILY OWNER cannot read, write, or leak PARTNER's PRIVATE card/statement/recurring (stealth 404)
      await request(app)
        .get(`/api/v1/cards/${partnerCardId}/statements`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);
      await request(app)
        .get(`/api/v1/cards/${partnerCardId}/installments`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);
      await request(app)
        .post(`/api/v1/cards/${partnerCardId}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'owner-bola-purchase')
        .send({
          description: 'BOLA Attempt',
          purchase_date: '2026-03-05',
          total_cents: 1_000,
          installment_count: 1,
          expense_account_id: sharedExpense.id,
        })
        .expect(404);
      await request(app)
        .post(`/api/v1/cards/${partnerCardId}/statements/${partnerStmtId}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'owner-bola-pay')
        .send({ source_account_id: sharedAsset.id, amount_cents: 1_000 })
        .expect(404);
      await request(app)
        .delete(`/api/v1/forecast/recurring/${partnerRecId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);

      // Owner's card list and cashflow forecast MUST NOT include Partner's PRIVATE card debt or PRIVATE salary
      const ownerCardsRes = await request(app)
        .get(`/api/v1/cards?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(
        (ownerCardsRes.body as { cards: Array<{ id: string }> }).cards.map((c) => c.id),
      ).toEqual([sharedCardId]);

      const ownerForecastRes = await request(app)
        .get(`/api/v1/forecast/cashflow?workspace_id=${familyWs.id}&from_month=2026-03&months=3`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const ownerForecast = ownerForecastRes.body as {
        baseline_source: { expected_monthly_income_cents: number; expected_monthly_fixed_expenses_cents: number };
        summary: { total_committed_card_cents: number };
      };
      expect(ownerForecast.baseline_source.expected_monthly_income_cents).toBe(0);
      expect(ownerForecast.baseline_source.expected_monthly_fixed_expenses_cents).toBe(200_000);
      expect(ownerForecast.summary.total_committed_card_cents).toBe(20_000);

      // 3. Cross-workspace Outsider receives stealth 404 on every endpoint
      await request(app)
        .get(`/api/v1/cards?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);
      await request(app)
        .get(`/api/v1/cards/${sharedCardId}/statements`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);
      await request(app)
        .get(`/api/v1/forecast/cashflow?workspace_id=${familyWs.id}&from_month=2026-03&months=6`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);
    });
  });
});
