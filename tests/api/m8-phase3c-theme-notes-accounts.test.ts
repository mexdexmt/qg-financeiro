import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import {
  CARD_DECK_LOCK_DURATION_MS,
  MAX_ACCOUNT_POCKETS,
  MAX_NOTE_CONTENT_LENGTH,
  MAX_POCKET_CENTS,
  MAX_POCKET_NAME_LENGTH,
  MAX_POCKET_NOTE_LENGTH,
  MAX_POCKET_SORT_ORDER,
  NOTE_FORMATS,
  NOTE_PREVIEW_DELAY_MS,
  NOTE_PREVIEW_INDICATOR_DELAY_MS,
  USER_THEMES,
  WHEEL_DELTA_THRESHOLD,
} from '../../src/domain/account-pockets';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';
import {
  resolveDefaultNoteFormat,
  sanitizeMetadataString,
  sanitizeNoteContent,
} from '../../src/repositories/m6-types';

const STRONG_PASSWORD = 'StrongPhase3CPassword#2026';

interface RegisteredActor {
  readonly userId: string;
  readonly token: string;
  readonly personalWorkspaceId: string;
}

interface AccountPocketDto {
  readonly id: string;
  readonly account_id: string;
  readonly name: string;
  readonly allocated_cents: number;
  readonly target_cents: number | null;
  readonly note: string | null;
  readonly sort_order: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface AccountDto {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly name: string;
  readonly type: string;
  readonly subtype: string;
  readonly currency: string;
  readonly visibility: 'PRIVATE' | 'SHARED';
  readonly is_archived: boolean;
  readonly created_at: string;
  readonly pockets: AccountPocketDto[];
}

interface NoteDto {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope: string;
  readonly source_type: string;
  readonly format: 'sticky' | 'document';
  readonly horizon: string | null;
  readonly title: string;
  readonly content: string;
}

function buildApp(): {
  readonly repos: InMemoryM1Repositories;
  readonly app: ReturnType<typeof createApp>;
} {
  const env = loadEnv({
    NODE_ENV: 'test',
    ALLOW_PUBLIC_REGISTRATION: 'true',
    JWT_SECRET: 'Phase3CThemeNotesAccountsTestSecretKey!012345',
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
): Promise<AccountDto> {
  const res = await request(app)
    .post('/api/v1/accounts')
    .set('Authorization', `Bearer ${token}`)
    .send(payload)
    .expect(201);
  return res.body as AccountDto;
}

describe('Phase 3C API & Financial Invariants — Theme, Extended Notes (20k) & Account Pockets (Spec 08)', () => {
  describe('Shared Phase 3C Domain Constants & Sanitization Contracts (BR-803..BR-805, QG-SEC-037)', () => {
    it('exports canonical Spec 08 §1.4 constants and deterministic note format resolution', () => {
      expect(USER_THEMES).toEqual(['light', 'dark']);
      expect(NOTE_FORMATS).toEqual(['sticky', 'document']);
      expect(MAX_NOTE_CONTENT_LENGTH).toBe(20_000);
      expect(MAX_ACCOUNT_POCKETS).toBe(20);
      expect(MAX_POCKET_NAME_LENGTH).toBe(80);
      expect(MAX_POCKET_NOTE_LENGTH).toBe(280);
      expect(MAX_POCKET_SORT_ORDER).toBe(100);
      expect(MAX_POCKET_CENTS).toBe(10_000_000_000_000);
      expect(NOTE_PREVIEW_DELAY_MS).toBe(5_000);
      expect(NOTE_PREVIEW_INDICATOR_DELAY_MS).toBe(1_000);
      expect(WHEEL_DELTA_THRESHOLD).toBe(30);
      expect(CARD_DECK_LOCK_DURATION_MS).toBe(550);

      expect(resolveDefaultNoteFormat('plan')).toBe('document');
      expect(resolveDefaultNoteFormat('free')).toBe('sticky');
      expect(resolveDefaultNoteFormat('transaction')).toBe('sticky');
      expect(resolveDefaultNoteFormat('card')).toBe('sticky');
      expect(resolveDefaultNoteFormat('plan', 'sticky')).toBe('sticky');
      expect(resolveDefaultNoteFormat('free', 'document')).toBe('document');
    });

    it('preserves multi-line Markdown while stripping C0/C1/DEL/Cf chars in sanitizeNoteContent and enforces 280-char CWE-1236 sanitization in sanitizeMetadataString', () => {
      const dirtyMarkdown =
        '## Plano 10 Anos\r\n\t- [ ] Quitar imóvel\u202E\x00\x07\u0085\u009F\r\n- [x] Reserva 12m\x7F\u200B\uFEFF\u2066\n- Aporte mensal';
      const cleanedMarkdown = sanitizeNoteContent(dirtyMarkdown, MAX_NOTE_CONTENT_LENGTH);
      expect(cleanedMarkdown).toBe(
        '## Plano 10 Anos\n\t- [ ] Quitar imóvel\n- [x] Reserva 12m\n- Aporte mensal',
      );

      // Exact 280-char metadata string MUST NOT be silently truncated to 200 chars
      const exact280 = 'A'.repeat(MAX_POCKET_NOTE_LENGTH);
      expect(sanitizeMetadataString(exact280, MAX_POCKET_NOTE_LENGTH)).toHaveLength(280);

      // Fixed-point CWE-1236 neutralization with BOM and ideographic space obfuscators
      expect(sanitizeMetadataString('=\uFEFF=CMD|calc', 80)).toBe('CMD|calc');
      expect(sanitizeMetadataString('+\u3000=SUM(1,2)', 80)).toBe('SUM(1,2)');
      expect(sanitizeMetadataString('-@=1+1', 80)).toBe('1+1');
    });
  });

  describe('Theme Preference — GET /api/v1/me & GET/PATCH /api/v1/me/preferences (INV-801, BR-801)', () => {
    it('defaults to light on new users, persists standalone and combined theme updates, isolates users, logs audit, and rejects invalid/strict payloads', async () => {
      const { app, repos } = buildApp();
      const userA = await registerActor(app, 'theme.a@example.com', 'Theme User A');
      const userB = await registerActor(app, 'theme.b@example.com', 'Theme User B');

      // Fresh user receives default theme: 'light' from GET /api/v1/me and GET /api/v1/me/preferences
      const meDefault = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      expect((meDefault.body as { preferences: { theme: string } }).preferences.theme).toBe('light');

      const prefsDefault = await request(app)
        .get('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      expect(prefsDefault.body).toEqual(
        expect.objectContaining({
          locale: 'pt-BR',
          hide_values: false,
          theme: 'light',
          updated_at: null,
        }),
      );

      // Standalone PATCH { theme: 'dark' } persists and preserves locale/hide_values/home_modules
      const toDark = await request(app)
        .patch('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ theme: 'dark' })
        .expect(200);
      expect(toDark.body).toEqual(
        expect.objectContaining({
          locale: 'pt-BR',
          hide_values: false,
          theme: 'dark',
          updated_at: expect.any(String),
        }),
      );

      // Reload via GET /api/v1/me confirms persistence
      const meAfterDark = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      expect((meAfterDark.body as { preferences: { theme: string } }).preferences.theme).toBe(
        'dark',
      );

      // Toggle back to 'light'
      const toLight = await request(app)
        .patch('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ theme: 'light' })
        .expect(200);
      expect((toLight.body as { theme: string }).theme).toBe('light');

      // Combined payload: theme + locale + hide_values
      const combined = await request(app)
        .patch('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ theme: 'dark', locale: 'en-US', hide_values: true })
        .expect(200);
      expect(combined.body).toEqual(
        expect.objectContaining({
          locale: 'en-US',
          hide_values: true,
          theme: 'dark',
        }),
      );

      // User isolation: User B remains default 'light'
      const userBPrefs = await request(app)
        .get('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(200);
      expect((userBPrefs.body as { theme: string }).theme).toBe('light');

      // Audit trail recorded PREFERENCES_UPDATED with 64-hex ip_hash
      const prefAudits = repos
        .getSecurityAuditLogs(userA.userId)
        .filter((entry) => entry.action === 'PREFERENCES_UPDATED');
      expect(prefAudits.length).toBeGreaterThanOrEqual(3);
      for (const audit of prefAudits) {
        if (audit.ipHash !== null) {
          expect(audit.ipHash).toMatch(/^[0-9a-f]{64}$/);
        }
      }

      // Invalid theme values & extra keys (.strict()) -> 400 VALIDATION_ERROR
      const invalidThemePayloads: Array<Record<string, unknown>> = [
        {},
        { theme: 'neon' },
        { theme: '' },
        { theme: 'DARK' },
        { theme: null },
        { theme: 123 },
        { theme: 'dark', custom_palette: 'solarized' },
      ];
      for (const bad of invalidThemePayloads) {
        const res = await request(app)
          .patch('/api/v1/me/preferences')
          .set('Authorization', `Bearer ${userA.token}`)
          .send(bad);
        expect(res.status).toBe(400);
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('Notes Format & 20,000-Char Strategic Documents — POST/PATCH/GET /api/v1/notes (INV-802, BR-803, BR-804, QG-SEC-037)', () => {
    it('resolves format defaults by source_type, allows explicit POST/PATCH overrides, preserves 20,000-char Markdown, strips C0/C1/DEL/Cf chars, and rejects >20,000 chars or invalid format', async () => {
      const { app } = buildApp();
      const user = await registerActor(app, 'notes.doc@example.com', 'Strategic Planner');
      const wsId = user.personalWorkspaceId;

      const checking = await createAccount(app, user.token, {
        workspace_id: wsId,
        name: 'Planner Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const expense = await createAccount(app, user.token, {
        workspace_id: wsId,
        name: 'Planner Expense',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });

      const txRes = await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Idempotency-Key', 'phase3c-note-tx-1')
        .send({
          workspace_id: wsId,
          effective_date: '2026-04-01',
          description: 'Note reference purchase',
          visibility: 'PRIVATE',
          entries: [
            { account_id: expense.id, amount_cents: 10_000 },
            { account_id: checking.id, amount_cents: -10_000 },
          ],
        })
        .expect(201);
      const txId = (txRes.body as { id: string }).id;

      const cardRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          workspace_id: wsId,
          name: 'Planner Card',
          credit_limit_cents: 500_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'PRIVATE',
          auto_create_account: true,
        })
        .expect(201);
      const cardId = (cardRes.body as { id: string }).id;

      // 1. Default format resolution: plan -> 'document'; free/transaction/card -> 'sticky'
      const planDefault = (
        await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'plan',
            horizon: '5y',
            title: 'Plano 5 Anos Padrão',
            content: '## Metas\n- [ ] Reserva de emergência\n- [x] Quitar cartões',
          })
          .expect(201)
      ).body as NoteDto;
      expect(planDefault.format).toBe('document');

      const freeDefault = (
        await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'free',
            title: 'Lembrete Rápido',
            content: 'Pagar IPTU semana que vem.',
          })
          .expect(201)
      ).body as NoteDto;
      expect(freeDefault.format).toBe('sticky');

      const txDefault = (
        await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'transaction',
            source_id: txId,
            title: 'Nota de Lançamento',
            content: 'Recibo arquivado.',
          })
          .expect(201)
      ).body as NoteDto;
      expect(txDefault.format).toBe('sticky');

      const cardDefault = (
        await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'card',
            source_id: cardId,
            title: 'Nota do Cartão',
            content: 'Revisar anuidade.',
          })
          .expect(201)
      ).body as NoteDto;
      expect(cardDefault.format).toBe('sticky');

      // 2. Explicit overrides on POST & format toggling via PATCH
      const planStickyOverride = (
        await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'plan',
            horizon: '1y',
            format: 'sticky',
            title: 'Plano 1 Ano Compacto',
            content: 'Post-it curto para o ano.',
          })
          .expect(201)
      ).body as NoteDto;
      expect(planStickyOverride.format).toBe('sticky');

      const freeDocOverride = (
        await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'free',
            format: 'document',
            title: 'Manual de Investimentos',
            content: '## Alocação\n- Renda Fixa 60%\n- Ações 40%',
          })
          .expect(201)
      ).body as NoteDto;
      expect(freeDocOverride.format).toBe('document');

      const patchedToDoc = (
        await request(app)
          .patch(`/api/v1/notes/${freeDefault.id}`)
          .set('Authorization', `Bearer ${user.token}`)
          .send({ format: 'document' })
          .expect(200)
      ).body as NoteDto;
      expect(patchedToDoc.format).toBe('document');

      const patchedBackToSticky = (
        await request(app)
          .patch(`/api/v1/notes/${planStickyOverride.id}`)
          .set('Authorization', `Bearer ${user.token}`)
          .send({ format: 'document' })
          .expect(200)
      ).body as NoteDto;
      expect(patchedBackToSticky.format).toBe('document');

      // 3. Exact 20,000-char structured Markdown document persists intact; 20,001 chars -> 400 VALIDATION_ERROR
      const mdHeader =
        '## Estratégia 10 Anos\n\t- [ ] Construir carteira de dividendos\n- [x] Eliminar dívidas rotativas\n- Aporte disciplinado\n';
      const exact20k = mdHeader + 'X'.repeat(MAX_NOTE_CONTENT_LENGTH - mdHeader.length);
      expect(exact20k).toHaveLength(20_000);

      const longDoc = (
        await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'plan',
            horizon: '10y',
            title: 'Documento 20k',
            content: exact20k,
          })
          .expect(201)
      ).body as NoteDto;
      expect(longDoc.format).toBe('document');
      expect(longDoc.content).toHaveLength(20_000);
      expect(longDoc.content.startsWith(mdHeader)).toBe(true);

      // Verify GET /api/v1/notes returns full 20,000-char content and format intact
      const listedRes = await request(app)
        .get('/api/v1/notes?horizon=10y')
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      const listedItems = (listedRes.body as { items: NoteDto[] }).items;
      const fetchedLongDoc = listedItems.find((item) => item.id === longDoc.id);
      expect(fetchedLongDoc).toBeDefined();
      expect(fetchedLongDoc?.format).toBe('document');
      expect(fetchedLongDoc?.content).toBe(exact20k);

      // 20,001 chars rejected on POST & PATCH -> 400 VALIDATION_ERROR
      const tooLong = 'Y'.repeat(MAX_NOTE_CONTENT_LENGTH + 1);
      const postTooLong = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          workspace_id: wsId,
          scope: 'personal',
          source_type: 'plan',
          horizon: '10y',
          title: 'Too Long',
          content: tooLong,
        });
      expect(postTooLong.status).toBe(400);
      expect((postTooLong.body as { error: string }).error).toBe('VALIDATION_ERROR');

      const patchTooLong = await request(app)
        .patch(`/api/v1/notes/${longDoc.id}`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ content: tooLong });
      expect(patchTooLong.status).toBe(400);
      expect((patchTooLong.body as { error: string }).error).toBe('VALIDATION_ERROR');

      // 4. QG-SEC-037 regression: strip C0, C1 (\u0080-\u009F), DEL (0x7F), and \p{Cf} bidi/format chars
      const secNote = (
        await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'plan',
            horizon: '5y',
            title: 'Plano\u202E\u0085\x7F\uFEFF Seguro',
            content:
              '## Revisão\r\n\t- [ ] Item\x00\x08\x0B\x1F\u0080\u009B\u009F Limpo\n- [x] OK\u200B\u200E\u202E\u2066',
          })
          .expect(201)
      ).body as NoteDto;
      expect(secNote.title).toBe('Plano Seguro');
      expect(secNote.content).toBe('## Revisão\n\t- [ ] Item Limpo\n- [x] OK');
      expect(secNote.content).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F\p{Cf}]/u);

      // Control/bidi-only content -> 400 VALIDATION_ERROR
      const invisibleOnly = await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          workspace_id: wsId,
          scope: 'personal',
          source_type: 'free',
          title: 'Invisible Body',
          content: '\u200B\u202E\u0085\x7F',
        });
      expect(invisibleOnly.status).toBe(400);
      expect((invisibleOnly.body as { error: string }).error).toBe('VALIDATION_ERROR');

      // 5. Invalid format values rejected on POST & PATCH -> 400 VALIDATION_ERROR
      for (const badFormat of ['markdown', 'html', '', 123, null]) {
        const postBad = await request(app)
          .post('/api/v1/notes')
          .set('Authorization', `Bearer ${user.token}`)
          .send({
            workspace_id: wsId,
            scope: 'personal',
            source_type: 'free',
            format: badFormat,
            title: 'Invalid Format',
            content: 'Body text',
          });
        expect(postBad.status).toBe(400);
        expect((postBad.body as { error: string }).error).toBe('VALIDATION_ERROR');

        const patchBad = await request(app)
          .patch(`/api/v1/notes/${freeDefault.id}`)
          .set('Authorization', `Bearer ${user.token}`)
          .send({ format: badFormat });
        expect(patchBad.status).toBe(400);
        expect((patchBad.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('Account Pockets & Atomic PATCH /api/v1/accounts/:accountId (INV-803..INV-806, BR-805..BR-807)', () => {
    it('enriches GET/POST /api/v1/accounts with pockets[], atomically updates account + pockets (create, update, soft-delete, A<->B swap, sort_order ASC), never mutates ledger balance, and logs ACCOUNT_UPDATED', async () => {
      const { app, repos } = buildApp();
      const owner = await registerActor(app, 'acct.pockets@example.com', 'Account Owner');
      const wsId = owner.personalWorkspaceId;

      // 1. POST /api/v1/accounts returns pockets: [] cleanly
      const acct = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Conta Principal',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'PRIVATE',
      });
      expect(acct.pockets).toEqual([]);

      // GET /api/v1/accounts also returns pockets: []
      const listBefore = await request(app)
        .get(`/api/v1/accounts?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const listedBefore = (listBefore.body as { accounts: AccountDto[] }).accounts;
      expect(listedBefore).toHaveLength(1);
      expect(listedBefore[0]?.pockets).toEqual([]);

      // 2. Atomic PATCH: update name, subtype, visibility (no ledger entries yet) + create 3 pockets out of sort_order
      const exact280Note = 'R'.repeat(280);
      const createdPatchRes = await request(app)
        .patch(`/api/v1/accounts/${acct.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          name: 'Conta Corrente Principal',
          subtype: 'SAVINGS',
          visibility: 'SHARED',
          pockets: [
            {
              name: 'Viagem Férias',
              allocated_cents: 80_000,
              target_cents: 500_000,
              note: null,
              sort_order: 20,
            },
            {
              name: 'Impostos & IPVA',
              allocated_cents: 150_000,
              target_cents: 300_000,
              note: exact280Note,
              sort_order: 5,
            },
            {
              name: 'Reserva Saúde',
              allocated_cents: 0,
              target_cents: null,
              note: 'Fundo dedicado para consultas',
              sort_order: 10,
            },
          ],
        })
        .expect(200);

      const updated1 = createdPatchRes.body as AccountDto;
      expect(updated1.name).toBe('Conta Corrente Principal');
      expect(updated1.subtype).toBe('SAVINGS');
      expect(updated1.visibility).toBe('SHARED');
      expect(updated1.pockets).toHaveLength(3);

      // Exact sort_order ASC sorting (5, 10, 20)
      expect(updated1.pockets.map((p) => [p.name, p.sort_order])).toEqual([
        ['Impostos & IPVA', 5],
        ['Reserva Saúde', 10],
        ['Viagem Férias', 20],
      ]);

      // Exact 280-char pocket note preserved without silent 200-char truncation!
      const pocketImpostos = updated1.pockets[0]!;
      const pocketSaude = updated1.pockets[1]!;
      const pocketViagem = updated1.pockets[2]!;
      expect(pocketImpostos.note).toBe(exact280Note);
      expect(pocketImpostos.note).toHaveLength(280);
      expect(pocketImpostos.allocated_cents).toBe(150_000);
      expect(pocketImpostos.target_cents).toBe(300_000);
      expect(pocketSaude.target_cents).toBeNull();

      // 3. Collision-free A <-> B pocket name swap + soft-delete omitted pocket in ONE atomic PATCH
      //    Swap pocketImpostos <-> pocketViagem names while preserving their UUIDs, omit pocketSaude (soft-delete),
      //    and re-create a brand-new pocket reusing the omitted name 'Reserva Saúde' without 23505/422 collision!
      const swapPatchRes = await request(app)
        .patch(`/api/v1/accounts/${acct.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          pockets: [
            {
              id: pocketImpostos.id,
              name: 'Viagem Férias',
              allocated_cents: 200_000,
              target_cents: 500_000,
              note: 'Nome trocado A->B',
              sort_order: 1,
            },
            {
              id: pocketViagem.id,
              name: 'Impostos & IPVA',
              allocated_cents: 120_000,
              target_cents: 300_000,
              note: 'Nome trocado B->A',
              sort_order: 0,
            },
            {
              name: 'Reserva Saúde',
              allocated_cents: 45_000,
              target_cents: 100_000,
              note: 'Novo sub-balão recriado após soft-delete',
              sort_order: 2,
            },
          ],
        })
        .expect(200);

      const updated2 = swapPatchRes.body as AccountDto;
      expect(updated2.pockets).toHaveLength(3);
      expect(updated2.pockets[0]?.id).toBe(pocketViagem.id);
      expect(updated2.pockets[0]?.name).toBe('Impostos & IPVA');
      expect(updated2.pockets[0]?.sort_order).toBe(0);
      expect(updated2.pockets[1]?.id).toBe(pocketImpostos.id);
      expect(updated2.pockets[1]?.name).toBe('Viagem Férias');
      expect(updated2.pockets[1]?.sort_order).toBe(1);
      // Newly created pocket has a fresh UUID distinct from soft-deleted pocketSaude.id
      expect(updated2.pockets[2]?.id).not.toBe(pocketSaude.id);
      expect(updated2.pockets[2]?.name).toBe('Reserva Saúde');

      // 4. GET /api/v1/accounts reflects sorted active pockets accurately
      const listAfter = await request(app)
        .get(`/api/v1/accounts?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const acctAfter = (listAfter.body as { accounts: AccountDto[] }).accounts[0]!;
      expect(acctAfter.pockets.map((p) => p.name)).toEqual([
        'Impostos & IPVA',
        'Viagem Férias',
        'Reserva Saúde',
      ]);

      // 5. Clearing all pockets (`pockets: []`) soft-deletes all active pockets cleanly
      const cleared = (
        await request(app)
          .patch(`/api/v1/accounts/${acct.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({ pockets: [] })
          .expect(200)
      ).body as AccountDto;
      expect(cleared.pockets).toEqual([]);

      // 6. Ledger balance remains 100% untouched by pocket operations (INV-803)
      const balRes = await request(app)
        .get(`/api/v1/accounts/${acct.id}/balance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect(balRes.body).toEqual(
        expect.objectContaining({
          account_id: acct.id,
          balance_cents: 0,
          entry_count: 0,
        }),
      );

      // 7. Logs 'ACCOUNT_UPDATED' audit event with 64-hex ip_hash (INV-806)
      const acctAudits = repos
        .getSecurityAuditLogs(owner.userId)
        .filter((entry) => entry.action === 'ACCOUNT_UPDATED');
      expect(acctAudits).toHaveLength(3);
      for (const audit of acctAudits) {
        if (audit.ipHash !== null) {
          expect(audit.ipHash).toMatch(/^[0-9a-f]{64}$/);
        }
      }
    });

    it('enforces MAX_ACCOUNT_POCKETS=20, integer/non-negative bounds, case-insensitive duplicate pocket names, foreign pocket 404, 281-char note rejection, 409 account name conflict, and CWE-1236 sanitization', async () => {
      const { app } = buildApp();
      const owner = await registerActor(app, 'acct.bounds@example.com', 'Bounds Owner');
      const wsId = owner.personalWorkspaceId;

      const acctA = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Account Alpha',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const acctB = await createAccount(app, owner.token, {
        workspace_id: wsId,
        name: 'Account Beta',
        type: 'ASSET',
        subtype: 'SAVINGS',
      });

      // Seed a pocket on Account B to test cross-account pocket ID BOLA
      const betaPatched = (
        await request(app)
          .patch(`/api/v1/accounts/${acctB.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({ pockets: [{ name: 'Beta Pocket', allocated_cents: 1_000 }] })
          .expect(200)
      ).body as AccountDto;
      const betaPocketId = betaPatched.pockets[0]!.id;

      // Exact MAX_ACCOUNT_POCKETS = 20 succeeds with default 0-based sort_order
      const twentyPockets = Array.from({ length: MAX_ACCOUNT_POCKETS }, (_, i) => ({
        name: `Pocket ${String(i + 1).padStart(2, '0')}`,
        allocated_cents: i * 1_000,
      }));
      const maxRes = (
        await request(app)
          .patch(`/api/v1/accounts/${acctA.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({ pockets: twentyPockets })
          .expect(200)
      ).body as AccountDto;
      expect(maxRes.pockets).toHaveLength(20);
      expect(maxRes.pockets[0]?.sort_order).toBe(0);
      expect(maxRes.pockets[19]?.sort_order).toBe(19);
      const firstAlphaPocketId = maxRes.pockets[0]!.id;

      // 21 pockets -> 400 VALIDATION_ERROR
      const twentyOnePockets = [
        ...twentyPockets,
        { name: 'Pocket 21', allocated_cents: 500 },
      ];
      const tooManyRes = await request(app)
        .patch(`/api/v1/accounts/${acctA.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ pockets: twentyOnePockets });
      expect(tooManyRes.status).toBe(400);
      expect((tooManyRes.body as { error: string }).error).toBe('VALIDATION_ERROR');

      // Invalid bounds, mass-assignment (.strict()), duplicate pocket id, 281-char note -> 400 VALIDATION_ERROR
      const invalidPayloads: Array<Record<string, unknown>> = [
        {}, // empty body
        { pockets: [{ name: 'Neg Alloc', allocated_cents: -1 }] },
        { pockets: [{ name: 'Float Alloc', allocated_cents: 10.5 }] },
        { pockets: [{ name: 'Huge Alloc', allocated_cents: MAX_POCKET_CENTS + 1 }] },
        { pockets: [{ name: 'Neg Target', allocated_cents: 0, target_cents: -100 }] },
        { pockets: [{ name: 'Float Target', allocated_cents: 0, target_cents: 99.9 }] },
        { pockets: [{ name: 'Bad Order Low', allocated_cents: 0, sort_order: -1 }] },
        { pockets: [{ name: 'Bad Order High', allocated_cents: 0, sort_order: 101 }] },
        { pockets: [{ name: 'N'.repeat(81), allocated_cents: 0 }] },
        { pockets: [{ name: 'Note 281', allocated_cents: 0, note: 'Z'.repeat(281) }] },
        {
          // duplicate pocket id in same PATCH
          pockets: [
            { id: firstAlphaPocketId, name: 'Dup Id 1', allocated_cents: 100 },
            { id: firstAlphaPocketId, name: 'Dup Id 2', allocated_cents: 200 },
          ],
        },
        // Mass-assignment attempts rejected by .strict()
        { name: 'Alpha', type: 'INCOME' },
        { name: 'Alpha', currency: 'USD' },
        { name: 'Alpha', balance_cents: 9_999_999 },
        { name: 'Alpha', owner_user_id: owner.userId },
        { name: 'Alpha', is_archived: true },
        // Formula-only strings collapse to empty -> 400 VALIDATION_ERROR
        { name: '=+-@' },
        { pockets: [{ name: '=+-@', allocated_cents: 0 }] },
        { pockets: [{ name: 'Clean Name', allocated_cents: 0, note: '==+@-' }] },
      ];
      for (const bad of invalidPayloads) {
        const res = await request(app)
          .patch(`/api/v1/accounts/${acctA.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send(bad);
        expect(res.status).toBe(400);
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }

      // Case-insensitive duplicate pocket names -> 422 DUPLICATE_POCKET_NAME (atomic rollback)
      const dupNameRes = await request(app)
        .patch(`/api/v1/accounts/${acctA.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          name: 'Should Not Persist On Dup Pocket',
          pockets: [
            { name: 'Reserva Emergência', allocated_cents: 10_000 },
            { name: '  reserva emergência ', allocated_cents: 20_000 },
          ],
        });
      expect(dupNameRes.status).toBe(422);
      expect((dupNameRes.body as { error: string }).error).toBe('DUPLICATE_POCKET_NAME');

      // Foreign pocket ID (from Account B) & unknown UUID pocket ID -> 404 POCKET_NOT_FOUND (atomic rollback)
      for (const badPocketId of [betaPocketId, crypto.randomUUID()]) {
        const foreignPocketRes = await request(app)
          .patch(`/api/v1/accounts/${acctA.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({
            name: 'Should Not Persist On Bad Pocket',
            pockets: [{ id: badPocketId, name: 'Hijacked Pocket', allocated_cents: 500 }],
          });
        expect(foreignPocketRes.status).toBe(404);
        expect((foreignPocketRes.body as { error: string }).error).toBe('POCKET_NOT_FOUND');
      }

      // Duplicate active account name in same visibility scope -> 409 ACCOUNT_NAME_CONFLICT
      const nameConflictRes = await request(app)
        .patch(`/api/v1/accounts/${acctA.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ name: '  account beta  ' });
      expect(nameConflictRes.status).toBe(409);
      expect((nameConflictRes.body as { error: string }).error).toBe('ACCOUNT_NAME_CONFLICT');

      // Verify Account Alpha remained untouched after all rejected PATCHes
      const checkAlpha = await request(app)
        .get(`/api/v1/accounts?workspace_id=${wsId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const alphaRow = (checkAlpha.body as { accounts: AccountDto[] }).accounts.find(
        (a) => a.id === acctA.id,
      );
      expect(alphaRow?.name).toBe('Account Alpha');
      expect(alphaRow?.pockets).toHaveLength(20);

      // CWE-1236 formula-injection sanitization regression on account name, pocket name, and pocket note
      const sanitizedRes = (
        await request(app)
          .patch(`/api/v1/accounts/${acctA.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({
            name: '=\uFEFF=CMD|calc',
            pockets: [
              {
                name: '+\u3000=SUM(1,2)',
                allocated_cents: 5_000,
                note: '-@=HYPERLINK("http://evil.example")',
              },
            ],
          })
          .expect(200)
      ).body as AccountDto;
      expect(sanitizedRes.name).toBe('CMD|calc');
      expect(sanitizedRes.pockets[0]?.name).toBe('SUM(1,2)');
      expect(sanitizedRes.pockets[0]?.note).toBe('HYPERLINK("http://evil.example")');
    });

    it('enforces RBAC (VIEWER 403, PARTNER 200 on SHARED), stealth 404 for foreign PRIVATE & cross-workspace accounts, and 422 ARCHIVED_ACCOUNT (INV-805)', async () => {
      const { app, repos } = buildApp();
      const owner = await registerActor(app, 'rbac.owner@example.com', 'Family Owner');
      const partner = await registerActor(app, 'rbac.partner@example.com', 'Family Partner');
      const viewer = await registerActor(app, 'rbac.viewer@example.com', 'Family Viewer');
      const outsider = await registerActor(app, 'rbac.outsider@example.com', 'Workspace Outsider');

      const familyWs = repos.createWorkspace({
        name: 'Family HQ',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });
      repos.setWorkspaceMember({
        workspaceId: familyWs.id,
        userId: partner.userId,
        role: 'PARTNER',
      });
      repos.setWorkspaceMember({
        workspaceId: familyWs.id,
        userId: viewer.userId,
        role: 'VIEWER',
      });

      const sharedAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Family Checking',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      const ownerPrivateAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Owner Private Vault',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'PRIVATE',
      });
      const archivedAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Old Closed Account',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      repos.setAccountArchived(archivedAcct.id, true);

      // Unauthenticated -> 401
      await request(app)
        .patch(`/api/v1/accounts/${sharedAcct.id}`)
        .send({ name: 'Anon Edit' })
        .expect(401);

      // VIEWER -> 403 INSUFFICIENT_ROLE
      const viewerRes = await request(app)
        .patch(`/api/v1/accounts/${sharedAcct.id}`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ name: 'Viewer Attempt' });
      expect(viewerRes.status).toBe(403);
      expect((viewerRes.body as { error: string }).error).toBe('INSUFFICIENT_ROLE');

      // PARTNER CAN update SHARED account -> 200 OK
      const partnerRes = await request(app)
        .patch(`/api/v1/accounts/${sharedAcct.id}`)
        .set('Authorization', `Bearer ${partner.token}`)
        .send({
          name: 'Shared Family Checking (Updated)',
          pockets: [{ name: 'Mercado Mensal', allocated_cents: 120_000 }],
        })
        .expect(200);
      expect((partnerRes.body as AccountDto).name).toBe('Shared Family Checking (Updated)');

      // PARTNER targeting OWNER's PRIVATE account in same workspace -> stealth 404 ACCOUNT_NOT_FOUND
      const foreignPrivateRes = await request(app)
        .patch(`/api/v1/accounts/${ownerPrivateAcct.id}`)
        .set('Authorization', `Bearer ${partner.token}`)
        .send({ name: 'Probe Private' });
      expect(foreignPrivateRes.status).toBe(404);
      expect((foreignPrivateRes.body as { error: string }).error).toBe('ACCOUNT_NOT_FOUND');

      // Cross-workspace outsider -> stealth 404 ACCOUNT_NOT_FOUND
      const crossWsRes = await request(app)
        .patch(`/api/v1/accounts/${sharedAcct.id}`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .send({ name: 'Cross Workspace Probe' });
      expect(crossWsRes.status).toBe(404);
      expect((crossWsRes.body as { error: string }).error).toBe('ACCOUNT_NOT_FOUND');

      // Archived account -> 422 ARCHIVED_ACCOUNT
      const archivedRes = await request(app)
        .patch(`/api/v1/accounts/${archivedAcct.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ name: 'Revive Attempt' });
      expect(archivedRes.status).toBe(422);
      expect((archivedRes.body as { error: string }).error).toBe('ARCHIVED_ACCOUNT');
    });

    it('locks account visibility once ledger_entries exist (422 ACCOUNT_VISIBILITY_LOCKED) while allowing name/pockets updates, and enforces 422 VISIBILITY_MISMATCH for shared linked resources (INV-805, BR-806)', async () => {
      const { app, repos } = buildApp();
      const owner = await registerActor(app, 'vis.lock@example.com', 'Visibility Owner');
      const familyWs = repos.createWorkspace({
        name: 'Visibility Family',
        type: 'FAMILY',
        ownerUserId: owner.userId,
      });

      const checking = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Checking With Entries',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'PRIVATE',
      });
      const income = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Salary Income',
        type: 'INCOME',
        subtype: 'SALARY',
        visibility: 'PRIVATE',
      });

      // Before ledger entries: changing visibility PRIVATE -> SHARED -> PRIVATE succeeds
      const toShared = (
        await request(app)
          .patch(`/api/v1/accounts/${checking.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({ visibility: 'SHARED' })
          .expect(200)
      ).body as AccountDto;
      expect(toShared.visibility).toBe('SHARED');

      const backToPrivate = (
        await request(app)
          .patch(`/api/v1/accounts/${checking.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({ visibility: 'PRIVATE' })
          .expect(200)
      ).body as AccountDto;
      expect(backToPrivate.visibility).toBe('PRIVATE');

      // Post balanced ledger transaction referencing checking (+500_000 cents)
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Idempotency-Key', 'phase3c-vis-lock-tx-1')
        .send({
          workspace_id: familyWs.id,
          effective_date: '2026-04-10',
          description: 'Opening deposit',
          visibility: 'PRIVATE',
          entries: [
            { account_id: checking.id, amount_cents: 500_000 },
            { account_id: income.id, amount_cents: -500_000 },
          ],
        })
        .expect(201);

      // Attempting to change visibility after ledger entries -> 422 ACCOUNT_VISIBILITY_LOCKED
      const lockedRes = await request(app)
        .patch(`/api/v1/accounts/${checking.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ visibility: 'SHARED', name: 'Must Not Apply' });
      expect(lockedRes.status).toBe(422);
      expect((lockedRes.body as { error: string }).error).toBe('ACCOUNT_VISIBILITY_LOCKED');

      // Updating name, pockets, and passing unchanged visibility STILL succeeds and preserves ledger balance!
      const allowedEdit = (
        await request(app)
          .patch(`/api/v1/accounts/${checking.id}`)
          .set('Authorization', `Bearer ${owner.token}`)
          .send({
            name: 'Checking With Entries & Pockets',
            visibility: 'PRIVATE',
            pockets: [{ name: 'Reserva Fixa', allocated_cents: 250_000, target_cents: 500_000 }],
          })
          .expect(200)
      ).body as AccountDto;
      expect(allowedEdit.name).toBe('Checking With Entries & Pockets');
      expect(allowedEdit.pockets).toHaveLength(1);

      const balAfter = await request(app)
        .get(`/api/v1/accounts/${checking.id}/balance`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      expect((balAfter.body as { balance_cents: number }).balance_cents).toBe(500_000);

      // Changing SHARED -> PRIVATE while linked to a SHARED credit card -> 422 VISIBILITY_MISMATCH
      const sharedCardRes = await request(app)
        .post('/api/v1/cards')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Shared Family Card',
          credit_limit_cents: 800_000,
          closing_day: 10,
          due_day: 17,
          visibility: 'SHARED',
          auto_create_account: true,
        })
        .expect(201);
      const cardLiabilityAccountId = (sharedCardRes.body as { liability_account_id: string })
        .liability_account_id;

      const cardVisMismatch = await request(app)
        .patch(`/api/v1/accounts/${cardLiabilityAccountId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ visibility: 'PRIVATE' });
      expect(cardVisMismatch.status).toBe(422);
      expect((cardVisMismatch.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');

      // Changing SHARED -> PRIVATE while linked to a SHARED allocation bucket -> 422 VISIBILITY_MISMATCH
      const bucketLinkedAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Bucket Account',
        type: 'ASSET',
        subtype: 'INVESTMENT',
        visibility: 'SHARED',
      });
      await request(app)
        .put('/api/v1/buckets')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          visibility: 'SHARED',
          buckets: [
            {
              name: 'Reserva Compartilhada',
              category: 'EMERGENCY_RESERVE',
              target_bps: 10_000,
              linked_account_id: bucketLinkedAcct.id,
            },
          ],
        })
        .expect(200);

      const bucketVisMismatch = await request(app)
        .patch(`/api/v1/accounts/${bucketLinkedAcct.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ visibility: 'PRIVATE' });
      expect(bucketVisMismatch.status).toBe(422);
      expect((bucketVisMismatch.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');

      // Changing SHARED -> PRIVATE while linked to a SHARED savings goal -> 422 VISIBILITY_MISMATCH
      const goalLinkedAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Goal Savings',
        type: 'ASSET',
        subtype: 'SAVINGS',
        visibility: 'SHARED',
      });
      await request(app)
        .post('/api/v1/goals')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          name: 'Casa Própria',
          target_cents: 5_000_000,
          linked_account_id: goalLinkedAcct.id,
          visibility: 'SHARED',
        })
        .expect(201);

      const goalVisMismatch = await request(app)
        .patch(`/api/v1/accounts/${goalLinkedAcct.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ visibility: 'PRIVATE' });
      expect(goalVisMismatch.status).toBe(422);
      expect((goalVisMismatch.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');

      // Changing SHARED -> PRIVATE while linked to a family note -> 422 VISIBILITY_MISMATCH
      const noteLinkedAcct = await createAccount(app, owner.token, {
        workspace_id: familyWs.id,
        name: 'Shared Note Account',
        type: 'ASSET',
        subtype: 'CHECKING',
        visibility: 'SHARED',
      });
      await request(app)
        .post('/api/v1/notes')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          workspace_id: familyWs.id,
          scope: 'family',
          source_type: 'free',
          account_id: noteLinkedAcct.id,
          title: 'Nota Vinculada',
          content: 'Conta compartilhada para despesas da casa.',
        })
        .expect(201);

      const noteVisMismatch = await request(app)
        .patch(`/api/v1/accounts/${noteLinkedAcct.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ visibility: 'PRIVATE' });
      expect(noteVisMismatch.status).toBe(422);
      expect((noteVisMismatch.body as { error: string }).error).toBe('VISIBILITY_MISMATCH');
    });

    it('filters GET /api/v1/transactions by direction (inflow, outflow, transfer) with accurate pagination', async () => {
      const { app } = buildApp();
      const user = await registerActor(app, 'dir-filter@qgfinanceiro.local', 'Direction User');
      const wsId = user.personalWorkspaceId;

      const checking = await createAccount(app, user.token, {
        workspace_id: wsId,
        name: 'Checking Main',
        type: 'ASSET',
        subtype: 'CHECKING',
      });
      const savings = await createAccount(app, user.token, {
        workspace_id: wsId,
        name: 'Savings Vault',
        type: 'ASSET',
        subtype: 'SAVINGS',
      });
      const salary = await createAccount(app, user.token, {
        workspace_id: wsId,
        name: 'Salary Income',
        type: 'INCOME',
        subtype: 'SALARY',
      });
      const grocery = await createAccount(app, user.token, {
        workspace_id: wsId,
        name: 'Supermarket Expense',
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
      });

      // 1) Inflow: Salary -> Checking
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Idempotency-Key', 'dir-tx-inflow-1')
        .send({
          workspace_id: wsId,
          effective_date: '2026-04-01',
          description: 'Monthly Salary',
          visibility: 'PRIVATE',
          entries: [
            { account_id: checking.id, amount_cents: 500_000 },
            { account_id: salary.id, amount_cents: -500_000 },
          ],
        })
        .expect(201);

      // 2) Outflow: Checking -> Expense
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Idempotency-Key', 'dir-tx-outflow-1')
        .send({
          workspace_id: wsId,
          effective_date: '2026-04-02',
          description: 'Groceries',
          visibility: 'PRIVATE',
          entries: [
            { account_id: grocery.id, amount_cents: 45_000 },
            { account_id: checking.id, amount_cents: -45_000 },
          ],
        })
        .expect(201);

      // 3) Transfer: Checking -> Savings
      await request(app)
        .post('/api/v1/transactions')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Idempotency-Key', 'dir-tx-transfer-1')
        .send({
          workspace_id: wsId,
          effective_date: '2026-04-03',
          description: 'Reserve Transfer',
          visibility: 'PRIVATE',
          entries: [
            { account_id: savings.id, amount_cents: 100_000 },
            { account_id: checking.id, amount_cents: -100_000 },
          ],
        })
        .expect(201);

      const inflowRes = await request(app)
        .get(`/api/v1/transactions?workspace_id=${wsId}&direction=inflow`)
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      expect(inflowRes.body.pagination.total).toBe(1);
      expect(inflowRes.body.transactions).toHaveLength(1);
      expect(inflowRes.body.transactions[0].description).toBe('Monthly Salary');
      expect(inflowRes.body.transactions[0].direction).toBe('inflow');

      const outflowRes = await request(app)
        .get(`/api/v1/transactions?workspace_id=${wsId}&direction=outflow`)
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      expect(outflowRes.body.pagination.total).toBe(1);
      expect(outflowRes.body.transactions).toHaveLength(1);
      expect(outflowRes.body.transactions[0].description).toBe('Groceries');
      expect(outflowRes.body.transactions[0].direction).toBe('outflow');

      const transferRes = await request(app)
        .get(`/api/v1/transactions?workspace_id=${wsId}&direction=transfer`)
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      expect(transferRes.body.pagination.total).toBe(1);
      expect(transferRes.body.transactions[0].description).toBe('Reserve Transfer');

      const invalidRes = await request(app)
        .get(`/api/v1/transactions?workspace_id=${wsId}&direction=sideways`)
        .set('Authorization', `Bearer ${user.token}`)
        .expect(400);
      expect((invalidRes.body as { error: string }).error).toBe('VALIDATION_ERROR');
    });
  });
});
