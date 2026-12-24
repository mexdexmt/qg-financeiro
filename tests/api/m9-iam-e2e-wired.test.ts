import crypto from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv, type Env } from '../../src/config/env';
import { IAM_ERROR_CODES } from '../../src/domain/iam-errors';
import { HttpError } from '../../src/http/errors';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';
import {
  REFRESH_COOKIE_NAME,
  type MfaEmailDispatchEvent,
  type NewDeviceLoginAlertEvent,
  type OAuthProvider,
} from '../../src/repositories/m8-iam-types';
import { parseCookieHeader } from '../../src/security/crypto.service';
import { verifyAccessToken } from '../../src/security/jwt';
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

const STRONG_PASSWORD = 'WiredIamE2EPassword#2026';
const ROTATED_PASSWORD = 'WiredIamRotatedPass#2027';
const TEST_JWT_SECRET = 'WiredIamE2EJwtSecretKey!0123456789abcdef';
const TEST_IAM_ENCRYPTION_KEY =
  '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809';
const GOOGLE_CLIENT_ID = 'wired-e2e-google-client.apps.googleusercontent.com';
const GOOGLE_REDIRECT_URI = 'http://localhost:5173/auth/oauth/google/callback';
const APPLE_CLIENT_ID = 'com.qgbank.wired.e2e';
const APPLE_REDIRECT_URI = 'http://localhost:5173/auth/oauth/apple/callback';
const WEBAUTHN_ORIGIN = 'http://localhost:5173';
const WEBAUTHN_RP_ID = 'localhost';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Ephemeral RSA-2048 (Google RS256) & EC P-256 (Apple ES256) OIDC signing keypairs
const googleRsaKeyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const appleEcKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

const GOOGLE_KID = 'wired-e2e-google-rs256-01';
const APPLE_KID = 'wired-e2e-apple-es256-01';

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

class WiredMockOAuthProvider implements OAuthProviderClient {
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
// Synthetic Minimal CBOR Encoder & P-256 (ES256) WebAuthn Authenticator Helper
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

interface SyntheticEs256Passkey {
  readonly credentialId: string;
  createRegistration(input: {
    readonly challenge: string;
    readonly origin: string;
    readonly rpId: string;
    readonly counter?: number;
  }): WebAuthnRegistrationCredentialPayload;
  createAssertion(input: {
    readonly challenge: string;
    readonly origin: string;
    readonly rpId: string;
    readonly counter: number;
  }): WebAuthnAssertionCredentialPayload;
}

function createSyntheticEs256Passkey(): SyntheticEs256Passkey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');

  const coseKeyMap = new Map<number, unknown>([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, x],
    [-3, y],
  ]);

  const credentialIdBytes = crypto.randomBytes(32);
  const credentialId = credentialIdBytes.toString('base64url');

  return {
    credentialId,
    createRegistration(input) {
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
      const flags = 0x5d; // UP | UV | BE | BS | AT
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(input.counter ?? 0, 0);
      const aaguid = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
      const credIdLenBuf = Buffer.alloc(2);
      credIdLenBuf.writeUInt16BE(credentialIdBytes.length, 0);
      const cosePublicKeyCbor = encodeCbor(coseKeyMap);

      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([flags]),
        counterBuf,
        aaguid,
        credIdLenBuf,
        credentialIdBytes,
        cosePublicKeyCbor,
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
    createAssertion(input) {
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
      const flags = 0x05; // UP | UV
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(input.counter, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), counterBuf]);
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

function getSetCookieHeaders(res: request.Response): string[] {
  const raw = res.headers['set-cookie'];
  if (Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    return [raw];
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

interface WiredIamHarness {
  readonly env: Env;
  readonly app: Express;
  readonly repos: InMemoryM1Repositories;
  readonly googleProvider: WiredMockOAuthProvider;
  readonly appleProvider: WiredMockOAuthProvider;
  readonly sentEmails: MfaEmailDispatchEvent[];
  readonly alerts: NewDeviceLoginAlertEvent[];
  readonly getNow: () => Date;
  readonly advanceSeconds: (seconds: number) => void;
}

function createWiredIamHarness(options?: { readonly initialNowMs?: number }): WiredIamHarness {
  let currentNowMs = options?.initialNowMs ?? Date.now();
  const getNow = (): Date => new Date(currentNowMs);
  const advanceSeconds = (seconds: number): void => {
    currentNowMs += seconds * 1_000;
  };

  const env = loadEnv({
    NODE_ENV: 'test',
    ALLOW_PUBLIC_REGISTRATION: 'true',
    CORS_ORIGIN: WEBAUTHN_ORIGIN,
    WEBAUTHN_RP_ID,
    WEBAUTHN_ALLOWED_ORIGINS: WEBAUTHN_ORIGIN,
    JWT_SECRET: TEST_JWT_SECRET,
    IAM_ENCRYPTION_KEY: TEST_IAM_ENCRYPTION_KEY,
    IAM_STEP_UP_MAX_AGE_SECONDS: '300',
  });

  const repos = createInMemoryM1Repositories();
  const sentEmails: MfaEmailDispatchEvent[] = [];
  const alerts: NewDeviceLoginAlertEvent[] = [];

  const jwksResolver: JwksResolver = async (provider) =>
    provider === 'google' ? [GOOGLE_PUBLIC_JWK] : [APPLE_PUBLIC_JWK];

  const googleProvider = new WiredMockOAuthProvider({
    provider: 'google',
    clientId: GOOGLE_CLIENT_ID,
    redirectUri: GOOGLE_REDIRECT_URI,
    jwksResolver,
  });

  const appleProvider = new WiredMockOAuthProvider({
    provider: 'apple',
    clientId: APPLE_CLIENT_ID,
    redirectUri: APPLE_REDIRECT_URI,
    jwksResolver,
  });

  const app = createApp({
    env,
    repositories: repos,
    oauthProviders: {
      google: googleProvider,
      apple: appleProvider,
    },
    mfaEmailSender: (event) => {
      sentEmails.push(event);
    },
    securityAlertHook: (event) => {
      alerts.push(event);
    },
    nowProvider: getNow,
    rateLimits: {
      register: { maxRequests: 100, windowMs: 60_000 },
      loginIp: { maxRequests: 100, windowMs: 60_000 },
      loginEmail: { maxRequests: 100, windowMs: 60_000 },
      passwordChange: { maxRequests: 100, windowMs: 60_000 },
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

  return {
    env,
    app,
    repos,
    googleProvider,
    appleProvider,
    sentEmails,
    alerts,
    getNow,
    advanceSeconds,
  };
}

async function startAndPrepareOAuthCode(input: {
  readonly app: Express;
  readonly provider: OAuthProvider;
  readonly providerClient: WiredMockOAuthProvider;
  readonly flow: 'login' | 'link';
  readonly bearerToken?: string;
  readonly subject: string;
  readonly email: string;
  readonly emailVerified?: boolean;
  readonly displayName?: string;
}): Promise<{ readonly state: string; readonly code: string }> {
  const startReq = request(input.app).get(
    `/api/v1/auth/oauth/${input.provider}/start?flow=${input.flow}`,
  );
  if (input.bearerToken !== undefined) {
    startReq.set('Authorization', `Bearer ${input.bearerToken}`);
  }
  const startRes = await startReq.expect(200);
  const { authorization_url: authUrl, state } = startRes.body as {
    authorization_url: string;
    state: string;
  };
  const parsed = new URL(authUrl);
  const nonce = parsed.searchParams.get('nonce');
  const codeChallenge = parsed.searchParams.get('code_challenge');
  const redirectUri = parsed.searchParams.get('redirect_uri');
  if (nonce === null || codeChallenge === null || redirectUri === null) {
    throw new Error('Missing expected OAuth PKCE query parameters');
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
            email_verified: input.emailVerified ?? true,
            name: input.displayName ?? 'OAuth Wired User',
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
            email_verified: input.emailVerified ?? true,
            nonce,
            iat: nowSec,
            exp: nowSec + 300,
          },
        });

  const code = `auth-code-${crypto.randomUUID()}`;
  input.providerClient.registerCode(code, {
    idToken,
    expectedCodeChallenge: codeChallenge,
    expectedRedirectUri: redirectUri,
  });

  return { state, code };
}

describe('Phase 4 / Stage 9 Enterprise IAM — End-to-End Wired createApp() Integration Suite', () => {
  it('1. executes full wired TOTP lifecycle: login -> TOTP setup & verify -> logout -> MFA_REQUIRED handoff -> /auth/mfa/challenge -> working JWT, HttpOnly cookie & active session', async () => {
    const harness = createWiredIamHarness();
    const email = `wired.totp.${crypto.randomUUID().slice(0, 8)}@example.com`;

    // 1. Register and receive initial JWT + HttpOnly refresh cookie
    const regRes = await request(harness.app)
      .post('/api/v1/auth/register')
      .set('User-Agent', 'Mozilla/5.0 (Linux; X11) Chrome/131.0')
      .send({ email, password: STRONG_PASSWORD, display_name: 'Wired TOTP User' })
      .expect(201);

    const regToken = (regRes.body as { access_token: string }).access_token;
    const regCookie = extractRefreshCookie(regRes);
    expect(regCookie.token).not.toBeNull();
    expect(regCookie.rawHeader).toContain('HttpOnly');

    // 2. Setup TOTP via mounted /api/v1/auth/mfa/totp/setup
    const setupRes = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/setup')
      .set('Authorization', `Bearer ${regToken}`)
      .send({})
      .expect(200);

    const { secret, otpauth_url: otpauthUrl, issuer } = setupRes.body as {
      secret: string;
      otpauth_url: string;
      issuer: string;
    };
    expect(issuer).toBe('QG Bank');
    expect(otpauthUrl).toContain('otpauth://totp/');
    expect(secret.length).toBeGreaterThanOrEqual(16);

    // 3. Verify TOTP setup and receive 8 one-time backup codes
    const step1 = getTotpStep(Date.now());
    const verifyRes = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/verify')
      .set('Authorization', `Bearer ${regToken}`)
      .send({ code: computeTotpCode(secret, step1) })
      .expect(200);

    const verifyBody = verifyRes.body as { totp_enabled: boolean; backup_codes: string[] };
    expect(verifyBody.totp_enabled).toBe(true);
    expect(verifyBody.backup_codes).toHaveLength(8);

    const statusRes = await request(harness.app)
      .get('/api/v1/auth/mfa/status')
      .set('Authorization', `Bearer ${regToken}`)
      .expect(200);
    expect(statusRes.body).toMatchObject({
      totp_enabled: true,
      backup_codes_remaining: 8,
    });

    // 4. Logout revokes active session, bumps token_version, and clears HttpOnly cookie
    const logoutRes = await request(harness.app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${regToken}`)
      .send({})
      .expect(200);
    expect(logoutRes.body).toEqual({ logged_out: true });
    expect(extractRefreshCookie(logoutRes).rawHeader).toContain('Max-Age=0');

    // Old JWT is immediately rejected
    await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${regToken}`)
      .expect(401);

    // 5. Password login now triggers canonical 200 MFA_REQUIRED handoff (no refresh cookie yet!)
    const loginRes = await request(harness.app)
      .post('/api/v1/auth/login')
      .set('User-Agent', 'Mozilla/5.0 (Linux; X11) Chrome/131.0')
      .send({ email, password: STRONG_PASSWORD })
      .expect(200);

    const mfaHandoff = loginRes.body as {
      mfa_required: boolean;
      error: string;
      mfa_challenge_token: string;
      expires_in: number;
      available_methods: string[];
    };
    expect(mfaHandoff.mfa_required).toBe(true);
    expect(mfaHandoff.error).toBe(IAM_ERROR_CODES.MFA_REQUIRED);
    expect(mfaHandoff.expires_in).toBe(300);
    expect(mfaHandoff.available_methods).toEqual(['totp', 'email', 'backup_code']);
    expect(mfaHandoff.mfa_challenge_token).toMatch(/^v1\./);
    expect(extractRefreshCookie(loginRes).token).toBeNull();

    // Scoped MFA challenge token can NEVER be used as a Bearer access JWT
    await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${mfaHandoff.mfa_challenge_token}`)
      .expect(401);

    // Replaying the already-used setup TOTP step is blocked (monotonic anti-replay)
    const replayStepRes = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: mfaHandoff.mfa_challenge_token,
        method: 'totp',
        code: computeTotpCode(secret, step1),
      })
      .expect(401);
    expect((replayStepRes.body as { error: string }).error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

    // 6. Complete login via POST /api/v1/auth/mfa/challenge with next monotonic TOTP step
    const step2 = Math.max(getTotpStep(Date.now()), step1 + 1);
    const challengeRes = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .set('User-Agent', 'Mozilla/5.0 (Linux; X11) Chrome/131.0')
      .send({
        mfa_challenge_token: mfaHandoff.mfa_challenge_token,
        method: 'totp',
        code: computeTotpCode(secret, step2),
      })
      .expect(200);

    const postMfa = challengeRes.body as {
      access_token: string;
      token_type: string;
      expires_in: number;
      user: { id: string; email: string; display_name: string };
    };
    expect(postMfa.token_type).toBe('Bearer');
    expect(postMfa.user.email).toBe(email);

    const postMfaCookie = extractRefreshCookie(challengeRes);
    expect(postMfaCookie.token).not.toBeNull();
    expect(postMfaCookie.rawHeader).toContain('HttpOnly');
    expect(postMfaCookie.rawHeader).toContain('Path=/api/v1/auth');

    const claims = verifyAccessToken(postMfa.access_token, {
      secret: harness.env.JWT_SECRET,
      issuer: harness.env.JWT_ISSUER,
      audience: harness.env.JWT_AUDIENCE,
    });
    expect(claims.sid).toMatch(UUID_REGEX);
    expect(typeof claims.suat).toBe('number');

    // Single-use mfa_challenge_token cannot be replayed
    const challengeReplayRes = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: mfaHandoff.mfa_challenge_token,
        method: 'backup_code',
        code: verifyBody.backup_codes[0],
      })
      .expect(401);
    expect((challengeReplayRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED,
    );

    // 7. GET /api/v1/auth/sessions confirms the newly issued active session
    const sessionsRes = await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${postMfa.access_token}`)
      .expect(200);

    const { sessions } = sessionsRes.body as {
      sessions: Array<{ id: string; is_current: boolean; device_info: string }>;
    };
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe(claims.sid);
    expect(sessions[0]?.is_current).toBe(true);

    // Refresh cookie issued by MFA challenge rotates cleanly on POST /api/v1/auth/refresh
    const refreshRes = await request(harness.app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${postMfaCookie.token}`)
      .send({})
      .expect(200);
    expect(typeof (refreshRes.body as { access_token: string }).access_token).toBe('string');
    expect(extractRefreshCookie(refreshRes).token).not.toBe(postMfaCookie.token);
  });

  it('2. refresh rotation preserves step_up_verified_at; advancing nowProvider by 301s blocks all 4 critical routes with 403 STEP_UP_REQUIRED until unlocked via Passkey mode: step_up or POST /auth/step-up', async () => {
    // Anchor T0 at realNow - 301s so advancing by +301s lands right on realNow
    // (keeping both nowProvider-based Step-Up and Date.now()-based Passkey Step-Up synchronized).
    const initialNowMs = Date.now() - 301_000;
    const harness = createWiredIamHarness({ initialNowMs });
    const email = `wired.stepup.${crypto.randomUUID().slice(0, 8)}@example.com`;

    // 1. Register at T0
    const regRes = await request(harness.app)
      .post('/api/v1/auth/register')
      .send({ email, password: STRONG_PASSWORD, display_name: 'Step-Up E2E Owner' })
      .expect(201);

    const initialToken = (regRes.body as { access_token: string }).access_token;
    const initialRefreshCookie = extractRefreshCookie(regRes);
    expect(initialRefreshCookie.token).not.toBeNull();

    const initialClaims = verifyAccessToken(initialToken, {
      secret: harness.env.JWT_SECRET,
      issuer: harness.env.JWT_ISSUER,
      audience: harness.env.JWT_AUDIENCE,
      nowSeconds: Math.floor(harness.getNow().getTime() / 1_000),
    });
    expect(typeof initialClaims.suat).toBe('number');
    const originalSuat = initialClaims.suat!;

    // 2. Provision sensitive targets at T0 (while Step-Up is fresh):
    //    a) Family workspace (for DELETE /api/v1/families/:id/leave)
    const familyRes = await request(harness.app)
      .post('/api/v1/families')
      .set('Authorization', `Bearer ${initialToken}`)
      .send({ name: 'Wired Step-Up Family', default_currency: 'BRL' })
      .expect(201);
    const familyWorkspaceId = (familyRes.body as { workspace: { id: string } }).workspace.id;

    //    b) TOTP 2FA (for DELETE /api/v1/auth/mfa/totp)
    const totpSetupRes = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/setup')
      .set('Authorization', `Bearer ${initialToken}`)
      .send({})
      .expect(200);
    const totpSecret = (totpSetupRes.body as { secret: string }).secret;
    await request(harness.app)
      .post('/api/v1/auth/mfa/totp/verify')
      .set('Authorization', `Bearer ${initialToken}`)
      .send({ code: computeTotpCode(totpSecret, getTotpStep(Date.now())) })
      .expect(200);

    //    c) ES256 Passkey (for DELETE /api/v1/auth/passkeys/:id AND Passkey mode: 'step_up')
    const passkey = createSyntheticEs256Passkey();
    const pkRegOptRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/options')
      .set('Authorization', `Bearer ${initialToken}`)
      .send({})
      .expect(200);
    const { challenge_id: pkRegChallengeId, options: pkRegOptions } = pkRegOptRes.body as {
      challenge_id: string;
      options: { challenge: string; rp: { id: string } };
    };
    const pkRegVerifyRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/verify')
      .set('Authorization', `Bearer ${initialToken}`)
      .send({
        challenge_id: pkRegChallengeId,
        device_name: 'Wired E2E Hardware Key',
        credential: passkey.createRegistration({
          challenge: pkRegOptions.challenge,
          origin: WEBAUTHN_ORIGIN,
          rpId: pkRegOptions.rp.id,
          counter: 1,
        }),
      })
      .expect(201);
    const passkeyId = (pkRegVerifyRes.body as { passkey: { id: string } }).passkey.id;

    // 3. Advance +60s and rotate refresh token -> suat MUST stay pinned to originalSuat!
    harness.advanceSeconds(60);
    const refreshRes = await request(harness.app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialRefreshCookie.token}`)
      .send({})
      .expect(200);

    const rotatedToken = (refreshRes.body as { access_token: string }).access_token;
    const rotatedClaims = verifyAccessToken(rotatedToken, {
      secret: harness.env.JWT_SECRET,
      issuer: harness.env.JWT_ISSUER,
      audience: harness.env.JWT_AUDIENCE,
      nowSeconds: Math.floor(harness.getNow().getTime() / 1_000),
    });
    expect(rotatedClaims.suat).toBe(originalSuat);
    expect(rotatedClaims.sid).not.toBe(initialClaims.sid);

    // 4. Advance +241s (total +301s since T0) -> Step-Up expires across ALL 4 critical routes!
    harness.advanceSeconds(241);

    const stalePasswordRes = await request(harness.app)
      .patch('/api/v1/auth/password')
      .set('Authorization', `Bearer ${rotatedToken}`)
      .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD })
      .expect(403);
    expect((stalePasswordRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.STEP_UP_REQUIRED,
    );

    const staleLeaveRes = await request(harness.app)
      .delete(`/api/v1/families/${familyWorkspaceId}/leave`)
      .set('Authorization', `Bearer ${rotatedToken}`)
      .expect(403);
    expect((staleLeaveRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.STEP_UP_REQUIRED,
    );

    const staleTotpRes = await request(harness.app)
      .delete('/api/v1/auth/mfa/totp')
      .set('Authorization', `Bearer ${rotatedToken}`)
      .expect(403);
    expect((staleTotpRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.STEP_UP_REQUIRED,
    );

    const stalePasskeyRes = await request(harness.app)
      .delete(`/api/v1/auth/passkeys/${passkeyId}`)
      .set('Authorization', `Bearer ${rotatedToken}`)
      .expect(403);
    expect((stalePasskeyRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.STEP_UP_REQUIRED,
    );

    // 5. Unlock via Passkey Step-Up (POST /api/v1/auth/passkeys/login/options + verify mode: 'step_up')
    const pkStepUpOptRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .set('Authorization', `Bearer ${rotatedToken}`)
      .send({ mode: 'step_up' })
      .expect(200);
    const { challenge_id: pkStepUpChallengeId, options: pkStepUpOptions } =
      pkStepUpOptRes.body as {
        challenge_id: string;
        options: { challenge: string; rpId: string };
      };

    const pkStepUpVerifyRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .set('Authorization', `Bearer ${rotatedToken}`)
      .send({
        challenge_id: pkStepUpChallengeId,
        mode: 'step_up',
        credential: passkey.createAssertion({
          challenge: pkStepUpOptions.challenge,
          origin: WEBAUTHN_ORIGIN,
          rpId: pkStepUpOptions.rpId,
          counter: 2,
        }),
      })
      .expect(200);

    const passkeyStepUpBody = pkStepUpVerifyRes.body as {
      step_up_verified: boolean;
      step_up_expires_in: number;
      access_token: string;
    };
    expect(passkeyStepUpBody.step_up_verified).toBe(true);
    expect(passkeyStepUpBody.step_up_expires_in).toBe(300);

    // Passkey Step-Up unlocks DELETE /api/v1/families/:id/leave & DELETE /api/v1/auth/passkeys/:id
    const leaveOkRes = await request(harness.app)
      .delete(`/api/v1/families/${familyWorkspaceId}/leave`)
      .set('Authorization', `Bearer ${passkeyStepUpBody.access_token}`)
      .expect(200);
    expect(leaveOkRes.body).toMatchObject({
      workspace_id: familyWorkspaceId,
      status: 'REVOKED',
    });

    const removePasskeyRes = await request(harness.app)
      .delete(`/api/v1/auth/passkeys/${passkeyId}`)
      .set('Authorization', `Bearer ${passkeyStepUpBody.access_token}`)
      .expect(200);
    expect(removePasskeyRes.body).toEqual({
      removed: true,
      passkey_id: passkeyId,
    });

    // 6. Advance +305s so Passkey Step-Up also expires -> remaining critical routes return 403 again
    harness.advanceSeconds(305);

    const staleAgainTotp = await request(harness.app)
      .delete('/api/v1/auth/mfa/totp')
      .set('Authorization', `Bearer ${passkeyStepUpBody.access_token}`)
      .expect(403);
    expect((staleAgainTotp.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.STEP_UP_REQUIRED,
    );

    const staleAgainPass = await request(harness.app)
      .patch('/api/v1/auth/password')
      .set('Authorization', `Bearer ${passkeyStepUpBody.access_token}`)
      .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD })
      .expect(403);
    expect((staleAgainPass.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.STEP_UP_REQUIRED,
    );

    // 7. Unlock via POST /api/v1/auth/step-up (password) -> unlocks TOTP disable & password change
    const stepUpRes = await request(harness.app)
      .post('/api/v1/auth/step-up')
      .set('Authorization', `Bearer ${passkeyStepUpBody.access_token}`)
      .send({ method: 'password', password: STRONG_PASSWORD })
      .expect(200);

    const stepUpToken = (stepUpRes.body as { access_token: string }).access_token;

    const disableTotpRes = await request(harness.app)
      .delete('/api/v1/auth/mfa/totp')
      .set('Authorization', `Bearer ${stepUpToken}`)
      .expect(200);
    expect((disableTotpRes.body as { totp_enabled: boolean }).totp_enabled).toBe(false);

    const changePwdRes = await request(harness.app)
      .patch('/api/v1/auth/password')
      .set('Authorization', `Bearer ${stepUpToken}`)
      .send({ current_password: STRONG_PASSWORD, new_password: ROTATED_PASSWORD })
      .expect(200);

    const postPwdToken = (changePwdRes.body as { access_token: string }).access_token;
    expect(typeof postPwdToken).toBe('string');

    // Old token is revoked by password change; fresh session token works
    await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${stepUpToken}`)
      .expect(401);

    await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${postPwdToken}`)
      .expect(200);
  });

  it('3. replaying an old refresh token revokes the ENTIRE token_family_id so EVEN the newly rotated access token fails immediately with 401 UNAUTHORIZED while leaving separate device families intact', async () => {
    const harness = createWiredIamHarness();
    const email = `wired.reuse.${crypto.randomUUID().slice(0, 8)}@example.com`;

    // Device A registers (Family #1)
    const regRes = await request(harness.app)
      .post('/api/v1/auth/register')
      .set('User-Agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1')
      .send({ email, password: STRONG_PASSWORD, display_name: 'Reuse Defense User' })
      .expect(201);

    const family1Token1 = (regRes.body as { access_token: string }).access_token;
    const family1Refresh1 = extractRefreshCookie(regRes).token!;
    expect(harness.alerts).toHaveLength(0);

    // Device B logs in with a brand-new fingerprint (Family #2) -> triggers NEW_DEVICE_LOGIN_ALERT
    const deviceBRes = await request(harness.app)
      .post('/api/v1/auth/login')
      .set('User-Agent', 'Mozilla/5.0 (Linux; Android 15) Mobile Firefox/132.0')
      .send({ email, password: STRONG_PASSWORD })
      .expect(200);

    const deviceBToken = (deviceBRes.body as { access_token: string }).access_token;
    expect(harness.alerts).toHaveLength(1);
    expect(harness.alerts[0]?.email).toBe(email);

    // Device A legitimately rotates refresh token (Family #1: session1 -> session2)
    const rotateRes = await request(harness.app)
      .post('/api/v1/auth/refresh')
      .set('User-Agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${family1Refresh1}`)
      .send({})
      .expect(200);

    const family1Token2 = (rotateRes.body as { access_token: string }).access_token;
    const family1Refresh2 = extractRefreshCookie(rotateRes).token!;
    expect(family1Refresh2).not.toBe(family1Refresh1);

    // Confirm newly rotated access token works right before attack, while replaced session1 token fails
    await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${family1Token2}`)
      .expect(200);
    await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${family1Token1}`)
      .expect(401);

    // Attacker replays stolen old refresh token (family1Refresh1) on wired createApp()!
    const replayRes = await request(harness.app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${family1Refresh1}`)
      .send({})
      .expect(401);

    expect((replayRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.TOKEN_REUSE_DETECTED,
    );
    expect(extractRefreshCookie(replayRes).rawHeader).toContain('Max-Age=0');

    // CRITICAL INVARIANT: EVEN the newly rotated access token (family1Token2) fails IMMEDIATELY with 401 UNAUTHORIZED!
    const revokedAccessSessionsRes = await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${family1Token2}`)
      .expect(401);
    expect((revokedAccessSessionsRes.body as { error: string }).error).toBe('UNAUTHORIZED');

    const revokedAccessMeRes = await request(harness.app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${family1Token2}`)
      .expect(401);
    expect((revokedAccessMeRes.body as { error: string }).error).toBe('UNAUTHORIZED');

    // Newly rotated refresh cookie (family1Refresh2) also fails because its family was revoked!
    const revokedRefreshRes = await request(harness.app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${family1Refresh2}`)
      .send({})
      .expect(401);
    expect((revokedRefreshRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.TOKEN_REUSE_DETECTED,
    );

    // Independent Device B (different token_family_id) remains active and sees only itself
    const deviceBSessionsRes = await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${deviceBToken}`)
      .expect(200);
    const deviceBSessions = (
      deviceBSessionsRes.body as { sessions: Array<{ is_current: boolean }> }
    ).sessions;
    expect(deviceBSessions).toHaveLength(1);
    expect(deviceBSessions[0]?.is_current).toBe(true);
  });

  it('4. OAuth Google returning user with TOTP enabled hits MFA_REQUIRED handoff cleanly on wired createApp(), then completes login via POST /api/v1/auth/mfa/challenge (TOTP, Backup Code & Email Magic Code)', async () => {
    const harness = createWiredIamHarness();
    const googleSub = `google-sub-mfa-${crypto.randomUUID().slice(0, 8)}`;
    const email = `wired.oauth.mfa.${crypto.randomUUID().slice(0, 8)}@example.com`;

    // 1. First-time Google OAuth signup -> 201 passwordless user + Personal HQ + session
    const signupOAuth = await startAndPrepareOAuthCode({
      app: harness.app,
      provider: 'google',
      providerClient: harness.googleProvider,
      flow: 'login',
      subject: googleSub,
      email,
      displayName: 'OAuth MFA User',
    });

    const signupRes = await request(harness.app)
      .post('/api/v1/auth/oauth/google/callback')
      .send({ code: signupOAuth.code, state: signupOAuth.state })
      .expect(201);

    const signupBody = signupRes.body as {
      access_token: string;
      is_new_user: boolean;
      provider: string;
      user: { id: string; email: string };
      default_workspace: { id: string; type: string };
    };
    expect(signupBody.is_new_user).toBe(true);
    expect(signupBody.provider).toBe('google');
    expect(signupBody.default_workspace.type).toBe('PERSONAL');
    expect(extractRefreshCookie(signupRes).token).not.toBeNull();

    // Confirm passwordless state & active Google identity
    const identitiesRes = await request(harness.app)
      .get('/api/v1/auth/oauth/identities')
      .set('Authorization', `Bearer ${signupBody.access_token}`)
      .expect(200);
    expect(identitiesRes.body).toMatchObject({
      has_password: false,
      passkey_count: 0,
    });

    // 2. Enable TOTP MFA on this Google OAuth user
    const setupRes = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/setup')
      .set('Authorization', `Bearer ${signupBody.access_token}`)
      .send({})
      .expect(200);
    const secret = (setupRes.body as { secret: string }).secret;

    const step1 = getTotpStep(Date.now());
    const verifyRes = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/verify')
      .set('Authorization', `Bearer ${signupBody.access_token}`)
      .send({ code: computeTotpCode(secret, step1) })
      .expect(200);
    const backupCodes = (verifyRes.body as { backup_codes: string[] }).backup_codes;
    expect(backupCodes).toHaveLength(8);

    // 3. Returning Google OAuth login hits MFA_REQUIRED handoff (NO refresh cookie yet!)
    const returnOAuth1 = await startAndPrepareOAuthCode({
      app: harness.app,
      provider: 'google',
      providerClient: harness.googleProvider,
      flow: 'login',
      subject: googleSub,
      email,
    });

    const mfaHandoffRes = await request(harness.app)
      .post('/api/v1/auth/oauth/google/callback')
      .send({ code: returnOAuth1.code, state: returnOAuth1.state })
      .expect(200);

    const handoff1 = mfaHandoffRes.body as {
      mfa_required: boolean;
      error: string;
      mfa_challenge_token: string;
      expires_in: number;
      available_methods: string[];
    };
    expect(handoff1.mfa_required).toBe(true);
    expect(handoff1.error).toBe(IAM_ERROR_CODES.MFA_REQUIRED);
    expect(handoff1.expires_in).toBe(300);
    expect(handoff1.available_methods).toEqual(['totp', 'email', 'backup_code']);
    expect(extractRefreshCookie(mfaHandoffRes).token).toBeNull();

    // 4. Complete returning Google OAuth login via TOTP on POST /api/v1/auth/mfa/challenge
    const step2 = Math.max(getTotpStep(Date.now()), step1 + 1);
    const totpCompleteRes = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: handoff1.mfa_challenge_token,
        method: 'totp',
        code: computeTotpCode(secret, step2),
      })
      .expect(200);

    const totpSessionToken = (totpCompleteRes.body as { access_token: string }).access_token;
    expect(extractRefreshCookie(totpCompleteRes).token).not.toBeNull();

    const sessionsAfterTotp = await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${totpSessionToken}`)
      .expect(200);
    expect(
      (sessionsAfterTotp.body as { sessions: Array<{ is_current: boolean }> }).sessions.some(
        (s) => s.is_current,
      ),
    ).toBe(true);

    // 5. Returning Google OAuth login completed via single-use backup_code
    const returnOAuth2 = await startAndPrepareOAuthCode({
      app: harness.app,
      provider: 'google',
      providerClient: harness.googleProvider,
      flow: 'login',
      subject: googleSub,
      email,
    });
    const handoff2Res = await request(harness.app)
      .post('/api/v1/auth/oauth/google/callback')
      .send({ code: returnOAuth2.code, state: returnOAuth2.state })
      .expect(200);
    const handoff2Token = (handoff2Res.body as { mfa_challenge_token: string })
      .mfa_challenge_token;

    const backupCompleteRes = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: handoff2Token,
        method: 'backup_code',
        code: backupCodes[0],
      })
      .expect(200);
    const backupSessionToken = (backupCompleteRes.body as { access_token: string }).access_token;
    expect(extractRefreshCookie(backupCompleteRes).token).not.toBeNull();

    const statusAfterBackup = await request(harness.app)
      .get('/api/v1/auth/mfa/status')
      .set('Authorization', `Bearer ${backupSessionToken}`)
      .expect(200);
    expect((statusAfterBackup.body as { backup_codes_remaining: number }).backup_codes_remaining).toBe(
      7,
    );

    // 6. Returning Google OAuth login completed via Email Magic Code fallback
    const returnOAuth3 = await startAndPrepareOAuthCode({
      app: harness.app,
      provider: 'google',
      providerClient: harness.googleProvider,
      flow: 'login',
      subject: googleSub,
      email,
    });
    const handoff3Res = await request(harness.app)
      .post('/api/v1/auth/oauth/google/callback')
      .send({ code: returnOAuth3.code, state: returnOAuth3.state })
      .expect(200);
    const handoff3Token = (handoff3Res.body as { mfa_challenge_token: string })
      .mfa_challenge_token;

    await request(harness.app)
      .post('/api/v1/auth/mfa/email/send')
      .send({ mfa_challenge_token: handoff3Token })
      .expect(200);

    const dispatched = harness.sentEmails.at(-1);
    expect(dispatched).toBeDefined();
    expect(dispatched?.email).toBe(email);
    expect(dispatched?.purpose).toBe('login_mfa');

    const emailCompleteRes = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: handoff3Token,
        method: 'email',
        code: dispatched!.code,
      })
      .expect(200);
    const emailSessionToken = (emailCompleteRes.body as { access_token: string }).access_token;
    expect(extractRefreshCookie(emailCompleteRes).token).not.toBeNull();

    await request(harness.app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${emailSessionToken}`)
      .expect(200);
  });

  it('5. enforces Anti-ATO OAuth linking (409 ACCOUNT_LINK_REQUIRED -> explicit link -> safe unlink) and end-to-end ES256 Passkey passwordless login on wired createApp()', async () => {
    const harness = createWiredIamHarness();
    const email = `wired.link.passkey.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const googleSub = `google-sub-link-${crypto.randomUUID().slice(0, 8)}`;

    // 1. Register local password account
    const regRes = await request(harness.app)
      .post('/api/v1/auth/register')
      .send({ email, password: STRONG_PASSWORD, display_name: 'Local Account Owner' })
      .expect(201);
    const localToken = (regRes.body as { access_token: string }).access_token;

    // 2. Unlinked Google OAuth login with same email MUST fail with 409 ACCOUNT_LINK_REQUIRED (Anti-ATO)
    const attackOAuth = await startAndPrepareOAuthCode({
      app: harness.app,
      provider: 'google',
      providerClient: harness.googleProvider,
      flow: 'login',
      subject: googleSub,
      email,
    });
    const conflictRes = await request(harness.app)
      .post('/api/v1/auth/oauth/google/callback')
      .send({ code: attackOAuth.code, state: attackOAuth.state })
      .expect(409);
    expect((conflictRes.body as { error: string }).error).toBe(
      IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED,
    );

    // 3. Explicit authenticated link succeeds, then unlink succeeds because user retains a password
    const linkOAuth = await startAndPrepareOAuthCode({
      app: harness.app,
      provider: 'google',
      providerClient: harness.googleProvider,
      flow: 'link',
      bearerToken: localToken,
      subject: googleSub,
      email,
    });
    const linkRes = await request(harness.app)
      .post('/api/v1/auth/oauth/google/link')
      .set('Authorization', `Bearer ${localToken}`)
      .send({ code: linkOAuth.code, state: linkOAuth.state })
      .expect(200);
    expect(linkRes.body).toMatchObject({
      linked: true,
      identity: { provider: 'google', email, email_verified: true },
    });

    const unlinkRes = await request(harness.app)
      .delete('/api/v1/auth/oauth/google/unlink')
      .set('Authorization', `Bearer ${localToken}`)
      .expect(200);
    expect(unlinkRes.body).toEqual({ unlinked: true, provider: 'google' });

    // 4. Register ES256 Passkey & sign in passwordlessly -> real active session + HttpOnly cookie
    const passkey = createSyntheticEs256Passkey();
    const regOptRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/options')
      .set('Authorization', `Bearer ${localToken}`)
      .send({})
      .expect(200);
    const { challenge_id: regChallengeId, options: regOptions } = regOptRes.body as {
      challenge_id: string;
      options: { challenge: string; rp: { id: string } };
    };
    await request(harness.app)
      .post('/api/v1/auth/passkeys/register/verify')
      .set('Authorization', `Bearer ${localToken}`)
      .send({
        challenge_id: regChallengeId,
        device_name: 'MacBook TouchID',
        credential: passkey.createRegistration({
          challenge: regOptions.challenge,
          origin: WEBAUTHN_ORIGIN,
          rpId: regOptions.rp.id,
          counter: 10,
        }),
      })
      .expect(201);

    const loginOptRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .send({ email, mode: 'login' })
      .expect(200);
    const { challenge_id: loginChallengeId, options: loginOptions } = loginOptRes.body as {
      challenge_id: string;
      options: { challenge: string; rpId: string; allowCredentials: Array<{ id: string }> };
    };
    expect(loginOptions.allowCredentials.map((c) => c.id)).toContain(passkey.credentialId);

    const loginVerifyRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .send({
        challenge_id: loginChallengeId,
        mode: 'login',
        credential: passkey.createAssertion({
          challenge: loginOptions.challenge,
          origin: WEBAUTHN_ORIGIN,
          rpId: loginOptions.rpId,
          counter: 11,
        }),
      })
      .expect(200);

    const passkeyJwt = (loginVerifyRes.body as { access_token: string }).access_token;
    expect(extractRefreshCookie(loginVerifyRes).token).not.toBeNull();

    const sessionsRes = await request(harness.app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${passkeyJwt}`)
      .expect(200);
    expect(
      (sessionsRes.body as { sessions: Array<{ is_current: boolean }> }).sessions.some(
        (s) => s.is_current,
      ),
    ).toBe(true);
  });
});
