import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';

const STRONG_PASSWORD = 'StrongBankingPassword#2026';
const ROTATED_PASSWORD = 'RotatedBankingPassword#2027';

const DEFAULT_HOME_MODULES = [
  { module_id: 'wealth_hero', visible: true, order: 0 },
  { module_id: 'accounts_assets', visible: true, order: 1 },
  { module_id: 'cards_summary', visible: true, order: 2 },
  { module_id: 'long_term_planning', visible: true, order: 3 },
  { module_id: 'yield_simulator', visible: true, order: 4 },
  { module_id: 'recent_activity', visible: true, order: 5 },
] as const;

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
    JWT_SECRET: 'Wave2ProfilePrefsSimTestSecretKey!0123456789ab',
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

describe('Wave 2 API — Profile, Preferences, Password/Logout Revocation & Yield Simulator', () => {
  describe('GET /api/v1/me & PATCH /api/v1/me (US-401, US-402, BR-401, BR-403)', () => {
    it('requires authentication, hydrates user + workspaces + default preferences, and updates trimmed display_name', async () => {
      const { app } = buildApp();

      // Unauthenticated -> 401
      await request(app).get('/api/v1/me').expect(401);
      await request(app).patch('/api/v1/me').send({ display_name: 'Anon' }).expect(401);

      const user = await registerActor(app, 'profile.user@example.com', 'Primary User');

      const meRes = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      expect(meRes.headers['cache-control']).toBe('no-store');
      expect(meRes.headers['pragma']).toBe('no-cache');

      expect(meRes.body).toEqual({
        user: {
          id: user.userId,
          email: 'profile.user@example.com',
          display_name: 'Primary User',
          created_at: expect.any(String),
        },
        workspaces: [
          expect.objectContaining({
            id: user.personalWorkspaceId,
            name: 'Personal HQ',
            type: 'PERSONAL',
            default_currency: 'BRL',
            role: 'OWNER',
          }),
        ],
        preferences: {
          locale: 'pt-BR',
          hide_values: false,
          home_modules: DEFAULT_HOME_MODULES,
          theme: 'light',
        },
      });

      // PATCH trims whitespace and updates display_name
      const patchRes = await request(app)
        .patch('/api/v1/me')
        .set('Authorization', `Bearer ${user.token}`)
        .send({ display_name: '  Alex Morgan  ' })
        .expect(200);
      expect(patchRes.body).toEqual({
        user: {
          id: user.userId,
          email: 'profile.user@example.com',
          display_name: 'Alex Morgan',
          created_at: expect.any(String),
        },
      });

      // Boundary lengths: 2 chars and 80 chars succeed
      await request(app)
        .patch('/api/v1/me')
        .set('Authorization', `Bearer ${user.token}`)
        .send({ display_name: 'Al' })
        .expect(200);
      await request(app)
        .patch('/api/v1/me')
        .set('Authorization', `Bearer ${user.token}`)
        .send({ display_name: 'A'.repeat(80) })
        .expect(200);

      // Invalid bounds: 1 char, whitespace-only, 81 chars -> 400 VALIDATION_ERROR
      for (const badName of ['A', '   ', 'A'.repeat(81)]) {
        await request(app)
          .patch('/api/v1/me')
          .set('Authorization', `Bearer ${user.token}`)
          .send({ display_name: badName })
          .expect(400);
      }

      // .strict() rejects mass-assignment fields (email, role, token_version, user_id)
      for (const extra of [
        { email: 'hijack@example.com' },
        { role: 'ADMIN' },
        { token_version: 99 },
        { user_id: user.userId },
      ]) {
        const res = await request(app)
          .patch('/api/v1/me')
          .set('Authorization', `Bearer ${user.token}`)
          .send({ display_name: 'Alex Morgan', ...extra });
        expect(res.status).toBe(400);
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('GET/PATCH /api/v1/me/preferences (US-403, BR-401, BR-402, INV-407, INV-408)', () => {
    it('returns virtual defaults, persists partial updates & reordered home_modules, rejects malformed permutations, and isolates users', async () => {
      const { app } = buildApp();
      const userA = await registerActor(app, 'prefs.usera@example.com', 'User A');
      const userB = await registerActor(app, 'prefs.userb@example.com', 'User B');

      // Virtual defaults before first save -> updated_at: null
      const defaultPrefs = await request(app)
        .get('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      expect(defaultPrefs.body).toEqual({
        locale: 'pt-BR',
        hide_values: false,
        home_modules: DEFAULT_HOME_MODULES,
        theme: 'light',
        updated_at: null,
      });

      // Partial update: locale + hide_values + reordered home_modules (submitted unsorted by order)
      const reorderedInput = [
        { module_id: 'recent_activity', visible: true, order: 5 },
        { module_id: 'wealth_hero', visible: true, order: 0 },
        { module_id: 'yield_simulator', visible: false, order: 4 },
        { module_id: 'cards_summary', visible: true, order: 1 },
        { module_id: 'long_term_planning', visible: true, order: 3 },
        { module_id: 'accounts_assets', visible: true, order: 2 },
      ];

      const patchRes = await request(app)
        .patch('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({
          locale: 'en-US',
          hide_values: true,
          home_modules: reorderedInput,
        })
        .expect(200);

      const expectedSortedModules = [
        { module_id: 'wealth_hero', visible: true, order: 0 },
        { module_id: 'cards_summary', visible: true, order: 1 },
        { module_id: 'accounts_assets', visible: true, order: 2 },
        { module_id: 'long_term_planning', visible: true, order: 3 },
        { module_id: 'yield_simulator', visible: false, order: 4 },
        { module_id: 'recent_activity', visible: true, order: 5 },
      ];

      expect(patchRes.body).toEqual({
        locale: 'en-US',
        hide_values: true,
        home_modules: expectedSortedModules,
        theme: 'light',
        updated_at: expect.any(String),
      });

      // Partial update of ONLY hide_values preserves locale, theme & home_modules
      const partialRes = await request(app)
        .patch('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ hide_values: false })
        .expect(200);
      expect(partialRes.body).toEqual(
        expect.objectContaining({
          locale: 'en-US',
          hide_values: false,
          home_modules: expectedSortedModules,
          theme: 'light',
        }),
      );

      // User A's preferences NEVER bleed into User B (self-only isolation; INV-408)
      const userBPrefs = await request(app)
        .get('/api/v1/me/preferences')
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(200);
      expect(userBPrefs.body).toEqual({
        locale: 'pt-BR',
        hide_values: false,
        home_modules: DEFAULT_HOME_MODULES,
        theme: 'light',
        updated_at: null,
      });

      // Reject invalid preference payloads with 400 VALIDATION_ERROR
      const invalidPayloads: Array<Record<string, unknown>> = [
        {}, // empty body
        { locale: 'es-ES' }, // unsupported locale
        { hide_values: 'true' }, // non-boolean
        { locale: 'en-US', user_id: userB.userId }, // extra key (.strict())
        { home_modules: DEFAULT_HOME_MODULES.slice(0, 5) }, // missing module
        {
          // duplicate module_id
          home_modules: [
            { module_id: 'wealth_hero', visible: true, order: 0 },
            { module_id: 'wealth_hero', visible: true, order: 1 },
            { module_id: 'cards_summary', visible: true, order: 2 },
            { module_id: 'long_term_planning', visible: true, order: 3 },
            { module_id: 'yield_simulator', visible: true, order: 4 },
            { module_id: 'recent_activity', visible: true, order: 5 },
          ],
        },
        {
          // unknown module_id
          home_modules: [
            { module_id: 'crypto_casino', visible: true, order: 0 },
            { module_id: 'accounts_assets', visible: true, order: 1 },
            { module_id: 'cards_summary', visible: true, order: 2 },
            { module_id: 'long_term_planning', visible: true, order: 3 },
            { module_id: 'yield_simulator', visible: true, order: 4 },
            { module_id: 'recent_activity', visible: true, order: 5 },
          ],
        },
        {
          // duplicate order (not a strict 0..5 permutation)
          home_modules: [
            { module_id: 'wealth_hero', visible: true, order: 0 },
            { module_id: 'accounts_assets', visible: true, order: 0 },
            { module_id: 'cards_summary', visible: true, order: 2 },
            { module_id: 'long_term_planning', visible: true, order: 3 },
            { module_id: 'yield_simulator', visible: true, order: 4 },
            { module_id: 'recent_activity', visible: true, order: 5 },
          ],
        },
      ];

      for (const badPayload of invalidPayloads) {
        const res = await request(app)
          .patch('/api/v1/me/preferences')
          .set('Authorization', `Bearer ${userA.token}`)
          .send(badPayload);
        expect(res.status).toBe(400);
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('PATCH /api/v1/auth/password & POST /api/v1/auth/logout — Live Revocation & Rate Limits (INV-405, INV-406)', () => {
    it('rotates password atomically, immediately revokes old JWT, issues working new JWT, and enforces wrong/same/weak password rules', async () => {
      const { app } = buildApp();
      const user = await registerActor(app, 'rotate.user@example.com', 'Rotate User');
      const oldToken = user.token;

      // Unauthenticated -> 401
      await request(app)
        .patch('/api/v1/auth/password')
        .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD })
        .expect(401);

      // Wrong current_password -> 401 INVALID_CREDENTIALS
      const wrongCur = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${oldToken}`)
        .send({ current_password: 'WrongPassword#2026', new_password: ROTATED_PASSWORD });
      expect(wrongCur.status).toBe(401);
      expect((wrongCur.body as { error: string }).error).toBe('INVALID_CREDENTIALS');

      // Identical new_password === current_password -> 422 SAME_PASSWORD_FORBIDDEN
      const samePass = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${oldToken}`)
        .send({ current_password: STRONG_PASSWORD, new_password: STRONG_PASSWORD });
      expect(samePass.status).toBe(422);
      expect((samePass.body as { error: string }).error).toBe('SAME_PASSWORD_FORBIDDEN');

      // Weak <12 char new_password -> 400 VALIDATION_ERROR
      const weakPass = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${oldToken}`)
        .send({ current_password: STRONG_PASSWORD, new_password: 'Short123!' });
      expect(weakPass.status).toBe(400);
      expect((weakPass.body as { error: string }).error).toBe('VALIDATION_ERROR');

      // Valid password rotation -> 200 OK with fresh access_token
      const rotatedRes = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${oldToken}`)
        .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD })
        .expect(200);

      const rotatedBody = rotatedRes.body as {
        access_token: string;
        token_type: string;
        expires_in: number;
      };
      expect(rotatedBody.token_type).toBe('Bearer');
      expect(rotatedBody.expires_in).toBe(900);
      expect(rotatedBody.access_token).not.toBe(oldToken);

      // Old JWT MUST fail immediately with 401 UNAUTHORIZED (INV-405)
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${oldToken}`)
        .expect(401);
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${oldToken}`)
        .expect(401);

      // Fresh JWT works immediately (200 OK)
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${rotatedBody.access_token}`)
        .expect(200);

      // Login with old password fails (401), login with new password succeeds (200)
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'rotate.user@example.com', password: STRONG_PASSWORD })
        .expect(401);
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'rotate.user@example.com', password: ROTATED_PASSWORD })
        .expect(200);
    });

    it('enforces pre-KDF password-change rate limit (5/15m) with 429 RATE_LIMIT_EXCEEDED and numeric Retry-After (BR-405)', async () => {
      const { app } = buildApp();
      const user = await registerActor(app, 'pwlimit.user@example.com', 'Rate Limit User');

      // 5 attempts hit the handler (422 SAME_PASSWORD_FORBIDDEN, zero scrypt CPU)
      for (let i = 0; i < 5; i += 1) {
        await request(app)
          .patch('/api/v1/auth/password')
          .set('Authorization', `Bearer ${user.token}`)
          .send({ current_password: STRONG_PASSWORD, new_password: STRONG_PASSWORD })
          .expect(422);
      }

      // 6th attempt MUST be blocked pre-KDF with 429 RATE_LIMIT_EXCEEDED + numeric Retry-After
      const blocked = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${user.token}`)
        .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD });
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({
        error: 'RATE_LIMIT_EXCEEDED',
        message: expect.any(String),
      });
      expect(blocked.headers['retry-after']).toMatch(/^\d+$/);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });

    it('revokes JWT immediately on POST /api/v1/auth/logout so replay fails with 401 UNAUTHORIZED (INV-406)', async () => {
      const { app } = buildApp();

      // Unauthenticated logout -> 401
      await request(app).post('/api/v1/auth/logout').expect(401);

      const user = await registerActor(app, 'logout.user@example.com', 'Logout User');

      // Works before logout
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);

      // Logout returns 200 { logged_out: true }
      const logoutRes = await request(app)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${user.token}`)
        .send({})
        .expect(200);
      expect(logoutRes.body).toEqual({ logged_out: true });

      // Logged-out JWT immediately fails on ALL protected routes (INV-406)
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${user.token}`)
        .expect(401);
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${user.token}`)
        .expect(401);
      await request(app)
        .post('/api/v1/control/simulator')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          initial_balance_cents: 100_000,
          monthly_contribution_cents: 50_000,
          years: 2,
          annual_rate_bps: 0,
        })
        .expect(401);

      // User can still log in cleanly afterward
      const relogin = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'logout.user@example.com', password: STRONG_PASSWORD })
        .expect(200);
      const freshToken = (relogin.body as { access_token: string }).access_token;
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${freshToken}`)
        .expect(200);
    });
  });

  describe('POST /api/v1/control/simulator (Spec 04 §4.2.7, INV-401..INV-404)', () => {
    it('requires auth, matches Spec 04 V1/V4 exact responses, rejects extra/invalid fields (400), and maps V6 overflow to 422 PROJECTION_OVERFLOW', async () => {
      const { app } = buildApp();

      // Unauthenticated -> 401
      await request(app)
        .post('/api/v1/control/simulator')
        .send({
          initial_balance_cents: 100_000,
          monthly_contribution_cents: 50_000,
          years: 3,
          annual_rate_bps: 1_200,
        })
        .expect(401);

      const user = await registerActor(app, 'sim.user@example.com', 'Simulator User');

      // V4 exact match
      const v4Res = await request(app)
        .post('/api/v1/control/simulator')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          initial_balance_cents: 100_000,
          monthly_contribution_cents: 50_000,
          years: 3,
          annual_rate_bps: 1_200,
        })
        .expect(200);
      expect(v4Res.headers['cache-control']).toBe('no-store');
      expect(v4Res.body).toEqual({
        initial_balance_cents: 100_000,
        total_contributed_cents: 1_800_000,
        total_yield_cents: 396_925,
        final_balance_cents: 2_296_925,
        yearly_series: [
          { year: 1, contributed_cents: 600_000, yield_cents: 46_809, ending_balance_cents: 746_809 },
          { year: 2, contributed_cents: 1_200_000, yield_cents: 175_650, ending_balance_cents: 1_475_650 },
          { year: 3, contributed_cents: 1_800_000, yield_cents: 396_925, ending_balance_cents: 2_296_925 },
        ],
      });

      // V1 exact match (0% linear)
      const v1Res = await request(app)
        .post('/api/v1/control/simulator')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          initial_balance_cents: 100_000,
          monthly_contribution_cents: 50_000,
          years: 2,
          annual_rate_bps: 0,
        })
        .expect(200);
      expect(v1Res.body).toEqual(
        expect.objectContaining({
          total_contributed_cents: 1_200_000,
          total_yield_cents: 0,
          final_balance_cents: 1_300_000,
        }),
      );

      // .strict() rejects extra keys -> 400 VALIDATION_ERROR
      await request(app)
        .post('/api/v1/control/simulator')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          initial_balance_cents: 100_000,
          monthly_contribution_cents: 50_000,
          years: 3,
          annual_rate_bps: 1_200,
          inflation_bps: 400,
        })
        .expect(400);

      // Invalid bounds (float, negative, years > 50, annual_rate_bps > 10_000) -> 400
      for (const bad of [
        { initial_balance_cents: 10.5, monthly_contribution_cents: 0, years: 1, annual_rate_bps: 0 },
        { initial_balance_cents: -1, monthly_contribution_cents: 0, years: 1, annual_rate_bps: 0 },
        { initial_balance_cents: 0, monthly_contribution_cents: 0, years: 0, annual_rate_bps: 0 },
        { initial_balance_cents: 0, monthly_contribution_cents: 0, years: 51, annual_rate_bps: 0 },
        { initial_balance_cents: 0, monthly_contribution_cents: 0, years: 1, annual_rate_bps: 10_001 },
      ]) {
        await request(app)
          .post('/api/v1/control/simulator')
          .set('Authorization', `Bearer ${user.token}`)
          .send(bad)
          .expect(400);
      }

      // V6 overflow -> 422 PROJECTION_OVERFLOW
      const overflowRes = await request(app)
        .post('/api/v1/control/simulator')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          initial_balance_cents: 10_000_000_000_000,
          monthly_contribution_cents: 0,
          years: 50,
          annual_rate_bps: 10_000,
        });
      expect(overflowRes.status).toBe(422);
      expect((overflowRes.body as { error: string }).error).toBe('PROJECTION_OVERFLOW');
    });
  });
});
