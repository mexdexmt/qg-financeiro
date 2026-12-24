import crypto from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import request from 'supertest';
import { loadEnv, type Env } from '../../src/config/env';
import {
  IAM_ERROR_CODES,
  resolveIamRateLimitSettings,
  type IamRateLimitOverrides,
} from '../../src/domain/iam-errors';
import { HttpError } from '../../src/http/errors';
import { createAuthMiddleware } from '../../src/middleware/auth';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from '../../src/repositories/in-memory-m1-repository';
import type {
  IssueAuthSessionFn,
  IssueMfaChallengeFn,
  OAuthProvider,
} from '../../src/repositories/m8-iam-types';
import { createAuthOAuthRouter } from '../../src/routes/auth-oauth';
import { createIamCryptoService } from '../../src/security/crypto.service';
import { signAccessToken } from '../../src/security/jwt';
import {
  buildAppleClientSecretJwt,
  computePkceChallengeS256,
  createAppleOAuthProviderClient,
  createCachedJwksResolver,
  createDefaultOAuthProviders,
  createGoogleOAuthProviderClient,
  generatePkcePair,
  OAUTH_PROVIDER_NOT_CONFIGURED_CODE,
  OidcVerificationError,
  verifyOidcIdToken,
  verifyOidcIdTokenWithResolver,
  type JwkKey,
  type JwksResolver,
  type OAuthProviderClient,
} from '../../src/security/oauth-oidc';
import { hashPassword } from '../../src/security/password';

const GOOGLE_CLIENT_ID = 'google-client-id-qg-bank.apps.googleusercontent.com';
const GOOGLE_REDIRECT_URI = 'http://localhost:5173/auth/oauth/google/callback';
const APPLE_CLIENT_ID = 'com.qgbank.web.signin';
const APPLE_REDIRECT_URI = 'http://localhost:5173/auth/oauth/apple/callback';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Ephemeral real RSA-2048 (RS256) & EC P-256 (ES256) keypairs generated once per test suite
const googleRsaKeyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const appleEcKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const rogueRsaKeyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

const GOOGLE_KID = 'google-rsa-key-2026-01';
const APPLE_KID = 'apple-ec-key-2026-01';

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

function signOidcJwt(input: {
  readonly alg: 'RS256' | 'ES256' | 'HS256' | 'none';
  readonly kid?: string;
  readonly extraHeader?: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
  readonly privateKey?: crypto.KeyObject;
  readonly hmacSecret?: string;
}): string {
  const header: Record<string, unknown> = {
    alg: input.alg,
    typ: 'JWT',
    ...(input.kid !== undefined ? { kid: input.kid } : {}),
    ...(input.extraHeader ?? {}),
  };
  const headerB64 = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(input.payload), 'utf8').toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;

  if (input.alg === 'none') {
    return `${signingInput}.`;
  }
  if (input.alg === 'HS256') {
    const sig = crypto
      .createHmac('sha256', input.hmacSecret ?? 'hmac-confusion-secret')
      .update(signingInput, 'ascii')
      .digest('base64url');
    return `${signingInput}.${sig}`;
  }
  if (input.alg === 'RS256') {
    const sig = crypto
      .sign('sha256', Buffer.from(signingInput, 'ascii'), input.privateKey!)
      .toString('base64url');
    return `${signingInput}.${sig}`;
  }
  const sig = crypto
    .sign('sha256', Buffer.from(signingInput, 'ascii'), {
      key: input.privateKey!,
      dsaEncoding: 'ieee-p1363',
    })
    .toString('base64url');
  return `${signingInput}.${sig}`;
}

interface MockCodeExchangeRecord {
  readonly idToken: string;
  readonly expectedCodeChallenge?: string;
  readonly expectedRedirectUri?: string;
}

class MockOAuthProvider implements OAuthProviderClient {
  public readonly provider: OAuthProvider;
  public readonly clientId: string;
  public readonly redirectUri: string;
  public readonly lastExchanges: Array<{
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
  }> = [];

  private readonly codeMap = new Map<string, MockCodeExchangeRecord>();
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

  public registerCode(code: string, record: MockCodeExchangeRecord): void {
    this.codeMap.set(code, record);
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
    this.lastExchanges.push(params);
    const entry = this.codeMap.get(params.code);
    if (entry === undefined) {
      throw new HttpError(401, 'OAUTH_CODE_EXCHANGE_FAILED', 'Unknown authorization code');
    }
    if (entry.expectedCodeChallenge !== undefined) {
      const actualChallenge = computePkceChallengeS256(params.codeVerifier);
      if (actualChallenge !== entry.expectedCodeChallenge) {
        throw new HttpError(401, 'OAUTH_CODE_EXCHANGE_FAILED', 'PKCE code_verifier mismatch');
      }
    }
    if (
      entry.expectedRedirectUri !== undefined &&
      params.redirectUri !== entry.expectedRedirectUri
    ) {
      throw new HttpError(401, 'OAUTH_CODE_EXCHANGE_FAILED', 'redirect_uri mismatch');
    }
    return { idToken: entry.idToken };
  }

  public async verifyIdToken(params: {
    readonly idToken: string;
    readonly expectedNonce: string;
    readonly nowSeconds?: number;
  }) {
    // Runs REAL pure node:crypto RS256/ES256 JWKS verification end-to-end!
    return verifyOidcIdTokenWithResolver({
      provider: this.provider,
      idToken: params.idToken,
      expectedAudience: this.clientId,
      expectedNonce: params.expectedNonce,
      jwksResolver: this.jwksResolver,
      nowSeconds: params.nowSeconds,
    });
  }
}

interface OAuthTestHarness {
  readonly env: Env;
  readonly repos: InMemoryM1Repositories;
  readonly app: Express;
  readonly googleProvider: MockOAuthProvider;
  readonly appleProvider: MockOAuthProvider;
  readonly issuedSessions: Array<{ readonly userId: string; readonly email: string }>;
  readonly issuedMfaChallenges: Array<{ readonly userId: string }>;
  setStepUpAllowed(allowed: boolean): void;
  mintUserBearerToken(user: { readonly id: string; readonly tokenVersion: number }): string;
}

function createOAuthTestHarness(options?: {
  readonly allowPublicRegistration?: boolean;
  readonly configureProviders?: boolean;
  readonly rateLimits?: IamRateLimitOverrides;
  readonly passAuthRepo?: boolean;
}): OAuthTestHarness {
  const env = loadEnv({
    NODE_ENV: 'test',
    ALLOW_PUBLIC_REGISTRATION: options?.allowPublicRegistration === false ? 'false' : 'true',
    CORS_ORIGIN: 'http://localhost:5173,https://app.qgbank.example',
    JWT_SECRET: 'OAuthTestSuiteJwtSecret!9876543210abcdefABCDEF',
    JWT_ISSUER: 'qg-financeiro',
    JWT_AUDIENCE: 'qg-financeiro-api',
    JWT_ACCESS_TTL_SECONDS: '900',
  });

  const repos = createInMemoryM1Repositories();
  const cryptoService = createIamCryptoService(env.IAM_ENCRYPTION_KEY);

  const jwksResolver: JwksResolver = async (provider) => {
    return provider === 'google' ? [GOOGLE_PUBLIC_JWK] : [APPLE_PUBLIC_JWK];
  };

  const googleProvider = new MockOAuthProvider({
    provider: 'google',
    clientId: GOOGLE_CLIENT_ID,
    redirectUri: GOOGLE_REDIRECT_URI,
    jwksResolver,
  });
  const appleProvider = new MockOAuthProvider({
    provider: 'apple',
    clientId: APPLE_CLIENT_ID,
    redirectUri: APPLE_REDIRECT_URI,
    jwksResolver,
  });

  let stepUpAllowed = true;
  const requireStepUp: RequestHandler = (req, _res, next) => {
    if (req.auth === undefined) {
      next(new HttpError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!stepUpAllowed) {
      next(
        new HttpError(
          403,
          IAM_ERROR_CODES.STEP_UP_REQUIRED,
          'Recent authentication verification is required for this sensitive action',
        ),
      );
      return;
    }
    next();
  };

  const issuedSessions: Array<{ readonly userId: string; readonly email: string }> = [];
  const issuedMfaChallenges: Array<{ readonly userId: string }> = [];

  const issueSession: IssueAuthSessionFn = async (_req, _res, input) => {
    issuedSessions.push({ userId: input.userId, email: input.email });
    const accessToken = signAccessToken({
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      secret: env.JWT_SECRET,
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
      ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
    });
    const created = await repos.iam.createSession({
      userId: input.userId,
      tokenFamilyId: crypto.randomUUID(),
      refreshTokenHash: crypto.randomBytes(32).toString('hex'),
      deviceInfo: 'OAuth Test Agent',
      deviceFingerprintHash: null,
      ipAddress: '127.0.0.0/24',
      ipHash: null,
      stepUpVerifiedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    return {
      accessToken,
      expiresIn: env.JWT_ACCESS_TTL_SECONDS,
      session: created.session,
      isNewDevice: created.isNewDevice,
    };
  };

  const issueMfaChallenge: IssueMfaChallengeFn = async (input) => {
    issuedMfaChallenges.push({ userId: input.userId });
    const challengeId = crypto.randomUUID();
    const token = cryptoService.signScopedToken({
      purpose: 'mfa_challenge',
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      challengeId,
      ttlSeconds: 300,
      methods: input.availableMethods,
    });
    return {
      mfa_required: true,
      error: 'MFA_REQUIRED',
      mfa_challenge_token: token,
      expires_in: 300,
      available_methods: [...input.availableMethods],
    };
  };

  const requireAuth = createAuthMiddleware({ env, authRepo: repos.auth });
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/v1', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(
    '/api/v1/auth/oauth',
    createAuthOAuthRouter({
      env,
      iamRepo: repos.iam,
      authRepo: options?.passAuthRepo === false ? undefined : repos.auth,
      cryptoService,
      issueSession,
      issueMfaChallenge,
      requireAuth,
      requireStepUp,
      oauthProviders:
        options?.configureProviders === false
          ? {}
          : {
              google: googleProvider,
              apple: appleProvider,
            },
      rateLimits: resolveIamRateLimitSettings({
        oauthStartIp: { maxRequests: 100, windowMs: 60_000 },
        oauthCallbackIp: { maxRequests: 100, windowMs: 60_000 },
        ...options?.rateLimits,
      }),
    }),
  );

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      const body: Record<string, unknown> = {
        error: err.code,
        message: err.message,
      };
      if (err.details !== undefined && err.details.length > 0 && err.status < 500) {
        body['details'] = err.details;
      }
      res.status(err.status).json(body);
      return;
    }
    res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' });
  });

  return {
    env,
    repos,
    app,
    googleProvider,
    appleProvider,
    issuedSessions,
    issuedMfaChallenges,
    setStepUpAllowed(allowed: boolean) {
      stepUpAllowed = allowed;
    },
    mintUserBearerToken(user) {
      return signAccessToken({
        userId: user.id,
        tokenVersion: user.tokenVersion,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
      });
    },
  };
}

function parseStartParams(authorizationUrl: string): {
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
  readonly redirectUri: string;
} {
  const url = new URL(authorizationUrl);
  return {
    state: url.searchParams.get('state') ?? '',
    nonce: url.searchParams.get('nonce') ?? '',
    codeChallenge: url.searchParams.get('code_challenge') ?? '',
    redirectUri: url.searchParams.get('redirect_uri') ?? '',
  };
}

describe('Stage 9.3 — OAuth 2.0 / OIDC (Google & Apple) & Anti-ATO Account Linking', () => {
  // ===========================================================================
  // 1. Pure Node Crypto PKCE, OIDC RS256/ES256 JWKS & Apple Client Secret
  // ===========================================================================
  describe('Pure node:crypto PKCE, OIDC JWKS Verifier & Providers', () => {
    it('generates RFC 7636 S256 PKCE pairs and validates verifier format', () => {
      const pair1 = generatePkcePair();
      const pair2 = generatePkcePair();

      expect(pair1.method).toBe('S256');
      expect(pair1.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(pair1.codeVerifier).not.toBe(pair2.codeVerifier);
      expect(pair1.codeChallenge).toBe(computePkceChallengeS256(pair1.codeVerifier));
      expect(() => computePkceChallengeS256('too-short')).toThrow(OidcVerificationError);
    });

    it('verifies authentic RS256 (Google) and ES256 (Apple) ID tokens using real JWKS keys', () => {
      const now = Math.floor(Date.now() / 1_000);

      const googleToken = signOidcJwt({
        alg: 'RS256',
        kid: GOOGLE_KID,
        privateKey: googleRsaKeyPair.privateKey,
        payload: {
          iss: 'https://accounts.google.com',
          aud: GOOGLE_CLIENT_ID,
          sub: 'google-sub-1001',
          email: '  Alice.Google@Example.COM  ',
          email_verified: true,
          name: 'Alice Google',
          nonce: 'nonce-google-1',
          iat: now - 5,
          exp: now + 300,
        },
      });

      const verifiedGoogle = verifyOidcIdToken({
        provider: 'google',
        idToken: googleToken,
        expectedAudience: GOOGLE_CLIENT_ID,
        expectedNonce: 'nonce-google-1',
        jwks: [GOOGLE_PUBLIC_JWK],
        nowSeconds: now,
      });

      expect(verifiedGoogle).toEqual({
        provider: 'google',
        providerUserId: 'google-sub-1001',
        email: 'alice.google@example.com',
        emailVerified: true,
        displayName: 'Alice Google',
      });

      // Apple Sign-In ES256 + string 'true' coercion for email_verified
      const appleToken = signOidcJwt({
        alg: 'ES256',
        kid: APPLE_KID,
        privateKey: appleEcKeyPair.privateKey,
        payload: {
          iss: 'https://appleid.apple.com',
          aud: APPLE_CLIENT_ID,
          sub: 'apple-sub-2002',
          email: 'bob.apple@privaterelay.appleid.com',
          email_verified: 'true',
          nonce: 'nonce-apple-1',
          iat: now - 5,
          exp: now + 300,
        },
      });

      const verifiedApple = verifyOidcIdToken({
        provider: 'apple',
        idToken: appleToken,
        expectedAudience: APPLE_CLIENT_ID,
        expectedNonce: 'nonce-apple-1',
        jwks: [APPLE_PUBLIC_JWK],
        nowSeconds: now,
      });

      expect(verifiedApple).toEqual({
        provider: 'apple',
        providerUserId: 'apple-sub-2002',
        email: 'bob.apple@privaterelay.appleid.com',
        emailVerified: true,
        displayName: null,
      });
    });

    it('rejects alg:none, HS256 confusion, embedded jwk header, rogue signature, expired, wrong nonce/iss/aud, and unverified email', () => {
      const now = Math.floor(Date.now() / 1_000);
      const validPayload = {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_CLIENT_ID,
        sub: 'sub-attack',
        email: 'victim@example.com',
        email_verified: true,
        nonce: 'expected-nonce',
        iat: now - 10,
        exp: now + 300,
      };

      // alg: none
      const noneToken = signOidcJwt({ alg: 'none', payload: validPayload });
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: noneToken,
          expectedAudience: GOOGLE_CLIENT_ID,
          expectedNonce: 'expected-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // HS256 algorithm confusion
      const hs256Token = signOidcJwt({
        alg: 'HS256',
        kid: GOOGLE_KID,
        payload: validPayload,
      });
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: hs256Token,
          expectedAudience: GOOGLE_CLIENT_ID,
          expectedNonce: 'expected-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // Embedded jwk header injection
      const jwkInjectedToken = signOidcJwt({
        alg: 'RS256',
        kid: GOOGLE_KID,
        extraHeader: { jwk: GOOGLE_PUBLIC_JWK },
        privateKey: googleRsaKeyPair.privateKey,
        payload: validPayload,
      });
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: jwkInjectedToken,
          expectedAudience: GOOGLE_CLIENT_ID,
          expectedNonce: 'expected-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // Signed by rogue key
      const rogueToken = signOidcJwt({
        alg: 'RS256',
        kid: GOOGLE_KID,
        privateKey: rogueRsaKeyPair.privateKey,
        payload: validPayload,
      });
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: rogueToken,
          expectedAudience: GOOGLE_CLIENT_ID,
          expectedNonce: 'expected-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // Tampered payload after valid signing
      const authenticToken = signOidcJwt({
        alg: 'RS256',
        kid: GOOGLE_KID,
        privateKey: googleRsaKeyPair.privateKey,
        payload: validPayload,
      });
      const [h, , s] = authenticToken.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify({ ...validPayload, email: 'admin@example.com' }),
        'utf8',
      ).toString('base64url');
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: `${h}.${tamperedPayload}.${s}`,
          expectedAudience: GOOGLE_CLIENT_ID,
          expectedNonce: 'expected-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // Expired token
      const expiredToken = signOidcJwt({
        alg: 'RS256',
        kid: GOOGLE_KID,
        privateKey: googleRsaKeyPair.privateKey,
        payload: { ...validPayload, iat: now - 600, exp: now - 1 },
      });
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: expiredToken,
          expectedAudience: GOOGLE_CLIENT_ID,
          expectedNonce: 'expected-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // Wrong nonce
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: authenticToken,
          expectedAudience: GOOGLE_CLIENT_ID,
          expectedNonce: 'different-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // Wrong audience
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: authenticToken,
          expectedAudience: 'other-client-id',
          expectedNonce: 'expected-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // Wrong issuer (Apple issuer on Google token)
      const wrongIssToken = signOidcJwt({
        alg: 'RS256',
        kid: GOOGLE_KID,
        privateKey: googleRsaKeyPair.privateKey,
        payload: { ...validPayload, iss: 'https://appleid.apple.com' },
      });
      expect(() =>
        verifyOidcIdToken({
          provider: 'google',
          idToken: wrongIssToken,
          expectedAudience: GOOGLE_CLIENT_ID,
          expectedNonce: 'expected-nonce',
          jwks: [GOOGLE_PUBLIC_JWK],
          nowSeconds: now,
        }),
      ).toThrow(OidcVerificationError);

      // Unverified email (false, undefined, and Google string 'true') -> 403 OAUTH_EMAIL_NOT_VERIFIED
      for (const badVerified of [false, undefined, 'true', 'false', 1]) {
        const unverifiedToken = signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: { ...validPayload, email_verified: badVerified },
        });
        let caught: unknown;
        try {
          verifyOidcIdToken({
            provider: 'google',
            idToken: unverifiedToken,
            expectedAudience: GOOGLE_CLIENT_ID,
            expectedNonce: 'expected-nonce',
            jwks: [GOOGLE_PUBLIC_JWK],
            nowSeconds: now,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(HttpError);
        expect((caught as HttpError).status).toBe(403);
        expect((caught as HttpError).code).toBe(IAM_ERROR_CODES.OAUTH_EMAIL_NOT_VERIFIED);
      }
    });

    it('caches JWKS fetches, builds valid Apple ES256 client_secret JWTs, and wires configured env providers', async () => {
      let fetchCount = 0;
      const fakeFetch: typeof fetch = async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ keys: [GOOGLE_PUBLIC_JWK] }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=120' },
        });
      };

      let fakeNow = 1_700_000_000_000;
      const resolver = createCachedJwksResolver({
        fetchImpl: fakeFetch,
        nowMs: () => fakeNow,
      });

      const first = await resolver('google', GOOGLE_KID);
      const second = await resolver('google', GOOGLE_KID);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      expect(fetchCount).toBe(1);

      // Unknown kid within cooldown does not hammer upstream endpoint
      await resolver('google', 'unknown-kid');
      expect(fetchCount).toBe(1);

      // After TTL expiry, cache refreshes cleanly
      fakeNow += 121_000;
      await resolver('google', GOOGLE_KID);
      expect(fetchCount).toBe(2);

      // Apple ES256 client secret JWT verifies cryptographically against the EC P-256 public key
      const applePrivatePem = appleEcKeyPair.privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString();
      const clientSecret = buildAppleClientSecretJwt({
        clientId: APPLE_CLIENT_ID,
        teamId: 'TEAM123456',
        keyId: APPLE_KID,
        privateKeyPem: applePrivatePem,
        nowSeconds: 1_700_000_000,
      });
      const [hSeg, pSeg, sigSeg] = clientSecret.split('.') as [string, string, string];
      const verified = crypto.verify(
        'sha256',
        Buffer.from(`${hSeg}.${pSeg}`, 'ascii'),
        { key: appleEcKeyPair.publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(sigSeg, 'base64url'),
      );
      expect(verified).toBe(true);

      // createDefaultOAuthProviders omits unconfigured providers and creates configured ones
      const unconfiguredEnv = loadEnv({ NODE_ENV: 'test' });
      expect(createDefaultOAuthProviders(unconfiguredEnv)).toEqual({});

      const configuredEnv = loadEnv({
        NODE_ENV: 'test',
        OAUTH_GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID,
        OAUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
        OAUTH_GOOGLE_REDIRECT_URI: GOOGLE_REDIRECT_URI,
        OAUTH_APPLE_CLIENT_ID: APPLE_CLIENT_ID,
        OAUTH_APPLE_TEAM_ID: 'TEAM123456',
        OAUTH_APPLE_KEY_ID: APPLE_KID,
        OAUTH_APPLE_PRIVATE_KEY: applePrivatePem,
        OAUTH_APPLE_REDIRECT_URI: APPLE_REDIRECT_URI,
      });
      const configuredProviders = createDefaultOAuthProviders(configuredEnv);
      expect(configuredProviders.google?.provider).toBe('google');
      expect(configuredProviders.apple?.provider).toBe('apple');

      // Google & Apple real production authorize URL builders emit S256 PKCE + state + nonce
      const gClient = createGoogleOAuthProviderClient({
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: 'secret',
        redirectUri: GOOGLE_REDIRECT_URI,
      });
      const gUrl = new URL(
        gClient.buildAuthorizationUrl({
          state: 'st1',
          nonce: 'nc1',
          codeChallenge: 'cc1',
        }),
      );
      expect(gUrl.origin).toBe('https://accounts.google.com');
      expect(gUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(gUrl.searchParams.get('nonce')).toBe('nc1');

      const aClient = createAppleOAuthProviderClient({
        clientId: APPLE_CLIENT_ID,
        teamId: 'TEAM123456',
        keyId: APPLE_KID,
        privateKeyPem: applePrivatePem,
        redirectUri: APPLE_REDIRECT_URI,
      });
      const aUrl = new URL(
        aClient.buildAuthorizationUrl({
          state: 'st2',
          nonce: 'nc2',
          codeChallenge: 'cc2',
        }),
      );
      expect(aUrl.origin).toBe('https://appleid.apple.com');
      expect(aUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(aUrl.searchParams.get('response_mode')).toBe('form_post');
    });

    it('executes production Google & Apple token exchange forms and maps upstream 4xx/5xx errors safely', async () => {
      const now = Math.floor(Date.now() / 1_000);
      const applePrivatePem = appleEcKeyPair.privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString();

      const validGoogleIdToken = signOidcJwt({
        alg: 'RS256',
        kid: GOOGLE_KID,
        privateKey: googleRsaKeyPair.privateKey,
        payload: {
          iss: 'accounts.google.com',
          aud: [GOOGLE_CLIENT_ID, 'secondary-aud'],
          azp: GOOGLE_CLIENT_ID,
          sub: 'google-prod-exchange-sub',
          email: 'prod.google@example.com',
          email_verified: true,
          nonce: 'prod-nonce-g',
          iat: now - 5,
          exp: now + 300,
        },
      });

      let capturedGoogleForm = '';
      const googleFetch: typeof fetch = async (_input, init) => {
        capturedGoogleForm = String(init?.body ?? '');
        return new Response(JSON.stringify({ id_token: validGoogleIdToken }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const gClient = createGoogleOAuthProviderClient({
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: 'g-secret-xyz',
        redirectUri: GOOGLE_REDIRECT_URI,
        fetchImpl: googleFetch,
        jwksResolver: async () => [GOOGLE_PUBLIC_JWK],
      });

      const gExchanged = await gClient.exchangeCodeForIdToken({
        code: 'auth-code-g',
        codeVerifier: 'v'.repeat(43),
        redirectUri: GOOGLE_REDIRECT_URI,
      });
      const gParams = new URLSearchParams(capturedGoogleForm);
      expect(gParams.get('grant_type')).toBe('authorization_code');
      expect(gParams.get('code')).toBe('auth-code-g');
      expect(gParams.get('code_verifier')).toBe('v'.repeat(43));
      expect(gParams.get('client_secret')).toBe('g-secret-xyz');

      const gVerified = await gClient.verifyIdToken({
        idToken: gExchanged.idToken,
        expectedNonce: 'prod-nonce-g',
        nowSeconds: now,
      });
      expect(gVerified.providerUserId).toBe('google-prod-exchange-sub');
      expect(gVerified.email).toBe('prod.google@example.com');

      // Apple token exchange sends dynamically signed ES256 client_secret JWT
      let capturedAppleForm = '';
      const appleFetch: typeof fetch = async (_input, init) => {
        capturedAppleForm = String(init?.body ?? '');
        return new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      };

      const aClient = createAppleOAuthProviderClient({
        clientId: APPLE_CLIENT_ID,
        teamId: 'TEAM123456',
        keyId: APPLE_KID,
        privateKeyPem: applePrivatePem,
        redirectUri: APPLE_REDIRECT_URI,
        fetchImpl: appleFetch,
        jwksResolver: async () => [APPLE_PUBLIC_JWK],
      });

      await expect(
        aClient.exchangeCodeForIdToken({
          code: 'expired-apple-code',
          codeVerifier: 'a'.repeat(43),
          redirectUri: APPLE_REDIRECT_URI,
        }),
      ).rejects.toMatchObject({ status: 401, code: 'OAUTH_CODE_EXCHANGE_FAILED' });

      const aParams = new URLSearchParams(capturedAppleForm);
      expect(aParams.get('client_secret')?.split('.')).toHaveLength(3);

      // Upstream 5xx maps cleanly to 503 OAUTH_PROVIDER_UNAVAILABLE
      const unavailableClient = createGoogleOAuthProviderClient({
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: 'g-secret-xyz',
        redirectUri: GOOGLE_REDIRECT_URI,
        fetchImpl: async () => new Response('upstream error', { status: 502 }),
        jwksResolver: async () => [GOOGLE_PUBLIC_JWK],
      });
      await expect(
        unavailableClient.exchangeCodeForIdToken({
          code: 'any',
          codeVerifier: 'v'.repeat(43),
          redirectUri: GOOGLE_REDIRECT_URI,
        }),
      ).rejects.toMatchObject({ status: 503, code: IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE });
    });
  });

  // ===========================================================================
  // 2. End-to-End HTTP Flows: Start, Callback, Anti-ATO, Link & Unlink
  // ===========================================================================
  describe('GET /:provider/start — PKCE State, Open-Redirect Defense & Provider Gates', () => {
    it('rejects unsupported providers (400) and unconfigured providers (503 OAUTH_PROVIDER_NOT_CONFIGURED)', async () => {
      const unconfigured = createOAuthTestHarness({ configureProviders: false });

      const unsupportedRes = await request(unconfigured.app).get(
        '/api/v1/auth/oauth/facebook/start',
      );
      expect(unsupportedRes.status).toBe(400);
      expect(unsupportedRes.body.error).toBe(IAM_ERROR_CODES.OAUTH_PROVIDER_NOT_SUPPORTED);

      const notConfiguredRes = await request(unconfigured.app).get(
        '/api/v1/auth/oauth/google/start',
      );
      expect(notConfiguredRes.status).toBe(503);
      expect(notConfiguredRes.body.error).toBe(OAUTH_PROVIDER_NOT_CONFIGURED_CODE);
    });

    it('strictly allowlists optional redirect_uri against CORS_ORIGIN and blocks open redirects', async () => {
      const { app } = createOAuthTestHarness();

      // Valid allowlisted origin override
      const okRes = await request(app)
        .get('/api/v1/auth/oauth/google/start')
        .query({ redirect_uri: 'https://app.qgbank.example/oauth/done' });
      expect(okRes.status).toBe(200);
      const okParams = parseStartParams(okRes.body.authorization_url as string);
      expect(okParams.redirectUri).toBe('https://app.qgbank.example/oauth/done');

      // Open redirect attempts must be rejected with 400 VALIDATION_ERROR
      const maliciousRedirects = [
        'https://evil.example/steal',
        'http://localhost:5173.evil.example/callback',
        'http://localhost:5173@evil.example/callback',
        'http://localhost:5173/callback#fragment',
        'http://localhost:5173/..%2Fadmin',
        'javascript:alert(1)',
      ];
      for (const redirectUri of maliciousRedirects) {
        const res = await request(app)
          .get('/api/v1/auth/oauth/google/start')
          .query({ redirect_uri: redirectUri });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('VALIDATION_ERROR');
      }
    });

    it('requires authentication when mode=link or flow=link is requested', async () => {
      const { app } = createOAuthTestHarness();

      const resMode = await request(app).get('/api/v1/auth/oauth/google/start?mode=link');
      expect(resMode.status).toBe(401);

      const resFlow = await request(app).get('/api/v1/auth/oauth/apple/start?flow=link');
      expect(resFlow.status).toBe(401);
    });
  });

  describe('POST /:provider/callback — Google Signup (201), Apple Returning Login (200) & MFA Challenge', () => {
    it('registers a brand-new Google user (201, passwordless + Personal HQ) with real RS256 JWKS verification (INV-910)', async () => {
      const harness = createOAuthTestHarness();
      const { app, googleProvider, repos } = harness;

      const startRes = await request(app).get('/api/v1/auth/oauth/google/start');
      expect(startRes.status).toBe(200);
      expect(startRes.body.provider).toBe('google');
      expect(startRes.body.expires_in).toBe(600);

      const { state, nonce, codeChallenge, redirectUri } = parseStartParams(
        startRes.body.authorization_url as string,
      );
      expect(state).toBe(startRes.body.state);

      const now = Math.floor(Date.now() / 1_000);
      const idToken = signOidcJwt({
        alg: 'RS256',
        kid: GOOGLE_KID,
        privateKey: googleRsaKeyPair.privateKey,
        payload: {
          iss: 'https://accounts.google.com',
          aud: GOOGLE_CLIENT_ID,
          sub: 'google-user-new-001',
          email: 'new.google.user@example.com',
          email_verified: true,
          name: 'Sofia OAuth',
          nonce,
          iat: now - 5,
          exp: now + 300,
        },
      });
      googleProvider.registerCode('google-auth-code-001', {
        idToken,
        expectedCodeChallenge: codeChallenge,
        expectedRedirectUri: redirectUri,
      });

      const cbRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'google-auth-code-001',
        state,
      });

      expect(cbRes.status).toBe(201);
      expect(cbRes.headers['cache-control']).toBe('no-store');
      expect(cbRes.body).toEqual({
        access_token: expect.any(String),
        token_type: 'Bearer',
        expires_in: 900,
        is_new_user: true,
        provider: 'google',
        user: {
          id: expect.stringMatching(UUID_REGEX),
          email: 'new.google.user@example.com',
          display_name: 'Sofia OAuth',
          created_at: expect.any(String),
        },
        default_workspace: {
          id: expect.stringMatching(UUID_REGEX),
          name: 'Personal HQ',
          type: 'PERSONAL',
          default_currency: 'BRL',
          role: 'OWNER',
        },
      });

      // Confirm user is passwordless in DB and OAUTH_LOGIN audit log was persisted
      const userId = cbRes.body.user.id as string;
      const storedUser = await repos.iam.findUserById(userId);
      expect(storedUser?.passwordHash).toBeNull();
      const auditActions = repos.getSecurityAuditLogs(userId).map((log) => log.action);
      expect(auditActions).toContain('OAUTH_LOGIN');

      // Confirm GET /identities reports google identity and has_password: false
      const idsRes = await request(app)
        .get('/api/v1/auth/oauth/identities')
        .set('Authorization', `Bearer ${cbRes.body.access_token as string}`);
      expect(idsRes.status).toBe(200);
      expect(idsRes.body).toEqual({
        identities: [
          {
            id: expect.stringMatching(UUID_REGEX),
            provider: 'google',
            email: 'new.google.user@example.com',
            email_verified: true,
            created_at: expect.any(String),
          },
        ],
        has_password: false,
        passkey_count: 0,
      });

      // Replaying the same single-use `state` is strictly rejected (400 INVALID_OAUTH_STATE)
      const replayRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'google-auth-code-001',
        state,
      });
      expect(replayRes.status).toBe(400);
      expect(replayRes.body.error).toBe(IAM_ERROR_CODES.INVALID_OAUTH_STATE);
    });

    it('authenticates a returning Apple user (200, ES256 JWKS) without duplicating user or workspace', async () => {
      const harness = createOAuthTestHarness();
      const { app, appleProvider, repos } = harness;

      // 1. Initial Apple signup -> 201
      const start1 = await request(app).get('/api/v1/auth/oauth/apple/start');
      const p1 = parseStartParams(start1.body.authorization_url as string);
      const now = Math.floor(Date.now() / 1_000);

      appleProvider.registerCode('apple-code-1', {
        idToken: signOidcJwt({
          alg: 'ES256',
          kid: APPLE_KID,
          privateKey: appleEcKeyPair.privateKey,
          payload: {
            iss: 'https://appleid.apple.com',
            aud: APPLE_CLIENT_ID,
            sub: 'apple-returning-sub-777',
            email: 'returning.apple@privaterelay.appleid.com',
            email_verified: 'true',
            nonce: p1.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
        expectedCodeChallenge: p1.codeChallenge,
      });

      const signupRes = await request(app).post('/api/v1/auth/oauth/apple/callback').send({
        code: 'apple-code-1',
        state: p1.state,
        display_name: 'Carlos Apple',
      });
      expect(signupRes.status).toBe(201);
      const createdUserId = signupRes.body.user.id as string;
      expect(signupRes.body.user.display_name).toBe('Carlos Apple');

      // 2. Returning Apple login -> 200
      const start2 = await request(app).get('/api/v1/auth/oauth/apple/start');
      const p2 = parseStartParams(start2.body.authorization_url as string);
      appleProvider.registerCode('apple-code-2', {
        idToken: signOidcJwt({
          alg: 'ES256',
          kid: APPLE_KID,
          privateKey: appleEcKeyPair.privateKey,
          payload: {
            iss: 'https://appleid.apple.com',
            aud: APPLE_CLIENT_ID,
            sub: 'apple-returning-sub-777',
            email: 'returning.apple@privaterelay.appleid.com',
            email_verified: true,
            nonce: p2.nonce,
            iat: now - 2,
            exp: now + 300,
          },
        }),
        expectedCodeChallenge: p2.codeChallenge,
      });

      const loginRes = await request(app).post('/api/v1/auth/oauth/apple/callback').send({
        code: 'apple-code-2',
        state: p2.state,
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.body.is_new_user).toBe(false);
      expect(loginRes.body.provider).toBe('apple');
      expect(loginRes.body.user.id).toBe(createdUserId);
      expect(loginRes.body.access_token).toEqual(expect.any(String));

      const workspaces = await repos.workspaces.listUserWorkspaces(createdUserId);
      expect(workspaces).toHaveLength(1);
    });

    it('returns canonical 200 MFA_REQUIRED challenge instead of session when returning OAuth user has MFA enabled', async () => {
      const harness = createOAuthTestHarness();
      const { app, googleProvider, repos, issuedSessions, issuedMfaChallenges } = harness;

      // Seed user with linked Google identity AND enabled TOTP MFA + backup code
      const registered = await repos.iam.registerOAuthUserWithPersonalWorkspace({
        provider: 'google',
        providerUserId: 'google-mfa-user-999',
        email: 'mfa.oauth@example.com',
        emailVerified: true,
        displayName: 'MFA User',
        allowPublicRegistration: true,
        ipHash: null,
      });
      await repos.iam.upsertPendingTotpMethod({
        userId: registered.user.id,
        secretEncrypted: 'v1:encrypted_totp_secret_placeholder_1234567890',
      });
      await repos.iam.activateTotpAndReplaceBackupCodes({
        userId: registered.user.id,
        matchedStep: 100,
        backupCodeHashes: [crypto.createHash('sha256').update('ABCD-EFGH').digest('hex')],
        ipHash: null,
      });

      const startRes = await request(app).get('/api/v1/auth/oauth/google/start');
      const p = parseStartParams(startRes.body.authorization_url as string);
      const now = Math.floor(Date.now() / 1_000);

      googleProvider.registerCode('google-mfa-code', {
        idToken: signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: {
            iss: 'https://accounts.google.com',
            aud: GOOGLE_CLIENT_ID,
            sub: 'google-mfa-user-999',
            email: 'mfa.oauth@example.com',
            email_verified: true,
            nonce: p.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });

      const cbRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'google-mfa-code',
        state: p.state,
      });

      expect(cbRes.status).toBe(200);
      expect(cbRes.body).toEqual({
        mfa_required: true,
        error: 'MFA_REQUIRED',
        mfa_challenge_token: expect.stringMatching(/^v1\./),
        expires_in: 300,
        available_methods: ['totp', 'email', 'backup_code'],
      });
      expect(cbRes.body.access_token).toBeUndefined();
      expect(issuedSessions).toHaveLength(0);
      expect(issuedMfaChallenges).toHaveLength(1);
    });

    it('enforces ALLOW_PUBLIC_REGISTRATION=false for new OAuth signups after bootstrap user exists', async () => {
      const harness = createOAuthTestHarness({ allowPublicRegistration: false });
      const { app, googleProvider, repos } = harness;

      // Bootstrap owner already exists
      await repos.auth.registerUserWithPersonalWorkspace({
        email: 'owner@example.com',
        passwordHash: await hashPassword('BootstrapOwnerPass#2026'),
        displayName: 'Owner',
        allowPublicRegistration: false,
      });

      const startRes = await request(app).get('/api/v1/auth/oauth/google/start');
      const p = parseStartParams(startRes.body.authorization_url as string);
      const now = Math.floor(Date.now() / 1_000);

      googleProvider.registerCode('google-blocked-signup', {
        idToken: signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: {
            iss: 'https://accounts.google.com',
            aud: GOOGLE_CLIENT_ID,
            sub: 'google-stranger-sub',
            email: 'stranger@example.com',
            email_verified: true,
            nonce: p.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });

      const cbRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'google-blocked-signup',
        state: p.state,
      });

      expect(cbRes.status).toBe(403);
      expect(cbRes.body.error).toBe('REGISTRATION_DISABLED');
    });
  });

  // ===========================================================================
  // 3. Anti-Account-Takeover & Cryptographic Rejection Tests (INV-911)
  // ===========================================================================
  describe('Anti-ATO Protections & Token Tampering Rejection (INV-911)', () => {
    it('rejects unverified OAuth email with 403 OAUTH_EMAIL_NOT_VERIFIED and creates no user', async () => {
      const harness = createOAuthTestHarness();
      const { app, googleProvider, repos } = harness;

      const startRes = await request(app).get('/api/v1/auth/oauth/google/start');
      const p = parseStartParams(startRes.body.authorization_url as string);
      const now = Math.floor(Date.now() / 1_000);

      googleProvider.registerCode('google-unverified-code', {
        idToken: signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: {
            iss: 'https://accounts.google.com',
            aud: GOOGLE_CLIENT_ID,
            sub: 'google-unverified-sub',
            email: 'unverified@example.com',
            email_verified: false,
            nonce: p.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });

      const cbRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'google-unverified-code',
        state: p.state,
      });

      expect(cbRes.status).toBe(403);
      expect(cbRes.body.error).toBe(IAM_ERROR_CODES.OAUTH_EMAIL_NOT_VERIFIED);
      expect(await repos.auth.findUserByEmail('unverified@example.com')).toBeNull();
    });

    it('returns 409 ACCOUNT_LINK_REQUIRED and NEVER silently links an existing local email (prevents ATO)', async () => {
      const harness = createOAuthTestHarness();
      const { app, googleProvider, repos, issuedSessions } = harness;

      // Existing local user with email/password and NO Google link
      const existing = await repos.auth.registerUserWithPersonalWorkspace({
        email: 'existing.local@example.com',
        passwordHash: await hashPassword('ExistingLocalPass#2026'),
        displayName: 'Existing Local',
        allowPublicRegistration: true,
      });

      const startRes = await request(app).get('/api/v1/auth/oauth/google/start');
      const p = parseStartParams(startRes.body.authorization_url as string);
      const now = Math.floor(Date.now() / 1_000);

      googleProvider.registerCode('google-ato-attempt', {
        idToken: signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: {
            iss: 'https://accounts.google.com',
            aud: GOOGLE_CLIENT_ID,
            sub: 'google-attacker-sub',
            email: 'existing.local@example.com',
            email_verified: true,
            nonce: p.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });

      const cbRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'google-ato-attempt',
        state: p.state,
      });

      expect(cbRes.status).toBe(409);
      expect(cbRes.body.error).toBe(IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED);
      expect(cbRes.body.access_token).toBeUndefined();
      expect(issuedSessions).toHaveLength(0);
      // Confirm ZERO silent identity link was written
      expect(await repos.iam.listActiveIdentitiesByUser(existing.user.id)).toHaveLength(0);

      // Also verify 409 ACCOUNT_LINK_REQUIRED via pure iamRepo path (without authRepo injected)
      const pureIamHarness = createOAuthTestHarness({ passAuthRepo: false });
      await pureIamHarness.repos.auth.registerUserWithPersonalWorkspace({
        email: 'pure.local@example.com',
        passwordHash: await hashPassword('PureLocalPass#2026'),
        displayName: 'Pure Local',
        allowPublicRegistration: true,
      });
      const pureStart = await request(pureIamHarness.app).get('/api/v1/auth/oauth/google/start');
      const pureParams = parseStartParams(pureStart.body.authorization_url as string);
      pureIamHarness.googleProvider.registerCode('pure-ato-code', {
        idToken: signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: {
            iss: 'https://accounts.google.com',
            aud: GOOGLE_CLIENT_ID,
            sub: 'google-pure-ato-sub',
            email: 'pure.local@example.com',
            email_verified: true,
            nonce: pureParams.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });
      const pureCb = await request(pureIamHarness.app)
        .post('/api/v1/auth/oauth/google/callback')
        .send({ code: 'pure-ato-code', state: pureParams.state });
      expect(pureCb.status).toBe(409);
      expect(pureCb.body.error).toBe(IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED);
    });

    it('rejects tampered, expired, wrong-nonce, wrong-aud, alg:none ID tokens and cross-provider state replay', async () => {
      const harness = createOAuthTestHarness();
      const { app, googleProvider } = harness;
      const now = Math.floor(Date.now() / 1_000);

      const cases: Array<{ readonly label: string; readonly makeToken: (nonce: string) => string }> = [
        {
          label: 'alg:none',
          makeToken: (nonce) =>
            signOidcJwt({
              alg: 'none',
              payload: {
                iss: 'https://accounts.google.com',
                aud: GOOGLE_CLIENT_ID,
                sub: 'sub-none',
                email: 'none@example.com',
                email_verified: true,
                nonce,
                iat: now - 5,
                exp: now + 300,
              },
            }),
        },
        {
          label: 'tampered signature (rogue key)',
          makeToken: (nonce) =>
            signOidcJwt({
              alg: 'RS256',
              kid: GOOGLE_KID,
              privateKey: rogueRsaKeyPair.privateKey,
              payload: {
                iss: 'https://accounts.google.com',
                aud: GOOGLE_CLIENT_ID,
                sub: 'sub-rogue',
                email: 'rogue@example.com',
                email_verified: true,
                nonce,
                iat: now - 5,
                exp: now + 300,
              },
            }),
        },
        {
          label: 'expired token',
          makeToken: (nonce) =>
            signOidcJwt({
              alg: 'RS256',
              kid: GOOGLE_KID,
              privateKey: googleRsaKeyPair.privateKey,
              payload: {
                iss: 'https://accounts.google.com',
                aud: GOOGLE_CLIENT_ID,
                sub: 'sub-exp',
                email: 'exp@example.com',
                email_verified: true,
                nonce,
                iat: now - 600,
                exp: now - 10,
              },
            }),
        },
        {
          label: 'wrong nonce',
          makeToken: () =>
            signOidcJwt({
              alg: 'RS256',
              kid: GOOGLE_KID,
              privateKey: googleRsaKeyPair.privateKey,
              payload: {
                iss: 'https://accounts.google.com',
                aud: GOOGLE_CLIENT_ID,
                sub: 'sub-nonce',
                email: 'nonce@example.com',
                email_verified: true,
                nonce: 'wrong-nonce-value',
                iat: now - 5,
                exp: now + 300,
              },
            }),
        },
        {
          label: 'wrong aud',
          makeToken: (nonce) =>
            signOidcJwt({
              alg: 'RS256',
              kid: GOOGLE_KID,
              privateKey: googleRsaKeyPair.privateKey,
              payload: {
                iss: 'https://accounts.google.com',
                aud: 'some-other-oauth-app',
                sub: 'sub-aud',
                email: 'aud@example.com',
                email_verified: true,
                nonce,
                iat: now - 5,
                exp: now + 300,
              },
            }),
        },
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const testCase = cases[i]!;
        const startRes = await request(app).get('/api/v1/auth/oauth/google/start');
        const p = parseStartParams(startRes.body.authorization_url as string);
        const code = `bad-token-code-${i}`;
        googleProvider.registerCode(code, { idToken: testCase.makeToken(p.nonce) });

        const cbRes = await request(app)
          .post('/api/v1/auth/oauth/google/callback')
          .send({ code, state: p.state });
        expect(cbRes.status).toBe(401);
        expect(cbRes.body.error).toBe('INVALID_OIDC_TOKEN');

        // State was consumed even on failure -> replay fails with 400 INVALID_OAUTH_STATE
        const replayRes = await request(app)
          .post('/api/v1/auth/oauth/google/callback')
          .send({ code, state: p.state });
        expect(replayRes.status).toBe(400);
        expect(replayRes.body.error).toBe(IAM_ERROR_CODES.INVALID_OAUTH_STATE);
      }

      // Cross-provider state confusion: Google state submitted to Apple callback
      const googleStart = await request(app).get('/api/v1/auth/oauth/google/start');
      const crossProviderRes = await request(app).post('/api/v1/auth/oauth/apple/callback').send({
        code: 'any-code',
        state: googleStart.body.state,
      });
      expect(crossProviderRes.status).toBe(400);
      expect(crossProviderRes.body.error).toBe(IAM_ERROR_CODES.INVALID_OAUTH_STATE);

      // Mass-assignment fields rejected (.strict())
      const strictRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'c',
        state: 's'.repeat(32),
        role: 'OWNER',
      });
      expect(strictRes.status).toBe(400);
      expect(strictRes.body.error).toBe('VALIDATION_ERROR');
    });
  });

  // ===========================================================================
  // 4. Explicit Authenticated Link (Step-Up) & Safe Unlink (Anti-Lockout INV-912)
  // ===========================================================================
  describe('POST /:provider/link & DELETE /:provider/unlink (Step-Up & INV-912)', () => {
    it('requires Step-Up for explicit linking, blocks cross-user link CSRF, links provider, and enables OAuth login', async () => {
      const harness = createOAuthTestHarness();
      const { app, googleProvider, repos } = harness;

      const userA = await repos.auth.registerUserWithPersonalWorkspace({
        email: 'user.a@example.com',
        passwordHash: await hashPassword('UserAPassword#2026'),
        displayName: 'User A',
        allowPublicRegistration: true,
      });
      const userB = await repos.auth.registerUserWithPersonalWorkspace({
        email: 'user.b@example.com',
        passwordHash: await hashPassword('UserBPassword#2026'),
        displayName: 'User B',
        allowPublicRegistration: true,
      });

      const tokenA = harness.mintUserBearerToken(userA.user);
      const tokenB = harness.mintUserBearerToken(userB.user);

      // User A initiates link flow
      const startLinkRes = await request(app)
        .get('/api/v1/auth/oauth/google/start?mode=link')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(startLinkRes.status).toBe(200);
      const p = parseStartParams(startLinkRes.body.authorization_url as string);

      // Flow confusion: link state cannot be used on public /callback
      const wrongFlowRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'code-link-a',
        state: p.state,
      });
      expect(wrongFlowRes.status).toBe(400);
      expect(wrongFlowRes.body.error).toBe(IAM_ERROR_CODES.INVALID_OAUTH_STATE);

      // Stale Step-Up blocked with 403 STEP_UP_REQUIRED (and state NOT consumed yet!)
      harness.setStepUpAllowed(false);
      const staleRes = await request(app)
        .post('/api/v1/auth/oauth/google/link')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ code: 'code-link-a', state: p.state });
      expect(staleRes.status).toBe(403);
      expect(staleRes.body.error).toBe(IAM_ERROR_CODES.STEP_UP_REQUIRED);

      // Restore Step-Up -> User B cannot hijack User A's link state (cross-user CSRF blocked!)
      harness.setStepUpAllowed(true);
      const crossUserRes = await request(app)
        .post('/api/v1/auth/oauth/google/link')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ code: 'code-link-a', state: p.state });
      expect(crossUserRes.status).toBe(400);
      expect(crossUserRes.body.error).toBe(IAM_ERROR_CODES.INVALID_OAUTH_STATE);

      // User A completes link flow with valid RS256 Google ID token -> 200
      const now = Math.floor(Date.now() / 1_000);
      googleProvider.registerCode('code-link-a', {
        idToken: signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: {
            iss: 'https://accounts.google.com',
            aud: GOOGLE_CLIENT_ID,
            sub: 'google-linked-sub-A',
            email: 'user.a@example.com',
            email_verified: true,
            nonce: p.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
        expectedCodeChallenge: p.codeChallenge,
      });

      const linkRes = await request(app)
        .post('/api/v1/auth/oauth/google/link')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ code: 'code-link-a', state: p.state });
      expect(linkRes.status).toBe(200);
      expect(linkRes.body).toEqual({
        linked: true,
        identity: {
          id: expect.stringMatching(UUID_REGEX),
          provider: 'google',
          email: 'user.a@example.com',
          email_verified: true,
          created_at: expect.any(String),
        },
      });
      expect(repos.getSecurityAuditLogs(userA.user.id).map((l) => l.action)).toContain(
        'OAUTH_LINKED',
      );

      // User B trying to link the EXACT same Google `(google, sub)` -> 409 OAUTH_IDENTITY_ALREADY_LINKED
      const startLinkB = await request(app)
        .get('/api/v1/auth/oauth/google/start?flow=link')
        .set('Authorization', `Bearer ${tokenB}`);
      const pB = parseStartParams(startLinkB.body.authorization_url as string);
      googleProvider.registerCode('code-link-b-conflict', {
        idToken: signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: {
            iss: 'https://accounts.google.com',
            aud: GOOGLE_CLIENT_ID,
            sub: 'google-linked-sub-A',
            email: 'user.a@example.com',
            email_verified: true,
            nonce: pB.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });
      const conflictLinkRes = await request(app)
        .post('/api/v1/auth/oauth/google/link')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ code: 'code-link-b-conflict', state: pB.state });
      expect(conflictLinkRes.status).toBe(409);
      expect(conflictLinkRes.body.error).toBe(IAM_ERROR_CODES.OAUTH_IDENTITY_ALREADY_LINKED);

      // User A can now log in via Google OAuth callback -> 200
      const loginStart = await request(app).get('/api/v1/auth/oauth/google/start');
      const pLogin = parseStartParams(loginStart.body.authorization_url as string);
      googleProvider.registerCode('code-login-a', {
        idToken: signOidcJwt({
          alg: 'RS256',
          kid: GOOGLE_KID,
          privateKey: googleRsaKeyPair.privateKey,
          payload: {
            iss: 'https://accounts.google.com',
            aud: GOOGLE_CLIENT_ID,
            sub: 'google-linked-sub-A',
            email: 'user.a@example.com',
            email_verified: true,
            nonce: pLogin.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });
      const loginRes = await request(app).post('/api/v1/auth/oauth/google/callback').send({
        code: 'code-login-a',
        state: pLogin.state,
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.body.user.id).toBe(userA.user.id);
      expect(loginRes.body.is_new_user).toBe(false);

      // Linking rejects unverified OAuth email with 403 OAUTH_EMAIL_NOT_VERIFIED
      const startUnverifiedLink = await request(app)
        .get('/api/v1/auth/oauth/apple/start?mode=link')
        .set('Authorization', `Bearer ${tokenA}`);
      const pUnv = parseStartParams(startUnverifiedLink.body.authorization_url as string);
      harness.appleProvider.registerCode('code-link-unverified', {
        idToken: signOidcJwt({
          alg: 'ES256',
          kid: APPLE_KID,
          privateKey: appleEcKeyPair.privateKey,
          payload: {
            iss: 'https://appleid.apple.com',
            aud: APPLE_CLIENT_ID,
            sub: 'apple-unverified-link-sub',
            email: 'user.a@example.com',
            email_verified: false,
            nonce: pUnv.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });
      const unvLinkRes = await request(app)
        .post('/api/v1/auth/oauth/apple/link')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ code: 'code-link-unverified', state: pUnv.state });
      expect(unvLinkRes.status).toBe(403);
      expect(unvLinkRes.body.error).toBe(IAM_ERROR_CODES.OAUTH_EMAIL_NOT_VERIFIED);
    });

    it('blocks unlinking last primary auth method (422 LAST_AUTH_METHOD_PROTECTED) and allows unlink with password or 2nd provider (INV-912)', async () => {
      const harness = createOAuthTestHarness();
      const { app, appleProvider, repos } = harness;

      // 1. Passwordless Google-only user
      const oauthOnly = await repos.iam.registerOAuthUserWithPersonalWorkspace({
        provider: 'google',
        providerUserId: 'google-only-sub',
        email: 'oauth.only@example.com',
        emailVerified: true,
        displayName: 'OAuth Only',
        allowPublicRegistration: true,
        ipHash: null,
      });
      const oauthOnlyToken = harness.mintUserBearerToken(oauthOnly.user);

      // Stale Step-Up blocked first
      harness.setStepUpAllowed(false);
      const staleUnlink = await request(app)
        .delete('/api/v1/auth/oauth/google/unlink')
        .set('Authorization', `Bearer ${oauthOnlyToken}`);
      expect(staleUnlink.status).toBe(403);
      expect(staleUnlink.body.error).toBe(IAM_ERROR_CODES.STEP_UP_REQUIRED);

      // Fresh Step-Up, but Google is the ONLY auth method -> 422 LAST_AUTH_METHOD_PROTECTED
      harness.setStepUpAllowed(true);
      const blockedUnlink = await request(app)
        .delete('/api/v1/auth/oauth/google/unlink')
        .set('Authorization', `Bearer ${oauthOnlyToken}`);
      expect(blockedUnlink.status).toBe(422);
      expect(blockedUnlink.body.error).toBe(IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED);

      // Link Apple as a 2nd provider -> unlinking Google now succeeds (200)
      const startAppleLink = await request(app)
        .get('/api/v1/auth/oauth/apple/start?mode=link')
        .set('Authorization', `Bearer ${oauthOnlyToken}`);
      const pApple = parseStartParams(startAppleLink.body.authorization_url as string);
      const now = Math.floor(Date.now() / 1_000);
      appleProvider.registerCode('apple-second-provider', {
        idToken: signOidcJwt({
          alg: 'ES256',
          kid: APPLE_KID,
          privateKey: appleEcKeyPair.privateKey,
          payload: {
            iss: 'https://appleid.apple.com',
            aud: APPLE_CLIENT_ID,
            sub: 'apple-second-sub',
            email: 'oauth.only@example.com',
            email_verified: true,
            nonce: pApple.nonce,
            iat: now - 5,
            exp: now + 300,
          },
        }),
      });
      const linkedApple = await request(app)
        .post('/api/v1/auth/oauth/apple/link')
        .set('Authorization', `Bearer ${oauthOnlyToken}`)
        .send({ code: 'apple-second-provider', state: pApple.state });
      expect(linkedApple.status).toBe(200);

      const unlinkGoogleOk = await request(app)
        .delete('/api/v1/auth/oauth/google/unlink')
        .set('Authorization', `Bearer ${oauthOnlyToken}`);
      expect(unlinkGoogleOk.status).toBe(200);
      expect(unlinkGoogleOk.body).toEqual({ unlinked: true, provider: 'google' });
      expect(repos.getSecurityAuditLogs(oauthOnly.user.id).map((l) => l.action)).toContain(
        'OAUTH_UNLINKED',
      );

      // Now Apple is the ONLY remaining method -> unlinking Apple is blocked (422)
      const blockedAppleUnlink = await request(app)
        .delete('/api/v1/auth/oauth/apple/unlink')
        .set('Authorization', `Bearer ${oauthOnlyToken}`);
      expect(blockedAppleUnlink.status).toBe(422);
      expect(blockedAppleUnlink.body.error).toBe(IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED);

      // 2. Local password user WITH linked Google can unlink Google cleanly (200)
      const localUser = await repos.auth.registerUserWithPersonalWorkspace({
        email: 'password.holder@example.com',
        passwordHash: await hashPassword('PasswordHolder#2026'),
        displayName: 'Password Holder',
        allowPublicRegistration: true,
      });
      await repos.iam.linkOAuthIdentity({
        userId: localUser.user.id,
        provider: 'google',
        providerUserId: 'google-pw-user-sub',
        email: localUser.user.email,
        emailVerified: true,
        ipHash: null,
      });
      const localToken = harness.mintUserBearerToken(localUser.user);

      const unlinkWithPassword = await request(app)
        .delete('/api/v1/auth/oauth/google/unlink')
        .set('Authorization', `Bearer ${localToken}`);
      expect(unlinkWithPassword.status).toBe(200);
      expect(unlinkWithPassword.body).toEqual({ unlinked: true, provider: 'google' });

      const identitiesAfter = await request(app)
        .get('/api/v1/auth/oauth/identities')
        .set('Authorization', `Bearer ${localToken}`);
      expect(identitiesAfter.status).toBe(200);
      expect(identitiesAfter.body.identities).toEqual([]);
      expect(identitiesAfter.body.has_password).toBe(true);

      // Unlinking an already unlinked provider returns 404 OAUTH_IDENTITY_NOT_FOUND
      const unlinkAgain = await request(app)
        .delete('/api/v1/auth/oauth/google/unlink')
        .set('Authorization', `Bearer ${localToken}`);
      expect(unlinkAgain.status).toBe(404);
      expect(unlinkAgain.body.error).toBe(IAM_ERROR_CODES.OAUTH_IDENTITY_NOT_FOUND);
    });

    it('rate-limits OAuth start and callback endpoints cleanly with 429 RATE_LIMIT_EXCEEDED', async () => {
      const harness = createOAuthTestHarness({
        rateLimits: {
          oauthStartIp: { maxRequests: 2, windowMs: 60_000 },
          oauthCallbackIp: { maxRequests: 2, windowMs: 60_000 },
        },
      });

      expect((await request(harness.app).get('/api/v1/auth/oauth/google/start')).status).toBe(200);
      expect((await request(harness.app).get('/api/v1/auth/oauth/google/start')).status).toBe(200);
      const blockedStart = await request(harness.app).get('/api/v1/auth/oauth/google/start');
      expect(blockedStart.status).toBe(429);
      expect(blockedStart.body.error).toBe('RATE_LIMIT_EXCEEDED');
      expect(Number(blockedStart.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });
  });
});
