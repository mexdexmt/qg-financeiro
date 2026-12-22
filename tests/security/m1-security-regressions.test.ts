import crypto from 'node:crypto';
import request from 'supertest';
import { ZodError } from 'zod';
import { createApp } from '../../src/app';
import { loadEnv, parseJwtTtlToSeconds } from '../../src/config/env';
import { SlidingWindowRateLimiter } from '../../src/middleware/rate-limit';
import { createInMemoryM1Repositories } from '../../src/repositories/in-memory-m1-repository';
import {
  JwtVerificationError,
  signAccessToken,
  verifyAccessToken,
} from '../../src/security/jwt';
import { hashPassword, verifyPassword } from '../../src/security/password';

const STRONG_PASSWORD = 'StrongBankingPassword#2026';
const TEST_JWT_SECRET = 'SecurityRegressionSecretKey!0123456789abcdef';
const TEST_JWT_ISSUER = 'qg-financeiro';
const TEST_JWT_AUDIENCE = 'qg-financeiro-api';

function signCustomHs256Jwt(
  payload: Record<string, unknown>,
  secret: string,
  header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' },
): string {
  const headerSegment = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const payloadSegment = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signatureSegment = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest('base64url');
  return `${signingInput}.${signatureSegment}`;
}

function expectZodPathFailure(fn: () => unknown, expectedField: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err: unknown) {
    caught = err;
  }

  expect(caught).toBeInstanceOf(ZodError);
  const zodErr = caught as ZodError;
  expect(zodErr.issues.map((issue) => issue.path.join('.'))).toContain(expectedField);
}

describe('M1 Security Regression Suite (QG-SEC-021..QG-SEC-026)', () => {
  describe('QG-SEC-021 — Rate-Limiter Short-Circuit, Key Bounding & Fail-Closed Eviction', () => {
    it('short-circuits on blocked loginIp so an attacker IP cannot exhaust a victim loginEmail bucket', async () => {
      const env = loadEnv({
        NODE_ENV: 'test',
        TRUST_PROXY_HOPS: '1',
        ALLOW_PUBLIC_REGISTRATION: 'true',
        JWT_SECRET: TEST_JWT_SECRET,
      });
      const repos = createInMemoryM1Repositories();
      const app = createApp({
        env,
        repositories: repos,
        rateLimits: {
          register: { maxRequests: 20, windowMs: 60_000 },
          loginIp: { maxRequests: 2, windowMs: 60_000 },
          loginEmail: { maxRequests: 2, windowMs: 60_000 },
        },
      });

      await request(app)
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '198.51.100.25')
        .send({
          email: 'victim@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Legitimate Victim',
        })
        .expect(201);

      // Exhaust attacker IP's loginIp bucket (2/2) using decoy emails
      await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ email: 'decoy1@example.com', password: 'WrongPassword1234' })
        .expect(401);
      await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ email: 'decoy2@example.com', password: 'WrongPassword1234' })
        .expect(401);

      // Blocked attacker IP hammers victim's email 5 times -> all 429, MUST NOT touch loginEmail bucket
      for (let i = 0; i < 5; i += 1) {
        const blocked = await request(app)
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', '203.0.113.10')
          .send({ email: 'victim@example.com', password: 'WrongPassword1234' });
        expect(blocked.status).toBe(429);
        expect((blocked.body as { error: string }).error).toBe('RATE_LIMIT_EXCEEDED');
      }

      // Victim logging in from their own IP MUST still succeed with 200 OK
      const victimLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.25')
        .send({ email: 'victim@example.com', password: STRONG_PASSWORD });
      expect(victimLogin.status).toBe(200);
      expect(typeof (victimLogin.body as { access_token: string }).access_token).toBe('string');
    });

    it('skips oversized (>254 char) emails before loginEmail bucket allocation so maxKeys capacity is not poisoned', async () => {
      const env = loadEnv({
        NODE_ENV: 'test',
        ALLOW_PUBLIC_REGISTRATION: 'true',
        JWT_SECRET: TEST_JWT_SECRET,
      });
      const repos = createInMemoryM1Repositories();
      const app = createApp({
        env,
        repositories: repos,
        rateLimits: {
          register: { maxRequests: 20, windowMs: 60_000 },
          loginIp: { maxRequests: 20, windowMs: 60_000 },
          // Capacity of 1 key: if oversized email populated loginEmail, legit user would fail closed (429)
          loginEmail: { maxRequests: 2, windowMs: 60_000, maxKeys: 1 },
        },
      });

      await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'legit@example.com',
          password: STRONG_PASSWORD,
          display_name: 'Legit User',
        })
        .expect(201);

      const oversizedEmail = `${'a'.repeat(300)}@example.com`;
      expect(oversizedEmail.length).toBeGreaterThan(254);

      for (let i = 0; i < 3; i += 1) {
        const res = await request(app)
          .post('/api/v1/auth/login')
          .send({ email: oversizedEmail, password: 'WrongPassword1234' });
        expect(res.status).toBe(400);
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
      }

      // Because oversized emails never populated loginEmail, the single slot remains free for legit@example.com
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'legit@example.com', password: STRONG_PASSWORD })
        .expect(200);
    });

    it('fails closed (429) at maxKeys capacity without evicting active blocked buckets, and recovers after window expiry', () => {
      const limiter = new SlidingWindowRateLimiter({
        maxRequests: 2,
        windowMs: 10_000,
        maxKeys: 2,
      });

      // Saturate key-a (blocked) and populate key-b -> hits maxKeys === 2
      expect(limiter.consume('key-a', 1_000).allowed).toBe(true);
      expect(limiter.consume('key-a', 1_001).allowed).toBe(true);
      expect(limiter.consume('key-a', 1_002).allowed).toBe(false);
      expect(limiter.consume('key-b', 1_003).allowed).toBe(true);
      expect(limiter.trackedKeyCount).toBe(2);

      // New key-c MUST fail closed while active buckets saturate maxKeys
      const saturated = limiter.consume('key-c', 1_004);
      expect(saturated.allowed).toBe(false);
      expect(saturated.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(limiter.trackedKeyCount).toBe(2);

      // Active blocked key-a MUST still be blocked (no FIFO eviction bypass)
      expect(limiter.consume('key-a', 1_005).allowed).toBe(false);

      // Once window expires (t = 12_000 > 1_003 + 10_000), expired keys are swept and key-c is allowed
      const recovered = limiter.consume('key-c', 12_000);
      expect(recovered.allowed).toBe(true);
      expect(limiter.trackedKeyCount).toBe(1);
    });
  });

  describe('QG-SEC-022 — Pre-Auth IP Throttle Ahead of requireAuth', () => {
    it('blocks repeated revoked-JWT requests with 429 before invoking authRepo.findUserAuthStateById()', async () => {
      const env = loadEnv({
        NODE_ENV: 'test',
        ALLOW_PUBLIC_REGISTRATION: 'true',
        JWT_SECRET: TEST_JWT_SECRET,
      });
      const repos = createInMemoryM1Repositories();
      const findAuthStateSpy = jest.spyOn(repos.auth, 'findUserAuthStateById');

      const app = createApp({
        env,
        repositories: repos,
        rateLimits: {
          preAuthIp: { maxRequests: 3, windowMs: 60_000 },
          api: { maxRequests: 100, windowMs: 60_000 },
        },
      });

      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'preauth.user@example.com',
          password: STRONG_PASSWORD,
          display_name: 'PreAuth User',
        })
        .expect(201);

      const { access_token: revokedToken, user } = regRes.body as {
        access_token: string;
        user: { id: string };
      };
      repos.incrementUserTokenVersion(user.id);
      findAuthStateSpy.mockClear();

      // First 3 requests pass preAuthIp limiter and fail at requireAuth (hitting DB check 3 times)
      for (let i = 0; i < 3; i += 1) {
        await request(app)
          .get('/api/v1/workspaces/me')
          .set('Authorization', `Bearer ${revokedToken}`)
          .expect(401);
      }
      expect(findAuthStateSpy).toHaveBeenCalledTimes(3);

      // 4th request hits preAuthIp -> 429 RATE_LIMIT_EXCEEDED without touching DB!
      const throttledWorkspaces = await request(app)
        .get('/api/v1/workspaces/me')
        .set('Authorization', `Bearer ${revokedToken}`);
      expect(throttledWorkspaces.status).toBe(429);
      expect(throttledWorkspaces.body).toEqual({
        error: 'RATE_LIMIT_EXCEEDED',
        message: expect.any(String),
      });
      expect(throttledWorkspaces.headers['retry-after']).toMatch(/^\d+$/);
      expect(findAuthStateSpy).toHaveBeenCalledTimes(3);

      // Shared preAuthIp limiter also shields /api/v1/accounts without hitting DB
      const throttledAccounts = await request(app)
        .get('/api/v1/accounts')
        .set('Authorization', `Bearer ${revokedToken}`);
      expect(throttledAccounts.status).toBe(429);
      expect(findAuthStateSpy).toHaveBeenCalledTimes(3);
    });
  });

  describe('QG-SEC-023 — Unified JWT_ACCESS_TTL & JWT_ACCESS_TTL_SECONDS', () => {
    it('derives JWT_ACCESS_TTL_SECONDS from JWT_ACCESS_TTL and supports consistent pairs', () => {
      const env5m = loadEnv({ NODE_ENV: 'test', JWT_ACCESS_TTL: '5m' });
      expect(env5m.JWT_ACCESS_TTL).toBe('5m');
      expect(env5m.JWT_ACCESS_TTL_SECONDS).toBe(300);

      const envMin = loadEnv({ NODE_ENV: 'test', JWT_ACCESS_TTL: '60s' });
      expect(envMin.JWT_ACCESS_TTL_SECONDS).toBe(60);

      const envMax = loadEnv({ NODE_ENV: 'test', JWT_ACCESS_TTL: '1h' });
      expect(envMax.JWT_ACCESS_TTL_SECONDS).toBe(3_600);

      const envMatchingPair = loadEnv({
        NODE_ENV: 'test',
        JWT_ACCESS_TTL: '5m',
        JWT_ACCESS_TTL_SECONDS: '300',
      });
      expect(envMatchingPair.JWT_ACCESS_TTL_SECONDS).toBe(300);

      const envSecondsOnly = loadEnv({ NODE_ENV: 'test', JWT_ACCESS_TTL_SECONDS: '300' });
      expect(envSecondsOnly.JWT_ACCESS_TTL).toBe('300s');
      expect(envSecondsOnly.JWT_ACCESS_TTL_SECONDS).toBe(300);

      expect(parseJwtTtlToSeconds('5m')).toBe(300);
      expect(parseJwtTtlToSeconds('0s')).toBeNull();
      expect(parseJwtTtlToSeconds('not-a-ttl')).toBeNull();
    });

    it('rejects out-of-bounds TTLs (365d, 30s) and conflicting JWT_ACCESS_TTL vs JWT_ACCESS_TTL_SECONDS', () => {
      expectZodPathFailure(
        () => loadEnv({ NODE_ENV: 'test', JWT_ACCESS_TTL: '365d' }),
        'JWT_ACCESS_TTL',
      );
      expectZodPathFailure(
        () => loadEnv({ NODE_ENV: 'test', JWT_ACCESS_TTL: '30s' }),
        'JWT_ACCESS_TTL',
      );
      expectZodPathFailure(
        () => loadEnv({ NODE_ENV: 'test', JWT_ACCESS_TTL: '15minutes' }),
        'JWT_ACCESS_TTL',
      );
      expectZodPathFailure(
        () =>
          loadEnv({
            NODE_ENV: 'test',
            JWT_ACCESS_TTL: '5m',
            JWT_ACCESS_TTL_SECONDS: '900',
          }),
        'JWT_ACCESS_TTL_SECONDS',
      );
    });
  });

  describe('QG-SEC-025 — Scrypt Parameter Bounds & Hard Memory Ceiling', () => {
    const validSaltHex = '00112233445566778899aabbccddeeff';
    const validHashHex = 'aa'.repeat(64);

    it.each([
      ['N=1048576 (exceeds MAX_SCRYPT_N)', `scrypt$1048576$8$1$${validSaltHex}$${validHashHex}`],
      ['N=262144 (exceeds MAX_SCRYPT_N)', `scrypt$262144$8$1$${validSaltHex}$${validHashHex}`],
      ['N=8192 (below MIN_SCRYPT_N)', `scrypt$8192$8$1$${validSaltHex}$${validHashHex}`],
      ['non-power-of-two N=65537', `scrypt$65537$8$1$${validSaltHex}$${validHashHex}`],
      ['huge r=64 (exceeds MAX_SCRYPT_R)', `scrypt$65536$64$1$${validSaltHex}$${validHashHex}`],
      ['N=131072, r=16 (hits 256 MiB ceiling)', `scrypt$131072$16$1$${validSaltHex}$${validHashHex}`],
      ['p=8 (exceeds MAX_SCRYPT_P)', `scrypt$65536$8$8$${validSaltHex}$${validHashHex}`],
      ['oversized saltHex (>128 hex chars)', `scrypt$65536$8$1$${'ab'.repeat(80)}$${validHashHex}`],
      ['oversized hashHex (>256 hex chars)', `scrypt$65536$8$1$${validSaltHex}$${'cd'.repeat(140)}`],
    ])('safely rejects crafted scrypt hash (%s) returning false without throwing/OOMing', async (_label, craftedHash) => {
      await expect(verifyPassword(STRONG_PASSWORD, craftedHash)).resolves.toBe(false);
    });

    it('still hashes and verifies legitimate passwords cleanly', async () => {
      const hashed = await hashPassword(STRONG_PASSWORD);
      await expect(verifyPassword(STRONG_PASSWORD, hashed)).resolves.toBe(true);
      await expect(verifyPassword('WrongPassword#2026', hashed)).resolves.toBe(false);
    });
  });

  describe('QG-SEC-026 — Strict Canonical HS256 JWT Signature, nbf & UUID sub Validation', () => {
    const validUserId = '11111111-1111-4111-8111-111111111111';
    const nowSeconds = 1_800_000_000;

    it('rejects non-canonical signature padding, wrong length, and trailing-bit malleable signatures', () => {
      const validToken = signAccessToken({
        userId: validUserId,
        tokenVersion: 1,
        secret: TEST_JWT_SECRET,
        issuer: TEST_JWT_ISSUER,
        audience: TEST_JWT_AUDIENCE,
        ttlSeconds: 900,
        nowSeconds,
      });

      const verifyOpts = {
        secret: TEST_JWT_SECRET,
        issuer: TEST_JWT_ISSUER,
        audience: TEST_JWT_AUDIENCE,
        nowSeconds,
      };

      // Sanity check: unmodified canonical token passes
      expect(verifyAccessToken(validToken, verifyOpts).sub).toBe(validUserId);

      // 1. Padded signature (`=`) rejected
      expect(() => verifyAccessToken(`${validToken}=`, verifyOpts)).toThrow(JwtVerificationError);

      // 2. Truncated (42-char) and overlong (44-char) signatures rejected
      const [h, p, sig] = validToken.split('.');
      if (h === undefined || p === undefined || sig === undefined) {
        throw new Error('Expected 3 JWT segments');
      }
      expect(sig).toHaveLength(43);
      expect(() => verifyAccessToken(`${h}.${p}.${sig.slice(0, 42)}`, verifyOpts)).toThrow(
        JwtVerificationError,
      );
      expect(() => verifyAccessToken(`${h}.${p}.${sig}A`, verifyOpts)).toThrow(
        JwtVerificationError,
      );

      // 3. Trailing-bit base64url malleability: flip bit 0 of the 43rd character.
      //    Decodes to the EXACT same 32 raw bytes, so only canonical string-level checks reject it!
      const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const lastChar = sig[42];
      if (lastChar === undefined) {
        throw new Error('Missing final signature character');
      }
      const lastIdx = b64Alphabet.indexOf(lastChar);
      const malleableChar = b64Alphabet[lastIdx ^ 1];
      if (malleableChar === undefined) {
        throw new Error('Unable to build malleable signature character');
      }
      const malleableSig = `${sig.slice(0, 42)}${malleableChar}`;
      expect(malleableSig).not.toBe(sig);
      expect(
        Buffer.from(malleableSig, 'base64url').equals(Buffer.from(sig, 'base64url')),
      ).toBe(true);

      expect(() => verifyAccessToken(`${h}.${p}.${malleableSig}`, verifyOpts)).toThrow(
        JwtVerificationError,
      );
    });

    it('rejects future nbf (>60s skew) and malformed nbf, while accepting valid nbf within skew', () => {
      const verifyOpts = {
        secret: TEST_JWT_SECRET,
        issuer: TEST_JWT_ISSUER,
        audience: TEST_JWT_AUDIENCE,
        nowSeconds,
      };

      const futureNbfToken = signCustomHs256Jwt(
        {
          sub: validUserId,
          ver: 1,
          iss: TEST_JWT_ISSUER,
          aud: TEST_JWT_AUDIENCE,
          iat: nowSeconds,
          exp: nowSeconds + 900,
          nbf: nowSeconds + 120,
          jti: crypto.randomUUID(),
        },
        TEST_JWT_SECRET,
      );
      expect(() => verifyAccessToken(futureNbfToken, verifyOpts)).toThrow(JwtVerificationError);

      const badTypeNbfToken = signCustomHs256Jwt(
        {
          sub: validUserId,
          ver: 1,
          iss: TEST_JWT_ISSUER,
          aud: TEST_JWT_AUDIENCE,
          iat: nowSeconds,
          exp: nowSeconds + 900,
          nbf: '2026-01-01',
          jti: crypto.randomUUID(),
        },
        TEST_JWT_SECRET,
      );
      expect(() => verifyAccessToken(badTypeNbfToken, verifyOpts)).toThrow(JwtVerificationError);

      const validSkewNbfToken = signCustomHs256Jwt(
        {
          sub: validUserId,
          ver: 1,
          iss: TEST_JWT_ISSUER,
          aud: TEST_JWT_AUDIENCE,
          iat: nowSeconds,
          exp: nowSeconds + 900,
          nbf: nowSeconds + 30,
          jti: crypto.randomUUID(),
        },
        TEST_JWT_SECRET,
      );
      expect(verifyAccessToken(validSkewNbfToken, verifyOpts).sub).toBe(validUserId);
    });

    it.each([
      ['plain text', 'not-a-uuid'],
      ['numeric string', '12345'],
      ['SQL injection payload', "' OR 1=1 --"],
    ])('rejects non-UUID sub claim (%s) with JwtVerificationError', (_label, badSub) => {
      const token = signCustomHs256Jwt(
        {
          sub: badSub,
          ver: 1,
          iss: TEST_JWT_ISSUER,
          aud: TEST_JWT_AUDIENCE,
          iat: nowSeconds,
          exp: nowSeconds + 900,
          jti: crypto.randomUUID(),
        },
        TEST_JWT_SECRET,
      );

      expect(() =>
        verifyAccessToken(token, {
          secret: TEST_JWT_SECRET,
          issuer: TEST_JWT_ISSUER,
          audience: TEST_JWT_AUDIENCE,
          nowSeconds,
        }),
      ).toThrow(JwtVerificationError);
    });
  });
});
