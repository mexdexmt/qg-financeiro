import crypto from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { loadEnv, type Env } from '../../src/config/env';
import { IAM_ERROR_CODES, type IamRateLimitOverrides } from '../../src/domain/iam-errors';
import { HttpError } from '../../src/http/errors';
import { createAuthMiddleware } from '../../src/middleware/auth';
import {
  createRateLimitMiddleware,
  extractClientIp,
  resolveRateLimitSettings,
  SlidingWindowRateLimiter,
  type RateLimitOverrides,
} from '../../src/middleware/rate-limit';
import {
  createIamSessionService,
  requireStepUp,
  type IamSessionService,
} from '../../src/middleware/step-up';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';
import {
  REFRESH_COOKIE_NAME,
  type NewDeviceLoginAlertEvent,
  type SecurityAlertHook,
} from '../../src/repositories/m8-iam-types';
import { createAuthRouter } from '../../src/routes/auth';
import {
  createAuthSessionsRouter,
  type StepUpMfaVerifier,
} from '../../src/routes/auth-sessions';
import { createFamiliesRouter } from '../../src/routes/families';
import { createMeRouter } from '../../src/routes/me';
import {
  createIamCryptoService,
  normalizeBackupCode,
  parseCookieHeader,
  type IamCryptoService,
} from '../../src/security/crypto.service';
import {
  JwtVerificationError,
  signAccessToken,
  verifyAccessToken,
} from '../../src/security/jwt';

const STRONG_PASSWORD = 'StrongBankingPassword#2026';
const ROTATED_PASSWORD = 'RotatedBankingPassword#2027';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEST_TOTP_SECRET_BASE32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 4648/6238 test secret

function computeTestTotpCode(secretBase32: string, nowMs: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of secretBase32) {
    const idx = alphabet.indexOf(ch);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  const step = Math.floor(nowMs / 1_000 / 30);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', Buffer.from(bytes)).update(counterBuf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

function getSetCookieHeaders(res: request.Response): string[] {
  const header = res.headers['set-cookie'];
  if (Array.isArray(header)) {
    return header;
  }
  if (typeof header === 'string') {
    return [header];
  }
  return [];
}

function extractRefreshCookie(res: request.Response): {
  readonly rawHeader: string;
  readonly token: string | null;
} {
  const cookies = getSetCookieHeaders(res);
  const matching = cookies.find((c) => c.startsWith(`${REFRESH_COOKIE_NAME}=`));
  if (matching === undefined) {
    return { rawHeader: '', token: null };
  }
  const firstSegment = matching.split(';')[0] ?? '';
  const token = parseCookieHeader(firstSegment, REFRESH_COOKIE_NAME);
  return { rawHeader: matching, token };
}

interface Stage92TestHarness {
  readonly env: Env;
  readonly repos: InMemoryM1Repositories;
  readonly cryptoService: IamCryptoService;
  readonly sessionService: IamSessionService;
  readonly app: Express;
  readonly alerts: NewDeviceLoginAlertEvent[];
  readonly getNow: () => Date;
  readonly advanceSeconds: (seconds: number) => void;
}

function createStage92Harness(options?: {
  readonly rateLimits?: RateLimitOverrides;
  readonly iamRateLimits?: IamRateLimitOverrides;
  readonly securityAlertHook?: SecurityAlertHook;
  readonly verifyMfaForStepUp?: StepUpMfaVerifier;
  readonly nodeEnv?: 'test' | 'production';
}): Stage92TestHarness {
  let currentNowMs = Date.now();
  const getNow = (): Date => new Date(currentNowMs);
  const advanceSeconds = (seconds: number): void => {
    currentNowMs += seconds * 1_000;
  };

  const isProd = options?.nodeEnv === 'production';
  const env = loadEnv({
    NODE_ENV: isProd ? 'production' : 'test',
    ...(isProd
      ? {
          DATABASE_URL: 'postgresql://qg_app:ProdStrongPass99!@10.0.0.10:5432/qg_prod',
          IAM_ENCRYPTION_KEY:
            'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff01',
        }
      : {}),
    ALLOW_PUBLIC_REGISTRATION: 'true',
    TRUST_PROXY_HOPS: '1',
    JWT_SECRET: 'Stage92SessionHardeningTestSecret!0123456789abcdef',
    JWT_ISSUER: 'qg-financeiro',
    JWT_AUDIENCE: 'qg-financeiro-api',
    JWT_ACCESS_TTL_SECONDS: '900',
    IAM_STEP_UP_MAX_AGE_SECONDS: '300',
    IAM_REFRESH_TTL_SECONDS: '2592000',
  });

  const repos = createInMemoryM1Repositories();
  const cryptoService = createIamCryptoService(env.IAM_ENCRYPTION_KEY);
  const alerts: NewDeviceLoginAlertEvent[] = [];

  const alertHook: SecurityAlertHook =
    options?.securityAlertHook ??
    ((event) => {
      alerts.push(event);
    });

  const sessionService = createIamSessionService({
    env,
    iamRepo: repos.iam,
    cryptoService,
    securityAlertHook: alertHook,
    nowProvider: getNow,
  });

  const rateLimits = resolveRateLimitSettings({
    register: { maxRequests: 100, windowMs: 60_000 },
    loginIp: { maxRequests: 100, windowMs: 60_000 },
    loginEmail: { maxRequests: 100, windowMs: 60_000 },
    preAuthIp: { maxRequests: 500, windowMs: 60_000 },
    api: { maxRequests: 500, windowMs: 60_000 },
    ...options?.rateLimits,
  });

  const preAuthIpRateLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.preAuthIp),
      keyFn: (req) => `api:preauth:ip:${extractClientIp(req)}`,
    },
  ]);

  const requireAuth = createAuthMiddleware({
    env,
    authRepo: repos.auth,
    iamRepo: repos.iam,
    nowProvider: getNow,
  });

  const apiRateLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.api),
      keyFn: (req) => `api:user:${req.auth?.userId ?? extractClientIp(req)}`,
    },
  ]);

  const stepUpGuard = requireStepUp(env.IAM_STEP_UP_MAX_AGE_SECONDS, {
    iamRepo: repos.iam,
    nowProvider: getNow,
  });

  const app = express();
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.use('/api/v1', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  app.use(
    '/api/v1/auth',
    createAuthRouter({
      env,
      authRepo: repos.auth,
      profileRepo: repos.profile,
      rateLimits,
      preAuthIpRateLimiter,
      requireAuth,
      apiRateLimiter,
      iamRepo: repos.iam,
      iamSessionService: sessionService,
      requireStepUp: stepUpGuard,
      nowProvider: getNow,
    }),
  );

  app.use(
    '/api/v1/auth',
    createAuthSessionsRouter({
      env,
      iamRepo: repos.iam,
      cryptoService,
      sessionService,
      preAuthIpRateLimiter,
      requireAuth,
      apiRateLimiter,
      iamRateLimits: options?.iamRateLimits,
      verifyMfaForStepUp: options?.verifyMfaForStepUp,
      nowProvider: getNow,
    }),
  );

  app.use(
    '/api/v1/me',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createMeRouter({ profileRepo: repos.profile }),
  );

  app.use(
    '/api/v1/families',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createFamiliesRouter({
      familyRepo: repos.family,
      familyWizardRepo: repos.phase3a.families,
      rateLimits,
      requireStepUp: stepUpGuard,
    }),
  );

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      const payload: Record<string, unknown> = {
        error: err.code,
        message: err.message,
      };
      if (
        err.details !== undefined &&
        err.details.length > 0 &&
        err.status !== 401 &&
        err.status !== 403 &&
        err.status !== 404 &&
        err.status < 500
      ) {
        payload['details'] = err.details;
      }
      res.status(err.status).json(payload);
      return;
    }
    res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' });
  });

  return {
    env,
    repos,
    cryptoService,
    sessionService,
    app,
    alerts,
    getNow,
    advanceSeconds,
  };
}

describe('Stage 9.2 — Session Hardening, Refresh Rotation, Reuse Detection, Devices & Step-Up Auth', () => {
  describe('JWT Optional sid & suat Claims (Backward Compatibility & Strict Validation)', () => {
    it('supports legacy JWTs without sid/suat and strictly validates sid (UUID) and suat (epoch)', () => {
      const { env, app } = createStage92Harness();
      const nowSeconds = Math.floor(Date.now() / 1_000);
      const userId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();

      // Legacy JWT without sid or suat still verifies identically
      const legacyToken = signAccessToken({
        userId,
        tokenVersion: 1,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: 900,
        nowSeconds,
      });
      const legacyClaims = verifyAccessToken(legacyToken, {
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        nowSeconds,
      });
      expect(legacyClaims.sid).toBeUndefined();
      expect(legacyClaims.suat).toBeUndefined();

      // Stage 9.2 JWT with sid and suat round-trips cleanly
      const iamToken = signAccessToken({
        userId,
        tokenVersion: 1,
        sessionId,
        stepUpVerifiedAt: nowSeconds - 10,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: 900,
        nowSeconds,
      });
      const iamClaims = verifyAccessToken(iamToken, {
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        nowSeconds,
      });
      expect(iamClaims.sid).toBe(sessionId);
      expect(iamClaims.suat).toBe(nowSeconds - 10);

      // Invalid sid or invalid suat rejected on sign and verify
      expect(() =>
        signAccessToken({
          userId,
          tokenVersion: 1,
          sessionId: 'not-a-uuid',
          secret: env.JWT_SECRET,
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          ttlSeconds: 900,
          nowSeconds,
        }),
      ).toThrow(JwtVerificationError);

      expect(() =>
        signAccessToken({
          userId,
          tokenVersion: 1,
          stepUpVerifiedAt: -5,
          secret: env.JWT_SECRET,
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          ttlSeconds: 900,
          nowSeconds,
        }),
      ).toThrow(JwtVerificationError);

      // Future suat beyond clock skew fails verification
      const futureSuatToken = signAccessToken({
        userId,
        tokenVersion: 1,
        sessionId,
        stepUpVerifiedAt: nowSeconds + 300,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: 900,
        nowSeconds,
      });
      expect(() =>
        verifyAccessToken(futureSuatToken, {
          secret: env.JWT_SECRET,
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          nowSeconds,
        }),
      ).toThrow(JwtVerificationError);

      expect(app).toBeDefined();
    });
  });

  describe('Refresh Token Rotation & Token Reuse Detection (INV-905, INV-906)', () => {
    it('rotates refresh token cookie on POST /auth/refresh, logs SESSION_REFRESHED, and handles invalid/missing cookies', async () => {
      const { env, repos, app, advanceSeconds } = createStage92Harness();

      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .set('User-Agent', 'Mozilla/5.0 Chrome/126 MacOS')
        .set('X-Forwarded-For', '203.0.113.42')
        .send({
          email: 'rotation.user@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Rotation User',
        })
        .expect(201);

      const regBody = regRes.body as {
        access_token: string;
        token_type: string;
        expires_in: number;
        user: { id: string; email: string };
      };
      expect(regBody.token_type).toBe('Bearer');
      expect(regBody.expires_in).toBe(900);

      const initialCookie = extractRefreshCookie(regRes);
      expect(initialCookie.token).not.toBeNull();
      expect(initialCookie.rawHeader).toContain('HttpOnly');
      expect(initialCookie.rawHeader).toContain('Path=/api/v1/auth');
      expect(initialCookie.rawHeader).toContain('SameSite=Lax');

      const initialClaims = verifyAccessToken(regBody.access_token, {
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
      });
      expect(initialClaims.sid).toMatch(UUID_REGEX);
      expect(typeof initialClaims.suat).toBe('number');

      // Missing cookie -> 401 INVALID_REFRESH_TOKEN + clears cookie
      const missingRes = await request(app).post('/api/v1/auth/refresh').send({});
      expect(missingRes.status).toBe(401);
      expect(missingRes.body).toEqual({
        error: IAM_ERROR_CODES.INVALID_REFRESH_TOKEN,
        message: expect.any(String),
      });
      expect(extractRefreshCookie(missingRes).rawHeader).toContain('Max-Age=0');

      // Extraneous body field -> 400 VALIDATION_ERROR (.strict())
      await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialCookie.token}`)
        .send({ refresh_token: initialCookie.token })
        .expect(400);

      // Advance 60s and rotate refresh token cleanly
      advanceSeconds(60);
      const refreshRes = await request(app)
        .post('/api/v1/auth/refresh')
        .set('User-Agent', 'Mozilla/5.0 Chrome/126 MacOS')
        .set('X-Forwarded-For', '203.0.113.42')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialCookie.token}`)
        .send({})
        .expect(200);

      expect(refreshRes.headers['cache-control']).toBe('no-store');
      const refreshBody = refreshRes.body as {
        access_token: string;
        token_type: string;
        expires_in: number;
      };
      expect(refreshBody.token_type).toBe('Bearer');
      expect(refreshBody.expires_in).toBe(900);

      const rotatedCookie = extractRefreshCookie(refreshRes);
      expect(rotatedCookie.token).not.toBeNull();
      expect(rotatedCookie.token).not.toBe(initialCookie.token);
      expect(rotatedCookie.rawHeader).toContain('HttpOnly');

      const rotatedClaims = verifyAccessToken(refreshBody.access_token, {
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        nowSeconds: Math.floor(Date.now() / 1_000) + 60,
      });
      expect(rotatedClaims.sid).toMatch(UUID_REGEX);
      expect(rotatedClaims.sid).not.toBe(initialClaims.sid);
      // Preserves exact original suat (NEVER extends!)
      expect(rotatedClaims.suat).toBe(initialClaims.suat);

      // Rotated access token works on protected routes, old rotated session JWT is rejected
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${refreshBody.access_token}`)
        .expect(200);
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${regBody.access_token}`)
        .expect(401);

      const auditActions = repos
        .getSecurityAuditLogs(regBody.user.id)
        .map((entry) => entry.action);
      expect(auditActions).toEqual(expect.arrayContaining(['SESSION_CREATED', 'SESSION_REFRESHED']));
    });

    it('detects refresh token reuse, revokes ENTIRE token_family_id atomically, logs TOKEN_REUSE_DETECTED, and isolates other device families (INV-906)', async () => {
      const { repos, app } = createStage92Harness();

      // Register on Device A (Family 1)
      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .set('User-Agent', 'Desktop-Chrome/126')
        .set('X-Forwarded-For', '198.51.100.10')
        .send({
          email: 'reuse.target@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Reuse Target',
        })
        .expect(201);
      const userId = (regRes.body as { user: { id: string } }).user.id;
      const rt1 = extractRefreshCookie(regRes).token!;

      // Independent login on Device B (Family 2 — must NOT be harmed by Family 1 compromise)
      const deviceBRes = await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'Mobile-Safari/17')
        .set('X-Forwarded-For', '198.51.100.99')
        .send({ email: 'reuse.target@example.com', password: STRONG_PASSWORD })
        .expect(200);
      const deviceBToken = (deviceBRes.body as { access_token: string }).access_token;
      const deviceBRt = extractRefreshCookie(deviceBRes).token!;

      // Legitimate refresh on Device A: RT1 -> RT2 (Family 1)
      const rotRes = await request(app)
        .post('/api/v1/auth/refresh')
        .set('User-Agent', 'Desktop-Chrome/126')
        .set('X-Forwarded-For', '198.51.100.10')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${rt1}`)
        .send({})
        .expect(200);
      const rt2 = extractRefreshCookie(rotRes).token!;
      const accessToken2 = (rotRes.body as { access_token: string }).access_token;

      // Sanity check: accessToken2 works before compromise
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${accessToken2}`)
        .expect(200);

      // ATTACKER replays already-rotated RT1!
      const reuseRes = await request(app)
        .post('/api/v1/auth/refresh')
        .set('User-Agent', 'Attacker-Client/1.0')
        .set('X-Forwarded-For', '203.0.113.200')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${rt1}`)
        .send({});

      expect(reuseRes.status).toBe(401);
      expect(reuseRes.body).toEqual({
        error: IAM_ERROR_CODES.TOKEN_REUSE_DETECTED,
        message: expect.any(String),
      });
      expect(extractRefreshCookie(reuseRes).rawHeader).toContain('Max-Age=0');

      // Audit log MUST contain TOKEN_REUSE_DETECTED
      const auditActions = repos.getSecurityAuditLogs(userId).map((l) => l.action);
      expect(auditActions).toContain('TOKEN_REUSE_DETECTED');

      // Cascade revocation: Device A's newer accessToken2 MUST fail IMMEDIATELY (401)
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${accessToken2}`)
        .expect(401);

      // Cascade revocation: Device A's newer RT2 MUST ALSO fail (401 TOKEN_REUSE_DETECTED)
      const rt2Replay = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${rt2}`)
        .send({});
      expect(rt2Replay.status).toBe(401);
      expect((rt2Replay.body as { error: string }).error).toBe(
        IAM_ERROR_CODES.TOKEN_REUSE_DETECTED,
      );

      // Family isolation: Device B (separate token_family_id) remains active & refreshable
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${deviceBToken}`)
        .expect(200);
      await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${deviceBRt}`)
        .send({})
        .expect(200);
    });
  });

  describe('Device Management, Immediate Session Revocation & Logout-All (INV-907)', () => {
    it('lists active sessions with is_current and anonymized IP, revokes individual sessions immediately with BOLA stealth 404, and supports logout-all modes', async () => {
      const { repos, app } = createStage92Harness();

      // Register User A on Device 1
      const regA = await request(app)
        .post('/api/v1/auth/register')
        .set('User-Agent', 'QG-Desktop-App/1.0')
        .set('X-Forwarded-For', '192.0.2.77')
        .send({
          email: 'devices.usera@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Device User A',
        })
        .expect(201);
      const userAId = (regA.body as { user: { id: string } }).user.id;
      const tokenA1 = (regA.body as { access_token: string }).access_token;

      // User A logs in on Device 2 and Device 3
      const loginA2 = await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'QG-iOS-App/2.0')
        .set('X-Forwarded-For', '198.51.100.45')
        .send({ email: 'devices.usera@example.com', password: STRONG_PASSWORD })
        .expect(200);
      const tokenA2 = (loginA2.body as { access_token: string }).access_token;

      const loginA3 = await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'QG-Android-App/3.0')
        .set('X-Forwarded-For', '203.0.113.88')
        .send({ email: 'devices.usera@example.com', password: STRONG_PASSWORD })
        .expect(200);
      const tokenA3 = (loginA3.body as { access_token: string }).access_token;

      // Register User B (BOLA adversary)
      const regB = await request(app)
        .post('/api/v1/auth/register')
        .set('User-Agent', 'UserB-Browser/1.0')
        .send({
          email: 'devices.userb@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Device User B',
        })
        .expect(201);
      const tokenB = (regB.body as { access_token: string }).access_token;

      // GET /sessions from Device 1 lists all 3 sessions with accurate is_current and anonymized /24 IPs
      const listRes = await request(app)
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .expect(200);

      const sessions = (
        listRes.body as {
          sessions: Array<Record<string, unknown>>;
        }
      ).sessions;
      expect(sessions).toHaveLength(3);

      const currentSessions = sessions.filter((s) => s['is_current'] === true);
      expect(currentSessions).toHaveLength(1);
      expect(currentSessions[0]?.['device_info']).toBe('QG-Desktop-App/1.0');
      expect(currentSessions[0]?.['ip_address']).toBe('192.0.2.0/24');

      // Never expose internal hash or family metadata
      for (const s of sessions) {
        expect(s['refresh_token_hash']).toBeUndefined();
        expect(s['token_family_id']).toBeUndefined();
        expect(s['ip_hash']).toBeUndefined();
        expect(s['device_fingerprint_hash']).toBeUndefined();
      }

      const sessionA2 = sessions.find((s) => s['device_info'] === 'QG-iOS-App/2.0')!;
      const sessionA2Id = sessionA2['id'] as string;

      // BOLA: User B cannot revoke User A's session -> stealth 404 SESSION_NOT_FOUND
      const bolaRes = await request(app)
        .delete(`/api/v1/auth/sessions/${sessionA2Id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bolaRes.status).toBe(404);
      expect(bolaRes.body).toEqual({
        error: IAM_ERROR_CODES.SESSION_NOT_FOUND,
        message: 'Session not found',
      });

      // Unknown UUID -> identical stealth 404
      await request(app)
        .delete(`/api/v1/auth/sessions/${crypto.randomUUID()}`)
        .set('Authorization', `Bearer ${tokenA1}`)
        .expect(404);

      // Invalid UUID param -> 400 VALIDATION_ERROR
      await request(app)
        .delete('/api/v1/auth/sessions/not-a-uuid')
        .set('Authorization', `Bearer ${tokenA1}`)
        .expect(400);

      // User A revokes Device 2 from Device 1 -> 200 OK
      const delA2Res = await request(app)
        .delete(`/api/v1/auth/sessions/${sessionA2Id}`)
        .set('Authorization', `Bearer ${tokenA1}`)
        .expect(200);
      expect(delA2Res.body).toEqual({
        revoked: true,
        session_id: sessionA2Id,
      });

      // IMMEDIATE effect: Device 2's active access token is rejected right away!
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${tokenA2}`)
        .expect(401);

      // Device 1 & Device 3 still work
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${tokenA1}`)
        .expect(200);
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${tokenA3}`)
        .expect(200);

      // POST /logout-all with { include_current: false } revokes Device 3 while keeping Device 1 alive
      const logoutOthersRes = await request(app)
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({ include_current: false })
        .expect(200);
      expect(logoutOthersRes.body).toEqual({
        revoked_count: 1,
        current_session_kept: true,
      });

      // Device 3 immediately rejected, Device 1 still works!
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${tokenA3}`)
        .expect(401);
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${tokenA1}`)
        .expect(200);

      // Conflicting flags rejected with 400 VALIDATION_ERROR
      await request(app)
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({ include_current: true, except_current: true })
        .expect(400);

      // POST /logout-all with { include_current: true } revokes current + bumps token_version + clears cookie
      const logoutAllRes = await request(app)
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({ include_current: true })
        .expect(200);
      expect(logoutAllRes.body).toEqual({
        revoked_count: 1,
        current_session_kept: false,
      });
      expect(extractRefreshCookie(logoutAllRes).rawHeader).toContain('Max-Age=0');

      // Device 1 immediately rejected
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${tokenA1}`)
        .expect(401);

      const auditActions = repos.getSecurityAuditLogs(userAId).map((l) => l.action);
      expect(auditActions.filter((a) => a === 'SESSION_REVOKED').length).toBeGreaterThanOrEqual(3);
    });

    it('revokes current session and clears refresh cookie on POST /api/v1/auth/logout', async () => {
      const { repos, app } = createStage92Harness();

      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'single.logout@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Logout Tester',
        })
        .expect(201);
      const userId = (regRes.body as { user: { id: string } }).user.id;
      const accessToken = (regRes.body as { access_token: string }).access_token;
      const rt = extractRefreshCookie(regRes).token!;

      const logoutRes = await request(app)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({})
        .expect(200);
      expect(logoutRes.body).toEqual({ logged_out: true });
      expect(extractRefreshCookie(logoutRes).rawHeader).toContain('Max-Age=0');

      // Access token rejected immediately
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(401);

      // Refresh token also revoked (replaying it triggers TOKEN_REUSE_DETECTED!)
      const refreshAfterLogout = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${rt}`)
        .send({});
      expect(refreshAfterLogout.status).toBe(401);

      const auditActions = repos.getSecurityAuditLogs(userId).map((l) => l.action);
      expect(auditActions).toEqual(expect.arrayContaining(['SESSION_REVOKED', 'LOGOUT']));
    });
  });

  describe('New-Device Login Alert Hook & Audit Log (INV-908)', () => {
    it('fires NEW_DEVICE_LOGIN_ALERT hook and audit log ONLY on unseen device fingerprints and survives hook failure', async () => {
      const { repos, app, alerts } = createStage92Harness();

      // 1. Register on Device A -> first session ever, no new-device alert
      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .set('User-Agent', 'Known-Laptop/1.0')
        .set('X-Forwarded-For', '203.0.113.15')
        .send({
          email: 'alert.user@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Alert User',
        })
        .expect(201);
      const userId = (regRes.body as { user: { id: string } }).user.id;
      expect(alerts).toHaveLength(0);

      // 2. Login again from SAME device & /24 subnet -> no alert
      await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'Known-Laptop/1.0')
        .set('X-Forwarded-For', '203.0.113.22')
        .send({ email: 'alert.user@example.com', password: STRONG_PASSWORD })
        .expect(200);
      expect(alerts).toHaveLength(0);

      // 3. Login from UNSEEN device -> MUST fire hook + log NEW_DEVICE_LOGIN_ALERT
      await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'Brand-New-Phone/9.9')
        .set('X-Forwarded-For', '198.51.100.42')
        .send({ email: 'alert.user@example.com', password: STRONG_PASSWORD })
        .expect(200);

      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toEqual({
        userId,
        email: 'alert.user@example.com',
        deviceInfo: 'Brand-New-Phone/9.9',
        approxIp: '198.51.100.0/24',
        occurredAt: expect.any(String),
      });
      const alertAudits = repos
        .getSecurityAuditLogs(userId)
        .filter((l) => l.action === 'NEW_DEVICE_LOGIN_ALERT');
      expect(alertAudits).toHaveLength(1);

      // 4. Repeat login from that newly seen device -> no duplicate spam alert
      await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'Brand-New-Phone/9.9')
        .set('X-Forwarded-For', '198.51.100.99')
        .send({ email: 'alert.user@example.com', password: STRONG_PASSWORD })
        .expect(200);
      expect(alerts).toHaveLength(1);

      // 5. Hook throwing an exception must NOT fail login
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const failingHarness = createStage92Harness({
          securityAlertHook: () => {
            throw new Error('SMTP transport unavailable');
          },
        });
        await request(failingHarness.app)
          .post('/api/v1/auth/register')
          .set('User-Agent', 'Device-One/1.0')
          .send({
            email: 'resilient.user@example.com',
            password: STRONG_PASSWORD,
            display_name: 'Resilient User',
          })
          .expect(201);
        await request(failingHarness.app)
          .post('/api/v1/auth/login')
          .set('User-Agent', 'Device-Two/2.0')
          .send({ email: 'resilient.user@example.com', password: STRONG_PASSWORD })
          .expect(200);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('Step-Up Authentication Enforcement & POST /auth/step-up (INV-909)', () => {
    it('blocks stale sessions (>300s) with 403 STEP_UP_REQUIRED even after POST /refresh, and unlocks PATCH /password & DELETE /families/:id/leave after POST /step-up', async () => {
      const { env, repos, app, advanceSeconds, getNow } = createStage92Harness();

      // Register Owner & Partner
      const ownerReg = await request(app)
        .post('/api/v1/auth/register')
        .set('User-Agent', 'Owner-Browser/1.0')
        .send({
          email: 'stepup.owner@example.com',
          password: STRONG_PASSWORD,
          display_name: 'StepUp Owner',
        })
        .expect(201);
      const ownerId = (ownerReg.body as { user: { id: string } }).user.id;
      const ownerToken1 = (ownerReg.body as { access_token: string }).access_token;
      const ownerRt1 = extractRefreshCookie(ownerReg).token!;

      // Secondary session on another device (will be revoked when password rotates!)
      const ownerOtherLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'Owner-Other-Device/1.0')
        .send({ email: 'stepup.owner@example.com', password: STRONG_PASSWORD })
        .expect(200);
      const ownerOtherToken = (ownerOtherLogin.body as { access_token: string }).access_token;

      // Create a FAMILY workspace where Owner is sole member so DELETE /:workspaceId/leave is allowed
      const familyWs = repos.createWorkspace({
        name: 'StepUp Family HQ',
        type: 'FAMILY',
        ownerUserId: ownerId,
      });

      // Advance clock by 301 seconds -> session is STALE (> 300s), JWT still valid (< 900s)
      advanceSeconds(301);

      // 1. Stale session blocked on PATCH /auth/password -> 403 STEP_UP_REQUIRED
      const stalePwRes = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${ownerToken1}`)
        .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD });
      expect(stalePwRes.status).toBe(403);
      expect(stalePwRes.body).toEqual({
        error: IAM_ERROR_CODES.STEP_UP_REQUIRED,
        message: expect.any(String),
        max_age_seconds: 300,
      });

      // 2. Stale session blocked on DELETE /families/:workspaceId/leave -> 403 STEP_UP_REQUIRED
      const staleLeaveRes = await request(app)
        .delete(`/api/v1/families/${familyWs.id}/leave`)
        .set('Authorization', `Bearer ${ownerToken1}`);
      expect(staleLeaveRes.status).toBe(403);
      expect(staleLeaveRes.body).toEqual({
        error: IAM_ERROR_CODES.STEP_UP_REQUIRED,
        message: expect.any(String),
        max_age_seconds: 300,
      });

      // 3. Refreshing token MUST NOT extend step_up_verified_at!
      const refreshRes = await request(app)
        .post('/api/v1/auth/refresh')
        .set('User-Agent', 'Owner-Browser/1.0')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${ownerRt1}`)
        .send({})
        .expect(200);
      const refreshedToken = (refreshRes.body as { access_token: string }).access_token;

      // Protected routes MUST STILL return 403 STEP_UP_REQUIRED with the refreshed token!
      const stillStalePw = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${refreshedToken}`)
        .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD });
      expect(stillStalePw.status).toBe(403);
      expect((stillStalePw.body as { error: string }).error).toBe(IAM_ERROR_CODES.STEP_UP_REQUIRED);

      const stillStaleLeave = await request(app)
        .delete(`/api/v1/families/${familyWs.id}/leave`)
        .set('Authorization', `Bearer ${refreshedToken}`);
      expect(stillStaleLeave.status).toBe(403);
      expect((stillStaleLeave.body as { error: string }).error).toBe(
        IAM_ERROR_CODES.STEP_UP_REQUIRED,
      );

      // 4. Wrong password on POST /step-up -> 401 INVALID_CREDENTIALS
      const wrongStepUp = await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${refreshedToken}`)
        .send({ method: 'password', password: 'WrongPassword#2026' });
      expect(wrongStepUp.status).toBe(401);
      expect((wrongStepUp.body as { error: string }).error).toBe('INVALID_CREDENTIALS');

      // 5. Valid password on POST /step-up -> 200 OK with updated suat JWT + STEP_UP_VERIFIED audit
      const stepUpRes = await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${refreshedToken}`)
        .send({ method: 'password', password: STRONG_PASSWORD })
        .expect(200);

      const stepUpBody = stepUpRes.body as {
        step_up_verified: boolean;
        step_up_expires_in: number;
        access_token: string;
        token_type: string;
        expires_in: number;
      };
      expect(stepUpBody).toEqual({
        step_up_verified: true,
        step_up_expires_in: 300,
        access_token: expect.any(String),
        token_type: 'Bearer',
        expires_in: 900,
      });

      const stepUpClaims = verifyAccessToken(stepUpBody.access_token, {
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        nowSeconds: Math.floor(getNow().getTime() / 1_000),
      });
      expect(stepUpClaims.suat).toBe(Math.floor(getNow().getTime() / 1_000));
      expect(repos.getSecurityAuditLogs(ownerId).map((l) => l.action)).toContain(
        'STEP_UP_VERIFIED',
      );

      // 6. Unlocked DELETE /families/:workspaceId/leave now SUCCEEDS (200 OK)
      const leaveOk = await request(app)
        .delete(`/api/v1/families/${familyWs.id}/leave`)
        .set('Authorization', `Bearer ${stepUpBody.access_token}`)
        .expect(200);
      expect(leaveOk.body).toEqual({
        workspace_id: familyWs.id,
        user_id: ownerId,
        status: 'REVOKED',
      });

      // 7. Unlocked PATCH /auth/password now SUCCEEDS, rotates cookie & revokes other device session
      const pwOk = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${stepUpBody.access_token}`)
        .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD })
        .expect(200);
      const pwRotatedToken = (pwOk.body as { access_token: string }).access_token;
      expect(extractRefreshCookie(pwOk).token).not.toBeNull();

      // Other device session was revoked on password change
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${ownerOtherToken}`)
        .expect(401);

      // Fresh post-password-rotation token works immediately
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${pwRotatedToken}`)
        .expect(200);
    });

    it('supports POST /step-up via TOTP (with anti-replay), backup_code (single-use), email code, and injectable verifier', async () => {
      const { repos, cryptoService, app, advanceSeconds, getNow } = createStage92Harness();

      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'mfa.stepup@example.com',
          password: STRONG_PASSWORD,
          display_name: 'MFA StepUp User',
        })
        .expect(201);
      const userId = (regRes.body as { user: { id: string } }).user.id;
      const token = (regRes.body as { access_token: string }).access_token;

      // Enable TOTP + 1 backup code directly in iamRepo
      const encryptedSecret = cryptoService.encrypt(TEST_TOTP_SECRET_BASE32, `totp:${userId}`);
      await repos.iam.upsertPendingTotpMethod({ userId, secretEncrypted: encryptedSecret });
      const rawBackupCode = 'ABCD-EFGH';
      const backupHash = cryptoService.hashSecret(
        normalizeBackupCode(rawBackupCode),
        'backup_code',
      );
      await repos.iam.activateTotpAndReplaceBackupCodes({
        userId,
        matchedStep: 0,
        backupCodeHashes: [backupHash],
        ipHash: null,
      });

      // Advance 310s -> stale session
      advanceSeconds(310);

      // 1. TOTP step-up succeeds with valid RFC 6238 code
      const validTotp = computeTestTotpCode(TEST_TOTP_SECRET_BASE32, getNow().getTime());
      await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'totp', code: validTotp })
        .expect(200);

      // Replaying the EXACT same TOTP code in the same 30s step MUST fail (401 INVALID_MFA_CODE)
      const replayTotp = await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'totp', code: validTotp });
      expect(replayTotp.status).toBe(401);
      expect((replayTotp.body as { error: string }).error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

      // 2. Backup code step-up succeeds ONCE and rejects replay
      await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'backup_code', code: 'abcd-efgh' })
        .expect(200);

      const replayBackup = await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'backup_code', code: 'ABCD-EFGH' });
      expect(replayBackup.status).toBe(401);
      expect((replayBackup.body as { error: string }).error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

      // 3. Email step-up code succeeds ONCE and rejects replay
      const emailCode = '654321';
      await repos.iam.createEmailMfaCode({
        userId,
        codeHash: cryptoService.hashSecret(emailCode, 'email_code'),
        purpose: 'step_up',
        expiresAt: new Date(getNow().getTime() + 300_000).toISOString(),
        ipHash: null,
      });

      await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'email', code: emailCode })
        .expect(200);

      const replayEmail = await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'email', code: emailCode });
      expect(replayEmail.status).toBe(401);
      expect((replayEmail.body as { error: string }).error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

      // 4. Injectable verifyMfaForStepUp callback delegation
      const verifierCalls: string[] = [];
      const delegatedHarness = createStage92Harness({
        verifyMfaForStepUp: async ({ method, code }) => {
          verifierCalls.push(`${method}:${code}`);
          return code === '112233';
        },
      });
      const delReg = await request(delegatedHarness.app)
        .post('/api/v1/auth/register')
        .send({
          email: 'delegated@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Delegated User',
        })
        .expect(201);
      const delToken = (delReg.body as { access_token: string }).access_token;

      await request(delegatedHarness.app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${delToken}`)
        .send({ method: 'totp', code: '112233' })
        .expect(200);
      await request(delegatedHarness.app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${delToken}`)
        .send({ method: 'totp', code: '999999' })
        .expect(401);
      expect(verifierCalls).toEqual(['totp:112233', 'totp:999999']);
    });
  });

  describe('MFA Challenge Handoff on POST /auth/login & Single-Use verifyMfaChallengeToken', () => {
    it('returns canonical 200 MFA_REQUIRED envelope without setting refresh cookie when MFA is enabled, and consumes challenge token once', async () => {
      const { repos, cryptoService, sessionService, app } = createStage92Harness();

      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'mfa.login@example.com',
          password: STRONG_PASSWORD,
          display_name: 'MFA Login User',
        })
        .expect(201);
      const userId = (regRes.body as { user: { id: string } }).user.id;

      // Enable TOTP + backup codes
      await repos.iam.upsertPendingTotpMethod({
        userId,
        secretEncrypted: cryptoService.encrypt(TEST_TOTP_SECRET_BASE32, `totp:${userId}`),
      });
      await repos.iam.activateTotpAndReplaceBackupCodes({
        userId,
        matchedStep: 0,
        backupCodeHashes: [cryptoService.hashSecret('TEST1234', 'backup_code')],
        ipHash: null,
      });

      const loginRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'mfa.login@example.com', password: STRONG_PASSWORD })
        .expect(200);

      expect(loginRes.body).toEqual({
        mfa_required: true,
        error: IAM_ERROR_CODES.MFA_REQUIRED,
        mfa_challenge_token: expect.any(String),
        expires_in: 300,
        available_methods: ['totp', 'email', 'backup_code'],
      });
      // Must NOT set refresh cookie before MFA succeeds!
      expect(extractRefreshCookie(loginRes).token).toBeNull();

      const challengeToken = (loginRes.body as { mfa_challenge_token: string }).mfa_challenge_token;

      // Scoped MFA token MUST be rejected as Bearer token on requireAuth
      await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${challengeToken}`)
        .expect(401);

      // Non-consuming check succeeds
      const peek = await sessionService.verifyMfaChallengeToken(challengeToken);
      expect(peek.user.id).toBe(userId);
      expect(peek.claims.purpose).toBe('mfa_challenge');

      // Consuming check succeeds ONCE and rejects replay
      const consumed = await sessionService.verifyMfaChallengeToken(challengeToken, {
        consume: true,
      });
      expect(consumed.user.id).toBe(userId);

      await expect(
        sessionService.verifyMfaChallengeToken(challengeToken, { consume: true }),
      ).rejects.toMatchObject({
        status: 401,
        code: IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED,
      });
    });
  });

  describe('Rate Limiting on POST /auth/refresh & POST /auth/step-up', () => {
    it('enforces refreshIp and stepUpUser rate limits with 429 RATE_LIMIT_EXCEEDED and numeric Retry-After', async () => {
      const { app } = createStage92Harness({
        iamRateLimits: {
          refreshIp: { maxRequests: 2, windowMs: 60_000 },
          stepUpUser: { maxRequests: 2, windowMs: 60_000 },
          stepUpIp: { maxRequests: 10, windowMs: 60_000 },
        },
      });

      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'ratelimit.iam@example.com',
          password: STRONG_PASSWORD,
          display_name: 'RateLimit IAM',
        })
        .expect(201);
      const token = (regRes.body as { access_token: string }).access_token;

      // 2 refresh probes hit handler (401), 3rd hits 429
      await request(app).post('/api/v1/auth/refresh').send({}).expect(401);
      await request(app).post('/api/v1/auth/refresh').send({}).expect(401);
      const blockedRefresh = await request(app).post('/api/v1/auth/refresh').send({});
      expect(blockedRefresh.status).toBe(429);
      expect(blockedRefresh.body).toEqual({
        error: 'RATE_LIMIT_EXCEEDED',
        message: expect.any(String),
      });
      expect(blockedRefresh.headers['retry-after']).toMatch(/^\d+$/);

      // 2 step-up attempts hit handler (401), 3rd hits 429
      await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'password', password: 'WrongPassword#2026' })
        .expect(401);
      await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'password', password: 'WrongPassword#2026' })
        .expect(401);
      const blockedStepUp = await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'password', password: STRONG_PASSWORD });
      expect(blockedStepUp.status).toBe(429);
      expect(blockedStepUp.body).toEqual({
        error: 'RATE_LIMIT_EXCEEDED',
        message: expect.any(String),
      });
      expect(blockedStepUp.headers['retry-after']).toMatch(/^\d+$/);
    });
  });

  describe('Additional Security Edge Cases (Self-Revoke Cookie Clear, Production Secure Flag, Stateless JWT Step-Up & Passwordless Users)', () => {
    it('clears refresh cookie on self DELETE /sessions/:id, sets Secure in production, handles except_current/{} logout-all, and rejects passwordless step-up', async () => {
      // 1. Production mode sets Secure flag on refresh cookie & clears on self-DELETE
      const prodHarness = createStage92Harness({ nodeEnv: 'production' });
      const prodReg = await request(prodHarness.app)
        .post('/api/v1/auth/register')
        .send({
          email: 'prod.cookie@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Prod Cookie User',
        })
        .expect(201);
      const prodCookie = extractRefreshCookie(prodReg);
      expect(prodCookie.rawHeader).toContain('Secure');
      expect(prodCookie.rawHeader).toContain('HttpOnly');

      const prodToken = (prodReg.body as { access_token: string }).access_token;
      const prodSessionsRes = await request(prodHarness.app)
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${prodToken}`)
        .expect(200);
      const currentId = (
        prodSessionsRes.body as { sessions: Array<{ id: string; is_current: boolean }> }
      ).sessions[0]!.id;

      // Revoking CURRENT session clears refresh cookie and immediately rejects access token
      const selfDelRes = await request(prodHarness.app)
        .delete(`/api/v1/auth/sessions/${currentId}`)
        .set('Authorization', `Bearer ${prodToken}`)
        .expect(200);
      expect(extractRefreshCookie(selfDelRes).rawHeader).toContain('Max-Age=0');
      expect(extractRefreshCookie(selfDelRes).rawHeader).toContain('Secure');
      await request(prodHarness.app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${prodToken}`)
        .expect(401);

      // 2. Canonical Spec 09 logout-all (`except_current: true` and default `{}`)
      const { env, repos, app } = createStage92Harness();
      const reg = await request(app)
        .post('/api/v1/auth/register')
        .set('User-Agent', 'Dev-1')
        .send({
          email: 'spec09.logoutall@example.com',
          password: STRONG_PASSWORD,
          display_name: 'LogoutAll User',
        })
        .expect(201);
      const userId = (reg.body as { user: { id: string } }).user.id;
      const t1 = (reg.body as { access_token: string }).access_token;

      const login2 = await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'Dev-2')
        .send({ email: 'spec09.logoutall@example.com', password: STRONG_PASSWORD })
        .expect(200);
      const t2 = (login2.body as { access_token: string }).access_token;

      const exceptRes = await request(app)
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${t1}`)
        .send({ except_current: true })
        .expect(200);
      expect(exceptRes.body).toEqual({ revoked_count: 1, current_session_kept: true });
      await request(app).get('/api/v1/me').set('Authorization', `Bearer ${t2}`).expect(401);
      await request(app).get('/api/v1/me').set('Authorization', `Bearer ${t1}`).expect(200);

      // Default `{}` fails closed -> revokes ALL including current
      const defaultAllRes = await request(app)
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${t1}`)
        .send({})
        .expect(200);
      expect(defaultAllRes.body).toEqual({ revoked_count: 1, current_session_kept: false });
      await request(app).get('/api/v1/me').set('Authorization', `Bearer ${t1}`).expect(401);

      // 3. Legacy JWT without sid or suat rejected with 403 STEP_UP_REQUIRED on protected route
      const legacyNoSuat = signAccessToken({
        userId,
        tokenVersion: 2,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: 900,
      });
      const legacyStepUpBlocked = await request(app)
        .patch('/api/v1/auth/password')
        .set('Authorization', `Bearer ${legacyNoSuat}`)
        .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD });
      expect(legacyStepUpBlocked.status).toBe(403);
      expect(legacyStepUpBlocked.body).toEqual({
        error: IAM_ERROR_CODES.STEP_UP_REQUIRED,
        message: expect.any(String),
        max_age_seconds: 300,
      });

      // 4. Passwordless OAuth user attempting password step-up gets 401 INVALID_CREDENTIALS
      const oauthUser = await repos.iam.registerOAuthUserWithPersonalWorkspace({
        provider: 'google',
        providerUserId: 'google-sub-stepup-test',
        email: 'oauth.only@example.com',
        emailVerified: true,
        displayName: 'OAuth Only',
        allowPublicRegistration: true,
        ipHash: null,
      });
      const oauthToken = signAccessToken({
        userId: oauthUser.user.id,
        tokenVersion: oauthUser.user.tokenVersion,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: 900,
      });
      const oauthStepUpRes = await request(app)
        .post('/api/v1/auth/step-up')
        .set('Authorization', `Bearer ${oauthToken}`)
        .send({ method: 'password', password: STRONG_PASSWORD });
      expect(oauthStepUpRes.status).toBe(401);
      expect((oauthStepUpRes.body as { error: string }).error).toBe('INVALID_CREDENTIALS');
    });
  });
});
