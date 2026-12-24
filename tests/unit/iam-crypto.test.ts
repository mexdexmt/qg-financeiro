import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import { loadEnv, parseIamEncryptionKey } from '../../src/config/env';
import {
  DEFAULT_IAM_RATE_LIMITS,
  IAM_ERROR_CODES,
  resolveIamRateLimitSettings,
} from '../../src/domain/iam-errors';
import { HttpError } from '../../src/http/errors';
import { createInMemoryM1Repositories } from '../../src/repositories/in-memory-m1-repository';
import { REFRESH_COOKIE_NAME } from '../../src/repositories/m8-iam-types';
import {
  anonymizeClientIp,
  anonymizeIpAddress,
  buildClearRefreshCookieHeader,
  buildRefreshCookieHeader,
  computeDeviceFingerprintHash,
  constantTimeEqualStrings,
  createIamCryptoService,
  formatDeviceInfo,
  generateBackupCodes,
  generateNumericCode,
  generateOpaqueToken,
  IamCryptoError,
  normalizeBackupCode,
  parseCookieHeader,
  parseEncryptionKey,
  type SecretHashDomain,
} from '../../src/security/crypto.service';

const PROD_KEY_HEX = '7c4e91b2a8f5036d2e4a7c9b1f0e3d5a8b6c4e2f1a9d7c5b3e0f8a6d4c2b1e9f';
const ALT_KEY_HEX = '1a2b3c4d5e6f708192a3b4c5d6e7f809102132435465768798a9bacbdcedfe0f';

const VALID_PROD_ENV: Readonly<NodeJS.ProcessEnv> = {
  NODE_ENV: 'production',
  HOST: '0.0.0.0',
  PORT: '8080',
  TRUST_PROXY_HOPS: '1',
  DATABASE_URL: 'postgresql://qg_prod_app:S3cur3_Pr0d-Pass9876@db.internal:5432/qg_financeiro',
  DATABASE_SSL: 'true',
  DATABASE_STATEMENT_TIMEOUT_MS: '5000',
  CORS_ORIGIN: 'https://app.qgfinanceiro.com',
  JWT_SECRET: 'K9#mP2$vL8@nQ5!xR7%tW4^yB6&zC3*fH1',
  JWT_ACCESS_TTL: '15m',
  IAM_ENCRYPTION_KEY: PROD_KEY_HEX,
};

function expectZodPathFailure(fn: () => unknown, expectedField: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err: unknown) {
    caught = err;
  }

  expect(caught).toBeInstanceOf(ZodError);
  const zodErr = caught as ZodError;
  const issuePaths = zodErr.issues.map((issue) => issue.path.join('.'));
  expect(issuePaths).toContain(expectedField);
}

describe('Stage 9.1 — IAM Cryptography, Env Hardening, Error Codes & Foundation Contracts', () => {
  describe('AES-256-GCM Authenticated Encryption & AAD Binding (INV-901)', () => {
    it('round-trips UTF-8 plaintexts with and without AAD and generates unique IVs', () => {
      const cryptoSvc = createIamCryptoService(PROD_KEY_HEX);
      const totpSecret = 'JBSWY3DPEHPK3PXP234567ABCDEF';
      const aad = 'totp:550e8400-e29b-41d4-a716-446655440000';

      const ct1 = cryptoSvc.encrypt(totpSecret, aad);
      const ct2 = cryptoSvc.encrypt(totpSecret, aad);

      expect(ct1).not.toBe(ct2);
      expect(ct1.startsWith('v1:')).toBe(true);
      expect(ct1.split(':')).toHaveLength(4);
      expect(ct1).not.toContain(totpSecret);

      expect(cryptoSvc.decrypt(ct1, aad)).toBe(totpSecret);
      expect(cryptoSvc.decrypt(ct2, aad)).toBe(totpSecret);

      // Empty plaintext & multi-byte Unicode without AAD
      const emptyCt = cryptoSvc.encrypt('');
      expect(cryptoSvc.decrypt(emptyCt)).toBe('');

      const unicodeSecret = 'QG Bank — Segredo 🔐 2026';
      const unicodeCt = cryptoSvc.encrypt(unicodeSecret);
      expect(cryptoSvc.decrypt(unicodeCt)).toBe(unicodeSecret);
    });

    it('supports identical 32-byte key across hex, base64, and base64url encodings', () => {
      const rawBytes = Buffer.from(PROD_KEY_HEX, 'hex');
      const keyBase64 = rawBytes.toString('base64');
      const keyBase64Url = rawBytes.toString('base64url');

      const svcHex = createIamCryptoService(PROD_KEY_HEX);
      const svcB64 = createIamCryptoService(keyBase64);
      const svcB64Url = createIamCryptoService(keyBase64Url);

      const ct = svcHex.encrypt('cross-encoding-secret', 'oauth_pkce:google');
      expect(svcB64.decrypt(ct, 'oauth_pkce:google')).toBe('cross-encoding-secret');
      expect(svcB64Url.decrypt(ct, 'oauth_pkce:google')).toBe('cross-encoding-secret');
    });

    it('fails closed with IamCryptoError on tampered IV, tag, ciphertext, version, key, or AAD mismatch', () => {
      const cryptoSvc = createIamCryptoService(PROD_KEY_HEX);
      const otherSvc = createIamCryptoService(ALT_KEY_HEX);
      const aad = 'totp:user-a';
      const ct = cryptoSvc.encrypt('SENSITIVE_TOTP_SEED', aad);
      const [version, ivB64, tagB64, bodyB64] = ct.split(':') as [string, string, string, string];

      const flipFirstByte = (b64url: string): string => {
        const buf = Buffer.from(b64url, 'base64url');
        buf[0] = (buf[0]! ^ 0xff) & 0xff;
        return buf.toString('base64url');
      };

      // Tampered IV
      expect(() => cryptoSvc.decrypt(`${version}:${flipFirstByte(ivB64)}:${tagB64}:${bodyB64}`, aad)).toThrow(
        IamCryptoError,
      );
      // Tampered GCM Auth Tag
      expect(() => cryptoSvc.decrypt(`${version}:${ivB64}:${flipFirstByte(tagB64)}:${bodyB64}`, aad)).toThrow(
        IamCryptoError,
      );
      // Tampered Ciphertext
      expect(() => cryptoSvc.decrypt(`${version}:${ivB64}:${tagB64}:${flipFirstByte(bodyB64)}`, aad)).toThrow(
        IamCryptoError,
      );
      // Wrong version
      expect(() => cryptoSvc.decrypt(`v2:${ivB64}:${tagB64}:${bodyB64}`, aad)).toThrow(
        IamCryptoError,
      );
      // Malformed structure
      expect(() => cryptoSvc.decrypt('v1:only-two-parts', aad)).toThrow(IamCryptoError);
      expect(() => cryptoSvc.decrypt('', aad)).toThrow(IamCryptoError);
      // Wrong key
      expect(() => otherSvc.decrypt(ct, aad)).toThrow(IamCryptoError);
      // Cross-user AAD transplantation blocked
      expect(() => cryptoSvc.decrypt(ct, 'totp:user-b')).toThrow(IamCryptoError);
      expect(() => cryptoSvc.decrypt(ct)).toThrow(IamCryptoError);
      // No-AAD ciphertext cannot be decrypted with empty-string AAD
      const noAadCt = cryptoSvc.encrypt('plain-secret');
      expect(() => cryptoSvc.decrypt(noAadCt, '')).toThrow(IamCryptoError);
    });

    it('rejects malformed or non-32-byte encryption keys cleanly', () => {
      expect(() => parseEncryptionKey('')).toThrow(IamCryptoError);
      expect(() => parseEncryptionKey('abcd')).toThrow(IamCryptoError);
      expect(() => parseEncryptionKey(crypto.randomBytes(31).toString('hex'))).toThrow(IamCryptoError);
      expect(() => parseEncryptionKey(crypto.randomBytes(33).toString('hex'))).toThrow(IamCryptoError);
      expect(() => parseEncryptionKey(crypto.randomBytes(16).toString('base64'))).toThrow(IamCryptoError);
      expect(parseIamEncryptionKey('not valid key with spaces')).toBeNull();
    });
  });

  describe('HKDF Domain Separation & Peppered HMAC-SHA256 Hashing (INV-902)', () => {
    it('produces distinct 64-hex hashes across every SecretHashDomain and verifies in constant time', () => {
      const cryptoSvc = createIamCryptoService(PROD_KEY_HEX);
      const otherSvc = createIamCryptoService(ALT_KEY_HEX);
      const domains: readonly SecretHashDomain[] = [
        'refresh_token',
        'backup_code',
        'email_code',
        'oauth_state',
        'oauth_nonce',
        'webauthn_challenge',
      ];

      const hashes = new Set<string>();
      for (const domain of domains) {
        const hash = cryptoSvc.hashSecret('shared-token-value', domain);
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
        hashes.add(hash);

        expect(cryptoSvc.verifyHashedSecret('shared-token-value', hash, domain)).toBe(true);
        expect(cryptoSvc.verifyHashedSecret('wrong-token-value', hash, domain)).toBe(false);
        expect(otherSvc.verifyHashedSecret('shared-token-value', hash, domain)).toBe(false);
      }

      // All 6 domains yield strictly unique digests
      expect(hashes.size).toBe(domains.length);

      // Cross-domain verification must fail
      const refreshHash = cryptoSvc.hashSecret('shared-token-value', 'refresh_token');
      expect(cryptoSvc.verifyHashedSecret('shared-token-value', refreshHash, 'backup_code')).toBe(false);
      // Malformed expected hash must fail without throwing
      expect(cryptoSvc.verifyHashedSecret('shared-token-value', 'not-a-sha256-hex', 'refresh_token')).toBe(false);
      expect(cryptoSvc.verifyHashedSecret('shared-token-value', refreshHash.toUpperCase(), 'refresh_token')).toBe(false);
    });
  });

  describe('Scoped Ephemeral Challenge Tokens (`mfa_challenge_token`)', () => {
    it('signs, verifies, and rejects expired/tampered/cross-key scoped tokens', () => {
      const cryptoSvc = createIamCryptoService(PROD_KEY_HEX);
      const otherSvc = createIamCryptoService(ALT_KEY_HEX);
      const nowSec = 1_750_000_000;

      const token = cryptoSvc.signScopedToken({
        purpose: 'mfa_challenge',
        userId: '550e8400-e29b-41d4-a716-446655440000',
        tokenVersion: 3,
        challengeId: '660e8400-e29b-41d4-a716-446655440001',
        ttlSeconds: 300,
        methods: ['totp', 'email', 'backup_code'],
        nowSeconds: nowSec,
      });

      expect(token.startsWith('v1.')).toBe(true);
      const verified = cryptoSvc.verifyScopedToken(token, 'mfa_challenge', nowSec + 100);
      expect(verified).toEqual({
        purpose: 'mfa_challenge',
        sub: '550e8400-e29b-41d4-a716-446655440000',
        ver: 3,
        jti: '660e8400-e29b-41d4-a716-446655440001',
        iat: nowSec,
        exp: nowSec + 300,
        methods: ['totp', 'email', 'backup_code'],
      });

      // Expired
      expect(() => cryptoSvc.verifyScopedToken(token, 'mfa_challenge', nowSec + 300)).toThrow(
        IamCryptoError,
      );
      // Issued too far in the future
      expect(() => cryptoSvc.verifyScopedToken(token, 'mfa_challenge', nowSec - 120)).toThrow(
        IamCryptoError,
      );
      // Wrong key
      expect(() => otherSvc.verifyScopedToken(token, 'mfa_challenge', nowSec + 10)).toThrow(
        IamCryptoError,
      );
      // Tampered payload
      const parts = token.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify({ ...verified, sub: 'attacker-uuid' }),
        'utf8',
      ).toString('base64url');
      expect(() =>
        cryptoSvc.verifyScopedToken(`v1.${tamperedPayload}.${parts[2]}`, 'mfa_challenge', nowSec + 10),
      ).toThrow(IamCryptoError);
    });
  });

  describe('CSPRNG Helpers, IP Anonymization (/24 & /48), Device Info & Refresh Cookies', () => {
    it('generates opaque tokens, numeric codes, and unambiguous backup codes', () => {
      const t1 = generateOpaqueToken();
      const t2 = generateOpaqueToken();
      expect(t1).not.toBe(t2);
      expect(t1).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const code = generateNumericCode(6);
      expect(code).toMatch(/^\d{6}$/);

      const codes = generateBackupCodes(8);
      expect(codes).toHaveLength(8);
      expect(new Set(codes).size).toBe(8);
      for (const c of codes) {
        expect(c).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
      }

      expect(normalizeBackupCode('  ab34-cd56 ')).toBe('AB34CD56');
      expect(normalizeBackupCode('ab 34 _ cd 56')).toBe('AB34CD56');

      expect(constantTimeEqualStrings('alpha', 'alpha')).toBe(true);
      expect(constantTimeEqualStrings('alpha', 'alphb')).toBe(false);
      expect(constantTimeEqualStrings('alpha', 'alpha-longer')).toBe(false);
    });

    it('anonymizes IPv4 to /24, IPv4-mapped IPv6 to /24, and IPv6 to /48', () => {
      expect(anonymizeIpAddress).toBe(anonymizeClientIp);
      expect(anonymizeClientIp('203.0.113.45')).toBe('203.0.113.0/24');
      expect(anonymizeClientIp('10.20.30.255')).toBe('10.20.30.0/24');
      expect(anonymizeClientIp('::ffff:192.168.42.99')).toBe('192.168.42.0/24');
      expect(anonymizeClientIp('2001:db8:85a3:1234::8a2e:370:7334')).toBe('2001:db8:85a3::/48');
      expect(anonymizeClientIp('2001:0db8:0001:abcd:ef01:2345:6789:abcd')).toBe('2001:db8:1::/48');
      expect(anonymizeClientIp('fe80::1ff:fe23:4567:890a%eth0')).toBe('fe80::/48');
      expect(anonymizeClientIp('::1')).toBe('::/48');
      expect(anonymizeClientIp(null)).toBeNull();
      expect(anonymizeClientIp(undefined)).toBeNull();
      expect(anonymizeClientIp('unknown')).toBeNull();
      expect(anonymizeClientIp('not-an-ip')).toBeNull();
    });

    it('sanitizes device info, fingerprints devices, and formats/parses HttpOnly refresh cookies', () => {
      expect(formatDeviceInfo(undefined)).toBe('Unknown device');
      expect(formatDeviceInfo('   \r\n\t ')).toBe('Unknown device');
      expect(formatDeviceInfo('Mozilla/5.0\r\nInjected')).toBe('Mozilla/5.0 Injected');
      expect(formatDeviceInfo('A'.repeat(250))).toHaveLength(200);

      const fp1 = computeDeviceFingerprintHash('Chrome Mac', '203.0.113.0/24');
      const fp2 = computeDeviceFingerprintHash('Firefox Linux', '203.0.113.0/24');
      expect(fp1).toMatch(/^[0-9a-f]{64}$/);
      expect(fp1).not.toBe(fp2);

      const setCookie = buildRefreshCookieHeader({
        value: 'abcDEF123_-xyz',
        maxAgeSeconds: 2_592_000,
        secure: true,
        sameSite: 'lax',
        domain: 'app.qgfinanceiro.com',
      });
      expect(setCookie).toBe(
        `${REFRESH_COOKIE_NAME}=abcDEF123_-xyz; Path=/api/v1/auth; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure; Domain=app.qgfinanceiro.com`,
      );

      const clearCookie = buildClearRefreshCookieHeader({
        secure: false,
        sameSite: 'strict',
      });
      expect(clearCookie).toContain(`${REFRESH_COOKIE_NAME}=;`);
      expect(clearCookie).toContain('HttpOnly; SameSite=Strict; Max-Age=0');

      expect(parseCookieHeader(`other=1; ${REFRESH_COOKIE_NAME}=tok_123; foo=bar`, REFRESH_COOKIE_NAME)).toBe(
        'tok_123',
      );
      expect(parseCookieHeader('other=1', REFRESH_COOKIE_NAME)).toBeNull();

      // Rejects header-injection characters in cookie token or domain
      expect(() =>
        buildRefreshCookieHeader({
          value: 'bad; HttpOnly\r\nX-Injected: 1',
          maxAgeSeconds: 60,
          secure: true,
          sameSite: 'lax',
        }),
      ).toThrow(IamCryptoError);
    });
  });

  describe('Environment Validation — Fail-Closed IAM_ENCRYPTION_KEY in Production (INV-903)', () => {
    it('provides safe deterministic non-production fallback defaults', () => {
      const env = loadEnv({ NODE_ENV: 'test' });
      expect(parseIamEncryptionKey(env.IAM_ENCRYPTION_KEY)).toHaveLength(32);
      expect(env.IAM_REFRESH_TTL_SECONDS).toBe(2_592_000);
      expect(env.IAM_STEP_UP_MAX_AGE_SECONDS).toBe(300);
      expect(env.IAM_COOKIE_SAMESITE).toBe('lax');
      expect(env.WEBAUTHN_RP_ID).toBe('localhost');
      expect(env.WEBAUTHN_RP_NAME).toBe('QG Bank');
      expect(env.WEBAUTHN_ALLOWED_ORIGINS).toEqual(['http://localhost:5173']);
    });

    it('accepts high-entropy 32-byte IAM_ENCRYPTION_KEY in hex, base64, and base64url in production', () => {
      const rawBytes = Buffer.from(PROD_KEY_HEX, 'hex');
      expect(loadEnv({ ...VALID_PROD_ENV, IAM_ENCRYPTION_KEY: PROD_KEY_HEX }).IAM_ENCRYPTION_KEY).toBe(
        PROD_KEY_HEX,
      );
      expect(
        loadEnv({ ...VALID_PROD_ENV, IAM_ENCRYPTION_KEY: rawBytes.toString('base64') }).IAM_ENCRYPTION_KEY,
      ).toBe(rawBytes.toString('base64'));
      expect(
        loadEnv({ ...VALID_PROD_ENV, IAM_ENCRYPTION_KEY: rawBytes.toString('base64url') }).IAM_ENCRYPTION_KEY,
      ).toBe(rawBytes.toString('base64url'));
    });

    it('rejects missing, blank, malformed, dev-fallback, placeholder, or low-entropy IAM_ENCRYPTION_KEY in production', () => {
      const withoutKey = { ...VALID_PROD_ENV };
      delete withoutKey['IAM_ENCRYPTION_KEY'];
      expectZodPathFailure(() => loadEnv(withoutKey), 'IAM_ENCRYPTION_KEY');
      expectZodPathFailure(() => loadEnv({ ...VALID_PROD_ENV, IAM_ENCRYPTION_KEY: '   ' }), 'IAM_ENCRYPTION_KEY');

      const devFallback = loadEnv({ NODE_ENV: 'development' }).IAM_ENCRYPTION_KEY;
      const devFallbackBase64 = Buffer.from(devFallback, 'hex').toString('base64');

      const badKeys = [
        'too-short',
        'g'.repeat(64), // non-hex
        'a'.repeat(64), // 1 unique char
        '0102'.repeat(16), // low entropy
        devFallback,
        devFallbackBase64,
        'change_me_not_a_valid_32_byte_key_at_all_1234',
        Buffer.from('dev_only_placeholder_key_32bytes', 'utf8').toString('base64'),
      ];

      for (const badKey of badKeys) {
        expectZodPathFailure(
          () => loadEnv({ ...VALID_PROD_ENV, IAM_ENCRYPTION_KEY: badKey }),
          'IAM_ENCRYPTION_KEY',
        );
      }
    });

    it('fails closed on conflicting TTL aliases, wildcard WebAuthn origins, or incomplete OAuth config', () => {
      expectZodPathFailure(
        () =>
          loadEnv({
            ...VALID_PROD_ENV,
            IAM_REFRESH_TTL_SECONDS: '3600',
            REFRESH_TOKEN_TTL_DAYS: '30',
          }),
        'IAM_REFRESH_TTL_SECONDS',
      );
      expectZodPathFailure(
        () =>
          loadEnv({
            ...VALID_PROD_ENV,
            IAM_STEP_UP_MAX_AGE_SECONDS: '300',
            STEP_UP_MAX_AGE_SECONDS: '600',
          }),
        'IAM_STEP_UP_MAX_AGE_SECONDS',
      );
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, WEBAUTHN_ALLOWED_ORIGINS: 'https://*.qgfinanceiro.com' }),
        'WEBAUTHN_ALLOWED_ORIGINS',
      );
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, OAUTH_GOOGLE_CLIENT_ID: 'client-123' }),
        'OAUTH_GOOGLE_CLIENT_SECRET',
      );
      expectZodPathFailure(
        () =>
          loadEnv({
            ...VALID_PROD_ENV,
            OAUTH_GOOGLE_CLIENT_ID: 'client-123',
            OAUTH_GOOGLE_CLIENT_SECRET: 'secret-456',
            OAUTH_GOOGLE_REDIRECT_URI: 'http://insecure.example.com/callback',
          }),
        'OAUTH_GOOGLE_REDIRECT_URI',
      );
    });
  });

  describe('Semantic IAM Error Codes & Rate Limits', () => {
    it('exports all canonical Stage 9 semantic error codes and strict email MFA rate limits', () => {
      expect(IAM_ERROR_CODES.MFA_REQUIRED).toBe('MFA_REQUIRED');
      expect(IAM_ERROR_CODES.STEP_UP_REQUIRED).toBe('STEP_UP_REQUIRED');
      expect(IAM_ERROR_CODES.INVALID_MFA_CODE).toBe('INVALID_MFA_CODE');
      expect(IAM_ERROR_CODES.TOKEN_REUSE_DETECTED).toBe('TOKEN_REUSE_DETECTED');
      expect(IAM_ERROR_CODES.OAUTH_EMAIL_NOT_VERIFIED).toBe('OAUTH_EMAIL_NOT_VERIFIED');
      expect(IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED).toBe('ACCOUNT_LINK_REQUIRED');
      expect(IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED).toBe('PASSKEY_VERIFICATION_FAILED');
      expect(IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED).toBe('LAST_AUTH_METHOD_PROTECTED');

      expect(DEFAULT_IAM_RATE_LIMITS.mfaEmailSendUser.maxRequests).toBe(5);
      expect(DEFAULT_IAM_RATE_LIMITS.mfaEmailVerifyUser.maxRequests).toBe(5);
      const custom = resolveIamRateLimitSettings({ refreshIp: { maxRequests: 50 } });
      expect(custom.refreshIp.maxRequests).toBe(50);
      expect(custom.refreshIp.windowMs).toBe(DEFAULT_IAM_RATE_LIMITS.refreshIp.windowMs);
    });
  });

  describe('In-Memory IamRepository Parity & Security Invariants', () => {
    it('enforces session rotation, token-family reuse revocation, OAuth last-method guard, MFA anti-replay, and passkey counter monotonicity', async () => {
      const repos = createInMemoryM1Repositories();
      const cryptoSvc = createIamCryptoService(PROD_KEY_HEX);

      // Passwordless OAuth user registration
      const oauthReg = await repos.iam.registerOAuthUserWithPersonalWorkspace({
        provider: 'google',
        providerUserId: 'google-sub-001',
        email: 'oauth.owner@example.com',
        emailVerified: true,
        displayName: 'OAuth Owner',
        allowPublicRegistration: true,
        ipHash: null,
      });
      expect(oauthReg.identity.provider).toBe('google');

      // Duplicate email registration via another OAuth provider -> 409 ACCOUNT_LINK_REQUIRED
      await expect(
        repos.iam.registerOAuthUserWithPersonalWorkspace({
          provider: 'apple',
          providerUserId: 'apple-sub-001',
          email: 'oauth.owner@example.com',
          emailVerified: true,
          displayName: 'OAuth Owner',
          allowPublicRegistration: true,
          ipHash: null,
        }),
      ).rejects.toMatchObject<Partial<HttpError>>({
        status: 409,
        code: IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED,
      });

      // Unlinking the last primary login method -> 422 LAST_AUTH_METHOD_PROTECTED
      await expect(
        repos.iam.unlinkOAuthIdentity({
          userId: oauthReg.user.id,
          provider: 'google',
          ipHash: null,
        }),
      ).rejects.toMatchObject<Partial<HttpError>>({
        status: 422,
        code: IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED,
      });

      // Sessions: rotation preserves stepUpVerifiedAt & replay revokes ENTIRE token_family_id
      const familyId = crypto.randomUUID();
      const h1 = cryptoSvc.hashSecret('refresh-1', 'refresh_token');
      const h2 = cryptoSvc.hashSecret('refresh-2', 'refresh_token');
      const h3 = cryptoSvc.hashSecret('refresh-3', 'refresh_token');
      const stepUpAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

      const s1 = await repos.iam.createSession({
        userId: oauthReg.user.id,
        tokenFamilyId: familyId,
        refreshTokenHash: h1,
        deviceInfo: 'Device A',
        deviceFingerprintHash: computeDeviceFingerprintHash('Device A', '203.0.113.0/24'),
        ipAddress: '203.0.113.0/24',
        ipHash: null,
        stepUpVerifiedAt: stepUpAt,
        expiresAt,
      });
      expect(s1.isNewDevice).toBe(false);

      const rotated = await repos.iam.rotateSessionByRefreshHash({
        currentRefreshTokenHash: h1,
        nextRefreshTokenHash: h2,
        deviceInfo: 'Device A',
        deviceFingerprintHash: s1.session.deviceFingerprintHash,
        ipAddress: '203.0.113.0/24',
        ipHash: null,
        nextExpiresAt: expiresAt,
      });
      expect(rotated.status).toBe('rotated');
      if (rotated.status === 'rotated') {
        expect(rotated.session.stepUpVerifiedAt).toBe(stepUpAt);
      }

      // Replaying h1 MUST revoke the entire family (including active s2) and log TOKEN_REUSE_DETECTED
      const reused = await repos.iam.rotateSessionByRefreshHash({
        currentRefreshTokenHash: h1,
        nextRefreshTokenHash: h3,
        deviceInfo: 'Attacker',
        deviceFingerprintHash: null,
        ipAddress: null,
        ipHash: null,
        nextExpiresAt: expiresAt,
      });
      expect(reused).toEqual({
        status: 'reused',
        userId: oauthReg.user.id,
        tokenFamilyId: familyId,
      });
      expect(await repos.iam.listActiveSessions(oauthReg.user.id)).toHaveLength(0);
      expect(
        repos.getSecurityAuditLogs(oauthReg.user.id).some((l) => l.action === 'TOKEN_REUSE_DETECTED'),
      ).toBe(true);

      // TOTP monotonic step anti-replay & single-use backup code
      const encryptedSeed = cryptoSvc.encrypt('JBSWY3DPEHPK3PXP', `totp:${oauthReg.user.id}`);
      await repos.iam.upsertPendingTotpMethod({
        userId: oauthReg.user.id,
        secretEncrypted: encryptedSeed,
      });
      const backupHash = cryptoSvc.hashSecret('ABCD2345', 'backup_code');
      await repos.iam.activateTotpAndReplaceBackupCodes({
        userId: oauthReg.user.id,
        matchedStep: 1000,
        backupCodeHashes: [backupHash],
        ipHash: null,
      });
      expect(await repos.iam.recordTotpStepUsed({ userId: oauthReg.user.id, matchedStep: 1000 })).toBe(
        false,
      );
      expect(await repos.iam.recordTotpStepUsed({ userId: oauthReg.user.id, matchedStep: 1001 })).toBe(
        true,
      );
      expect(
        await repos.iam.consumeBackupCode({ userId: oauthReg.user.id, codeHash: backupHash, ipHash: null }),
      ).toBe(true);
      expect(
        await repos.iam.consumeBackupCode({ userId: oauthReg.user.id, codeHash: backupHash, ipHash: null }),
      ).toBe(false);

      // Email MFA single-use & attempt lockout
      const emailCodeHash = cryptoSvc.hashSecret('123456', 'email_code');
      await repos.iam.createEmailMfaCode({
        userId: oauthReg.user.id,
        codeHash: emailCodeHash,
        purpose: 'login_mfa',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        ipHash: null,
      });
      expect(
        await repos.iam.verifyAndConsumeEmailMfaCode({
          userId: oauthReg.user.id,
          purpose: 'login_mfa',
          codeHash: cryptoSvc.hashSecret('000000', 'email_code'),
          maxAttempts: 2,
        }),
      ).toBe('invalid');
      expect(
        await repos.iam.verifyAndConsumeEmailMfaCode({
          userId: oauthReg.user.id,
          purpose: 'login_mfa',
          codeHash: cryptoSvc.hashSecret('000000', 'email_code'),
          maxAttempts: 2,
        }),
      ).toBe('locked');

      // Passkey counter anti-replay
      const passkey = await repos.iam.createPasskey({
        userId: oauthReg.user.id,
        credentialId: 'cred_base64url_identifier_0001',
        publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n-----END PUBLIC KEY-----',
        publicKeyAlg: -7,
        counter: 1,
        transports: ['internal'],
        deviceName: 'Workstation TouchID',
        aaguid: null,
        backedUp: true,
        ipHash: null,
      });
      expect(
        await repos.iam.updatePasskeyCounter({
          passkeyId: passkey.id,
          expectedPreviousCounter: 1,
          nextCounter: 1,
        }),
      ).toBe(false);
      expect(
        await repos.iam.updatePasskeyCounter({
          passkeyId: passkey.id,
          expectedPreviousCounter: 1,
          nextCounter: 2,
        }),
      ).toBe(true);
    });
  });

  describe('Migration 010 Static Security & Least-Privilege Contract (INV-904)', () => {
    it('creates all 8 IAM tables idempotently, updates audit CHECK, and grants zero DELETE privileges to qg_app', () => {
      const migrationPath = path.resolve(
        __dirname,
        '..',
        '..',
        'db',
        'migrations',
        '010_phase4_iam_foundation.sql',
      );
      const sql = fs.readFileSync(migrationPath, 'utf8');

      expect(sql).toContain('ALTER TABLE public.users');
      expect(sql).toContain('ALTER COLUMN password_hash DROP NOT NULL');

      const expectedTables = [
        'public.user_identities',
        'public.user_mfa_methods',
        'public.user_mfa_backup_codes',
        'public.user_mfa_email_codes',
        'public.user_passkeys',
        'public.user_sessions',
        'public.oauth_pkce_states',
        'public.webauthn_challenges',
      ];
      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Least-privilege qg_app grants: SELECT, INSERT, UPDATE only — NEVER DELETE or TRUNCATE
      expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE');
      expect(sql).not.toMatch(/GRANT[^;]*\b(DELETE|TRUNCATE|ALL)\b[^;]*TO\s+qg_app/i);

      // All 18 additive IAM audit actions present
      const iamAuditActions = [
        'SESSION_CREATED',
        'SESSION_REFRESHED',
        'SESSION_REVOKED',
        'TOKEN_REUSE_DETECTED',
        'NEW_DEVICE_LOGIN_ALERT',
        'STEP_UP_VERIFIED',
        'OAUTH_LINKED',
        'OAUTH_UNLINKED',
        'OAUTH_LOGIN',
        'MFA_TOTP_ENABLED',
        'MFA_TOTP_DISABLED',
        'MFA_CHALLENGE_PASSED',
        'MFA_CHALLENGE_FAILED',
        'MFA_BACKUP_CODE_USED',
        'MFA_EMAIL_CODE_SENT',
        'PASSKEY_REGISTERED',
        'PASSKEY_LOGIN',
        'PASSKEY_REMOVED',
      ];
      for (const action of iamAuditActions) {
        expect(sql).toContain(`'${action}'`);
      }
    });
  });
});
