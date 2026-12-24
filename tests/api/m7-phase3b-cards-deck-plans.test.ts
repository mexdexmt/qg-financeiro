import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';

const STRONG_PASSWORD = 'StrongPhase3BPassword#2026';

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
    JWT_SECRET: 'Phase3BCardsDeckContainmentTestSecret!0123456',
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
    readonly type: 'ASSET' | 'INCOME' | 'EXPENSE' | 'LIABILITY' | 'EQUITY';
    readonly subtype?: string;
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

async function createCard(
  app: ReturnType<typeof createApp>,
  token: string,
  payload: {
    readonly workspace_id: string;
    readonly name: string;
    readonly last_four?: string | null;
    readonly credit_limit_cents: number;
    readonly closing_day: number;
    readonly due_day: number;
    readonly visibility: 'PRIVATE' | 'SHARED';
  },
): Promise<{ readonly id: string; readonly skin?: string; readonly last_four: string | null }> {
  const res = await request(app)
    .post('/api/v1/cards')
    .set('Authorization', `Bearer ${token}`)
    .send({ ...payload, auto_create_account: true })
    .expect(201);
  return res.body as { id: string; skin?: string; last_four: string | null };
}

describe('Phase 3B API — Card Skins, Horizontal Monthly Invoices, Containment & Credit Exit Plans', () => {
  describe('Card Appearance & PCI Data Minimization (PATCH /api/v1/cards/:cardId/appearance, INV-703, INV-707)', () => {
    it('updates all 7 allowlisted skins and last_four, reflects immediately in GET /cards, rejects PCI/mass-assignment payloads, and enforces VIEWER 403 & foreign PRIVATE stealth 404', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'skin.owner@example.com', 'Skin Owner');
      const partner = await registerActor(app, 'skin.partner@example.com', 'Skin Partner');
      const viewer = await registerActor(app, 'skin.viewer@example.com', 'Skin Viewer');

      const familyWs = repos.createWorkspace({
        name: 'Skins Family',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: viewer.userId, role: 'VIEWER' });

      const sharedCard = await createCard(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Cartão Família',
        credit_limit_cents: 1_000_000,
        closing_day: 10,
        due_day: 17,
        visibility: 'SHARED',
      });
      expect(sharedCard.skin).toBe('black');

      const partnerPrivateCard = await createCard(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Cartão Privado Partner',
        last_four: '9999',
        credit_limit_cents: 500_000,
        closing_day: 10,
        due_day: 17,
        visibility: 'PRIVATE',
      });

      // Cycle through all 7 allowlisted skins
      const allSkins = [
        'black',
        'platinum',
        'green',
        'blue',
        'qg_orange',
        'graphite',
        'burgundy',
      ] as const;
      for (const skin of allSkins) {
        const patchRes = await request(app)
          .patch(`/api/v1/cards/${sharedCard.id}/appearance`)
          .set('Authorization', `Bearer ${partner.token}`)
          .send({ skin, last_four: '4829' })
          .expect(200);
        expect(patchRes.headers['cache-control']).toBe('no-store');
        expect(patchRes.body).toEqual(
          expect.objectContaining({
            id: sharedCard.id,
            workspace_id: familyWs.id,
            skin,
            last_four: '4829',
          }),
        );
      }

      // Clearing last_four to null works cleanly
      const clearRes = await request(app)
        .patch(`/api/v1/cards/${sharedCard.id}/appearance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ last_four: null })
        .expect(200);
      expect((clearRes.body as { last_four: string | null }).last_four).toBeNull();

      // Re-apply qg_orange + '4829' and confirm GET /api/v1/cards reflects it immediately
      await request(app)
        .patch(`/api/v1/cards/${sharedCard.id}/appearance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ skin: 'qg_orange', last_four: '4829' })
        .expect(200);

      const listRes = await request(app)
        .get(`/api/v1/cards?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const listedCard = (
        listRes.body as {
          cards: Array<{ id: string; skin: string; last_four: string | null }>;
        }
      ).cards.find((c) => c.id === sharedCard.id);
      expect(listedCard?.skin).toBe('qg_orange');
      expect(listedCard?.last_four).toBe('4829');

      // PCI & .strict() validation rejections -> 400 VALIDATION_ERROR
      const badPayloads = [
        { skin: 'rainbow' }, // unallowlisted skin
        { last_four: '123' }, // 3 digits
        { last_four: '4111111111111111' }, // full 16-digit PAN rejected!
        { last_four: 'abcd' }, // non-numeric
        { skin: 'black', cvv: '123' }, // PCI CVV rejected by .strict()
        { skin: 'black', pan: '4111111111111111' }, // PCI PAN rejected by .strict()
        { skin: 'black', credit_limit_cents: 9_999_999 }, // mass assignment rejected
        {}, // empty body
      ];
      for (const payload of badPayloads) {
        const res = await request(app)
          .patch(`/api/v1/cards/${sharedCard.id}/appearance`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send(payload);
        expect(res.status).toBe(400);
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }

      // VIEWER -> 403 INSUFFICIENT_ROLE
      const viewerPatch = await request(app)
        .patch(`/api/v1/cards/${sharedCard.id}/appearance`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ skin: 'green' });
      expect(viewerPatch.status).toBe(403);
      expect((viewerPatch.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');

      // OWNER attempting to edit Partner's PRIVATE card -> stealth 404 CARD_NOT_FOUND
      await request(app)
        .patch(`/api/v1/cards/${partnerPrivateCard.id}/appearance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ skin: 'blue' })
        .expect(404);
    });
  });

  describe('Horizontal Monthly Invoices, Containment Plan, Credit Exit Plan & Card Notes Sync (INV-704..INV-708)', () => {
    it('serves multi-month & single-month invoices without route collision, evaluates live containment & exit plans, isolates PRIVATE cards/plans, and syncs card notes', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'plans.owner@example.com', 'Plans Owner');
      const partner = await registerActor(app, 'plans.partner@example.com', 'Plans Partner');
      const viewer = await registerActor(app, 'plans.viewer@example.com', 'Plans Viewer');

      const familyWs = repos.createWorkspace({
        name: 'Credit Plans Family',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: viewer.userId, role: 'VIEWER' });

      const sharedChecking = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const sharedExpense = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Card Expense',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'SHARED',
      });
      const partnerPrivateExpense = await createAccount(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Partner Private Expense',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'PRIVATE',
      });

      const sharedCard = await createCard(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'QG Shared Black',
        last_four: '4821',
        credit_limit_cents: 1_500_000,
        closing_day: 10,
        due_day: 17,
        visibility: 'SHARED',
      });
      await request(app)
        .patch(`/api/v1/cards/${sharedCard.id}/appearance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ skin: 'qg_orange' })
        .expect(200);

      const partnerPrivateCard = await createCard(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Partner Secret Platinum',
        last_four: '7777',
        credit_limit_cents: 800_000,
        closing_day: 10,
        due_day: 17,
        visibility: 'PRIVATE',
      });

      // Post 3-installment purchase (300_000 = 100_000 x 3 across 2026-04, 2026-05, 2026-06) on SHARED card
      const purchaseRes = await request(app)
        .post(`/api/v1/cards/${sharedCard.id}/purchases`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'p3b-shared-purchase-001')
        .send({
          description: 'Notebook Workstation',
          purchase_date: '2026-04-05',
          total_cents: 300_000,
          installment_count: 3,
          expense_account_id: sharedExpense.id,
        })
        .expect(201);

      const aprStmt = (
        purchaseRes.body as {
          items: Array<{ card_statement_id: string; statement_month: string }>;
        }
      ).items.find((i) => i.statement_month === '2026-04');
      expect(aprStmt).toBeDefined();

      // Pay 40_000 partially against 2026-04 statement (leaving 60_000 unpaid on 2026-04)
      await request(app)
        .post(`/api/v1/cards/${sharedCard.id}/statements/${aprStmt!.card_statement_id}/pay`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'p3b-pay-partial-001')
        .send({
          source_account_id: sharedChecking.id,
          amount_cents: 40_000,
          effective_date: '2026-04-12',
        })
        .expect(201);

      // Post 50_000 1x purchase on Partner's PRIVATE card in 2026-04 (must stay hidden from Owner!)
      await request(app)
        .post(`/api/v1/cards/${partnerPrivateCard.id}/purchases`)
        .set('Authorization', `Bearer ${partner.token}`)
        .set('Idempotency-Key', 'p3b-private-purchase-001')
        .send({
          description: 'Partner Secret Watch',
          purchase_date: '2026-04-06',
          total_cents: 50_000,
          installment_count: 1,
          expense_account_id: partnerPrivateExpense.id,
        })
        .expect(201);

      // 1. Horizontal Monthly Invoices — 6-month window (INV-704, INV-706, INV-707)
      type InvoiceDto = {
        month: string;
        status: string;
        total_cents: number;
        paid_cents: number;
        remaining_cents: number;
        per_card: Array<{
          card_id: string;
          skin: string;
          last_four: string | null;
          total_cents: number;
          paid_cents: number;
          remaining_cents: number;
        }>;
        installment_items: Array<{
          card_id: string;
          description: string;
          installment_number: number;
          total_installments: number;
          amount_cents: number;
        }>;
      };

      const ownerWinRes = await request(app)
        .get(`/api/v1/cards/invoices?workspace_id=${familyWs.id}&from_month=2026-04&months=6`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const ownerWin = ownerWinRes.body as {
        from_month: string;
        months_count: number;
        invoices: InvoiceDto[];
      };
      expect(ownerWin.from_month).toBe('2026-04');
      expect(ownerWin.months_count).toBe(6);
      expect(ownerWin.invoices).toHaveLength(6);

      const aprInvoice = ownerWin.invoices[0]!;
      expect(aprInvoice.month).toBe('2026-04');
      expect(aprInvoice.status).toBe('PARTIAL');
      // Owner MUST NOT see Partner's 50_000 PRIVATE card!
      expect(aprInvoice.total_cents).toBe(100_000);
      expect(aprInvoice.paid_cents).toBe(40_000);
      expect(aprInvoice.remaining_cents).toBe(60_000);
      expect(aprInvoice.per_card).toHaveLength(1);
      expect(aprInvoice.per_card[0]?.skin).toBe('qg_orange');
      expect(aprInvoice.per_card[0]?.last_four).toBe('4821');
      expect(aprInvoice.installment_items).toHaveLength(1);
      expect(aprInvoice.installment_items[0]?.installment_number).toBe(1);
      expect(aprInvoice.installment_items[0]?.total_installments).toBe(3);

      // Exact INV-704 parity across all 6 months
      for (const inv of ownerWin.invoices) {
        expect(inv.total_cents).toBe(inv.per_card.reduce((s, c) => s + c.total_cents, 0));
        expect(inv.paid_cents).toBe(inv.per_card.reduce((s, c) => s + c.paid_cents, 0));
        expect(inv.remaining_cents).toBe(inv.total_cents - inv.paid_cents);
        expect(inv.installment_items.reduce((s, i) => s + i.amount_cents, 0)).toBe(inv.total_cents);
      }
      expect(ownerWin.invoices[3]?.status).toBe('EMPTY');

      // Single-month itemized detail (?month=2026-05)
      const mayRes = await request(app)
        .get(`/api/v1/cards/invoices?workspace_id=${familyWs.id}&month=2026-05`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const mayBody = mayRes.body as { months_count: number; invoices: InvoiceDto[] };
      expect(mayBody.months_count).toBe(1);
      expect(mayBody.invoices[0]?.month).toBe('2026-05');
      expect(mayBody.invoices[0]?.total_cents).toBe(100_000);
      expect(mayBody.invoices[0]?.installment_items[0]?.installment_number).toBe(2);

      // Owner filtering directly by Partner's PRIVATE card_id -> stealth 404 CARD_NOT_FOUND
      await request(app)
        .get(
          `/api/v1/cards/invoices?workspace_id=${familyWs.id}&card_id=${partnerPrivateCard.id}&month=2026-04`,
        )
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);

      // Partner sees BOTH Shared (100_000) + Partner's Private (50_000) = 150_000 in 2026-04
      const partnerAprRes = await request(app)
        .get(`/api/v1/cards/invoices?workspace_id=${familyWs.id}&month=2026-04`)
        .set('Authorization', `Bearer ${partner.token}`)
        .expect(200);
      expect((partnerAprRes.body as { invoices: InvoiceDto[] }).invoices[0]?.total_cents).toBe(
        150_000,
      );

      // 2. Credit Containment Plan (GET/PUT /api/v1/cards/containment-plan, INV-701, INV-705, INV-707)
      const unconfCont = await request(app)
        .get(`/api/v1/cards/containment-plan?workspace_id=${familyWs.id}&month=2026-04`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(unconfCont.body).toEqual(
        expect.objectContaining({ is_configured: false, plan: null, evaluation: null }),
      );

      // Configure SAFE ceiling (200_000 global & per-card vs 100_000 spend -> SAFE)
      const safeCont = await request(app)
        .put('/api/v1/cards/containment-plan')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          month: '2026-04',
          global_monthly_ceiling_cents: 200_000,
          card_ceilings: [{ card_id: sharedCard.id, monthly_ceiling_cents: 200_000 }],
        })
        .expect(200);
      expect((safeCont.body as { evaluation: { global_status: string } }).evaluation.global_status).toBe(
        'SAFE',
      );

      // Update to WARNING boundary (125_000 -> 80.00% -> WARNING)
      const warnCont = await request(app)
        .put('/api/v1/cards/containment-plan')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          month: '2026-04',
          global_monthly_ceiling_cents: 125_000,
          card_ceilings: [{ card_id: sharedCard.id, monthly_ceiling_cents: 125_000 }],
        })
        .expect(200);
      expect((warnCont.body as { evaluation: { global_status: string; global_utilization_bps: number } }).evaluation).toEqual(
        expect.objectContaining({ global_status: 'WARNING', global_utilization_bps: 8_000 }),
      );

      // Update to exact 1-cent EXCEEDED breach (99_999 vs 100_000 -> EXCEEDED, remaining === -1)
      const breachCont = await request(app)
        .put('/api/v1/cards/containment-plan')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          month: '2026-04',
          global_monthly_ceiling_cents: 99_999,
          card_ceilings: [{ card_id: sharedCard.id, monthly_ceiling_cents: 99_999 }],
        })
        .expect(200);
      expect(
        (
          breachCont.body as {
            evaluation: {
              global_status: string;
              remaining_global_cents: number;
              cards: Array<{ card_id: string; status: string }>;
            };
          }
        ).evaluation,
      ).toEqual(
        expect.objectContaining({
          global_status: 'EXCEEDED',
          remaining_global_cents: -1,
          cards: expect.arrayContaining([
            expect.objectContaining({ card_id: sharedCard.id, status: 'EXCEEDED' }),
          ]),
        }),
      );

      // Reject <= 0 ceiling -> 400 VALIDATION_ERROR
      await request(app)
        .put('/api/v1/cards/containment-plan')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          global_monthly_ceiling_cents: 0,
        })
        .expect(400);

      // VIEWER blocked on PUT (403) but allowed on GET (200)
      await request(app)
        .put('/api/v1/cards/containment-plan')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          global_monthly_ceiling_cents: 500_000,
        })
        .expect(403);
      await request(app)
        .get(`/api/v1/cards/containment-plan?workspace_id=${familyWs.id}&month=2026-04`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);

      // Atomic rollback on foreign PRIVATE card_id -> stealth 404 AND previous 99_999 ceiling unchanged (INV-705)
      await request(app)
        .put('/api/v1/cards/containment-plan')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          global_monthly_ceiling_cents: 777_777,
          card_ceilings: [{ card_id: partnerPrivateCard.id, monthly_ceiling_cents: 50_000 }],
        })
        .expect(404);

      const verifyRollback = await request(app)
        .get(`/api/v1/cards/containment-plan?workspace_id=${familyWs.id}&month=2026-04`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(
        (verifyRollback.body as { plan: { global_monthly_ceiling_cents: number } }).plan
          .global_monthly_ceiling_cents,
      ).toBe(99_999);

      // 3. Credit Exit Plan (GET/PUT /api/v1/cards/credit-exit-plan, INV-702, INV-707)
      const unconfExit = await request(app)
        .get(`/api/v1/cards/credit-exit-plan?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(unconfExit.body).toEqual(
        expect.objectContaining({ is_configured: false, plan: null, evaluation: null }),
      );

      // Committed unpaid amounts visible to Owner: 2026-04 = 60_000, 2026-05 = 100_000, 2026-06 = 100_000
      const compExit = await request(app)
        .put('/api/v1/cards/credit-exit-plan')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          monthly_credit_cap_cents: 50_000,
          target_months: 6,
          start_month: '2026-04',
        })
        .expect(200);
      expect(
        (
          compExit.body as {
            evaluation: {
              summary: {
                plan_status: string;
                compromised_months_count: number;
                first_compromised_month: string;
                total_excess_cents: number;
                projected_zero_month: string;
                within_target_horizon: boolean;
              };
            };
          }
        ).evaluation.summary,
      ).toEqual(
        expect.objectContaining({
          plan_status: 'COMPROMISED',
          compromised_months_count: 3,
          first_compromised_month: '2026-04',
          total_excess_cents: 110_000,
          projected_zero_month: '2026-07',
          within_target_horizon: true,
        }),
      );

      // Raise cap to 100_000 -> ON_TRACK
      const onTrackExit = await request(app)
        .put('/api/v1/cards/credit-exit-plan')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          monthly_credit_cap_cents: 100_000,
          target_months: 6,
          start_month: '2026-04',
        })
        .expect(200);
      expect(
        (onTrackExit.body as { evaluation: { summary: { plan_status: string } } }).evaluation
          .summary.plan_status,
      ).toBe('ON_TRACK');

      // Start month after all committed installments (2026-07) with 0 cap -> DEBT_FREE
      const debtFreeExit = await request(app)
        .put('/api/v1/cards/credit-exit-plan')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          monthly_credit_cap_cents: 0,
          target_months: 6,
          start_month: '2026-07',
        })
        .expect(200);
      expect(
        (
          debtFreeExit.body as {
            evaluation: { summary: { plan_status: string; projected_zero_month: string } };
          }
        ).evaluation.summary,
      ).toEqual(
        expect.objectContaining({
          plan_status: 'DEBT_FREE',
          projected_zero_month: '2026-07',
        }),
      );

      // Reject target_months 0 & 61 -> 400 VALIDATION_ERROR; VIEWER blocked -> 403
      for (const badTarget of [0, 61]) {
        await request(app)
          .put('/api/v1/cards/credit-exit-plan')
          .set('Authorization', `Bearer ${owner.token}`)
          .send({
            workspace_id: familyWs.id,
            visibility: 'SHARED',
            monthly_credit_cap_cents: 50_000,
            target_months: badTarget,
            start_month: '2026-04',
          })
          .expect(400);
      }
      await request(app)
        .put('/api/v1/cards/credit-exit-plan')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          monthly_credit_cap_cents: 50_000,
          target_months: 6,
          start_month: '2026-04',
        })
        .expect(403);

      // PRIVATE vs SHARED plan isolation: Partner saves PRIVATE cap 12_345; Owner still sees SHARED plan (0)
      await request(app)
        .put('/api/v1/cards/credit-exit-plan')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'PRIVATE',
          monthly_credit_cap_cents: 12_345,
          target_months: 12,
          start_month: '2026-04',
        })
        .expect(200);

      const ownerGetExit = await request(app)
        .get(`/api/v1/cards/credit-exit-plan?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(
        (ownerGetExit.body as { plan: { visibility: string; monthly_credit_cap_cents: number } })
          .plan,
      ).toEqual(
        expect.objectContaining({
          visibility: 'SHARED',
          monthly_credit_cap_cents: 0,
        }),
      );

      // 4. Card Notes Sync with Unified Notes & Plans (INV-708)
      const cardNoteRes = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          scope: 'family',
          source_type: 'card',
          source_id: sharedCard.id,
          category: 'Cartões',
          note_date: '2026-04-05',
          title: 'Negociar anuidade QG Shared Black',
          content: 'Solicitar isenção antes do próximo ciclo.',
        })
        .expect(201);
      const cardNoteId = (cardNoteRes.body as { id: string }).id;

      const cardNotesQuery = await request(app)
        .get(`/api/v1/notes?source_type=card&source_id=${sharedCard.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const cardNotesBody = cardNotesQuery.body as {
        total: number;
        items: Array<{ id: string; source_type: string; source_id: string }>;
        facets: { source_type: Array<{ value: string; count: number }> };
      };
      expect(cardNotesBody.total).toBe(1);
      expect(cardNotesBody.items[0]?.id).toBe(cardNoteId);
      expect(cardNotesBody.facets.source_type).toEqual([{ value: 'card', count: 1 }]);
    });
  });
});
