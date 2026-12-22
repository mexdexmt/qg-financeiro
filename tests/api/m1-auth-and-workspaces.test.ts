import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv, type Env } from '../../src/config/env';
import type { RateLimitOverrides } from '../../src/middleware/rate-limit';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';
import { signAccessToken, verifyAccessToken } from '../../src/security/jwt';

const STRONG_PASSWORD = 'StrongBankingPassword#2026';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createTestContext(options?: {
  readonly allowPublicRegistration?: boolean;
  readonly rateLimits?: RateLimitOverrides;
}): {
  readonly env: Env;
  readonly repos: InMemoryM1Repositories;
  readonly app: ReturnType<typeof createApp>;
} {
  const env = loadEnv({
    NODE_ENV: 'test',
    ALLOW_PUBLIC_REGISTRATION: options?.allowPublicRegistration === false ? 'false' : 'true',
    JWT_SECRET: 'TestSuiteSigningSecret!9876543210abcdefABCDEF',
    JWT_ISSUER: 'qg-financeiro',
    JWT_AUDIENCE: 'qg-financeiro-api',
    JWT_ACCESS_TTL_SECONDS: '900',
  });
  const repos = createInMemoryM1Repositories();
  const app = createApp({
    env,
    repositories: repos,
    rateLimits: {
      register: { maxRequests: 50, windowMs: 60_000 },
      loginIp: { maxRequests: 50, windowMs: 60_000 },
      loginEmail: { maxRequests: 50, windowMs: 60_000 },
      api: { maxRequests: 200, windowMs: 60_000 },
      ...options?.rateLimits,
    },
  });
  return { env, repos, app };
}

function forgeUnsignedJwt(header: Record<string, unknown>, payload: Record<string, unknown>, sig = ''): string {
  const h = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${h}.${p}.${sig}`;
}

describe('M1 Auth & Workspaces API (US-101..US-103, BR-101..BR-106, QG-SEC-005/008)', () => {
  describe('POST /api/v1/auth/register', () => {
    it('returns 201 Created, normalizes email, bootstraps PERSONAL OWNER workspace, and issues HS256 JWT', async () => {
      const { env, app } = createTestContext();

      const res = await request(app).post('/api/v1/auth/register').send({
        email: '  Owner.Primary@Example.COM  ',
        password: STRONG_PASSWORD,
        display_name: 'Primary User',
      });

      expect(res.status).toBe(201);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['pragma']).toBe('no-cache');

      const body = res.body as {
        access_token: string;
        token_type: string;
        expires_in: number;
        user: Record<string, unknown>;
        default_workspace: Record<string, unknown>;
      };

      expect(body.token_type).toBe('Bearer');
      expect(body.expires_in).toBe(900);
      expect(typeof body.access_token).toBe('string');

      expect(body.user['id']).toMatch(UUID_REGEX);
      expect(body.user['email']).toBe('owner.primary@example.com');
      expect(body.user['display_name']).toBe('Primary User');
      expect(typeof body.user['created_at']).toBe('string');
      // Never expose credentials or internal auth fields
      expect(body.user['password']).toBeUndefined();
      expect(body.user['password_hash']).toBeUndefined();
      expect(body.user['token_version']).toBeUndefined();

      expect(body.default_workspace).toEqual({
        id: expect.stringMatching(UUID_REGEX),
        name: 'Personal HQ',
        type: 'PERSONAL',
        default_currency: 'BRL',
        role: 'OWNER',
      });

      const claims = verifyAccessToken(body.access_token, {
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
      });
      expect(claims.sub).toBe(body.user['id']);
      expect(claims.ver).toBe(1);
      expect(claims.iss).toBe(env.JWT_ISSUER);
      expect(claims.aud).toBe(env.JWT_AUDIENCE);
      expect(claims.exp - claims.iat).toBe(900);
      expect(claims.jti).toMatch(UUID_REGEX);
    });

    it.each([
      ['role injection', { role: 'OWNER' }],
      ['is_admin injection', { is_admin: true }],
      ['token_version injection', { token_version: 99 }],
      ['workspace_id injection', { workspace_id: '22222222-2222-4222-8222-222222222222' }],
    ])('rejects mass-assignment fields (%s) with 400 VALIDATION_ERROR (.strict())', async (_label, extra) => {
      const { app } = createTestContext();

      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'strict.test@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Strict Tester',
          ...extra,
        });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: expect.any(Array),
      });
    });

    it('rejects weak passwords (<12 chars) and invalid emails with 400 VALIDATION_ERROR', async () => {
      const { app } = createTestContext();

      const weakPasswordRes = await request(app).post('/api/v1/auth/register').send({
        email: 'user@example.com',
        password: 'TooShort11!',
        display_name: 'User',
      });
      expect(weakPasswordRes.status).toBe(400);
      expect((weakPasswordRes.body as { error: string }).error).toBe('VALIDATION_ERROR');

      const badEmailRes = await request(app).post('/api/v1/auth/register').send({
        email: 'not-an-email',
        password: STRONG_PASSWORD,
        display_name: 'User',
      });
      expect(badEmailRes.status).toBe(400);
      expect((badEmailRes.body as { error: string }).error).toBe('VALIDATION_ERROR');
    });

    it('returns 409 EMAIL_ALREADY_REGISTERED (case-insensitive) when ALLOW_PUBLIC_REGISTRATION=true', async () => {
      const { app } = createTestContext({ allowPublicRegistration: true });

      const first = await request(app).post('/api/v1/auth/register').send({
        email: 'member.one@example.com',
        password: STRONG_PASSWORD,
        display_name: 'Member One',
      });
      expect(first.status).toBe(201);

      const duplicate = await request(app).post('/api/v1/auth/register').send({
        email: '  MEMBER.ONE@EXAMPLE.COM ',
        password: STRONG_PASSWORD,
        display_name: 'Duplicate Attempt',
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body).toEqual({
        error: 'EMAIL_ALREADY_REGISTERED',
        message: expect.any(String),
      });
    });

    it('enforces single-bootstrap-user gate when ALLOW_PUBLIC_REGISTRATION=false without leaking email existence (QG-SEC-005)', async () => {
      const { app } = createTestContext({ allowPublicRegistration: false });

      // First signup on an empty database bootstraps the instance owner
      const bootstrapRes = await request(app).post('/api/v1/auth/register').send({
        email: 'bootstrap.owner@example.com',
        password: STRONG_PASSWORD,
        display_name: 'Bootstrap Owner',
      });
      expect(bootstrapRes.status).toBe(201);

      // Subsequent signup with a brand-new email -> 403 REGISTRATION_DISABLED
      const secondNewEmail = await request(app).post('/api/v1/auth/register').send({
        email: 'other.person@example.com',
        password: STRONG_PASSWORD,
        display_name: 'Other Person',
      });
      expect(secondNewEmail.status).toBe(403);
      expect(secondNewEmail.body).toEqual({
        error: 'REGISTRATION_DISABLED',
        message: expect.any(String),
      });

      // Subsequent signup with the EXISTING owner email MUST ALSO return 403 (NOT 409) -> zero enumeration
      const secondSameEmail = await request(app).post('/api/v1/auth/register').send({
        email: 'bootstrap.owner@example.com',
        password: STRONG_PASSWORD,
        display_name: 'Probe Existing Email',
      });
      expect(secondSameEmail.status).toBe(403);
      expect(secondSameEmail.body).toEqual(secondNewEmail.body);
    });
  });

  describe('POST /api/v1/auth/login & Pre-KDF Rate Limiting', () => {
    it('authenticates valid credentials with 200 HS256 JWT and returns identical 401 INVALID_CREDENTIALS for wrong password or unknown email (BR-104)', async () => {
      const { app } = createTestContext();

      await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'login.user@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Login User',
        })
        .expect(201);

      const okRes = await request(app).post('/api/v1/auth/login').send({
        email: '  LOGIN.USER@Example.COM ',
        password: STRONG_PASSWORD,
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers['cache-control']).toBe('no-store');
      const okBody = okRes.body as {
        access_token: string;
        token_type: string;
        expires_in: number;
        user: Record<string, unknown>;
      };
      expect(okBody.token_type).toBe('Bearer');
      expect(okBody.expires_in).toBe(900);
      expect(okBody.user).toEqual({
        id: expect.stringMatching(UUID_REGEX),
        email: 'login.user@example.com',
        display_name: 'Login User',
      });

      const wrongPassRes = await request(app).post('/api/v1/auth/login').send({
        email: 'login.user@example.com',
        password: 'WrongBankingPassword#2026',
      });
      expect(wrongPassRes.status).toBe(401);
      expect(wrongPassRes.body).toEqual({
        error: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password',
      });

      const unknownEmailRes = await request(app).post('/api/v1/auth/login').send({
        email: 'nonexistent.user@example.com',
        password: STRONG_PASSWORD,
      });
      expect(unknownEmailRes.status).toBe(401);
      expect(unknownEmailRes.body).toEqual(wrongPassRes.body);
    });

    it('rejects extraneous fields on login with 400 VALIDATION_ERROR (.strict())', async () => {
      const { app } = createTestContext();

      const res = await request(app).post('/api/v1/auth/login').send({
        email: 'user@example.com',
        password: STRONG_PASSWORD,
        is_admin: true,
      });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
    });

    it('enforces pre-KDF rate limits on login and register with 429 RATE_LIMIT_EXCEEDED and numeric Retry-After', async () => {
      const { app } = createTestContext({
        rateLimits: {
          loginIp: { maxRequests: 5, windowMs: 60_000 },
          loginEmail: { maxRequests: 2, windowMs: 60_000 },
          register: { maxRequests: 2, windowMs: 60_000 },
        },
      });

      // 2 login attempts for same email pass limiter (fail auth with 401)
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'target@example.com', password: 'WrongPassword1234' })
        .expect(401);
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'target@example.com', password: 'WrongPassword1234' })
        .expect(401);

      // 3rd login attempt for same email hits per-email rate limit BEFORE scrypt
      const limitedLogin = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'target@example.com', password: 'WrongPassword1234' });
      expect(limitedLogin.status).toBe(429);
      expect(limitedLogin.body).toEqual({
        error: 'RATE_LIMIT_EXCEEDED',
        message: expect.any(String),
      });
      expect(limitedLogin.headers['retry-after']).toMatch(/^\d+$/);
      expect(Number(limitedLogin.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // Register rate limiter (maxRequests: 2)
      await request(app)
        .post('/api/v1/auth/register')
        .send({ email: 'r1@example.com', password: STRONG_PASSWORD, display_name: 'R1' })
        .expect(201);
      await request(app)
        .post('/api/v1/auth/register')
        .send({ email: 'r2@example.com', password: STRONG_PASSWORD, display_name: 'R2' })
        .expect(201);

      const limitedRegister = await request(app).post('/api/v1/auth/register').send({
        email: 'r3@example.com',
        password: STRONG_PASSWORD,
        display_name: 'R3',
      });
      expect(limitedRegister.status).toBe(429);
      expect(limitedRegister.body).toEqual({
        error: 'RATE_LIMIT_EXCEEDED',
        message: expect.any(String),
      });
      expect(limitedRegister.headers['retry-after']).toMatch(/^\d+$/);
    });
  });

  describe('JWT Verification Hardening & Live Token Revocation (QG-SEC-008, BR-105)', () => {
    it('rejects missing, alg:none, non-HS256, tampered, wrong-secret, wrong-aud/iss, and expired JWTs with 401 UNAUTHORIZED', async () => {
      const { env, app } = createTestContext();

      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'jwt.target@example.com',
          password: STRONG_PASSWORD,
          display_name: 'JWT Target',
        })
        .expect(201);

      const { access_token: validToken, user } = regRes.body as {
        access_token: string;
        user: { id: string };
      };
      const nowSec = Math.floor(Date.now() / 1_000);

      // 1. Missing Authorization header
      await request(app).get('/api/v1/workspaces/me').expect(401);

      // 2. Forged alg: 'none' (empty signature and non-empty signature)
      const algNoneEmpty = forgeUnsignedJwt(
        { alg: 'none', typ: 'JWT' },
        {
          sub: user.id,
          ver: 1,
          iss: env.JWT_ISSUER,
          aud: env.JWT_AUDIENCE,
          iat: nowSec,
          exp: nowSec + 900,
          jti: '11111111-1111-4111-8111-111111111111',
        },
        '',
      );
      const algNoneFakeSig = forgeUnsignedJwt(
        { alg: 'none', typ: 'JWT' },
        {
          sub: user.id,
          ver: 1,
          iss: env.JWT_ISSUER,
          aud: env.JWT_AUDIENCE,
          iat: nowSec,
          exp: nowSec + 900,
          jti: '11111111-1111-4111-8111-111111111111',
        },
        'fakeSignatureSegment',
      );
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${algNoneEmpty}`)
        .expect(401);
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${algNoneFakeSig}`)
        .expect(401);

      // 3. Disallowed algorithm header (HS512)
      const hs512Token = forgeUnsignedJwt(
        { alg: 'HS512', typ: 'JWT' },
        {
          sub: user.id,
          ver: 1,
          iss: env.JWT_ISSUER,
          aud: env.JWT_AUDIENCE,
          iat: nowSec,
          exp: nowSec + 900,
          jti: '11111111-1111-4111-8111-111111111111',
        },
        'arbitrarySig',
      );
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${hs512Token}`)
        .expect(401);

      // 4. Tampered payload segment on a genuinely signed token
      const parts = validToken.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify({
          sub: '99999999-9999-4999-8999-999999999999',
          ver: 1,
          iss: env.JWT_ISSUER,
          aud: env.JWT_AUDIENCE,
          iat: nowSec,
          exp: nowSec + 900,
          jti: '22222222-2222-4222-8222-222222222222',
        }),
        'utf8',
      ).toString('base64url');
      const tamperedToken = `${parts[0] ?? ''}.${tamperedPayload}.${parts[2] ?? ''}`;
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${tamperedToken}`)
        .expect(401);

      // 5. Wrong signing secret
      const wrongSecretToken = signAccessToken({
        userId: user.id,
        tokenVersion: 1,
        secret: 'DifferentSecretKeyThatMustFailVerification!9999',
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: 900,
      });
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${wrongSecretToken}`)
        .expect(401);

      // 6. Wrong issuer / audience
      const wrongIssuerToken = signAccessToken({
        userId: user.id,
        tokenVersion: 1,
        secret: env.JWT_SECRET,
        issuer: 'evil-issuer',
        audience: env.JWT_AUDIENCE,
        ttlSeconds: 900,
      });
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${wrongIssuerToken}`)
        .expect(401);

      // 7. Expired JWT
      const expiredToken = signAccessToken({
        userId: user.id,
        tokenVersion: 1,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: 60,
        nowSeconds: nowSec - 120,
      });
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${expiredToken}`)
        .expect(401);
    });

    it('revokes an active JWT immediately when incrementUserTokenVersion() bumps users.token_version', async () => {
      const { repos, app } = createTestContext();

      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'revoked.user@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Revocable User',
        })
        .expect(201);

      const { access_token: oldToken, user } = regRes.body as {
        access_token: string;
        user: { id: string };
      };

      // Works before revocation
      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${oldToken}`)
        .expect(200);

      // Bump token_version (simulating password change / global logout)
      const nextVersion = repos.incrementUserTokenVersion(user.id);
      expect(nextVersion).toBe(2);

      // Old token MUST fail immediately with 401 UNAUTHORIZED
      const revokedRes = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${oldToken}`);
      expect(revokedRes.status).toBe(401);
      expect(revokedRes.body).toEqual({
        error: 'UNAUTHORIZED',
        message: expect.any(String),
      });

      // Fresh login issues token with ver=2 which succeeds
      const freshLogin = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'revoked.user@example.com', password: STRONG_PASSWORD })
        .expect(200);
      const { access_token: newToken } = freshLogin.body as { access_token: string };

      await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${newToken}`)
        .expect(200);
    });
  });

  describe('GET /api/v1/workspaces/me (US-103, BR-105, BR-106)', () => {
    it('returns PERSONAL and FAMILY workspaces with live RBAC roles and hides REVOKED memberships', async () => {
      const { repos, app } = createTestContext();

      const ownerReg = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'family.owner@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Family Owner',
        })
        .expect(201);
      const ownerBody = ownerReg.body as {
        access_token: string;
        user: { id: string };
        default_workspace: { id: string };
      };

      const partnerReg = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'family.partner@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Family Partner',
        })
        .expect(201);
      const partnerBody = partnerReg.body as {
        access_token: string;
        user: { id: string };
        default_workspace: { id: string };
      };

      const familyWs = repos.createWorkspace({
        name: 'Household HQ',
        type: 'FAMILY',
        ownerUserId: ownerBody.user.id,
      });
      repos.setWorkspaceMember({
        workspaceId: familyWs.id,
        userId: partnerBody.user.id,
        role: 'PARTNER',
      });

      // Owner sees PERSONAL (OWNER) + FAMILY (OWNER)
      const ownerWsRes = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${ownerBody.access_token}`)
        .expect(200);

      expect(ownerWsRes.body).toEqual({
        default_workspace_id: ownerBody.default_workspace.id,
        workspaces: [
          expect.objectContaining({
            id: ownerBody.default_workspace.id,
            name: 'Personal HQ',
            type: 'PERSONAL',
            default_currency: 'BRL',
            role: 'OWNER',
          }),
          expect.objectContaining({
            id: familyWs.id,
            name: 'Household HQ',
            type: 'FAMILY',
            default_currency: 'BRL',
            role: 'OWNER',
          }),
        ],
      });

      // Partner sees PERSONAL (OWNER) + FAMILY (PARTNER)
      const partnerWsRes = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${partnerBody.access_token}`)
        .expect(200);

      expect(partnerWsRes.body).toEqual({
        default_workspace_id: partnerBody.default_workspace.id,
        workspaces: [
          expect.objectContaining({
            id: partnerBody.default_workspace.id,
            type: 'PERSONAL',
            role: 'OWNER',
          }),
          expect.objectContaining({
            id: familyWs.id,
            name: 'Household HQ',
            type: 'FAMILY',
            role: 'PARTNER',
          }),
        ],
      });

      // Live role demotion to VIEWER takes effect immediately on next request
      repos.setWorkspaceMember({
        workspaceId: familyWs.id,
        userId: partnerBody.user.id,
        role: 'VIEWER',
      });
      const demotedRes = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${partnerBody.access_token}`)
        .expect(200);
      const demotedWorkspaces = (
        demotedRes.body as { workspaces: Array<{ id: string; role: string }> }
      ).workspaces;
      expect(demotedWorkspaces.find((w) => w.id === familyWs.id)?.role).toBe('VIEWER');

      // Live revocation removes workspace immediately
      repos.setWorkspaceMember({
        workspaceId: familyWs.id,
        userId: partnerBody.user.id,
        role: 'VIEWER',
        status: 'REVOKED',
      });
      const revokedRes = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${partnerBody.access_token}`)
        .expect(200);
      const remainingWorkspaces = (
        revokedRes.body as { workspaces: Array<{ id: string }> }
      ).workspaces;
      expect(remainingWorkspaces.map((w) => w.id)).toEqual([partnerBody.default_workspace.id]);
    });
  });
});
