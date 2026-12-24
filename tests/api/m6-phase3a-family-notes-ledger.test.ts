import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';

const STRONG_PASSWORD = 'StrongPhase3APassword#2026';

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
    JWT_SECRET: 'Phase3AFamilyNotesLedgerTestSecret!0123456789',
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
    readonly currency?: string;
    readonly visibility?: 'PRIVATE' | 'SHARED';
  },
): Promise<{ readonly id: string; readonly name: string }> {
  const res = await request(app)
    .post('/api/v1/accounts')
    .set('Authorization', `Bearer ${token}`)
    .send(payload)
    .expect(201);
  return res.body as { id: string; name: string };
}

async function postTransaction(
  app: ReturnType<typeof createApp>,
  token: string,
  idempotencyKey: string,
  payload: {
    readonly workspace_id: string;
    readonly effective_date: string;
    readonly description: string;
    readonly visibility?: 'PRIVATE' | 'SHARED';
    readonly entries: ReadonlyArray<{
      readonly account_id: string;
      readonly amount_cents: number;
      readonly memo?: string | null;
    }>;
  },
): Promise<{ readonly id: string }> {
  const res = await request(app)
    .post('/api/v1/transactions')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', idempotencyKey)
    .send(payload)
    .expect(201);
  return res.body as { id: string };
}

describe('Phase 3A API — 4-Step Family Wizard & Leave, Ledger Metadata & Unified Notes/Plans', () => {
  describe('4-Step Family Onboarding Wizard, Join & Solo-Owner Leave (INV-601, INV-602, BR-601, BR-602)', () => {
    it('creates a complete FAMILY workspace atomically via 4-step wizard, verifies starter resources & one-time tokens, enforces join anti-hijack, and supports non-trapping solo-owner leave', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'wiz.owner@example.com', 'Wizard Owner');
      const partner = await registerActor(app, 'wiz.partner@example.com', 'Wizard Partner');
      const outsider = await registerActor(app, 'wiz.outsider@example.com', 'Wizard Outsider');

      // Seed personal account & personal note so we can prove leaving Family never touches Personal data
      const ownerPersonalAcct = await createAccount(app, owner.token, {
        workspace_id: owner.personalWorkspaceId,
        name: 'Owner Personal Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: owner.personalWorkspaceId,
          scope: 'personal',
          source_type: 'free',
          account_id: ownerPersonalAcct.id,
          category: 'Pessoal',
          note_date: '2026-03-10',
          title: 'Nota Pessoal Intocável',
          content: 'Deve permanecer intacta após sair da família.',
        })
        .expect(201);

      // 1. Atomic 4-Step Wizard Creation (POST /api/v1/families)
      const wizardRes = await request(app)
        .post('/api/v1/families')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          name: 'Família Horizonte',
          default_currency: 'BRL',
          settings: {
            share_accounts: true,
            share_goals: true,
            share_notes: true,
            share_cards: true,
            members_can_edit_plans: true,
          },
          initial_invites: [
            { email: '  WIZ.PARTNER@Example.COM ', role: 'PARTNER', expires_in_hours: 48 },
          ],
          initial_setup: {
            create_shared_accounts: true,
            bucket_preset: '50_20_22_8',
            initial_goal: {
              name: 'Reserva Familiar',
              target_cents: 3_000_000,
              target_date: '2027-12-31',
              monthly_contribution_cents: 150_000,
            },
            initial_plan_note: {
              horizon: '1y',
              title: 'Plano 1 Ano da Família',
              content: 'Consolidar contas compartilhadas e reserva de emergência.',
            },
          },
        })
        .expect(201);

      expect(wizardRes.headers['cache-control']).toBe('no-store');
      const created = wizardRes.body as {
        workspace: { id: string; name: string; type: string; default_currency: string; role: string };
        settings: {
          share_accounts: boolean;
          share_goals: boolean;
          share_notes: boolean;
          share_cards: boolean;
          members_can_edit_plans: boolean;
        };
        invites: Array<{
          invite: { id: string; invitee_email: string; role: string; status: string };
          invite_token: string;
        }>;
        starter_summary: {
          accounts_created: number;
          buckets_created: number;
          goals_created: number;
          plan_notes_created: number;
        };
      };

      expect(created.workspace).toEqual(
        expect.objectContaining({
          name: 'Família Horizonte',
          type: 'FAMILY',
          default_currency: 'BRL',
          role: 'OWNER',
        }),
      );
      expect(created.settings).toEqual(
        expect.objectContaining({
          share_accounts: true,
          share_goals: true,
          share_notes: true,
          share_cards: true,
          members_can_edit_plans: true,
        }),
      );
      expect(created.starter_summary).toEqual({
        accounts_created: 3,
        buckets_created: 4,
        goals_created: 1,
        plan_notes_created: 1,
      });
      expect(created.invites).toHaveLength(1);
      const partnerToken = created.invites[0]?.invite_token ?? '';
      expect(created.invites[0]?.invite.invitee_email).toBe('wiz.partner@example.com');
      expect(created.invites[0]?.invite.status).toBe('PENDING');
      expect(partnerToken.length).toBeGreaterThanOrEqual(32);

      const familyWsId = created.workspace.id;

      // Verify one-time token is NEVER leaked in GET /workspaces/:id/invites
      const listInvRes = await request(app)
        .get(`/api/v1/workspaces/${familyWsId}/invites`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(JSON.stringify(listInvRes.body)).not.toContain(partnerToken);
      expect(JSON.stringify(listInvRes.body)).not.toContain('token_hash');

      // Verify 3 starter SHARED accounts created
      const acctsRes = await request(app)
        .get(`/api/v1/accounts?workspace_id=${familyWsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const starterAccounts = (
        acctsRes.body as { accounts: Array<{ name: string; type: string; visibility: string }> }
      ).accounts;
      expect(starterAccounts).toHaveLength(3);
      expect(starterAccounts.every((a) => a.visibility === 'SHARED')).toBe(true);
      expect(starterAccounts.map((a) => a.type).sort()).toEqual(['ASSET', 'EXPENSE', 'INCOME']);

      // Verify 4 SHARED buckets summing to exactly 10,000 bps (INV-601)
      const bucketsRes = await request(app)
        .get(`/api/v1/buckets?workspace_id=${familyWsId}&visibility=SHARED`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const starterBuckets = (
        bucketsRes.body as { buckets: Array<{ name: string; target_bps: number }> }
      ).buckets;
      expect(starterBuckets).toHaveLength(4);
      expect(starterBuckets.reduce((sum, b) => sum + b.target_bps, 0)).toBe(10_000);

      // Verify 1 SHARED initial goal created
      const goalsRes = await request(app)
        .get(`/api/v1/goals?workspace_id=${familyWsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const starterGoals = (
        goalsRes.body as { goals: Array<{ name: string; target_cents: number; visibility: string }> }
      ).goals;
      expect(starterGoals).toHaveLength(1);
      expect(starterGoals[0]).toEqual(
        expect.objectContaining({
          name: 'Reserva Familiar',
          target_cents: 3_000_000,
          visibility: 'SHARED',
        }),
      );

      // Verify 1 initial 1y family plan note created
      const initNotesRes = await request(app)
        .get(`/api/v1/notes?workspace_id=${familyWsId}&scope=family&source_type=plan&horizon=1y`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect((initNotesRes.body as { total: number }).total).toBe(1);
      expect((initNotesRes.body as { items: Array<{ title: string }> }).items[0]?.title).toBe(
        'Plano 1 Ano da Família',
      );

      // 2. Join via POST /api/v1/families/join — anti-hijack email binding & acceptance
      const hijackRes = await request(app)
        .post('/api/v1/families/join')
        .set('Authorization', `Bearer ${outsider.token}`)
        .send({ token: partnerToken });
      expect(hijackRes.status).toBe(403);
      expect((hijackRes.body as { error: string }).error).toBe('INVITE_EMAIL_MISMATCH');

      const joinRes = await request(app)
        .post('/api/v1/families/join')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({ token: partnerToken })
        .expect(200);
      expect(joinRes.body).toEqual({
        workspace: expect.objectContaining({
          id: familyWsId,
          name: 'Família Horizonte',
          type: 'FAMILY',
          role: 'PARTNER',
        }),
      });

      // Partner immediately sees FAMILY workspace in GET /api/v1/workspaces/me
      const partnerWsRes = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${partner.token}`)
        .expect(200);
      expect(
        (partnerWsRes.body as { workspaces: Array<{ id: string }> }).workspaces.map((w) => w.id),
      ).toContain(familyWsId);

      // Because members_can_edit_plans === true, Partner CAN create & edit a family plan note
      const partnerPlanRes = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          horizon: '5y',
          category: 'Investimentos',
          title: 'Plano 5 Anos Partner',
          content: 'Aporte mensal conjunto autorizado.',
        })
        .expect(201);
      await request(app)
        .patch(`/api/v1/notes/${(partnerPlanRes.body as { id: string }).id}`)
        .set('Authorization', `Bearer ${partner.token}`)
        .send({ title: 'Plano 5 Anos Partner Atualizado' })
        .expect(200);

      // 3. Leave rules (DELETE /api/v1/families/:workspaceId/leave, INV-602, BR-602)
      // 3a. Blocks leaving PERSONAL workspace -> 422 PERSONAL_WORKSPACE_PROTECTED
      const leavePersonalRes = await request(app)
        .delete(`/api/v1/families/${owner.personalWorkspaceId}/leave`)
        .set('Authorization', `Bearer ${owner.token}`);
      expect(leavePersonalRes.status).toBe(422);
      expect((leavePersonalRes.body as { error: string }).error).toBe(
        'PERSONAL_WORKSPACE_PROTECTED',
      );

      // 3b. Non-member outsider -> stealth 404 WORKSPACE_NOT_FOUND
      await request(app)
        .delete(`/api/v1/families/${familyWsId}/leave`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);

      // 3c. Last OWNER blocked while Partner is still active (active_total_members > 1) -> 422 LAST_OWNER_PROTECTED
      const ownerBlockedLeave = await request(app)
        .delete(`/api/v1/families/${familyWsId}/leave`)
        .set('Authorization', `Bearer ${owner.token}`);
      expect(ownerBlockedLeave.status).toBe(422);
      expect((ownerBlockedLeave.body as { error: string }).error).toBe('LAST_OWNER_PROTECTED');

      // 3d. Partner leaves cleanly -> 200 REVOKED and immediately loses access
      const partnerLeave = await request(app)
        .delete(`/api/v1/families/${familyWsId}/leave`)
        .set('Authorization', `Bearer ${partner.token}`)
        .expect(200);
      expect(partnerLeave.body).toEqual({
        workspace_id: familyWsId,
        user_id: partner.userId,
        status: 'REVOKED',
      });
      await request(app)
        .get(`/api/v1/accounts?workspace_id=${familyWsId}`)
        .set('Authorization', `Bearer ${partner.token}`)
        .expect(404);

      // 3e. Owner creates a lingering pending invite for Outsider, then leaves as SOLE remaining member -> ALLOWED!
      const lingeringInviteRes = await request(app)
        .post(`/api/v1/workspaces/${familyWsId}/invites`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ email: 'wiz.outsider@example.com', role: 'PARTNER' })
        .expect(201);
      const lingeringToken = (lingeringInviteRes.body as { invite_token: string }).invite_token;

      const soleOwnerLeave = await request(app)
        .delete(`/api/v1/families/${familyWsId}/leave`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(soleOwnerLeave.body).toEqual({
        workspace_id: familyWsId,
        user_id: owner.userId,
        status: 'REVOKED',
      });

      // Lingering pending invite MUST have been atomically auto-revoked so abandoned family cannot be joined!
      await request(app)
        .post('/api/v1/families/join')
        .set('Authorization', `Bearer ${outsider.token}`)
        .send({ token: lingeringToken })
        .expect(404);

      // Owner's PERSONAL workspace, account & personal note remain 100% intact!
      const ownerPersonalAccts = await request(app)
        .get(`/api/v1/accounts?workspace_id=${owner.personalWorkspaceId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(
        (ownerPersonalAccts.body as { accounts: Array<{ id: string }> }).accounts.map((a) => a.id),
      ).toContain(ownerPersonalAcct.id);

      const ownerPersonalNotes = await request(app)
        .get('/api/v1/notes?scope=personal')
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect((ownerPersonalNotes.body as { total: number }).total).toBe(1);
    });

    it('validates custom_buckets === 10_000 bps atomically, rejects self-invite & mass-assignment, and rate-limits POST /families/join (INV-601)', async () => {
      const { app } = buildApp();
      const user = await registerActor(app, 'wiz.val@example.com', 'Wizard Validator');

      const wsBeforeRes = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      const initialWsCount = (wsBeforeRes.body as { workspaces: unknown[] }).workspaces.length;

      // Custom buckets with SUM !== 10_000 -> 422 INVALID_BASIS_POINTS_SUM + atomic rollback (0 workspaces created)
      const badBpsRes = await request(app)
        .post('/api/v1/families')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          name: 'Bad Buckets Family',
          initial_setup: {
            bucket_preset: 'custom',
            custom_buckets: [
              { name: 'Essenciais', target_bps: 6000 },
              { name: 'Outros', target_bps: 3000 },
            ],
          },
        });
      expect(badBpsRes.status).toBe(422);
      expect((badBpsRes.body as { error: string }).error).toBe('INVALID_BASIS_POINTS_SUM');

      // Self-invite -> 422 SELF_INVITE_FORBIDDEN + atomic rollback
      const selfInviteRes = await request(app)
        .post('/api/v1/families')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          name: 'Self Invite Family',
          initial_invites: [{ email: 'wiz.val@example.com', role: 'PARTNER' }],
        });
      expect(selfInviteRes.status).toBe(422);
      expect((selfInviteRes.body as { error: string }).error).toBe('SELF_INVITE_FORBIDDEN');

      // Mass-assignment field rejected by .strict() -> 400 VALIDATION_ERROR
      const massAssignRes = await request(app)
        .post('/api/v1/families')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          name: 'Mass Assign Family',
          role: 'OWNER',
          is_admin: true,
        });
      expect(massAssignRes.status).toBe(400);
      expect((massAssignRes.body as { error: string }).error).toBe('VALIDATION_ERROR');

      // Confirm ZERO workspaces were leaked on failed wizard attempts
      const wsAfterFailRes = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      expect((wsAfterFailRes.body as { workspaces: unknown[] }).workspaces).toHaveLength(
        initialWsCount,
      );

      // Valid custom buckets summing to 10_000 bps succeed
      const customOk = await request(app)
        .post('/api/v1/families')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          name: 'Custom Buckets Family',
          initial_setup: {
            bucket_preset: 'custom',
            custom_buckets: [
              { name: 'Casa', target_bps: 6500 },
              { name: 'Futuro', target_bps: 3500 },
            ],
          },
        })
        .expect(201);
      expect((customOk.body as { starter_summary: { buckets_created: number } }).starter_summary.buckets_created).toBe(2);

      // Rate-limit on POST /api/v1/families/join (10/15m per user + IP)
      for (let i = 1; i <= 10; i += 1) {
        await request(app)
          .post('/api/v1/families/join')
          .set('Authorization', `Bearer ${user.token}`)
          .send({ token: `invalid-join-probe-${String(i).padStart(20, '0')}` })
          .expect(404);
      }
      const rateLimited = await request(app)
        .post('/api/v1/families/join')
        .set('Authorization', `Bearer ${user.token}`)
        .send({ token: 'invalid-join-probe-00000000000000000011' });
      expect(rateLimited.status).toBe(429);
      expect((rateLimited.body as { error: string }).error).toBe('RATE_LIMIT_EXCEEDED');
      expect(rateLimited.headers['retry-after']).toMatch(/^\d+$/);
    });
  });

  describe('Immutable-Safe Ledger Metadata & Enriched GET /transactions (INV-603, INV-604, INV-608)', () => {
    it('updates sidecar metadata with CWE-1236 sanitization without mutating immutable ledger amounts/entries, enriches GET /transactions, and enforces RBAC & PRIVATE stealth 404', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'meta.owner@example.com', 'Meta Owner');
      const partner = await registerActor(app, 'meta.partner@example.com', 'Meta Partner');
      const viewer = await registerActor(app, 'meta.viewer@example.com', 'Meta Viewer');

      const familyWs = repos.createWorkspace({
        name: 'Metadata Family',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: viewer.userId, role: 'VIEWER' });

      const checking = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const savings = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Savings',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'SHARED',
      });
      const incomeAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Salary',
        type: 'INCOME',
        subtype: 'SALARY',
        visibility: 'SHARED',
      });
      const expenseAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Expenses',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'SHARED',
      });
      const partnerPrivateAsset = await createAccount(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Partner Secret Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'PRIVATE',
      });
      const partnerPrivateExp = await createAccount(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Partner Secret Expense',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'PRIVATE',
      });

      // Post inflow, outflow, transfer, and partner PRIVATE transaction
      const inflowTx = await postTransaction(app, owner.token, 'meta-tx-inflow-1', {
        workspace_id: familyWs.id,
        effective_date: '2026-03-05',
        description: 'Original Salary',
        visibility: 'SHARED',
        entries: [
          { account_id: checking.id, amount_cents: 500_000 },
          { account_id: incomeAcct.id, amount_cents: -500_000 },
        ],
      });
      const outflowTx = await postTransaction(app, owner.token, 'meta-tx-outflow-1', {
        workspace_id: familyWs.id,
        effective_date: '2026-03-10',
        description: 'Original Grocery',
        visibility: 'SHARED',
        entries: [
          { account_id: expenseAcct.id, amount_cents: 45_000 },
          { account_id: checking.id, amount_cents: -45_000 },
        ],
      });
      const transferTx = await postTransaction(app, owner.token, 'meta-tx-transfer-1', {
        workspace_id: familyWs.id,
        effective_date: '2026-03-12',
        description: 'Reserve Transfer',
        visibility: 'SHARED',
        entries: [
          { account_id: savings.id, amount_cents: 100_000 },
          { account_id: checking.id, amount_cents: -100_000 },
        ],
      });
      const privateTx = await postTransaction(app, partner.token, 'meta-tx-private-1', {
        workspace_id: familyWs.id,
        effective_date: '2026-03-14',
        description: 'Secret Gift',
        visibility: 'PRIVATE',
        entries: [
          { account_id: partnerPrivateExp.id, amount_cents: 8_000 },
          { account_id: partnerPrivateAsset.id, amount_cents: -8_000 },
        ],
      });

      // Update metadata with CWE-1236 formula payloads (BR-604 / QG-SEC-033)
      const formulaPatchRes = await request(app)
        .patch(`/api/v1/control/ledger/${outflowTx.id}/metadata`)
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          description: '=\uFEFF=CMD|calc',
          category: '+\u3000=SUM(1,2)',
          counterparty: '\u200B=HYPERLINK(evil)',
          effective_date: '2026-03-11',
        })
        .expect(200);

      expect(formulaPatchRes.body).toEqual(
        expect.objectContaining({
          transaction_id: outflowTx.id,
          workspace_id: familyWs.id,
          custom_description: 'CMD|calc',
          category: 'SUM(1,2)',
          counterparty: 'HYPERLINK(evil)',
          custom_date: '2026-03-11',
          updated_by_user_id: partner.userId,
        }),
      );

      // Update again to clean display values & attach a synced transaction note
      await request(app)
        .patch(`/api/v1/control/ledger/${outflowTx.id}/metadata`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          description: 'Supermercado Semanal',
          category: 'Alimentação',
          counterparty: 'Mercado Central',
        })
        .expect(200);

      const txNoteRes = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          scope: 'family',
          source_type: 'transaction',
          source_id: outflowTx.id,
          category: 'Alimentação',
          note_date: '2026-03-11',
          title: 'Recibo compras da semana',
          content: 'Incluiu itens de limpeza e hortifrúti.',
        })
        .expect(201);
      const txNoteId = (txNoteRes.body as { id: string }).id;

      // Verify enriched GET /api/v1/transactions preserves immutable ledger fields + exposes metadata, notes_count & direction!
      const listTxRes = await request(app)
        .get(`/api/v1/transactions?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);

      type EnrichedTx = {
        id: string;
        description: string;
        effective_date: string;
        entries: Array<{ account_id: string; amount_cents: number }>;
        custom_description: string | null;
        category: string | null;
        counterparty: string | null;
        custom_date: string | null;
        notes_count: number;
        direction: string;
      };
      const txs = (listTxRes.body as { transactions: EnrichedTx[] }).transactions;
      const byId = new Map(txs.map((t) => [t.id, t]));

      // Immutable core fields untouched (INV-603)
      const enrichedOutflow = byId.get(outflowTx.id);
      expect(enrichedOutflow).toBeDefined();
      expect(enrichedOutflow?.description).toBe('Original Grocery');
      expect(enrichedOutflow?.effective_date).toBe('2026-03-10');
      expect(enrichedOutflow?.entries.reduce((s, e) => s + e.amount_cents, 0)).toBe(0);
      expect(enrichedOutflow?.entries.map((e) => e.amount_cents).sort((a, b) => a - b)).toEqual([
        -45_000, 45_000,
      ]);

      // Additive metadata + notes_count + direction populated
      expect(enrichedOutflow?.custom_description).toBe('Supermercado Semanal');
      expect(enrichedOutflow?.category).toBe('Alimentação');
      expect(enrichedOutflow?.counterparty).toBe('Mercado Central');
      expect(enrichedOutflow?.custom_date).toBe('2026-03-11');
      expect(enrichedOutflow?.notes_count).toBe(1);
      expect(enrichedOutflow?.direction).toBe('outflow');

      expect(byId.get(inflowTx.id)?.direction).toBe('inflow');
      expect(byId.get(transferTx.id)?.direction).toBe('transfer');
      expect(byId.get(inflowTx.id)?.notes_count).toBe(0);

      // Account balances & trial balance === 0 remain 100% unchanged after metadata edits
      const [balCheck, balSav, balInc, balExp] = await Promise.all([
        request(app).get(`/api/v1/accounts/${checking.id}/balance`).set('Authorization', `Bearer ${owner.token}`).expect(200),
        request(app).get(`/api/v1/accounts/${savings.id}/balance`).set('Authorization', `Bearer ${owner.token}`).expect(200),
        request(app).get(`/api/v1/accounts/${incomeAcct.id}/balance`).set('Authorization', `Bearer ${owner.token}`).expect(200),
        request(app).get(`/api/v1/accounts/${expenseAcct.id}/balance`).set('Authorization', `Bearer ${owner.token}`).expect(200),
      ]);
      const signedSum =
        (balCheck.body as { signed_balance_cents: number }).signed_balance_cents +
        (balSav.body as { signed_balance_cents: number }).signed_balance_cents +
        (balInc.body as { signed_balance_cents: number }).signed_balance_cents +
        (balExp.body as { signed_balance_cents: number }).signed_balance_cents;
      expect(signedSum).toBe(0);

      // Clearing field to null removes custom override cleanly
      const clearRes = await request(app)
        .patch(`/api/v1/control/ledger/${outflowTx.id}/metadata`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ counterparty: null })
        .expect(200);
      expect((clearRes.body as { counterparty: string | null }).counterparty).toBeNull();

      // Soft-deleting linked note decrements notes_count back to 0
      await request(app)
        .delete(`/api/v1/notes/${txNoteId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const afterNoteDelete = await request(app)
        .get(`/api/v1/transactions?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const afterOutflow = (afterNoteDelete.body as { transactions: EnrichedTx[] }).transactions.find(
        (t) => t.id === outflowTx.id,
      );
      expect(afterOutflow?.notes_count).toBe(0);

      // RBAC & Security boundaries:
      // VIEWER -> 403 INSUFFICIENT_ROLE
      const viewerPatch = await request(app)
        .patch(`/api/v1/control/ledger/${outflowTx.id}/metadata`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ category: 'Blocked' });
      expect(viewerPatch.status).toBe(403);
      expect((viewerPatch.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');

      // OWNER trying to edit Partner's PRIVATE tx -> stealth 404 TRANSACTION_NOT_FOUND
      await request(app)
        .patch(`/api/v1/control/ledger/${privateTx.id}/metadata`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ category: 'Snooped' })
        .expect(404);

      // Mass-assignment & empty body rejected by .strict() -> 400 VALIDATION_ERROR
      await request(app)
        .patch(`/api/v1/control/ledger/${outflowTx.id}/metadata`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ description: 'Attempt', amount_cents: 999_999 })
        .expect(400);
      await request(app)
        .patch(`/api/v1/control/ledger/${outflowTx.id}/metadata`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({})
        .expect(400);
    });
  });

  describe('Unified Notes, 1/5/10y Plans, Multi-Faceted Search & Tenant Isolation (INV-605..INV-608)', () => {
    it('supports free/plan/transaction/card notes, horizon rules, live self-excluding facets across personal|family|both, members_can_edit_plans governance, strict isolation & soft-delete', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'notes.owner@example.com', 'Notes Owner');
      const partner = await registerActor(app, 'notes.partner@example.com', 'Notes Partner');
      const viewer = await registerActor(app, 'notes.viewer@example.com', 'Notes Viewer');
      const outsider = await registerActor(app, 'notes.outsider@example.com', 'Notes Outsider');

      // Create FAMILY workspace via wizard with members_can_edit_plans = FALSE
      const wizRes = await request(app)
        .post('/api/v1/families')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          name: 'Família Planos Restritos',
          settings: {
            share_accounts: true,
            share_goals: true,
            share_notes: true,
            share_cards: true,
            members_can_edit_plans: false,
          },
          initial_invites: [
            { email: 'notes.partner@example.com', role: 'PARTNER' },
            { email: 'notes.viewer@example.com', role: 'VIEWER' },
          ],
          initial_setup: {
            create_shared_accounts: true,
          },
        })
        .expect(201);

      const wizBody = wizRes.body as {
        workspace: { id: string };
        invites: Array<{ invite: { invitee_email: string }; invite_token: string }>;
      };
      const familyWsId = wizBody.workspace.id;
      const partnerInv = wizBody.invites.find((i) => i.invite.invitee_email === 'notes.partner@example.com');
      const viewerInv = wizBody.invites.find((i) => i.invite.invitee_email === 'notes.viewer@example.com');

      await request(app)
        .post('/api/v1/families/join')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({ token: partnerInv?.invite_token })
        .expect(200);
      await request(app)
        .post('/api/v1/families/join')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ token: viewerInv?.invite_token })
        .expect(200);

      // Fetch starter shared accounts & create a shared tx + shared card + personal account
      const acctsRes = await request(app)
        .get(`/api/v1/accounts?workspace_id=${familyWsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const sharedAccts = (acctsRes.body as { accounts: Array<{ id: string; type: string }> }).accounts;
      const sharedChecking = sharedAccts.find((a) => a.type === 'ASSET')!;
      const sharedExpense = sharedAccts.find((a) => a.type === 'EXPENSE')!;

      const sharedTx = await postTransaction(app, owner.token, 'notes-shared-tx-1', {
        workspace_id: familyWsId,
        effective_date: '2026-03-15',
        description: 'Aluguel Residencial',
        visibility: 'SHARED',
        entries: [
          { account_id: sharedExpense.id, amount_cents: 250_000 },
          { account_id: sharedChecking.id, amount_cents: -250_000 },
        ],
      });

      const sharedCardRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          name: 'Cartão Família Black',
          last_four: '4321',
          credit_limit_cents: 1_500_000,
          closing_day: 10,
          due_day: 20,
          visibility: 'SHARED',
          auto_create_account: true,
        })
        .expect(201);
      const sharedCardId = (sharedCardRes.body as { id: string }).id;

      const ownerPersonalAcct = await createAccount(app, owner.token, {
        workspace_id: owner.personalWorkspaceId,
        name: 'Conta Pessoal Owner',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const partnerPrivateAcct = await createAccount(app, partner.token, {
        workspace_id: familyWsId,
        name: 'Conta Privada Partner',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'PRIVATE',
      });

      // 1. Create all 4 source_type variants: free, plan (1y/5y/10y), transaction, card
      const ownerPersonalFree = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: owner.personalWorkspaceId,
          scope: 'personal',
          source_type: 'free',
          account_id: ownerPersonalAcct.id,
          category: 'Pessoal',
          note_date: '2026-02-10',
          title: 'Diário Financeiro Individual',
          content: 'Revisar assinaturas pessoais trimestrais.',
        })
        .expect(201);
      const ownerPersonalNoteId = (ownerPersonalFree.body as { id: string }).id;

      const plan1y = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          horizon: '1y',
          category: 'Moradia',
          note_date: '2026-01-15',
          title: 'Plano 1 Ano Reforma',
          content: 'Pintar sala e trocar iluminação.',
        })
        .expect(201);
      const plan1yId = (plan1y.body as { id: string }).id;

      await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          horizon: '5y',
          category: 'Investimentos',
          note_date: '2026-03-01',
          title: 'Plano 5 Anos Reserva',
          content: 'Atingir 12 meses de despesas em renda fixa.',
        })
        .expect(201);

      await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          horizon: '10y',
          category: 'Investimentos',
          note_date: '2025-11-20',
          title: 'Plano 10 Anos Patrimônio',
          content: 'Independência financeira familiar.',
        })
        .expect(201);

      await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'transaction',
          source_id: sharedTx.id,
          account_id: sharedChecking.id,
          category: 'Moradia',
          note_date: '2026-03-15',
          title: 'Nota Aluguel Março',
          content: 'Boleto pago com desconto pontualidade.',
        })
        .expect(201);

      await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'card',
          source_id: sharedCardId,
          category: 'Alimentação',
          note_date: '2026-03-18',
          title: 'Benefícios Cartão Black',
          content: 'Lembrar de resgatar cashback antes de vencer.',
        })
        .expect(201);

      // Partner creates a strictly PRIVATE personal note inside Personal workspace
      const partnerPersonalRes = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: partner.personalWorkspaceId,
          scope: 'personal',
          source_type: 'plan',
          horizon: '1y',
          category: 'Pessoal',
          note_date: '2026-03-19',
          title: 'Segredo Individual do Partner',
          content: 'Nunca deve vazar para Owner nem Viewer.',
        })
        .expect(201);
      const partnerPersonalNoteId = (partnerPersonalRes.body as { id: string }).id;

      // 2. Horizon & Scope Integrity (INV-605, BR-607)
      // Plan note without horizon -> 400/422
      const planNoHorizon = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          title: 'Sem Horizonte',
          content: 'Deve falhar.',
        });
      expect([400, 422]).toContain(planNoHorizon.status);

      // Free note with horizon -> 400/422
      const freeWithHorizon = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'free',
          horizon: '5y',
          title: 'Livre com Horizonte',
          content: 'Deve falhar.',
        });
      expect([400, 422]).toContain(freeWithHorizon.status);

      // Transaction note without source_id -> 400/422
      const txNoSource = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'transaction',
          title: 'Sem source_id',
          content: 'Deve falhar.',
        });
      expect([400, 422]).toContain(txNoSource.status);

      // scope='family' inside PERSONAL workspace -> 422 INVALID_NOTE_SCOPE
      const familyInPersonal = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: owner.personalWorkspaceId,
          scope: 'family',
          source_type: 'free',
          title: 'Scope inválido',
          content: 'Workspace pessoal não aceita scope family.',
        });
      expect(familyInPersonal.status).toBe(422);
      expect((familyInPersonal.body as { error: string }).error).toBe('INVALID_NOTE_SCOPE');

      // Family note linking Partner's PRIVATE account -> 422 VISIBILITY_MISMATCH
      const familyOnPrivateAcct = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'free',
          account_id: partnerPrivateAcct.id,
          title: 'Vazamento bloqueado',
          content: 'Conta privada não pode ser vinculada a nota familiar.',
        });
      expect(familyOnPrivateAcct.status).toBe(422);
      expect((familyOnPrivateAcct.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');

      // 3. Multi-Faceted Search & Self-Excluding Live Counts (INV-606, BR-609)
      const allOwnerNotes = await request(app)
        .get('/api/v1/notes?scope=both')
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      type NotesResponse = {
        items: Array<{ id: string; scope: string; source_type: string; title: string }>;
        total: number;
        facets: {
          scope: Array<{ value: string; count: number }>;
          account: Array<{ id: string; name: string; count: number }>;
          year: Array<{ value: number; count: number }>;
          month: Array<{ value: number; count: number }>;
          category: Array<{ value: string; count: number }>;
          source_type: Array<{ value: string; count: number }>;
          horizon: Array<{ value: string; count: number }>;
        };
      };
      const allBody = allOwnerNotes.body as NotesResponse;
      // Owner has 1 personal + 5 family = 6 visible notes; Partner's personal note MUST NOT appear!
      expect(allBody.total).toBe(6);
      expect(allBody.items.map((n) => n.id)).not.toContain(partnerPersonalNoteId);
      expect(JSON.stringify(allBody)).not.toContain('Segredo Individual do Partner');

      // Filter by category=Moradia -> items narrowed to 2, but facets.category still lists sibling categories!
      const moradiaRes = await request(app)
        .get('/api/v1/notes?scope=both&category=Moradia')
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const moradiaBody = moradiaRes.body as NotesResponse;
      expect(moradiaBody.total).toBe(2);
      expect(moradiaBody.facets.scope).toEqual([{ value: 'family', count: 2 }]);
      expect(moradiaBody.facets.category).toEqual(
        expect.arrayContaining([
          { value: 'Moradia', count: 2 },
          { value: 'Investimentos', count: 2 },
          { value: 'Alimentação', count: 1 },
          { value: 'Pessoal', count: 1 },
        ]),
      );

      // Filter by scope=family & q='plano' -> narrows to 3 plan notes, facets.scope still reflects q='plano' across scopes
      const planSearchRes = await request(app)
        .get('/api/v1/notes?scope=family&q=plano')
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const planSearchBody = planSearchRes.body as NotesResponse;
      expect(planSearchBody.total).toBe(3);
      expect(planSearchBody.facets.horizon).toEqual(
        expect.arrayContaining([
          { value: '1y', count: 1 },
          { value: '5y', count: 1 },
          { value: '10y', count: 1 },
        ]),
      );

      // 4. members_can_edit_plans === false & VIEWER RBAC (INV-608, BR-608)
      const partnerBlockedCreatePlan = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'plan',
          horizon: '1y',
          title: 'Partner Plan Blocked',
          content: 'Deve retornar 403 PLAN_EDITING_RESTRICTED.',
        });
      expect(partnerBlockedCreatePlan.status).toBe(403);
      expect((partnerBlockedCreatePlan.body as { error: string }).error).toBe(
        'PLAN_EDITING_RESTRICTED',
      );

      const partnerBlockedEditPlan = await request(app)
        .patch(`/api/v1/notes/${plan1yId}`)
        .set('Authorization', `Bearer ${partner.token}`)
        .send({ title: 'Attempted Plan Edit' });
      expect(partnerBlockedEditPlan.status).toBe(403);
      expect((partnerBlockedEditPlan.body as { error: string }).error).toBe(
        'PLAN_EDITING_RESTRICTED',
      );

      // OWNER CAN edit the family plan note
      const ownerEditPlan = await request(app)
        .patch(`/api/v1/notes/${plan1yId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ title: 'Plano 1 Ano Reforma Atualizado', horizon: '5y' })
        .expect(200);
      expect((ownerEditPlan.body as { title: string; horizon: string }).title).toBe(
        'Plano 1 Ano Reforma Atualizado',
      );
      expect((ownerEditPlan.body as { horizon: string }).horizon).toBe('5y');

      // VIEWER can READ family notes (200) but NEVER create/edit/delete (403 INSUFFICIENT_ROLE)
      const viewerRead = await request(app)
        .get('/api/v1/notes?scope=family')
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);
      expect((viewerRead.body as NotesResponse).total).toBe(5);
      expect((viewerRead.body as NotesResponse).items.map((n) => n.id)).not.toContain(
        ownerPersonalNoteId,
      );

      const viewerCreate = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWsId,
          scope: 'family',
          source_type: 'free',
          title: 'Viewer Blocked',
          content: 'No writes.',
        });
      expect(viewerCreate.status).toBe(403);
      expect((viewerCreate.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');

      await request(app)
        .patch(`/api/v1/notes/${plan1yId}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ title: 'Viewer Edit Blocked' })
        .expect(403);

      await request(app)
        .delete(`/api/v1/notes/${plan1yId}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(403);

      // 5. Strict Cross-Tenant & Personal Isolation (INV-607)
      // Owner gets stealth 404 when attempting PATCH/DELETE on Partner's personal note
      await request(app)
        .patch(`/api/v1/notes/${partnerPersonalNoteId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ title: 'Hijack' })
        .expect(404);
      await request(app)
        .delete(`/api/v1/notes/${partnerPersonalNoteId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);

      // Outsider sees 0 notes and gets stealth 404 on Family note mutations
      const outsiderRead = await request(app)
        .get('/api/v1/notes?scope=both')
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(200);
      expect((outsiderRead.body as NotesResponse).total).toBe(0);
      await request(app)
        .patch(`/api/v1/notes/${plan1yId}`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .send({ title: 'Outsider Hijack' })
        .expect(404);

      // Mass-assignment fields rejected by .strict()
      await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: owner.personalWorkspaceId,
          scope: 'personal',
          source_type: 'free',
          title: 'Mass Assign',
          content: 'Blocked',
          author_user_id: partner.userId,
          is_active: false,
        })
        .expect(400);

      // 6. Soft-Delete (DELETE /api/v1/notes/:noteId) -> 200 { id, is_active: false }
      const deleteRes = await request(app)
        .delete(`/api/v1/notes/${ownerPersonalNoteId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(deleteRes.body).toEqual({
        id: ownerPersonalNoteId,
        is_active: false,
      });

      // Soft-deleted note excluded from GET /notes and returns 404 on repeat DELETE
      const afterSoftDelete = await request(app)
        .get('/api/v1/notes?scope=personal')
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect((afterSoftDelete.body as NotesResponse).total).toBe(0);

      await request(app)
        .delete(`/api/v1/notes/${ownerPersonalNoteId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);
    });
  });
});
