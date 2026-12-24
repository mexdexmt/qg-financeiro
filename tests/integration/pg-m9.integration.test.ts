import crypto from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { IAM_ERROR_CODES } from '../../src/domain/iam-errors';
import { HttpError } from '../../src/http/errors';
import {
  REFRESH_COOKIE_NAME,
  type MfaEmailDispatchEvent,
  type OAuthProvider,
} from '../../src/repositories/m8-iam-types';
import { createPgM1Repositories } from '../../src/repositories/pg-m1-repository';
import { parseCookieHeader } from '../../src/security/crypto.service';
import {
  computePkceChallengeS256,
  verifyOidcIdTokenWithResolver,
  type JwkKey,
  type JwksResolver,
  type OAuthProviderClient,
} from '../../src/security/oauth-oidc';
import { computeTotpCode, getTotpStep } from '../../src/security/totp';
import type {
  WebAuthnAssertionCredentialPayload,
  WebAuthnRegistrationCredentialPayload,
} from '../../src/security/webauthn';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']?.trim();
const STRONG_PASSWORD = 'StrongPgPhase4IamPassword#2026';
const PG_JWT_SECRET = 'PgPhase4IamIntegrationSecret!0123456789abcdef';
const PG_IAM_ENCRYPTION_KEY =
  '2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a';
const WEBAUTHN_ORIGIN = 'http://localhost:5173';
const WEBAUTHN_RP_ID = 'localhost';
const GOOGLE_CLIENT_ID = 'pg-m9-google-client.apps.googleusercontent.com';
const GOOGLE_REDIRECT_URI = 'http://localhost:5173/auth/oauth/google/callback';
const APPLE_CLIENT_ID = 'com.qgbank.pg.m9';
const APPLE_REDIRECT_URI = 'http://localhost:5173/auth/oauth/apple/callback';

// Skip cleanly during Docker-free local `npm test`; execute live against PG16 in CI `postgres-integration`.
const describePg =
  TEST_DATABASE_URL !== undefined && TEST_DATABASE_URL.length > 0 ? describe : describe.skip;

interface PgErrorShape {
  readonly code?: string;
  readonly message?: string;
}

const ALL_EIGHT_IAM_TABLES = [
  'user_identities',
  'user_mfa_methods',
  'user_mfa_backup_codes',
  'user_mfa_email_codes',
  'user_passkeys',
  'user_sessions',
  'oauth_pkce_states',
  'webauthn_challenges',
] as const;

const googleRsaKeyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const appleEcKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const GOOGLE_KID = 'pg-m9-google-rs256-01';
const APPLE_KID = 'pg-m9-apple-es256-01';

function exportPublicJwk(
  publicKey: crypto.KeyObject,
  meta: { readonly kid: string; readonly alg: 'RS256' | 'ES256' },
): JwkKey {
  const raw = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  if (raw['kty'] === 'RSA') {
    return {
      kty: 'RSA',
      kid: meta.kid,
      alg: meta.alg,
      use: 'sig',
      n: raw['n'] as string,
      e: raw['e'] as string,
    };
  }
  return {
    kty: 'EC',
    kid: meta.kid,
    alg: meta.alg,
    use: 'sig',
    crv: raw['crv'] as string,
    x: raw['x'] as string,
    y: raw['y'] as string,
  };
}

const GOOGLE_PUBLIC_JWK = exportPublicJwk(googleRsaKeyPair.publicKey, {
  kid: GOOGLE_KID,
  alg: 'RS256',
});
const APPLE_PUBLIC_JWK = exportPublicJwk(appleEcKeyPair.publicKey, {
  kid: APPLE_KID,
  alg: 'ES256',
});

function signOidcIdToken(input: {
  readonly alg: 'RS256' | 'ES256';
  readonly kid: string;
  readonly privateKey: crypto.KeyObject;
  readonly payload: Record<string, unknown>;
}): string {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: input.alg, typ: 'JWT', kid: input.kid }),
    'utf8',
  ).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(input.payload), 'utf8').toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;

  if (input.alg === 'RS256') {
    const sig = crypto
      .sign('sha256', Buffer.from(signingInput, 'ascii'), input.privateKey)
      .toString('base64url');
    return `${signingInput}.${sig}`;
  }

  const sig = crypto
    .sign('sha256', Buffer.from(signingInput, 'ascii'), {
      key: input.privateKey,
      dsaEncoding: 'ieee-p1363',
    })
    .toString('base64url');
  return `${signingInput}.${sig}`;
}

interface MockCodeEntry {
  readonly idToken: string;
  readonly expectedCodeChallenge: string;
  readonly expectedRedirectUri: string;
}

class PgMockOAuthProvider implements OAuthProviderClient {
  public readonly provider: OAuthProvider;
  public readonly clientId: string;
  public readonly redirectUri: string;
  private readonly codeMap = new Map<string, MockCodeEntry>();
  private readonly jwksResolver: JwksResolver;

  constructor(input: {
    readonly provider: OAuthProvider;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly jwksResolver: JwksResolver;
  }) {
    this.provider = input.provider;
    this.clientId = input.clientId;
    this.redirectUri = input.redirectUri;
    this.jwksResolver = input.jwksResolver;
  }

  public registerCode(code: string, entry: MockCodeEntry): void {
    this.codeMap.set(code, entry);
  }

  public buildAuthorizationUrl(params: {
    readonly state: string;
    readonly nonce: string;
    readonly codeChallenge: string;
    readonly redirectUri?: string;
  }): string {
    const base =
      this.provider === 'google'
        ? 'https://accounts.google.com/o/oauth2/v2/auth'
        : 'https://appleid.apple.com/auth/authorize';
    const url = new URL(base);
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', params.redirectUri ?? this.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', params.state);
    url.searchParams.set('nonce', params.nonce);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  public async exchangeCodeForIdToken(params: {
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
  }): Promise<{ readonly idToken: string }> {
    const entry = this.codeMap.get(params.code);
    if (entry === undefined) {
      throw new HttpError(401, 'OAUTH_CODE_EXCHANGE_FAILED', 'Unknown authorization code');
    }
    if (computePkceChallengeS256(params.codeVerifier) !== entry.expectedCodeChallenge) {
      throw new HttpError(401, 'OAUTH_CODE_EXCHANGE_FAILED', 'PKCE code_verifier mismatch');
    }
    if (params.redirectUri !== entry.expectedRedirectUri) {
      throw new HttpError(401, 'OAUTH_CODE_EXCHANGE_FAILED', 'redirect_uri mismatch');
    }
    return { idToken: entry.idToken };
  }

  public async verifyIdToken(params: {
    readonly idToken: string;
    readonly expectedNonce: string;
    readonly nowSeconds?: number;
  }) {
    return verifyOidcIdTokenWithResolver({
      provider: this.provider,
      idToken: params.idToken,
      expectedAudience: this.clientId,
      expectedNonce: params.expectedNonce,
      jwksResolver: this.jwksResolver,
      nowSeconds: params.nowSeconds,
      requireEmailVerified: false,
    });
  }
}

// ============================================================================
// Minimal CBOR Encoder & P-256 (ES256) WebAuthn Authenticator Helper
// ============================================================================

function encodeCborHead(majorType: number, value: number): Buffer {
  const mt = majorType << 5;
  if (value < 24) {
    return Buffer.from([mt | value]);
  }
  if (value < 0x100) {
    return Buffer.from([mt | 24, value]);
  }
  if (value < 0x10000) {
    const buf = Buffer.alloc(3);
    buf[0] = mt | 25;
    buf.writeUInt16BE(value, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = mt | 26;
  buf.writeUInt32BE(value, 1);
  return buf;
}

function encodeCbor(value: unknown): Buffer {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value >= 0 ? encodeCborHead(0, value) : encodeCborHead(1, -1 - value);
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([encodeCborHead(2, value.length), value]);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeCborHead(3, bytes.length), bytes]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([encodeCborHead(4, value.length), ...value.map((v) => encodeCbor(v))]);
  }
  if (value instanceof Map) {
    const parts: Buffer[] = [encodeCborHead(5, value.size)];
    for (const [k, v] of value.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  if (typeof value === 'boolean') {
    return Buffer.from([value ? 0xf5 : 0xf4]);
  }
  if (value === null) {
    return Buffer.from([0xf6]);
  }
  throw new Error(`Unsupported CBOR test type: ${typeof value}`);
}

function createSyntheticEs256Passkey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  const coseKeyMap = new Map<number, unknown>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, x],
    [-3, y],
  ]);

  const credentialIdBytes = crypto.randomBytes(32);
  const credentialId = credentialIdBytes.toString('base64url');

  return {
    credentialId,
    createRegistration(input: {
      readonly challenge: string;
      readonly origin: string;
      readonly rpId: string;
      readonly counter: number;
    }): WebAuthnRegistrationCredentialPayload {
      const clientDataJson = Buffer.from(
        JSON.stringify({
          type: 'webauthn.create',
          challenge: input.challenge,
          origin: input.origin,
          crossOrigin: false,
        }),
        'utf8',
      );
      const rpIdHash = crypto.createHash('sha256').update(input.rpId, 'utf8').digest();
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(input.counter, 0);
      const aaguid = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
      const credIdLenBuf = Buffer.alloc(2);
      credIdLenBuf.writeUInt16BE(credentialIdBytes.length, 0);
      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([0x5d]),
        counterBuf,
        aaguid,
        credIdLenBuf,
        credentialIdBytes,
        encodeCbor(coseKeyMap),
      ]);
      const attestationObject = encodeCbor(
        new Map<unknown, unknown>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ]),
      );

      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJson.toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports: ['internal', 'hybrid'],
        },
      };
    },
    createAssertion(input: {
      readonly challenge: string;
      readonly origin: string;
      readonly rpId: string;
      readonly counter: number;
    }): WebAuthnAssertionCredentialPayload {
      const clientDataJson = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge: input.challenge,
          origin: input.origin,
          crossOrigin: false,
        }),
        'utf8',
      );
      const clientDataHash = crypto.createHash('sha256').update(clientDataJson).digest();
      const rpIdHash = crypto.createHash('sha256').update(input.rpId, 'utf8').digest();
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(input.counter, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), counterBuf]);
      const signature = Buffer.from(
        crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey),
      );

      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJson.toString('base64url'),
          authenticatorData: authData.toString('base64url'),
          signature: signature.toString('base64url'),
        },
      };
    },
  };
}

function extractRefreshCookieToken(res: request.Response): string | null {
  const raw = res.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const matching = cookies.find((c) => c.startsWith(`${REFRESH_COOKIE_NAME}=`));
  if (matching === undefined) {
    return null;
  }
  return parseCookieHeader(matching.split(';')[0] ?? '', REFRESH_COOKIE_NAME);
}

async function expectPgRejection(
  fn: () => Promise<unknown>,
  allowedCodes: readonly string[],
): Promise<PgErrorShape> {
  let caught: unknown;
  try {
    await fn();
  } catch (err: unknown) {
    caught = err;
  }

  expect(caught).toBeDefined();
  const pgErr = caught as PgErrorShape;
  expect(allowedCodes).toContain(pgErr.code);
  return pgErr;
}

describePg('PostgreSQL 16 Real Integration Suite — Phase 4 / Stage 9 Enterprise IAM (Migration 010)', () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;
  let googleProvider: PgMockOAuthProvider;
  let appleProvider: PgMockOAuthProvider;
  const sentEmails: MfaEmailDispatchEvent[] = [];
  const runSuffix = crypto.randomUUID().slice(0, 8);

  beforeAll(() => {
    if (TEST_DATABASE_URL === undefined || TEST_DATABASE_URL.length === 0) {
      throw new Error('TEST_DATABASE_URL must be defined for PostgreSQL integration tests');
    }

    pool = new Pool({
      connectionString: TEST_DATABASE_URL,
      max: 10,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
    });

    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: TEST_DATABASE_URL,
      ALLOW_PUBLIC_REGISTRATION: 'true',
      CORS_ORIGIN: WEBAUTHN_ORIGIN,
      WEBAUTHN_RP_ID,
      WEBAUTHN_ALLOWED_ORIGINS: WEBAUTHN_ORIGIN,
      JWT_SECRET: PG_JWT_SECRET,
      IAM_ENCRYPTION_KEY: PG_IAM_ENCRYPTION_KEY,
    });

    const jwksResolver: JwksResolver = async (provider) =>
      provider === 'google' ? [GOOGLE_PUBLIC_JWK] : [APPLE_PUBLIC_JWK];

    googleProvider = new PgMockOAuthProvider({
      provider: 'google',
      clientId: GOOGLE_CLIENT_ID,
      redirectUri: GOOGLE_REDIRECT_URI,
      jwksResolver,
    });

    appleProvider = new PgMockOAuthProvider({
      provider: 'apple',
      clientId: APPLE_CLIENT_ID,
      redirectUri: APPLE_REDIRECT_URI,
      jwksResolver,
    });

    app = createApp({
      env,
      repositories: createPgM1Repositories(pool),
      oauthProviders: {
        google: googleProvider,
        apple: appleProvider,
      },
      mfaEmailSender: (event) => {
        sentEmails.push(event);
      },
      checkDb: async () => {
        await pool.query('SELECT 1 AS ok');
        return true;
      },
      rateLimits: {
        register: { maxRequests: 100, windowMs: 60_000 },
        loginIp: { maxRequests: 100, windowMs: 60_000 },
        loginEmail: { maxRequests: 100, windowMs: 60_000 },
        preAuthIp: { maxRequests: 500, windowMs: 60_000 },
        api: { maxRequests: 500, windowMs: 60_000 },
      },
      iamRateLimits: {
        refreshIp: { maxRequests: 100, windowMs: 60_000 },
        stepUpUser: { maxRequests: 100, windowMs: 60_000 },
        stepUpIp: { maxRequests: 100, windowMs: 60_000 },
        oauthStartIp: { maxRequests: 100, windowMs: 60_000 },
        oauthCallbackIp: { maxRequests: 100, windowMs: 60_000 },
        mfaVerifyUser: { maxRequests: 100, windowMs: 60_000 },
        mfaVerifyIp: { maxRequests: 100, windowMs: 60_000 },
        mfaEmailSendUser: { maxRequests: 50, windowMs: 60_000 },
        mfaEmailSendIp: { maxRequests: 50, windowMs: 60_000 },
        mfaEmailVerifyUser: { maxRequests: 50, windowMs: 60_000 },
        mfaEmailVerifyIp: { maxRequests: 50, windowMs: 60_000 },
        passkeyOptionsIp: { maxRequests: 100, windowMs: 60_000 },
        passkeyVerifyIp: { maxRequests: 100, windowMs: 60_000 },
      },
    });
  });

  afterAll(async () => {
    if (pool !== undefined) {
      await pool.end();
    }
  });

  async function prepareOAuthCode(input: {
    readonly provider: OAuthProvider;
    readonly flow: 'login' | 'link';
    readonly bearerToken?: string;
    readonly subject: string;
    readonly email: string;
    readonly displayName?: string;
  }): Promise<{ readonly state: string; readonly code: string }> {
    const client = input.provider === 'google' ? googleProvider : appleProvider;
    const req = request(app).get(`/api/v1/auth/oauth/${input.provider}/start?flow=${input.flow}`);
    if (input.bearerToken !== undefined) {
      req.set('Authorization', `Bearer ${input.bearerToken}`);
    }
    const startRes = await req.expect(200);
    const { authorization_url: authUrl, state } = startRes.body as {
      authorization_url: string;
      state: string;
    };
    const parsed = new URL(authUrl);
    const nonce = parsed.searchParams.get('nonce');
    const codeChallenge = parsed.searchParams.get('code_challenge');
    const redirectUri = parsed.searchParams.get('redirect_uri');
    if (nonce === null || codeChallenge === null || redirectUri === null) {
      throw new Error('Missing expected OAuth PKCE parameters in authorization_url');
    }

    const nowSec = Math.floor(Date.now() / 1_000);
    const idToken =
      input.provider === 'google'
        ? signOidcIdToken({
            alg: 'RS256',
            kid: GOOGLE_KID,
            privateKey: googleRsaKeyPair.privateKey,
            payload: {
              iss: 'https://accounts.google.com',
              aud: GOOGLE_CLIENT_ID,
              sub: input.subject,
              email: input.email,
              email_verified: true,
              name: input.displayName ?? 'PG OAuth User',
              nonce,
              iat: nowSec,
              exp: nowSec + 300,
            },
          })
        : signOidcIdToken({
            alg: 'ES256',
            kid: APPLE_KID,
            privateKey: appleEcKeyPair.privateKey,
            payload: {
              iss: 'https://appleid.apple.com',
              aud: APPLE_CLIENT_ID,
              sub: input.subject,
              email: input.email,
              email_verified: true,
              nonce,
              iat: nowSec,
              exp: nowSec + 300,
            },
          });

    const code = `pg-code-${crypto.randomUUID()}`;
    client.registerCode(code, {
      idToken,
      expectedCodeChallenge: codeChallenge,
      expectedRedirectUri: redirectUri,
    });
    return { state, code };
  }

  it('verifies non-superuser qg_app role, Migration 010 schema (all 8 IAM tables + nullable password_hash), full IAM E2E persistence (refresh reuse revocation, OAuth link/unlink protection, AES-256-GCM TOTP + backup/email codes, ES256 passkey counter + soft-revoke), and 42501 DELETE denial across all 8 tables', async () => {
    // =========================================================================
    // 1. Verify runtime role is least-privilege non-superuser `qg_app`
    // =========================================================================
    const roleRes = await pool.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]?.current_user).toBe('qg_app');
    expect(roleRes.rows[0]?.rolsuper).toBe(false);

    // =========================================================================
    // 2. Verify Migration 010: all 8 IAM tables + nullable users.password_hash
    // =========================================================================
    const tablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = ANY($1::text[])`,
      [[...ALL_EIGHT_IAM_TABLES]],
    );
    expect(tablesRes.rows.map((r) => r.table_name).sort()).toEqual(
      [...ALL_EIGHT_IAM_TABLES].sort(),
    );

    const passwordColRes = await pool.query<{ is_nullable: string }>(
      `SELECT is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'users'
          AND column_name = 'password_hash'`,
    );
    expect(passwordColRes.rows[0]?.is_nullable).toBe('YES');

    const constraintsRes = await pool.query<{ conname: string }>(
      `SELECT conname
         FROM pg_catalog.pg_constraint
        WHERE conname = ANY($1::text[])`,
      [['chk_users_password_hash_non_empty', 'chk_security_audit_logs_action']],
    );
    expect(constraintsRes.rows.map((r) => r.conname)).toEqual(
      expect.arrayContaining(['chk_users_password_hash_non_empty', 'chk_security_audit_logs_action']),
    );

    // =========================================================================
    // 3. Register + Refresh Rotation + Reuse Detection on PostgreSQL 16
    // =========================================================================
    const primaryEmail = `pg.m9.primary.${runSuffix}@example.com`;
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .set('User-Agent', 'Mozilla/5.0 (Linux) Chrome/131.0')
      .send({ email: primaryEmail, password: STRONG_PASSWORD, display_name: 'PG IAM Owner' })
      .expect(201);

    const primaryUserId = (regRes.body as { user: { id: string } }).user.id;
    const refreshToken1 = extractRefreshCookieToken(regRes);
    expect(refreshToken1).not.toBeNull();

    const sess1Res = await pool.query<{
      id: string;
      token_family_id: string;
      refresh_token_hash: string;
      revoked_at: Date | null;
    }>(
      `SELECT id, token_family_id, refresh_token_hash, revoked_at
         FROM public.user_sessions
        WHERE user_id = $1`,
      [primaryUserId],
    );
    expect(sess1Res.rows).toHaveLength(1);
    const session1Id = sess1Res.rows[0]!.id;
    const tokenFamilyId = sess1Res.rows[0]!.token_family_id;
    expect(sess1Res.rows[0]?.revoked_at).toBeNull();
    expect(sess1Res.rows[0]?.refresh_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(sess1Res.rows[0]?.refresh_token_hash).not.toBe(refreshToken1);

    // Rotate refresh token once
    const rotateRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('User-Agent', 'Mozilla/5.0 (Linux) Chrome/131.0')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${refreshToken1}`)
      .send({})
      .expect(200);
    const rotatedAccessToken = (rotateRes.body as { access_token: string }).access_token;
    const refreshToken2 = extractRefreshCookieToken(rotateRes);
    expect(refreshToken2).not.toBeNull();
    expect(refreshToken2).not.toBe(refreshToken1);

    // Replay old refreshToken1 -> 401 TOKEN_REUSE_DETECTED & ENTIRE token_family_id revoked in PG16!
    const reuseRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${refreshToken1}`)
      .send({})
      .expect(401);
    expect((reuseRes.body as { error: string }).error).toBe(IAM_ERROR_CODES.TOKEN_REUSE_DETECTED);

    const familyRowsRes = await pool.query<{
      id: string;
      revoked_at: Date | null;
      revoke_reason: string | null;
    }>(
      `SELECT id, revoked_at, revoke_reason
         FROM public.user_sessions
        WHERE token_family_id = $1
        ORDER BY created_at ASC`,
      [tokenFamilyId],
    );
    expect(familyRowsRes.rows).toHaveLength(2);
    for (const row of familyRowsRes.rows) {
      expect(row.revoked_at).not.toBeNull();
    }
    expect(familyRowsRes.rows[0]?.revoke_reason).toBe('ROTATED');
    expect(familyRowsRes.rows[1]?.revoke_reason).toBe('TOKEN_REUSE');

    // Newly rotated access token fails immediately after reuse revocation
    await request(app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${rotatedAccessToken}`)
      .expect(401);

    // Assert TOKEN_REUSE_DETECTED audit log persisted in PG16
    const reuseAuditRes = await pool.query<{ action: string; ip_hash: string | null }>(
      `SELECT action, ip_hash
         FROM public.security_audit_logs
        WHERE user_id = $1
          AND action = 'TOKEN_REUSE_DETECTED'`,
      [primaryUserId],
    );
    expect(reuseAuditRes.rows).toHaveLength(1);
    if (reuseAuditRes.rows[0]?.ip_hash !== null) {
      expect(reuseAuditRes.rows[0]?.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    }

    // =========================================================================
    // 4. OAuth Identity Linking & Unlink (LAST_AUTH_METHOD_PROTECTED vs Soft-Revoke)
    // =========================================================================
    const oauthEmail = `pg.m9.oauth.${runSuffix}@example.com`;
    const googleSub = `pg-google-sub-${runSuffix}`;
    const appleSub = `pg-apple-sub-${runSuffix}`;

    const googleStart = await prepareOAuthCode({
      provider: 'google',
      flow: 'login',
      subject: googleSub,
      email: oauthEmail,
      displayName: 'PG Passwordless OAuth Owner',
    });

    const oauthSignupRes = await request(app)
      .post('/api/v1/auth/oauth/google/callback')
      .send({ code: googleStart.code, state: googleStart.state })
      .expect(201);

    const oauthAccessToken = (oauthSignupRes.body as { access_token: string }).access_token;
    const oauthUserId = (oauthSignupRes.body as { user: { id: string } }).user.id;

    // Verify nullable users.password_hash IS NULL and oauth_pkce_states persisted encrypted verifier
    const oauthUserRow = await pool.query<{ password_hash: string | null }>(
      'SELECT password_hash FROM public.users WHERE id = $1',
      [oauthUserId],
    );
    expect(oauthUserRow.rows[0]?.password_hash).toBeNull();

    const pkceRow = await pool.query<{
      id: string;
      code_verifier_encrypted: string;
      consumed_at: Date | null;
    }>(
      `SELECT id, code_verifier_encrypted, consumed_at
         FROM public.oauth_pkce_states
        WHERE provider = 'google'
        ORDER BY created_at DESC
        LIMIT 1`,
    );
    expect(pkceRow.rows[0]?.code_verifier_encrypted.startsWith('v1:')).toBe(true);
    expect(pkceRow.rows[0]?.consumed_at).not.toBeNull();
    const samplePkceStateId = pkceRow.rows[0]!.id;

    // Unlinking sole OAuth method on passwordless user -> 422 LAST_AUTH_METHOD_PROTECTED
    const lastMethodRes = await request(app)
      .delete('/api/v1/auth/oauth/google/unlink')
      .set('Authorization', `Bearer ${oauthAccessToken}`)
      .expect(422);
    expect((lastMethodRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED,
    );

    // Link Apple provider -> now unlinking Google succeeds via soft-revoke (revoked_at IS NOT NULL)
    const appleLinkStart = await prepareOAuthCode({
      provider: 'apple',
      flow: 'link',
      bearerToken: oauthAccessToken,
      subject: appleSub,
      email: oauthEmail,
    });
    await request(app)
      .post('/api/v1/auth/oauth/apple/link')
      .set('Authorization', `Bearer ${oauthAccessToken}`)
      .send({ code: appleLinkStart.code, state: appleLinkStart.state })
      .expect(200);

    const unlinkGoogleRes = await request(app)
      .delete('/api/v1/auth/oauth/google/unlink')
      .set('Authorization', `Bearer ${oauthAccessToken}`)
      .expect(200);
    expect(unlinkGoogleRes.body).toEqual({ unlinked: true, provider: 'google' });

    const identitiesDb = await pool.query<{
      id: string;
      provider: string;
      revoked_at: Date | null;
    }>(
      `SELECT id, provider, revoked_at
         FROM public.user_identities
        WHERE user_id = $1`,
      [oauthUserId],
    );
    const googleRow = identitiesDb.rows.find((r) => r.provider === 'google');
    const appleRow = identitiesDb.rows.find((r) => r.provider === 'apple');
    expect(googleRow).toBeDefined();
    expect(googleRow?.revoked_at).not.toBeNull();
    expect(appleRow).toBeDefined();
    expect(appleRow?.revoked_at).toBeNull();
    const sampleIdentityId = googleRow!.id;

    // =========================================================================
    // 5. TOTP AES-256-GCM Ciphertext (`v1:`), 8 Hashed Backup Codes, Email Code
    // =========================================================================
    const loginFreshRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: primaryEmail, password: STRONG_PASSWORD })
      .expect(200);
    const freshToken = (loginFreshRes.body as { access_token: string }).access_token;

    const totpSetupRes = await request(app)
      .post('/api/v1/auth/mfa/totp/setup')
      .set('Authorization', `Bearer ${freshToken}`)
      .send({})
      .expect(200);
    const plaintextTotpSecret = (totpSetupRes.body as { secret: string }).secret;

    const mfaMethodDb = await pool.query<{
      id: string;
      secret_encrypted: string | null;
      enabled: boolean;
    }>(
      `SELECT id, secret_encrypted, enabled
         FROM public.user_mfa_methods
        WHERE user_id = $1
          AND type = 'totp'
          AND revoked_at IS NULL`,
      [primaryUserId],
    );
    expect(mfaMethodDb.rows).toHaveLength(1);
    const sampleMfaMethodId = mfaMethodDb.rows[0]!.id;
    const encryptedSecret = mfaMethodDb.rows[0]!.secret_encrypted ?? '';
    expect(encryptedSecret.startsWith('v1:')).toBe(true);
    expect(encryptedSecret).toMatch(/^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
    expect(encryptedSecret).not.toContain(plaintextTotpSecret);
    expect(mfaMethodDb.rows[0]?.enabled).toBe(false);

    // Verify TOTP -> activates TOTP & stores 8 hashed backup codes
    const totpStep1 = getTotpStep(Date.now());
    const totpVerifyRes = await request(app)
      .post('/api/v1/auth/mfa/totp/verify')
      .set('Authorization', `Bearer ${freshToken}`)
      .send({ code: computeTotpCode(plaintextTotpSecret, totpStep1) })
      .expect(200);
    const backupCodes = (totpVerifyRes.body as { backup_codes: string[] }).backup_codes;
    expect(backupCodes).toHaveLength(8);

    const backupRowsBefore = await pool.query<{
      id: string;
      code_hash: string;
      used_at: Date | null;
    }>(
      `SELECT id, code_hash, used_at
         FROM public.user_mfa_backup_codes
        WHERE user_id = $1
          AND revoked_at IS NULL`,
      [primaryUserId],
    );
    expect(backupRowsBefore.rows).toHaveLength(8);
    const sampleBackupCodeId = backupRowsBefore.rows[0]!.id;
    for (const row of backupRowsBefore.rows) {
      expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.used_at).toBeNull();
      expect(backupCodes).not.toContain(row.code_hash);
    }

    // Login triggers MFA_REQUIRED -> consume backupCodes[0] -> used_at IS NOT NULL in PG16
    const mfaLogin1Res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: primaryEmail, password: STRONG_PASSWORD })
      .expect(200);
    const challengeToken1 = (mfaLogin1Res.body as { mfa_challenge_token: string })
      .mfa_challenge_token;

    await request(app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: challengeToken1,
        method: 'backup_code',
        code: backupCodes[0],
      })
      .expect(200);

    const backupRowsAfter = await pool.query<{ used_at: Date | null }>(
      `SELECT used_at
         FROM public.user_mfa_backup_codes
        WHERE user_id = $1
          AND revoked_at IS NULL`,
      [primaryUserId],
    );
    const usedBackupCount = backupRowsAfter.rows.filter((r) => r.used_at !== null).length;
    expect(usedBackupCount).toBe(1);

    // Email magic code send & verify on a fresh login MFA challenge
    const mfaLogin2Res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: primaryEmail, password: STRONG_PASSWORD })
      .expect(200);
    const challengeToken2 = (mfaLogin2Res.body as { mfa_challenge_token: string })
      .mfa_challenge_token;

    // Single-use backup code cannot be replayed
    const replayBackupRes = await request(app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: challengeToken2,
        method: 'backup_code',
        code: backupCodes[0],
      })
      .expect(401);
    expect((replayBackupRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.INVALID_MFA_CODE,
    );

    await request(app)
      .post('/api/v1/auth/mfa/email/send')
      .send({ mfa_challenge_token: challengeToken2 })
      .expect(200);

    const sentEmail = sentEmails.at(-1);
    expect(sentEmail).toBeDefined();
    expect(sentEmail?.email).toBe(primaryEmail);
    expect(sentEmail?.code).toMatch(/^\d{6}$/);

    const emailCodeBefore = await pool.query<{
      id: string;
      code_hash: string;
      consumed_at: Date | null;
    }>(
      `SELECT id, code_hash, consumed_at
         FROM public.user_mfa_email_codes
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [primaryUserId],
    );
    expect(emailCodeBefore.rows).toHaveLength(1);
    const sampleEmailCodeId = emailCodeBefore.rows[0]!.id;
    expect(emailCodeBefore.rows[0]?.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(emailCodeBefore.rows[0]?.code_hash).not.toBe(sentEmail!.code);
    expect(emailCodeBefore.rows[0]?.consumed_at).toBeNull();

    const emailVerifyRes = await request(app)
      .post('/api/v1/auth/mfa/email/verify')
      .send({ mfa_challenge_token: challengeToken2, code: sentEmail!.code })
      .expect(200);
    const postEmailToken = (emailVerifyRes.body as { access_token: string }).access_token;

    const emailCodeAfter = await pool.query<{ consumed_at: Date | null }>(
      'SELECT consumed_at FROM public.user_mfa_email_codes WHERE id = $1',
      [sampleEmailCodeId],
    );
    expect(emailCodeAfter.rows[0]?.consumed_at).not.toBeNull();

    // =========================================================================
    // 6. WebAuthn Passkey ES256 Register + Login (counter++) + Soft-Revoke
    // =========================================================================
    const passkey = createSyntheticEs256Passkey();
    const pkRegOptRes = await request(app)
      .post('/api/v1/auth/passkeys/register/options')
      .set('Authorization', `Bearer ${postEmailToken}`)
      .send({})
      .expect(200);
    const { challenge_id: pkRegChallengeId, options: pkRegOptions } = pkRegOptRes.body as {
      challenge_id: string;
      options: { challenge: string; rp: { id: string } };
    };

    const pkRegVerifyRes = await request(app)
      .post('/api/v1/auth/passkeys/register/verify')
      .set('Authorization', `Bearer ${postEmailToken}`)
      .send({
        challenge_id: pkRegChallengeId,
        device_name: 'PG16 ES256 Security Key',
        credential: passkey.createRegistration({
          challenge: pkRegOptions.challenge,
          origin: WEBAUTHN_ORIGIN,
          rpId: pkRegOptions.rp.id,
          counter: 5,
        }),
      })
      .expect(201);
    const passkeyId = (pkRegVerifyRes.body as { passkey: { id: string } }).passkey.id;

    const passkeyBefore = await pool.query<{
      public_key: string;
      public_key_alg: number;
      counter: string;
      revoked_at: Date | null;
    }>(
      `SELECT public_key, public_key_alg, counter, revoked_at
         FROM public.user_passkeys
        WHERE id = $1`,
      [passkeyId],
    );
    expect(passkeyBefore.rows[0]?.public_key_alg).toBe(-7);
    expect(Number(passkeyBefore.rows[0]?.counter)).toBe(5);
    expect(passkeyBefore.rows[0]?.revoked_at).toBeNull();
    expect(passkeyBefore.rows[0]?.public_key).toContain('-----BEGIN PUBLIC KEY-----');

    // Passkey ES256 Login increments counter 5 -> 6 in PG16
    const pkLoginOptRes = await request(app)
      .post('/api/v1/auth/passkeys/login/options')
      .send({ email: primaryEmail, mode: 'login' })
      .expect(200);
    const { challenge_id: pkLoginChallengeId, options: pkLoginOptions } = pkLoginOptRes.body as {
      challenge_id: string;
      options: { challenge: string; rpId: string };
    };

    const pkLoginVerifyRes = await request(app)
      .post('/api/v1/auth/passkeys/login/verify')
      .send({
        challenge_id: pkLoginChallengeId,
        mode: 'login',
        credential: passkey.createAssertion({
          challenge: pkLoginOptions.challenge,
          origin: WEBAUTHN_ORIGIN,
          rpId: pkLoginOptions.rpId,
          counter: 6,
        }),
      })
      .expect(200);
    const passkeyLoginToken = (pkLoginVerifyRes.body as { access_token: string }).access_token;

    const passkeyAfterLogin = await pool.query<{
      counter: string;
      last_used_at: Date | null;
      revoked_at: Date | null;
    }>(
      'SELECT counter, last_used_at, revoked_at FROM public.user_passkeys WHERE id = $1',
      [passkeyId],
    );
    expect(Number(passkeyAfterLogin.rows[0]?.counter)).toBe(6);
    expect(passkeyAfterLogin.rows[0]?.last_used_at).not.toBeNull();
    expect(passkeyAfterLogin.rows[0]?.revoked_at).toBeNull();

    // Non-increasing counter replay (counter: 6 <= 6) fails with 401 PASSKEY_VERIFICATION_FAILED
    const replayPkOptRes = await request(app)
      .post('/api/v1/auth/passkeys/login/options')
      .send({ email: primaryEmail, mode: 'login' })
      .expect(200);
    const { challenge_id: replayPkChallengeId, options: replayPkOptions } =
      replayPkOptRes.body as {
        challenge_id: string;
        options: { challenge: string; rpId: string };
      };
    const replayPkRes = await request(app)
      .post('/api/v1/auth/passkeys/login/verify')
      .send({
        challenge_id: replayPkChallengeId,
        mode: 'login',
        credential: passkey.createAssertion({
          challenge: replayPkOptions.challenge,
          origin: WEBAUTHN_ORIGIN,
          rpId: replayPkOptions.rpId,
          counter: 6,
        }),
      })
      .expect(401);
    expect((replayPkRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
    );

    // Soft-revoke passkey -> row remains in PG16 with revoked_at IS NOT NULL
    await request(app)
      .delete(`/api/v1/auth/passkeys/${passkeyId}`)
      .set('Authorization', `Bearer ${passkeyLoginToken}`)
      .expect(200);

    const passkeyAfterRevoke = await pool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM public.user_passkeys WHERE id = $1',
      [passkeyId],
    );
    expect(passkeyAfterRevoke.rows[0]?.revoked_at).not.toBeNull();

    // Verify comprehensive audit trail in PG16
    const allAuditRes = await pool.query<{ action: string }>(
      `SELECT action
         FROM public.security_audit_logs
        WHERE user_id = ANY($1::uuid[])`,
      [[primaryUserId, oauthUserId]],
    );
    expect(allAuditRes.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'SESSION_CREATED',
        'SESSION_REFRESHED',
        'TOKEN_REUSE_DETECTED',
        'OAUTH_LOGIN',
        'OAUTH_LINKED',
        'OAUTH_UNLINKED',
        'MFA_TOTP_ENABLED',
        'MFA_BACKUP_CODE_USED',
        'MFA_EMAIL_CODE_SENT',
        'MFA_CHALLENGE_PASSED',
        'PASSKEY_REGISTERED',
        'PASSKEY_LOGIN',
        'PASSKEY_REMOVED',
      ]),
    );

    // =========================================================================
    // 7. Least-Privilege qg_app Enforcement: 42501 on DELETE across ALL 8 tables
    // =========================================================================
    const deleteTargets: ReadonlyArray<readonly [(typeof ALL_EIGHT_IAM_TABLES)[number], string]> = [
      ['user_identities', sampleIdentityId],
      ['user_mfa_methods', sampleMfaMethodId],
      ['user_mfa_backup_codes', sampleBackupCodeId],
      ['user_mfa_email_codes', sampleEmailCodeId],
      ['user_passkeys', passkeyId],
      ['user_sessions', session1Id],
      ['oauth_pkce_states', samplePkceStateId],
      ['webauthn_challenges', pkRegChallengeId],
    ];

    expect(deleteTargets).toHaveLength(ALL_EIGHT_IAM_TABLES.length);
    for (const [tableName, rowId] of deleteTargets) {
      await expectPgRejection(
        () => pool.query(`DELETE FROM public.${tableName} WHERE id = $1`, [rowId]),
        ['42501'],
      );
      await expectPgRejection(
        () => pool.query(`TRUNCATE public.${tableName}`),
        ['42501'],
      );
    }
  }, 30_000);
});
