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
    JWT_SECRET: 'Phase2FamilyImportsTestSecretKey!0123456789ab',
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
): Promise<{ readonly id: string }> {
  const res = await request(app)
    .post('/api/v1/accounts')
    .set('Authorization', `Bearer ${token}`)
    .send(payload)
    .expect(201);
  return res.body as { id: string };
}

describe('Phase 2 API — Shared Family Workspaces, Invites & Hardened CSV/OFX Imports', () => {
  describe('Family Workspaces, Invites, Anti-Hijack & Last-Owner Guard (INV-501..INV-503)', () => {
    it('executes full Family workspace lifecycle: create, invite, anti-hijack mismatch, accept, revoke, role updates, last-owner protection, and self-leave lockout', async () => {
      const { app } = buildApp();
      const userA = await registerActor(app, 'fam.owner@example.com', 'Family Owner');
      const userB = await registerActor(app, 'fam.partner@example.com', 'Family Partner');
      const userC = await registerActor(app, 'fam.other@example.com', 'Other User');

      // 1. Create FAMILY workspace (POST /api/v1/workspaces)
      const createWsRes = await request(app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ name: 'Casa & Familia', default_currency: 'BRL' })
        .expect(201);

      const familyWs = (createWsRes.body as { workspace: { id: string; type: string; role: string } })
        .workspace;
      expect(familyWs.type).toBe('FAMILY');
      expect(familyWs.role).toBe('OWNER');

      // PERSONAL workspace rejects invitations -> 422 PERSONAL_WORKSPACE_NO_INVITES
      const personalInviteRes = await request(app)
        .post(`/api/v1/workspaces/${userA.personalWorkspaceId}/invites`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ email: 'fam.partner@example.com', role: 'PARTNER' });
      expect(personalInviteRes.status).toBe(422);
      expect((personalInviteRes.body as { error: string }).error).toBe(
        'PERSONAL_WORKSPACE_NO_INVITES',
      );

      // Outsider attempting to invite into FAMILY workspace -> stealth 404 WORKSPACE_NOT_FOUND
      await request(app)
        .post(`/api/v1/workspaces/${familyWs.id}/invites`)
        .set('Authorization', `Bearer ${userC.token}`)
        .send({ email: 'someone@example.com', role: 'VIEWER' })
        .expect(404);

      // 2. OWNER invites User B as PARTNER -> 201 with one-time invite_token
      const inviteRes = await request(app)
        .post(`/api/v1/workspaces/${familyWs.id}/invites`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ email: '  FAM.PARTNER@Example.COM ', role: 'PARTNER', expires_in_hours: 72 })
        .expect(201);

      const { invite: inviteB, invite_token: tokenB } = inviteRes.body as {
        invite: { id: string; invitee_email: string; role: string; status: string };
        invite_token: string;
      };
      expect(inviteB.invitee_email).toBe('fam.partner@example.com');
      expect(inviteB.role).toBe('PARTNER');
      expect(inviteB.status).toBe('PENDING');
      expect(tokenB.length).toBeGreaterThanOrEqual(32);

      // Duplicate pending invite for same email -> 409 INVITE_ALREADY_PENDING
      const dupPendingRes = await request(app)
        .post(`/api/v1/workspaces/${familyWs.id}/invites`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ email: 'fam.partner@example.com', role: 'VIEWER' });
      expect(dupPendingRes.status).toBe(409);
      expect((dupPendingRes.body as { error: string }).error).toBe('INVITE_ALREADY_PENDING');

      // GET /invites MUST NEVER leak invite_token or token_hash (INV-502)
      const listInvitesRes = await request(app)
        .get(`/api/v1/workspaces/${familyWs.id}/invites`)
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      const serializedInvites = JSON.stringify(listInvitesRes.body);
      expect(serializedInvites).not.toContain(tokenB);
      expect(serializedInvites).not.toContain('token_hash');
      expect(serializedInvites).not.toContain('invite_token');

      // 3. Anti-hijack email binding: User C trying to accept User B's token -> 403 INVITE_EMAIL_MISMATCH
      const hijackRes = await request(app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${userC.token}`)
        .send({ token: tokenB });
      expect(hijackRes.status).toBe(403);
      expect((hijackRes.body as { error: string }).error).toBe('INVITE_EMAIL_MISMATCH');

      // 4. User B accepts invite -> 200 OK & immediately sees FAMILY workspace in GET /workspaces/me
      const acceptRes = await request(app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${userB.token}`)
        .send({ token: tokenB })
        .expect(200);
      expect(acceptRes.body).toEqual({
        workspace: expect.objectContaining({
          id: familyWs.id,
          name: 'Casa & Familia',
          type: 'FAMILY',
          role: 'PARTNER',
        }),
      });

      const userBWorkspaces = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(200);
      expect(
        (userBWorkspaces.body as { workspaces: Array<{ id: string }> }).workspaces.map((w) => w.id),
      ).toContain(familyWs.id);

      // Reusing already-accepted token -> 404 INVITE_NOT_FOUND
      await request(app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${userB.token}`)
        .send({ token: tokenB })
        .expect(404);

      // Re-inviting already-active member -> 409 MEMBER_ALREADY_EXISTS
      const dupMemberRes = await request(app)
        .post(`/api/v1/workspaces/${familyWs.id}/invites`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ email: 'fam.partner@example.com', role: 'PARTNER' });
      expect(dupMemberRes.status).toBe(409);
      expect((dupMemberRes.body as { error: string }).error).toBe('MEMBER_ALREADY_EXISTS');

      // PARTNER cannot create or list invites -> 403 INSUFFICIENT_ROLE
      await request(app)
        .post(`/api/v1/workspaces/${familyWs.id}/invites`)
        .set('Authorization', `Bearer ${userB.token}`)
        .send({ email: 'fam.other@example.com', role: 'VIEWER' })
        .expect(403);
      await request(app)
        .get(`/api/v1/workspaces/${familyWs.id}/invites`)
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(403);

      // 5. Revoke pending invite -> 200 REVOKED and revoked token fails with 404
      const inviteCRes = await request(app)
        .post(`/api/v1/workspaces/${familyWs.id}/invites`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ email: 'fam.other@example.com', role: 'VIEWER' })
        .expect(201);
      const { invite: inviteC, invite_token: tokenC } = inviteCRes.body as {
        invite: { id: string };
        invite_token: string;
      };

      const revokeRes = await request(app)
        .delete(`/api/v1/workspaces/${familyWs.id}/invites/${inviteC.id}`)
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      expect(revokeRes.body).toEqual({ id: inviteC.id, status: 'REVOKED' });

      await request(app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${userC.token}`)
        .send({ token: tokenC })
        .expect(404);

      // 6. Members management & Last-Owner / Personal-Workspace guards (INV-501, INV-503)
      const membersRes = await request(app)
        .get(`/api/v1/workspaces/${familyWs.id}/members`)
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(200);
      expect((membersRes.body as { count: number }).count).toBe(2);

      // Demoting last OWNER -> 422 LAST_OWNER_PROTECTED
      const demoteLastOwner = await request(app)
        .patch(`/api/v1/workspaces/${familyWs.id}/members/${userA.userId}`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ role: 'PARTNER' });
      expect(demoteLastOwner.status).toBe(422);
      expect((demoteLastOwner.body as { error: string }).error).toBe('LAST_OWNER_PROTECTED');

      // Removing last OWNER -> 422 LAST_OWNER_PROTECTED
      const removeLastOwner = await request(app)
        .delete(`/api/v1/workspaces/${familyWs.id}/members/${userA.userId}`)
        .set('Authorization', `Bearer ${userA.token}`);
      expect(removeLastOwner.status).toBe(422);
      expect((removeLastOwner.body as { error: string }).error).toBe('LAST_OWNER_PROTECTED');

      // Removing owner from PERSONAL workspace -> 422 PERSONAL_WORKSPACE_PROTECTED
      const removePersonalOwner = await request(app)
        .delete(`/api/v1/workspaces/${userA.personalWorkspaceId}/members/${userA.userId}`)
        .set('Authorization', `Bearer ${userA.token}`);
      expect(removePersonalOwner.status).toBe(422);
      expect((removePersonalOwner.body as { error: string }).error).toBe(
        'PERSONAL_WORKSPACE_PROTECTED',
      );

      // Promote User B -> OWNER, then demote -> VIEWER, then User B self-leaves!
      const promoteRes = await request(app)
        .patch(`/api/v1/workspaces/${familyWs.id}/members/${userB.userId}`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ role: 'OWNER' })
        .expect(200);
      expect((promoteRes.body as { member: { role: string } }).member.role).toBe('OWNER');

      await request(app)
        .patch(`/api/v1/workspaces/${familyWs.id}/members/${userB.userId}`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ role: 'VIEWER' })
        .expect(200);

      // Non-last-owner self-leave succeeds -> 200 REVOKED and IMMEDIATE stealth 404 lockout (INV-503)
      const selfLeaveRes = await request(app)
        .delete(`/api/v1/workspaces/${familyWs.id}/members/${userB.userId}`)
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(200);
      expect(selfLeaveRes.body).toEqual({ user_id: userB.userId, status: 'REVOKED' });

      await request(app)
        .get(`/api/v1/workspaces/${familyWs.id}/members`)
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(404);
      await request(app)
        .get(`/api/v1/accounts?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(404);
    });

    it('rejects expired invites with 410 INVITE_EXPIRED', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'exp.owner@example.com', 'Exp Owner');
      await registerActor(app, 'exp.invitee@example.com', 'Exp Invitee');

      const wsRes = await request(app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ name: 'Expiring Family' })
        .expect(201);
      const wsId = (wsRes.body as { workspace: { id: string } }).workspace.id;

      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'setImmediate',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'hrtime',
          'performance',
          'queueMicrotask',
        ],
      });
      try {
        const baseNow = Date.now();
        jest.setSystemTime(baseNow);

        const invRes = await request(app)
          .post(`/api/v1/workspaces/${wsId}/invites`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({ email: 'exp.invitee@example.com', role: 'PARTNER', expires_in_hours: 1 })
          .expect(201);
        const expiredToken = (invRes.body as { invite_token: string }).invite_token;

        // Advance clock by +2 hours so invite expires; log in invitee at T+2h for a fresh JWT
        jest.setSystemTime(baseNow + 2 * 60 * 60 * 1_000);
        const freshLogin = await request(app)
          .post('/api/v1/auth/login')
          .send({ email: 'exp.invitee@example.com', password: STRONG_PASSWORD })
          .expect(200);
        const inviteeToken = (freshLogin.body as { access_token: string }).access_token;

        const acceptExpired = await request(app)
          .post('/api/v1/workspaces/invites/accept')
          .set('Authorization', `Bearer ${inviteeToken}`)
          .send({ token: expiredToken });
        expect(acceptExpired.status).toBe(410);
        expect((acceptExpired.body as { error: string }).error).toBe('INVITE_EXPIRED');
      } finally {
        jest.useRealTimers();
      }
    });

    it('enforces invite creation (10/1h) and invite accept (10/15m) rate limits with 429 and Retry-After (BR-502, BR-503)', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'rl.owner@example.com', 'RL Owner');
      const acceptor = await registerActor(app, 'rl.acceptor@example.com', 'RL Acceptor');

      const wsRes = await request(app)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ name: 'Rate Limit Family' })
        .expect(201);
      const wsId = (wsRes.body as { workspace: { id: string } }).workspace.id;

      // 10 invite creations succeed, 11th hits 429 RATE_LIMIT_EXCEEDED
      for (let i = 1; i <= 10; i += 1) {
        await request(app)
          .post(`/api/v1/workspaces/${wsId}/invites`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({ email: `member${i}@example.com`, role: 'VIEWER' })
          .expect(201);
      }
      const blockedInvite = await request(app)
        .post(`/api/v1/workspaces/${wsId}/invites`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ email: 'member11@example.com', role: 'VIEWER' });
      expect(blockedInvite.status).toBe(429);
      expect((blockedInvite.body as { error: string }).error).toBe('RATE_LIMIT_EXCEEDED');
      expect(blockedInvite.headers['retry-after']).toMatch(/^\d+$/);

      // 10 accept attempts return 404, 11th hits 429 RATE_LIMIT_EXCEEDED
      for (let i = 1; i <= 10; i += 1) {
        await request(app)
          .post('/api/v1/workspaces/invites/accept')
          .set('Authorization', `Bearer ${acceptor.token}`)
          .send({ token: `nonexistent-token-probe-${String(i).padStart(20, '0')}` })
          .expect(404);
      }
      const blockedAccept = await request(app)
        .post('/api/v1/workspaces/invites/accept')
        .set('Authorization', `Bearer ${acceptor.token}`)
        .send({ token: 'nonexistent-token-probe-00000000000000000011' });
      expect(blockedAccept.status).toBe(429);
      expect((blockedAccept.body as { error: string }).error).toBe('RATE_LIMIT_EXCEEDED');
      expect(blockedAccept.headers['retry-after']).toMatch(/^\d+$/);
    });
  });

  describe('CSV & OFX Statement Import — Preview, Commit, Dedup, Idempotency, 768kb Scope & RBAC (INV-504..INV-508)', () => {
    it('imports CSV and OFX statements cleanly, maintains trial balance === 0, deduplicates re-uploads, handles idempotency, rejects XXE, and scopes 768kb body limit strictly to /imports', async () => {
      const { repos, app } = buildApp();
      const owner = await registerActor(app, 'imp.owner@example.com', 'Import Owner');
      const partner = await registerActor(app, 'imp.partner@example.com', 'Import Partner');
      const viewer = await registerActor(app, 'imp.viewer@example.com', 'Import Viewer');

      const familyWs = repos.createWorkspace({
        name: 'Import Family HQ',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: partner.userId, role: 'PARTNER' });
      repos.setWorkspaceMember({ workspaceId: familyWs.id, userId: viewer.userId, role: 'VIEWER' });

      const checking = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Joint Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const incomeAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Joint Income',
        type: 'INCOME',
        subtype: 'SALARY',
        visibility: 'SHARED',
      });
      const expenseAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Joint Expenses',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        visibility: 'SHARED',
      });
      const partnerPrivateAcct = await createAccount(app, partner.token, {
        workspace_id: familyWs.id,
        name: 'Partner Secret Bank',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'PRIVATE',
      });

      // 1. Preview BRL semicolon CSV with two identical same-day purchases + formula injection
      const csvContent = [
        '\uFEFFData;Descricao;Valor',
        '15/03/2026;Cafe Expresso;-15,00',
        '15/03/2026;Cafe Expresso;-15,00',
        '16/03/2026;=CMD|\'calc\'!A0;-350,00',
        '17/03/2026;Salario Mensal;8.000,00',
      ].join('\n');

      const previewRes = await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          target_account_id: checking.id,
          format: 'CSV',
          content: csvContent,
        })
        .expect(200);

      const preview = previewRes.body as {
        total_rows: number;
        duplicate_rows: number;
        ready_rows: number;
        total_inflow_cents: number;
        total_outflow_cents: number;
        rows: Array<{
          external_fingerprint: string;
          effective_date: string;
          amount_cents: number;
          description: string;
          is_duplicate: boolean;
        }>;
      };
      expect(preview.total_rows).toBe(4);
      expect(preview.duplicate_rows).toBe(0);
      expect(preview.ready_rows).toBe(4);
      expect(preview.total_inflow_cents).toBe(800_000);
      expect(preview.total_outflow_cents).toBe(38_000);
      // Identical same-day purchases have distinct fingerprints (INV-506)
      expect(preview.rows[0]?.external_fingerprint).not.toBe(preview.rows[1]?.external_fingerprint);
      // Formula neutralized
      expect(preview.rows[2]?.description).toBe("CMD|'calc'!A0");

      // 2. Commit CSV batch atomically -> 201 Created, trial balance === 0 (INV-507)
      const commitPayload = {
        workspace_id: familyWs.id,
        target_account_id: checking.id,
        default_income_account_id: incomeAcct.id,
        default_expense_account_id: expenseAcct.id,
        visibility: 'SHARED',
        format: 'CSV',
        filename: 'extrato-marco-2026.csv',
        rows: preview.rows.map((r) => ({
          external_fingerprint: r.external_fingerprint,
          effective_date: r.effective_date,
          amount_cents: r.amount_cents,
          description: r.description,
        })),
      };

      const commitRes = await request(app)
        .post('/api/v1/imports/commit')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'import-csv-batch-001')
        .send(commitPayload)
        .expect(201);
      const batch = commitRes.body as {
        batch_id: string;
        imported_count: number;
        skipped_duplicates_count: number;
        total_inflow_cents: number;
        total_outflow_cents: number;
      };
      expect(batch.imported_count).toBe(4);
      expect(batch.skipped_duplicates_count).toBe(0);
      expect(batch.total_inflow_cents).toBe(800_000);
      expect(batch.total_outflow_cents).toBe(38_000);

      // Verify exact account balances & Trial Balance === 0
      const [balAsset, balInc, balExp] = await Promise.all([
        request(app)
          .get(`/api/v1/accounts/${checking.id}/balance`)
          .set('Authorization', `Bearer ${owner.token}`)
          .expect(200),
        request(app)
          .get(`/api/v1/accounts/${incomeAcct.id}/balance`)
          .set('Authorization', `Bearer ${owner.token}`)
          .expect(200),
        request(app)
          .get(`/api/v1/accounts/${expenseAcct.id}/balance`)
          .set('Authorization', `Bearer ${owner.token}`)
          .expect(200),
      ]);
      const signedAsset = (balAsset.body as { signed_balance_cents: number }).signed_balance_cents;
      const signedInc = (balInc.body as { signed_balance_cents: number }).signed_balance_cents;
      const signedExp = (balExp.body as { signed_balance_cents: number }).signed_balance_cents;
      expect(signedAsset).toBe(762_000);
      expect(signedInc).toBe(-800_000);
      expect(signedExp).toBe(38_000);
      expect(signedAsset + signedInc + signedExp).toBe(0);

      // 3. Re-previewing same CSV flags ALL 4 rows as is_duplicate: true (INV-506)
      const dupPreviewRes = await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          target_account_id: checking.id,
          format: 'CSV',
          content: csvContent,
        })
        .expect(200);
      expect(dupPreviewRes.body).toEqual(
        expect.objectContaining({
          total_rows: 4,
          duplicate_rows: 4,
          ready_rows: 0,
        }),
      );

      // 4. Re-committing same rows with a NEW Idempotency-Key skips all 4 duplicates cleanly
      const recommitRes = await request(app)
        .post('/api/v1/imports/commit')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'import-csv-batch-002')
        .send(commitPayload)
        .expect(201);
      expect(recommitRes.body).toEqual(
        expect.objectContaining({ imported_count: 0, skipped_duplicates_count: 4 }),
      );

      // 5. Exact Idempotency-Key replay returns 200 Idempotency-Replayed: true; mismatch returns 409 (INV-508)
      const replayRes = await request(app)
        .post('/api/v1/imports/commit')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'import-csv-batch-001')
        .send(commitPayload)
        .expect(200);
      expect(replayRes.headers['idempotency-replayed']).toBe('true');
      expect((replayRes.body as { batch_id: string }).batch_id).toBe(batch.batch_id);

      const conflictRes = await request(app)
        .post('/api/v1/imports/commit')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'import-csv-batch-001')
        .send({ ...commitPayload, filename: 'tampered.csv' });
      expect(conflictRes.status).toBe(409);
      expect((conflictRes.body as { error: string }).error).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // 6. OFX preview & XXE rejection (422 UNSAFE_IMPORT_PAYLOAD)
      const ofxContent =
        '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST><STMTTRN>' +
        '<DTPOSTED>20260320120000[-3:BRT]<TRNAMT>-42.50<FITID>OFX-1<MEMO>Bookstore' +
        '</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';
      const ofxPreview = await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          target_account_id: checking.id,
          format: 'OFX',
          content: ofxContent,
        })
        .expect(200);
      expect((ofxPreview.body as { ready_rows: number }).ready_rows).toBe(1);

      const xxeRes = await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          target_account_id: checking.id,
          format: 'OFX',
          content: "<!DOCTYPE foo [<!ENTITY xxe SYSTEM 'file:///etc/passwd'>]><OFX></OFX>",
        });
      expect(xxeRes.status).toBe(422);
      expect((xxeRes.body as { error: string }).error).toBe('UNSAFE_IMPORT_PAYLOAD');

      // 7. Scoped 768kb body limit: ~300kb CSV succeeds on /imports/preview while >100kb STILL fails 413 on /transactions
      const paddedRow = `2026-03-15,Purchase,${'X'.repeat(150)},-10.00,${'P'.repeat(580)}`;
      const csv300kb = `Date,Description,Extra,Amount,Padding\n${Array.from({ length: 400 }, () => paddedRow).join('\n')}`;
      expect(Buffer.byteLength(csv300kb, 'utf8')).toBeGreaterThan(250_000);
      expect(Buffer.byteLength(csv300kb, 'utf8')).toBeLessThan(524_288);

      await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          target_account_id: checking.id,
          format: 'CSV',
          content: csv300kb,
        })
        .expect(200);

      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ data: 'a'.repeat(120 * 1024) }))
        .expect(413);

      // 8. RBAC & Privacy isolation: VIEWER blocked (403), foreign PRIVATE account stealth 404
      await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          workspace_id: familyWs.id,
          target_account_id: checking.id,
          format: 'CSV',
          content: csvContent,
        })
        .expect(403);
      await request(app)
        .post('/api/v1/imports/commit')
        .set('Authorization', `Bearer ${viewer.token}`)
        .set('Idempotency-Key', 'viewer-blocked-commit')
        .send(commitPayload)
        .expect(403);

      // VIEWER CAN read SHARED batches
      const viewerBatches = await request(app)
        .get(`/api/v1/imports/batches?workspace_id=${familyWs.id}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);
      expect((viewerBatches.body as { count: number }).count).toBeGreaterThanOrEqual(1);

      // OWNER attempting to preview Partner's PRIVATE account -> stealth 404 ACCOUNT_NOT_FOUND
      await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          target_account_id: partnerPrivateAcct.id,
          format: 'CSV',
          content: csvContent,
        })
        .expect(404);
    });

    it('sanitizes dot-shielded filename & Unicode BOM description on commit (QG-SEC-033) and rejects unauthenticated 500KB /imports/preview with 401 before body parsing (QG-SEC-034)', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'sec.import@example.com', 'Sec Import Owner');
      const wsId = owner.personalWorkspaceId;

      const checking = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Sec Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const incomeAcct = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Sec Income',
        type: 'INCOME',
        subtype: 'SALARY',
      });
      const expenseAcct = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Sec Expense',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });

      // QG-SEC-034: Unauthenticated 500KB payload to /api/v1/imports/preview MUST return 401 UNAUTHORIZED
      // with Cache-Control: no-store BEFORE the 768KB JSON body parser runs (never 413/400)
      const largeUnauthPayload = JSON.stringify({
        workspace_id: wsId,
        target_account_id: checking.id,
        format: 'CSV',
        content: 'A'.repeat(500 * 1024),
      });
      expect(Buffer.byteLength(largeUnauthPayload, 'utf8')).toBeGreaterThan(500 * 1024);

      const unauthRes = await request(app)
        .post('/api/v1/imports/preview')
        .set('Content-Type', 'application/json')
        .send(largeUnauthPayload);
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers['cache-control']).toBe('no-store');
      expect(unauthRes.headers['pragma']).toBe('no-cache');
      expect(unauthRes.body).toEqual({
        error: 'UNAUTHORIZED',
        message: expect.any(String),
      });

      // Conclusively prove auth runs BEFORE express.json({ limit: '768kb' }):
      // A 500KB MALFORMED JSON body without auth MUST still return 401 UNAUTHORIZED (not 400 BAD_REQUEST!)
      const malformed500kb = `{"broken": "${'B'.repeat(500 * 1024)}`;
      expect(Buffer.byteLength(malformed500kb, 'utf8')).toBeGreaterThan(500 * 1024);

      const unauthMalformedPreviewRes = await request(app)
        .post('/api/v1/imports/preview')
        .set('Content-Type', 'application/json')
        .send(malformed500kb);
      expect(unauthMalformedPreviewRes.status).toBe(401);
      expect(unauthMalformedPreviewRes.headers['cache-control']).toBe('no-store');
      expect(unauthMalformedPreviewRes.body).toEqual({
        error: 'UNAUTHORIZED',
        message: expect.any(String),
      });

      const unauthMalformedCommitRes = await request(app)
        .post('/api/v1/imports/commit')
        .set('Content-Type', 'application/json')
        .send(malformed500kb);
      expect(unauthMalformedCommitRes.status).toBe(401);
      expect(unauthMalformedCommitRes.headers['cache-control']).toBe('no-store');
      expect(unauthMalformedCommitRes.body).toEqual({
        error: 'UNAUTHORIZED',
        message: expect.any(String),
      });

      // Authenticated malformed JSON reaches the post-auth 768KB body parser and returns 400 BAD_REQUEST
      const authMalformedRes = await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Content-Type', 'application/json')
        .send('{"broken":');
      expect(authMalformedRes.status).toBe(400);
      expect((authMalformedRes.body as { error: string }).error).toBe('BAD_REQUEST');

      // QG-SEC-033: Preview neutralizes Unicode BOM / ideographic-space / zero-width formula payloads
      const unicodePreviewRes = await request(app)
        .post('/api/v1/imports/preview')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: wsId,
          target_account_id: checking.id,
          format: 'CSV',
          content: [
            'Data;Descricao;Valor',
            '20/03/2026;=\uFEFF=CMD|calc;-25,00',
            '21/03/2026;+\u3000=SUM(1,2);-10,00',
            '22/03/2026;\u200B=HYPERLINK(evil);-5,00',
          ].join('\n'),
        })
        .expect(200);
      const previewDescriptions = (
        unicodePreviewRes.body as { rows: Array<{ description: string }> }
      ).rows.map((r) => r.description);
      expect(previewDescriptions).toEqual(['CMD|calc', 'SUM(1,2)', 'HYPERLINK(evil)']);

      // QG-SEC-033: Dot-shielded filename ('..=CMD|calc.csv') and Unicode-obfuscated descriptions
      // MUST be sanitized before persistence in statement_import_batches and ledger_transactions
      const commitRes = await request(app)
        .post('/api/v1/imports/commit')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'qg-sec-033-commit-001')
        .send({
          workspace_id: wsId,
          target_account_id: checking.id,
          default_income_account_id: incomeAcct.id,
          default_expense_account_id: expenseAcct.id,
          visibility: 'PRIVATE',
          format: 'CSV',
          filename: '..=CMD|calc.csv',
          rows: [
            {
              external_fingerprint: 'c'.repeat(64),
              effective_date: '2026-03-20',
              amount_cents: -2_500,
              description: '=\uFEFF=CMD|calc',
            },
            {
              external_fingerprint: 'd'.repeat(64),
              effective_date: '2026-03-21',
              amount_cents: -1_000,
              description: '+\u3000=SUM(1,2)',
            },
            {
              external_fingerprint: 'e'.repeat(64),
              effective_date: '2026-03-22',
              amount_cents: -500,
              description: '\u200B=HYPERLINK(evil)',
            },
          ],
        })
        .expect(201);

      const batchId = (commitRes.body as { batch_id: string }).batch_id;
      expect((commitRes.body as { filename: string }).filename).toBe('CMD|calc.csv');

      const batchesRes = await request(app)
        .get(`/api/v1/imports/batches?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const persistedBatch = (
        batchesRes.body as { batches: Array<{ batch_id: string; filename: string }> }
      ).batches.find((b) => b.batch_id === batchId);
      expect(persistedBatch?.filename).toBe('CMD|calc.csv');
      expect(/^[=+\-@.]/.test(persistedBatch?.filename ?? '')).toBe(false);

      const txRes = await request(app)
        .get(`/api/v1/transactions?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const descriptions = (
        txRes.body as { transactions: Array<{ description: string }> }
      ).transactions.map((t) => t.description);
      expect(descriptions).toEqual(
        expect.arrayContaining(['CMD|calc', 'SUM(1,2)', 'HYPERLINK(evil)']),
      );
      for (const desc of descriptions) {
        expect(/^[=+\-@\t\r\s\p{Z}]/u.test(desc)).toBe(false);
        expect(/[\p{Cf}\p{Cc}]/u.test(desc)).toBe(false);
      }
    });
  });
});
