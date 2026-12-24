import crypto from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { loadEnv } from '../../src/config/env';
import {
  IAM_ERROR_CODES,
  IAM_MFA_CHALLENGE_TTL_SECONDS,
  resolveIamRateLimitSettings,
  type IamRateLimitOverrides,
} from '../../src/domain/iam-errors';
import { HttpError } from '../../src/http/errors';
import { createInMemoryM1Repositories } from '../../src/repositories/in-memory-m1-repository';
import type {
  IssueAuthSessionFn,
  MfaChallengeMethod,
  MfaEmailDispatchEvent,
} from '../../src/repositories/m8-iam-types';
import { createAuthMfaRouter } from '../../src/routes/auth-mfa';
import { createAuthPasskeysRouter } from '../../src/routes/auth-passkeys';
import {
  createIamCryptoService,
  generateOpaqueToken,
} from '../../src/security/crypto.service';
import { hashPassword } from '../../src/security/password';
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  buildTotpSecretAad,
  computeTotpCode,
  generateTotpSecret,
  getTotpStep,
  TOTP_ISSUER,
  verifyTotpCode,
} from '../../src/security/totp';
import {
  coseKeyToSpkiPem,
  decodeCbor,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type WebAuthnAssertionCredentialPayload,
  type WebAuthnRegistrationCredentialPayload,
} from '../../src/security/webauthn';

// ============================================================================
// Synthetic Minimal CBOR Encoder & WebAuthn Authenticator Helpers (Test-Only)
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
    if (value >= 0) {
      return encodeCborHead(0, value);
    }
    return encodeCborHead(1, -1 - value);
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([encodeCborHead(2, value.length), value]);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeCborHead(3, bytes.length), bytes]);
  }
  if (Array.isArray(value)) {
    const parts = [encodeCborHead(4, value.length), ...value.map((item) => encodeCbor(item))];
    return Buffer.concat(parts);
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
  throw new Error(`Unsupported CBOR test encoding type: ${typeof value}`);
}

interface SyntheticAuthenticator {
  readonly alg: -7 | -257;
  readonly credentialIdBytes: Buffer;
  readonly credentialId: string;
  readonly privateKey: crypto.KeyObject;
  readonly publicKey: crypto.KeyObject;
  readonly coseKeyMap: Map<number, unknown>;
  createRegistration(input: {
    readonly challenge: string;
    readonly origin: string;
    readonly rpId: string;
    readonly counter?: number;
    readonly flags?: number;
    readonly transports?: readonly string[];
    readonly aaguid?: Buffer;
    readonly overrideOuterId?: string;
    readonly clientDataType?: string;
  }): WebAuthnRegistrationCredentialPayload;
  createAssertion(input: {
    readonly challenge: string;
    readonly origin: string;
    readonly rpId: string;
    readonly counter: number;
    readonly flags?: number;
    readonly tamperSignature?: boolean;
    readonly clientDataType?: string;
  }): WebAuthnAssertionCredentialPayload;
}

function createSyntheticP256Authenticator(): SyntheticAuthenticator {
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

  return buildAuthenticator(-7, credentialIdBytes, credentialId, privateKey, publicKey, coseKeyMap);
}

function createSyntheticRs256Authenticator(): SyntheticAuthenticator {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: 'jwk' });
  const n = Buffer.from(jwk.n!, 'base64url');
  const e = Buffer.from(jwk.e!, 'base64url');

  const coseKeyMap = new Map<number, unknown>([
    [1, 3], // kty: RSA
    [3, -257], // alg: RS256
    [-1, n],
    [-2, e],
  ]);

  const credentialIdBytes = crypto.randomBytes(32);
  const credentialId = credentialIdBytes.toString('base64url');

  return buildAuthenticator(-257, credentialIdBytes, credentialId, privateKey, publicKey, coseKeyMap);
}

function buildAuthenticator(
  alg: -7 | -257,
  credentialIdBytes: Buffer,
  credentialId: string,
  privateKey: crypto.KeyObject,
  publicKey: crypto.KeyObject,
  coseKeyMap: Map<number, unknown>,
): SyntheticAuthenticator {
  return {
    alg,
    credentialIdBytes,
    credentialId,
    privateKey,
    publicKey,
    coseKeyMap,
    createRegistration(input) {
      const clientDataJson = Buffer.from(
        JSON.stringify({
          type: input.clientDataType ?? 'webauthn.create',
          challenge: input.challenge,
          origin: input.origin,
          crossOrigin: false,
        }),
        'utf8',
      );

      const rpIdHash = crypto.createHash('sha256').update(input.rpId, 'utf8').digest();
      // Default flags: UP (0x01) | UV (0x04) | BE (0x08) | BS (0x10) | AT (0x40) = 0x5d
      const flags = input.flags ?? 0x5d;
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(input.counter ?? 0, 0);

      const aaguid = input.aaguid ?? Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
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

      const attestationMap = new Map<unknown, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]);
      const attestationObject = encodeCbor(attestationMap);
      const outerId = input.overrideOuterId ?? credentialId;

      return {
        id: outerId,
        rawId: outerId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJson.toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports: input.transports ?? ['internal', 'hybrid'],
        },
      };
    },
    createAssertion(input) {
      const clientDataJson = Buffer.from(
        JSON.stringify({
          type: input.clientDataType ?? 'webauthn.get',
          challenge: input.challenge,
          origin: input.origin,
          crossOrigin: false,
        }),
        'utf8',
      );
      const clientDataHash = crypto.createHash('sha256').update(clientDataJson).digest();

      const rpIdHash = crypto.createHash('sha256').update(input.rpId, 'utf8').digest();
      // Default flags: UP (0x01) | UV (0x04) = 0x05
      const flags = input.flags ?? 0x05;
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(input.counter, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), counterBuf]);

      const signedData = Buffer.concat([authData, clientDataHash]);
      const signature = Buffer.from(crypto.sign('sha256', signedData, privateKey));
      if (input.tamperSignature) {
        signature[signature.length - 1] = (signature[signature.length - 1]! ^ 0xff) & 0xff;
      }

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

// ============================================================================
// Isolated Test Harness (Mounts Stage 9.4 Routers Without Editing src/app.ts)
// ============================================================================

interface TestTokenPayload {
  readonly userId: string;
  readonly tokenVersion: number;
  readonly sessionId: string | null;
  readonly stepUpVerifiedAt: number | null;
}

interface TestHarness {
  readonly app: Express;
  readonly repos: ReturnType<typeof createInMemoryM1Repositories>;
  readonly cryptoService: ReturnType<typeof createIamCryptoService>;
  readonly sentEmails: MfaEmailDispatchEvent[];
  readonly issuedSessions: Array<{
    readonly userId: string;
    readonly email: string;
    readonly stepUpVerifiedAtSeconds?: number;
  }>;
  readonly env: ReturnType<typeof loadEnv>;
  createAuthHeader(payload: TestTokenPayload): string;
  createUser(input: {
    readonly email: string;
    readonly displayName: string;
    readonly password?: string | null;
  }): Promise<{ readonly userId: string; readonly email: string; readonly tokenVersion: number; readonly sessionId: string }>;
  issueMfaChallengeToken(input: {
    readonly userId: string;
    readonly tokenVersion: number;
    readonly methods: readonly MfaChallengeMethod[];
    readonly ttlSeconds?: number;
  }): Promise<{ readonly token: string; readonly challengeId: string }>;
}

function createStage94Harness(rateLimitOverrides?: IamRateLimitOverrides): TestHarness {
  const env = loadEnv({
    NODE_ENV: 'test',
    CORS_ORIGIN: 'https://app.qgbank.local',
    WEBAUTHN_RP_ID: 'app.qgbank.local',
    WEBAUTHN_RP_NAME: 'QG Bank',
    WEBAUTHN_ALLOWED_ORIGINS: 'https://app.qgbank.local',
  });
  const repos = createInMemoryM1Repositories();
  const cryptoService = createIamCryptoService(env.IAM_ENCRYPTION_KEY);
  const sentEmails: MfaEmailDispatchEvent[] = [];
  const issuedSessions: Array<{
    readonly userId: string;
    readonly email: string;
    readonly stepUpVerifiedAtSeconds?: number;
  }> = [];

  const tokensByBearer = new Map<string, TestTokenPayload>();

  function createAuthHeader(payload: TestTokenPayload): string {
    const token = `test-token-${crypto.randomUUID()}`;
    tokensByBearer.set(token, payload);
    return `Bearer ${token}`;
  }

  const requireAuth = (req: Request, _res: Response, next: NextFunction): void => {
    const authHeader = req.header('authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      next(new HttpError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    const token = authHeader.slice('Bearer '.length);
    const payload = tokensByBearer.get(token);
    if (payload === undefined) {
      next(new HttpError(401, 'UNAUTHORIZED', 'Invalid token'));
      return;
    }
    (req as Request & { auth: TestTokenPayload }).auth = payload;
    next();
  };

  const requireStepUp = (req: Request, _res: Response, next: NextFunction): void => {
    const auth = (req as Request & { auth?: TestTokenPayload }).auth;
    if (auth === undefined) {
      next(new HttpError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    const nowSeconds = Math.floor(Date.now() / 1_000);
    if (
      auth.stepUpVerifiedAt === null ||
      nowSeconds - auth.stepUpVerifiedAt > env.IAM_STEP_UP_MAX_AGE_SECONDS
    ) {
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

  const issueSession: IssueAuthSessionFn = async (_req, _res, input) => {
    issuedSessions.push({
      userId: input.userId,
      email: input.email,
      stepUpVerifiedAtSeconds: input.stepUpVerifiedAtSeconds,
    });

    const refreshToken = generateOpaqueToken(32);
    const created = await repos.iam.createSession({
      userId: input.userId,
      tokenFamilyId: crypto.randomUUID(),
      refreshTokenHash: cryptoService.hashSecret(refreshToken, 'refresh_token'),
      deviceInfo: 'Stage 9.4 Test Client',
      deviceFingerprintHash: null,
      ipAddress: '127.0.0.0/24',
      ipHash: null,
      stepUpVerifiedAt:
        input.stepUpVerifiedAtSeconds !== undefined
          ? new Date(input.stepUpVerifiedAtSeconds * 1_000).toISOString()
          : null,
      expiresAt: new Date(Date.now() + env.IAM_REFRESH_TTL_SECONDS * 1_000).toISOString(),
    });

    const token = createAuthHeader({
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      sessionId: created.session.id,
      stepUpVerifiedAt: input.stepUpVerifiedAtSeconds ?? null,
    }).slice('Bearer '.length);

    return {
      accessToken: token,
      expiresIn: env.JWT_ACCESS_TTL_SECONDS,
      session: created.session,
      isNewDevice: created.isNewDevice,
    };
  };

  const issueStepUpToken = (input: {
    readonly userId: string;
    readonly tokenVersion: number;
    readonly sessionId: string | null;
    readonly stepUpVerifiedAt: number;
  }): string => {
    return createAuthHeader({
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      sessionId: input.sessionId,
      stepUpVerifiedAt: input.stepUpVerifiedAt,
    }).slice('Bearer '.length);
  };

  const rateLimits = resolveIamRateLimitSettings(rateLimitOverrides);
  const app = express();
  app.use(express.json({ limit: '100kb' }));

  app.use(
    '/api/v1/auth/mfa',
    createAuthMfaRouter({
      env,
      iamRepo: repos.iam,
      cryptoService,
      issueSession,
      requireAuth,
      requireStepUp,
      rateLimits,
      mfaEmailSender: (event) => {
        sentEmails.push(event);
      },
      issueStepUpToken,
    }),
  );

  app.use(
    '/api/v1/auth/passkeys',
    createAuthPasskeysRouter({
      env,
      iamRepo: repos.iam,
      authRepo: repos.auth,
      cryptoService,
      issueSession,
      requireAuth,
      requireStepUp,
      rateLimits,
      issueStepUpToken,
    }),
  );

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({
        error: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', message: 'Unexpected test error' });
  });

  async function createUser(input: {
    readonly email: string;
    readonly displayName: string;
    readonly password?: string | null;
  }) {
    let userId: string;
    let tokenVersion: number;
    const lowerEmail = input.email.toLowerCase();

    if (input.password === null) {
      // Create a passwordless user via OAuth registration, then revoke OAuth identity if caller needs pure passkey-only state
      const registered = await repos.iam.registerOAuthUserWithPersonalWorkspace({
        provider: 'google',
        providerUserId: `sub-${crypto.randomUUID()}`,
        email: lowerEmail,
        emailVerified: true,
        displayName: input.displayName,
        allowPublicRegistration: true,
        ipHash: null,
      });
      userId = registered.user.id;
      tokenVersion = registered.user.tokenVersion;
    } else {
      const passwordHash = await hashPassword(input.password ?? 'StrongPassphrase#2026!');
      const registered = await repos.auth.registerUserWithPersonalWorkspace({
        email: lowerEmail,
        passwordHash,
        displayName: input.displayName,
        allowPublicRegistration: true,
      });
      userId = registered.user.id;
      tokenVersion = registered.user.tokenVersion;
    }

    const sessionRes = await repos.iam.createSession({
      userId,
      tokenFamilyId: crypto.randomUUID(),
      refreshTokenHash: cryptoService.hashSecret(generateOpaqueToken(32), 'refresh_token'),
      deviceInfo: 'Initial Browser',
      deviceFingerprintHash: null,
      ipAddress: '127.0.0.0/24',
      ipHash: null,
      stepUpVerifiedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    return {
      userId,
      email: lowerEmail,
      tokenVersion,
      sessionId: sessionRes.session.id,
    };
  }

  async function issueMfaChallengeToken(input: {
    readonly userId: string;
    readonly tokenVersion: number;
    readonly methods: readonly MfaChallengeMethod[];
    readonly ttlSeconds?: number;
  }) {
    const ttl = input.ttlSeconds ?? IAM_MFA_CHALLENGE_TTL_SECONDS;
    const rawChallenge = generateOpaqueToken(32);
    const challenge = await repos.iam.createChallenge({
      userId: input.userId,
      challengeHash: cryptoService.hashSecret(rawChallenge, 'webauthn_challenge'),
      purpose: 'mfa_login_challenge',
      expiresAt: new Date(Date.now() + ttl * 1_000).toISOString(),
    });
    const token = cryptoService.signScopedToken({
      purpose: 'mfa_challenge',
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      challengeId: challenge.id,
      ttlSeconds: ttl,
      methods: input.methods,
    });
    return { token, challengeId: challenge.id };
  }

  return {
    app,
    repos,
    cryptoService,
    sentEmails,
    issuedSessions,
    env,
    createAuthHeader,
    createUser,
    issueMfaChallengeToken,
  };
}

// ============================================================================
// 1. Unit Tests — Pure TOTP (RFC 4648 / 4226 / 6238)
// ============================================================================

describe('Stage 9.4 — Pure TOTP Module (src/security/totp.ts)', () => {
  it('encodes/decodes RFC 4648 Base32 and generates 160-bit secrets', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(secret)).toHaveLength(20);
    expect(base32Encode(base32Decode(secret))).toBe(secret);

    expect(base32Encode(Buffer.from('12345678901234567890', 'ascii'))).toBe(
      'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    );
    expect(() => base32Decode('INVALID!CHAR')).toThrow();
    expect(() => base32Decode('A')).toThrow();
  });

  it('matches official RFC 6238 HMAC-SHA1 test vectors', () => {
    const rfcSecret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    expect(computeTotpCode(rfcSecret, Math.floor(59 / 30))).toBe('287082');
    expect(computeTotpCode(rfcSecret, Math.floor(1111111109 / 30))).toBe('081804');
    expect(computeTotpCode(rfcSecret, Math.floor(1234567890 / 30))).toBe('005924');
  });

  it('builds valid otpauth:// URI with QG Bank label and enforces ±1 step window + anti-replay', () => {
    const secret = generateTotpSecret();
    const uri = buildOtpAuthUri({
      issuer: TOTP_ISSUER,
      accountEmail: 'Alice@Example.com',
      secretBase32: secret,
    });
    expect(uri.startsWith('otpauth://totp/QG%20Bank:alice%40example.com?')).toBe(true);
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('issuer=QG%20Bank');
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');

    const nowMs = 1_760_000_000_000;
    const currentStep = getTotpStep(nowMs);
    const prevCode = computeTotpCode(secret, currentStep - 1);
    const currCode = computeTotpCode(secret, currentStep);
    const nextCode = computeTotpCode(secret, currentStep + 1);
    const tooOldCode = computeTotpCode(secret, currentStep - 2);
    const tooNewCode = computeTotpCode(secret, currentStep + 2);

    // Object signature
    expect(verifyTotpCode({ secretBase32: secret, code: prevCode, nowMs, windowSteps: 1 })).toEqual({
      valid: true,
      matchedStep: currentStep - 1,
    });
    expect(verifyTotpCode({ secretBase32: secret, code: currCode, nowMs, windowSteps: 1 })).toEqual({
      valid: true,
      matchedStep: currentStep,
    });
    expect(verifyTotpCode({ secretBase32: secret, code: nextCode, nowMs, windowSteps: 1 })).toEqual({
      valid: true,
      matchedStep: currentStep + 1,
    });

    // Outside ±1 window
    expect(verifyTotpCode({ secretBase32: secret, code: tooOldCode, nowMs, windowSteps: 1 })).toEqual({
      valid: false,
      matchedStep: null,
    });
    expect(verifyTotpCode({ secretBase32: secret, code: tooNewCode, nowMs, windowSteps: 1 })).toEqual({
      valid: false,
      matchedStep: null,
    });

    // Positional signature + anti-replay floor (`step <= lastUsedStep` rejected)
    expect(
      verifyTotpCode(secret, currCode, { nowMs, window: 1, lastUsedStep: currentStep }),
    ).toEqual({ valid: false, matchedStep: null });
    expect(
      verifyTotpCode(secret, prevCode, { nowMs, window: 1, lastUsedStep: currentStep }),
    ).toEqual({ valid: false, matchedStep: null });
    expect(
      verifyTotpCode(secret, nextCode, { nowMs, window: 1, lastUsedStep: currentStep }),
    ).toEqual({ valid: true, matchedStep: currentStep + 1 });
  });
});

// ============================================================================
// 2. Unit Tests — Pure CBOR & WebAuthn Verifier (ES256 & RS256)
// ============================================================================

describe('Stage 9.4 — Pure CBOR & WebAuthn Level 2 Verifier (src/security/webauthn.ts)', () => {
  it('decodes strict CBOR structures and rejects trailing garbage or duplicate map keys', () => {
    const sampleMap = new Map<unknown, unknown>([
      [1, 2],
      [-7, 'ES256'],
      ['bin', Buffer.from([0xde, 0xad, 0xbe, 0xef])],
    ]);
    const encoded = encodeCbor(sampleMap);
    const decoded = decodeCbor(encoded) as Map<unknown, unknown>;

    expect(decoded.get(1)).toBe(2);
    expect(decoded.get(-7)).toBe('ES256');
    expect(decoded.get('bin')).toEqual(Buffer.from([0xde, 0xad, 0xbe, 0xef]));

    // Trailing garbage rejected
    expect(() => decodeCbor(Buffer.concat([encoded, Buffer.from([0x00])]))).toThrow(HttpError);

    // Duplicate key rejected (2-entry map with key 1 repeated twice: A2 01 01 01 02)
    expect(() => decodeCbor(Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02]))).toThrow(HttpError);
  });

  it('converts ES256 and RS256 COSE keys to SPKI PEM and verifies registration + assertion', () => {
    for (const auth of [createSyntheticP256Authenticator(), createSyntheticRs256Authenticator()]) {
      const converted = coseKeyToSpkiPem(auth.coseKeyMap);
      expect(converted.alg).toBe(auth.alg);
      expect(converted.publicKeyPem).toContain('BEGIN PUBLIC KEY');

      const regChallenge = generateOpaqueToken(32);
      const regCred = auth.createRegistration({
        challenge: regChallenge,
        origin: 'https://app.qgbank.local',
        rpId: 'app.qgbank.local',
        counter: 0,
      });

      const verifiedReg = verifyRegistrationResponse({
        credential: regCred,
        expectedChallenge: regChallenge,
        expectedRpId: 'app.qgbank.local',
        allowedOrigins: ['https://app.qgbank.local'],
      });
      expect(verifiedReg.credentialId).toBe(auth.credentialId);
      expect(verifiedReg.publicKeyAlg).toBe(auth.alg);
      expect(verifiedReg.counter).toBe(0);

      // Synced passkey 0 -> 0 allowed
      const loginChallenge1 = generateOpaqueToken(32);
      const assertion0 = auth.createAssertion({
        challenge: loginChallenge1,
        origin: 'https://app.qgbank.local',
        rpId: 'app.qgbank.local',
        counter: 0,
      });
      const verified0 = verifyAuthenticationResponse({
        credential: assertion0,
        expectedChallenge: loginChallenge1,
        expectedRpId: 'app.qgbank.local',
        allowedOrigins: ['https://app.qgbank.local'],
        storedPublicKeyPem: verifiedReg.publicKeyPem,
        storedPublicKeyAlg: verifiedReg.publicKeyAlg,
        storedCounter: 0,
      });
      expect(verified0.newCounter).toBe(0);

      // Counter 0 -> 5 allowed, then 5 -> 5 replay & 5 -> 4 rollback REJECTED
      const loginChallenge2 = generateOpaqueToken(32);
      const assertion5 = auth.createAssertion({
        challenge: loginChallenge2,
        origin: 'https://app.qgbank.local',
        rpId: 'app.qgbank.local',
        counter: 5,
      });
      expect(
        verifyAuthenticationResponse({
          credential: assertion5,
          expectedChallenge: loginChallenge2,
          expectedRpId: 'app.qgbank.local',
          allowedOrigins: ['https://app.qgbank.local'],
          storedPublicKeyPem: verifiedReg.publicKeyPem,
          storedPublicKeyAlg: verifiedReg.publicKeyAlg,
          storedCounter: 0,
        }).newCounter,
      ).toBe(5);

      for (const badCounter of [5, 4, 0]) {
        const ch = generateOpaqueToken(32);
        const badAssertion = auth.createAssertion({
          challenge: ch,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
          counter: badCounter,
        });
        expect(() =>
          verifyAuthenticationResponse({
            credential: badAssertion,
            expectedChallenge: ch,
            expectedRpId: 'app.qgbank.local',
            allowedOrigins: ['https://app.qgbank.local'],
            storedPublicKeyPem: verifiedReg.publicKeyPem,
            storedPublicKeyAlg: verifiedReg.publicKeyAlg,
            storedCounter: 5,
          }),
        ).toThrow(HttpError);
      }
    }
  });
});

// ============================================================================
// 3. API Tests — 2FA (TOTP + 8 Backup Codes + Email Magic Code)
// ============================================================================

describe('Stage 9.4 — 2FA API Routes (/api/v1/auth/mfa/*)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('completes TOTP setup/verify (QG Bank label, encrypted secret), blocks same-step replay, allows ±1 step, and enforces single-use backup codes (INV-913)', async () => {
    const harness = createStage94Harness();
    const user = await harness.createUser({
      email: 'mfa-user@example.com',
      displayName: 'MFA Owner',
    });

    const staleAuth = harness.createAuthHeader({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      sessionId: user.sessionId,
      stepUpVerifiedAt: Math.floor(Date.now() / 1_000) - 600,
    });
    const freshAuth = harness.createAuthHeader({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      sessionId: user.sessionId,
      stepUpVerifiedAt: Math.floor(Date.now() / 1_000),
    });

    // Stale session blocked from TOTP setup by requireStepUp(300)
    const staleSetup = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/setup')
      .set('Authorization', staleAuth)
      .send({});
    expect(staleSetup.status).toBe(403);
    expect(staleSetup.body.error).toBe(IAM_ERROR_CODES.STEP_UP_REQUIRED);

    // Fresh setup succeeds and returns otpauth:// URI with QG Bank label
    const setupRes = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/setup')
      .set('Authorization', freshAuth)
      .send({});
    expect(setupRes.status).toBe(200);
    expect(setupRes.body.issuer).toBe('QG Bank');
    expect(setupRes.body.otpauth_url).toMatch(
      /^otpauth:\/\/totp\/QG%20Bank:mfa-user%40example\.com\?/,
    );
    expect(setupRes.body.manual_secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setupRes.body.secret).toBe(setupRes.body.manual_secret);

    const secretBase32: string = setupRes.body.manual_secret;

    // Stored secret MUST be AES-256-GCM encrypted with user-scoped AAD, never plaintext
    const pendingRow = await harness.repos.iam.getActiveMfaMethod(user.userId, 'totp');
    expect(pendingRow).not.toBeNull();
    expect(pendingRow?.enabled).toBe(false);
    expect(pendingRow?.secretEncrypted).not.toContain(secretBase32);
    expect(
      harness.cryptoService.decrypt(pendingRow!.secretEncrypted!, buildTotpSecretAad(user.userId)),
    ).toBe(secretBase32);

    // Fix deterministic time so step calculations never flake on 30s boundaries
    const baseMs = 1_760_000_010_000;
    const baseStep = getTotpStep(baseMs);
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseMs);

    // Wrong 6-digit code fails
    const badVerify = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/verify')
      .set('Authorization', freshAuth)
      .send({ code: '000000' });
    expect(badVerify.status).toBe(401);
    expect(badVerify.body.error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

    // Valid ±1 step code (baseStep - 1) activates TOTP and returns 8 one-time backup codes
    const verifyCode = computeTotpCode(secretBase32, baseStep - 1);
    const verifyRes = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/verify')
      .set('Authorization', freshAuth)
      .send({ code: verifyCode });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.enabled).toBe(true);
    expect(verifyRes.body.totp_enabled).toBe(true);
    expect(verifyRes.body.backup_codes).toHaveLength(8);
    for (const code of verifyRes.body.backup_codes as string[]) {
      expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
    }

    const backupCodes: string[] = verifyRes.body.backup_codes;

    // Second setup attempt returns 409 MFA_ALREADY_ENABLED
    const secondSetup = await request(harness.app)
      .post('/api/v1/auth/mfa/totp/setup')
      .set('Authorization', freshAuth)
      .send({});
    expect(secondSetup.status).toBe(409);
    expect(secondSetup.body.error).toBe(IAM_ERROR_CODES.MFA_ALREADY_ENABLED);

    // Status reflects enabled TOTP + 8 backup codes
    const statusRes = await request(harness.app)
      .get('/api/v1/auth/mfa/status')
      .set('Authorization', freshAuth);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      totp_enabled: true,
      email_fallback_enabled: true,
      backup_codes_remaining: 8,
      passkeys_count: 0,
    });

    // Login MFA challenge: replaying the EXACT step already used in /totp/verify (baseStep - 1) MUST fail
    const loginChallenge1 = await harness.issueMfaChallengeToken({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      methods: ['totp', 'email', 'backup_code'],
    });
    const replaySameStep = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: loginChallenge1.token,
        method: 'totp',
        code: verifyCode,
      });
    expect(replaySameStep.status).toBe(401);
    expect(replaySameStep.body.error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

    // Next step (`baseStep`) succeeds and issues full session with stepUpVerifiedAt set
    const stepZeroCode = computeTotpCode(secretBase32, baseStep);
    const challengePass = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: loginChallenge1.token,
        method: 'totp',
        code: stepZeroCode,
      });
    expect(challengePass.status).toBe(200);
    expect(challengePass.body.access_token).toBeTruthy();
    expect(challengePass.body.token_type).toBe('Bearer');
    expect(challengePass.body.user.email).toBe('mfa-user@example.com');
    expect(harness.issuedSessions).toHaveLength(1);
    expect(harness.issuedSessions[0]?.stepUpVerifiedAtSeconds).toBe(Math.floor(baseMs / 1_000));

    // Replaying the consumed mfa_challenge_token even with a NEW TOTP step fails (401 MFA_CHALLENGE_EXPIRED)
    const replayConsumedChallenge = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: loginChallenge1.token,
        method: 'totp',
        code: computeTotpCode(secretBase32, baseStep + 1),
      });
    expect(replayConsumedChallenge.status).toBe(401);
    expect(replayConsumedChallenge.body.error).toBe(IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED);

    // Backup code single-use consumption (case-insensitive & hyphen-stripped normalization)
    const loginChallenge2 = await harness.issueMfaChallengeToken({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      methods: ['totp', 'email', 'backup_code'],
    });
    const firstBackup = backupCodes[0]!;
    const backupPass = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: loginChallenge2.token,
        method: 'backup_code',
        code: firstBackup.replace('-', ' ').toLowerCase(),
      });
    expect(backupPass.status).toBe(200);
    expect(backupPass.body.access_token).toBeTruthy();

    // Second use of the exact same backup code MUST fail (401 INVALID_MFA_CODE)
    const loginChallenge3 = await harness.issueMfaChallengeToken({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      methods: ['totp', 'email', 'backup_code'],
    });
    const backupReplay = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .send({
        mfa_challenge_token: loginChallenge3.token,
        method: 'backup_code',
        code: firstBackup,
      });
    expect(backupReplay.status).toBe(401);
    expect(backupReplay.body.error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

    // Remaining count dropped to 7
    const statusAfterBackup = await request(harness.app)
      .get('/api/v1/auth/mfa/status')
      .set('Authorization', freshAuth);
    expect(statusAfterBackup.body.backup_codes_remaining).toBe(7);

    // Advance 30s to next TOTP window (`baseStep + 2`) for authenticated Step-Up
    const nextWindowMs = baseMs + 30_000;
    nowSpy.mockReturnValue(nextWindowMs);

    // DELETE /totp requires fresh Step-Up; stale rejected (403), fresh succeeds (200) and revokes backup codes
    const staleAtBase = harness.createAuthHeader({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      sessionId: user.sessionId,
      stepUpVerifiedAt: Math.floor(nextWindowMs / 1_000) - 600,
    });
    const freshAtBase = harness.createAuthHeader({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      sessionId: user.sessionId,
      stepUpVerifiedAt: Math.floor(nextWindowMs / 1_000),
    });

    // Authenticated POST /challenge (step-up via TOTP on step + 2) succeeds and upgrades session
    const stepUpViaTotp = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .set('Authorization', staleAtBase)
      .send({
        method: 'totp',
        code: computeTotpCode(secretBase32, baseStep + 2),
      });
    expect(stepUpViaTotp.status).toBe(200);
    expect(stepUpViaTotp.body.step_up_verified).toBe(true);
    expect(stepUpViaTotp.body.access_token).toBeTruthy();

    // Backup code regeneration requires Step-Up and invalidates older unused codes
    const staleRegen = await request(harness.app)
      .post('/api/v1/auth/mfa/backup-codes/regenerate')
      .set('Authorization', staleAtBase)
      .send({});
    expect(staleRegen.status).toBe(403);
    expect(staleRegen.body.error).toBe(IAM_ERROR_CODES.STEP_UP_REQUIRED);

    const regenRes = await request(harness.app)
      .post('/api/v1/auth/mfa/backup-codes/regenerate')
      .set('Authorization', `Bearer ${stepUpViaTotp.body.access_token}`)
      .send({});
    expect(regenRes.status).toBe(200);
    expect(regenRes.body.backup_codes).toHaveLength(8);

    // Old unused backup code (backupCodes[1]) is now revoked after regeneration
    const oldBackupAfterRegen = await request(harness.app)
      .post('/api/v1/auth/mfa/challenge')
      .set('Authorization', staleAtBase)
      .send({
        method: 'backup_code',
        code: backupCodes[1]!,
      });
    expect(oldBackupAfterRegen.status).toBe(401);
    expect(oldBackupAfterRegen.body.error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

    const staleDisable = await request(harness.app)
      .delete('/api/v1/auth/mfa/totp')
      .set('Authorization', staleAtBase);
    expect(staleDisable.status).toBe(403);
    expect(staleDisable.body.error).toBe(IAM_ERROR_CODES.STEP_UP_REQUIRED);

    const disableRes = await request(harness.app)
      .delete('/api/v1/auth/mfa/totp')
      .set('Authorization', freshAtBase);
    expect(disableRes.status).toBe(200);
    expect(disableRes.body).toMatchObject({ enabled: false, totp_enabled: false });

    const statusAfterDisable = await request(harness.app)
      .get('/api/v1/auth/mfa/status')
      .set('Authorization', freshAtBase);
    expect(statusAfterDisable.body).toMatchObject({
      totp_enabled: false,
      backup_codes_remaining: 0,
    });

    nowSpy.mockRestore();
  });

  it('enforces email magic code send/verify, 5-min expiry, single use, and strict 5-attempt rate limit 429 (INV-914)', async () => {
    const harness = createStage94Harness();
    const user = await harness.createUser({
      email: 'email-mfa@example.com',
      displayName: 'Email MFA User',
    });

    const baseMs = 1_760_100_000_000;
    let currentNowMs = baseMs;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentNowMs);

    // 1) Login MFA email fallback send + single-use verify
    const loginChallenge = await harness.issueMfaChallengeToken({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      methods: ['totp', 'email'],
    });

    const sendRes = await request(harness.app)
      .post('/api/v1/auth/mfa/email/send')
      .send({ mfa_challenge_token: loginChallenge.token });
    expect(sendRes.status).toBe(200);
    expect(sendRes.body).toEqual({ sent: true, expires_in: 300 });
    expect(sendRes.body.code).toBeUndefined();
    expect(harness.sentEmails).toHaveLength(1);

    const dispatchedCode = harness.sentEmails[0]!.code;
    expect(dispatchedCode).toMatch(/^\d{6}$/);
    expect(harness.sentEmails[0]!.purpose).toBe('login_mfa');

    const verifyOk = await request(harness.app)
      .post('/api/v1/auth/mfa/email/verify')
      .send({ mfa_challenge_token: loginChallenge.token, code: dispatchedCode });
    expect(verifyOk.status).toBe(200);
    expect(verifyOk.body.access_token).toBeTruthy();

    // Replaying consumed email code on a fresh challenge fails
    const loginChallenge2 = await harness.issueMfaChallengeToken({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      methods: ['totp', 'email'],
    });
    const replayUsedEmailCode = await request(harness.app)
      .post('/api/v1/auth/mfa/email/verify')
      .send({ mfa_challenge_token: loginChallenge2.token, code: dispatchedCode });
    expect(replayUsedEmailCode.status).toBe(401);
    expect(replayUsedEmailCode.body.error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

    // 2) 5-minute TTL expiry test (advance 301 seconds after send)
    const authHeader = harness.createAuthHeader({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      sessionId: user.sessionId,
      stepUpVerifiedAt: Math.floor(currentNowMs / 1_000) - 600,
    });
    const sendForExpiry = await request(harness.app)
      .post('/api/v1/auth/mfa/email/send')
      .set('Authorization', authHeader)
      .send({ purpose: 'step_up' });
    expect(sendForExpiry.status).toBe(200);
    const expiringCode = harness.sentEmails[1]!.code;

    // Advance 5 min + 1 sec -> expired!
    currentNowMs += 301_000;
    const expiredVerify = await request(harness.app)
      .post('/api/v1/auth/mfa/email/verify')
      .set('Authorization', authHeader)
      .send({ purpose: 'step_up', code: expiringCode });
    expect(expiredVerify.status).toBe(401);
    expect(expiredVerify.body.error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);

    // 3) Strict 5-attempt rate limit on email verify -> 6th request gets 429 with numeric Retry-After
    const user2 = await harness.createUser({
      email: 'ratelimit-mfa@example.com',
      displayName: 'Rate Limit User',
    });
    const authUser2 = harness.createAuthHeader({
      userId: user2.userId,
      tokenVersion: user2.tokenVersion,
      sessionId: user2.sessionId,
      stepUpVerifiedAt: Math.floor(currentNowMs / 1_000),
    });

    const sendForRl = await request(harness.app)
      .post('/api/v1/auth/mfa/email/send')
      .set('Authorization', authUser2)
      .send({ purpose: 'step_up' });
    expect(sendForRl.status).toBe(200);
    const realCode = harness.sentEmails[harness.sentEmails.length - 1]!.code;
    const wrongCode = realCode === '111111' ? '222222' : '111111';

    // Attempts 1..5 fail with 401 INVALID_MFA_CODE (attempt 5 also locks/revokes code in DB)
    for (let i = 1; i <= 5; i += 1) {
      const attemptRes = await request(harness.app)
        .post('/api/v1/auth/mfa/email/verify')
        .set('Authorization', authUser2)
        .send({ purpose: 'step_up', code: wrongCode });
      expect(attemptRes.status).toBe(401);
      expect(attemptRes.body.error).toBe(IAM_ERROR_CODES.INVALID_MFA_CODE);
    }

    // Attempt 6 MUST be rate-limited with 429 RATE_LIMIT_EXCEEDED + numeric Retry-After
    const sixthAttempt = await request(harness.app)
      .post('/api/v1/auth/mfa/email/verify')
      .set('Authorization', authUser2)
      .send({ purpose: 'step_up', code: realCode });
    expect(sixthAttempt.status).toBe(429);
    expect(sixthAttempt.body.error).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(sixthAttempt.headers['retry-after'])).toBeGreaterThan(0);

    // 4) Strict 5-send rate limit on email send -> 6th send gets 429 with numeric Retry-After
    for (let i = 2; i <= 5; i += 1) {
      const okSend = await request(harness.app)
        .post('/api/v1/auth/mfa/email/send')
        .set('Authorization', authUser2)
        .send({ purpose: 'step_up' });
      expect(okSend.status).toBe(200);
    }
    const sixthSend = await request(harness.app)
      .post('/api/v1/auth/mfa/email/send')
      .set('Authorization', authUser2)
      .send({ purpose: 'step_up' });
    expect(sixthSend.status).toBe(429);
    expect(sixthSend.body.error).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(sixthSend.headers['retry-after'])).toBeGreaterThan(0);

    nowSpy.mockRestore();
  });
});

// ============================================================================
// 4. API Tests — Passkeys / Biometrics (WebAuthn Level 2)
// ============================================================================

describe('Stage 9.4 — Passkeys / WebAuthn API Routes (/api/v1/auth/passkeys/*)', () => {
  it('supports P-256 registration, passwordless login, step-up, rejects counter rollback/replay & challenge replay, and enforces Step-Up + LAST_AUTH_METHOD_PROTECTED on DELETE (INV-915)', async () => {
    const harness = createStage94Harness();
    const alice = await harness.createUser({
      email: 'alice-passkey@example.com',
      displayName: 'Alice Biometrics',
    });
    const bob = await harness.createUser({
      email: 'bob-passkey@example.com',
      displayName: 'Bob Other',
    });

    const aliceFreshAuth = harness.createAuthHeader({
      userId: alice.userId,
      tokenVersion: alice.tokenVersion,
      sessionId: alice.sessionId,
      stepUpVerifiedAt: Math.floor(Date.now() / 1_000),
    });
    const aliceStaleAuth = harness.createAuthHeader({
      userId: alice.userId,
      tokenVersion: alice.tokenVersion,
      sessionId: alice.sessionId,
      stepUpVerifiedAt: Math.floor(Date.now() / 1_000) - 600,
    });
    const bobFreshAuth = harness.createAuthHeader({
      userId: bob.userId,
      tokenVersion: bob.tokenVersion,
      sessionId: bob.sessionId,
      stepUpVerifiedAt: Math.floor(Date.now() / 1_000),
    });

    const p256Device = createSyntheticP256Authenticator();

    // 1) Registration options
    const regOptsRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/options')
      .set('Authorization', aliceFreshAuth)
      .send({});
    expect(regOptsRes.status).toBe(200);
    expect(regOptsRes.body.challenge_id).toBeTruthy();
    expect(regOptsRes.body.options.rp).toEqual({
      id: 'app.qgbank.local',
      name: 'QG Bank',
    });
    expect(regOptsRes.body.options.pubKeyCredParams).toEqual([
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
    ]);

    const regChallenge: string = regOptsRes.body.options.challenge;
    const regChallengeId: string = regOptsRes.body.challenge_id;

    // Wrong origin rejected (also consumes challenge cleanly)
    const badOriginReg = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/verify')
      .set('Authorization', aliceFreshAuth)
      .send({
        challenge_id: regChallengeId,
        device_name: 'Phished Device',
        credential: p256Device.createRegistration({
          challenge: regChallenge,
          origin: 'https://evil.phishing.test',
          rpId: 'app.qgbank.local',
        }),
      });
    expect(badOriginReg.status).toBe(401);
    expect(badOriginReg.body.error).toBe(IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED);

    // Replaying the consumed registration challenge fails with 401 PASSKEY_CHALLENGE_EXPIRED
    const replayRegChallenge = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/verify')
      .set('Authorization', aliceFreshAuth)
      .send({
        challenge_id: regChallengeId,
        device_name: 'MacBook Touch ID',
        credential: p256Device.createRegistration({
          challenge: regChallenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
        }),
      });
    expect(replayRegChallenge.status).toBe(401);
    expect(replayRegChallenge.body.error).toBe(IAM_ERROR_CODES.PASSKEY_CHALLENGE_EXPIRED);

    // Fresh valid P-256 registration succeeds (201)
    const regOpts2 = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/options')
      .set('Authorization', aliceFreshAuth)
      .send({});
    expect(regOpts2.status).toBe(200);

    const regVerifyRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/verify')
      .set('Authorization', aliceFreshAuth)
      .send({
        challenge_id: regOpts2.body.challenge_id,
        device_name: '  MacBook   Touch ID\u0007 ',
        credential: p256Device.createRegistration({
          challenge: regOpts2.body.options.challenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
          counter: 0,
        }),
      });
    expect(regVerifyRes.status).toBe(201);
    expect(regVerifyRes.body.passkey.device_name).toBe('MacBook Touch ID');
    expect(regVerifyRes.body.passkey.credential_id).toBe(p256Device.credentialId);
    expect(regVerifyRes.body.passkey.public_key).toBeUndefined();

    const passkeyId: string = regVerifyRes.body.passkey.id;

    // GET / lists Alice's passkey (and not Bob's)
    const listAlice = await request(harness.app)
      .get('/api/v1/auth/passkeys')
      .set('Authorization', aliceFreshAuth);
    expect(listAlice.status).toBe(200);
    expect(listAlice.body.passkeys).toHaveLength(1);
    expect(listAlice.body.passkeys[0].id).toBe(passkeyId);

    // Anti-enumeration on login/options for unknown email: returns 200 with empty allowCredentials
    const unknownEmailOpts = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .send({ email: 'does-not-exist@example.com' });
    expect(unknownEmailOpts.status).toBe(200);
    expect(unknownEmailOpts.body.challenge_id).toBeTruthy();
    expect(unknownEmailOpts.body.options.allowCredentials).toEqual([]);

    // 2) Passwordless login with counter = 1 succeeds
    const loginOpts1 = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .send({ email: 'alice-passkey@example.com' });
    expect(loginOpts1.status).toBe(200);
    expect(loginOpts1.body.options.allowCredentials).toHaveLength(1);

    const assertionCounter1 = p256Device.createAssertion({
      challenge: loginOpts1.body.options.challenge,
      origin: 'https://app.qgbank.local',
      rpId: 'app.qgbank.local',
      counter: 1,
    });

    const loginVerify1 = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .send({
        challenge_id: loginOpts1.body.challenge_id,
        credential: assertionCounter1,
      });
    expect(loginVerify1.status).toBe(200);
    expect(loginVerify1.body.access_token).toBeTruthy();
    expect(loginVerify1.body.user.email).toBe('alice-passkey@example.com');

    // Replaying exact same single-use login challenge fails (401 PASSKEY_CHALLENGE_EXPIRED)
    const replayChallengeRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .send({
        challenge_id: loginOpts1.body.challenge_id,
        credential: assertionCounter1,
      });
    expect(replayChallengeRes.status).toBe(401);
    expect(replayChallengeRes.body.error).toBe(IAM_ERROR_CODES.PASSKEY_CHALLENGE_EXPIRED);

    // 3) Counter replay (counter = 1 again) & rollback (counter = 0) on FRESH challenges MUST fail (401 PASSKEY_VERIFICATION_FAILED)
    for (const staleCounter of [1, 0]) {
      const freshOpts = await request(harness.app)
        .post('/api/v1/auth/passkeys/login/options')
        .send({});
      expect(freshOpts.status).toBe(200);

      const badCounterRes = await request(harness.app)
        .post('/api/v1/auth/passkeys/login/verify')
        .send({
          challenge_id: freshOpts.body.challenge_id,
          credential: p256Device.createAssertion({
            challenge: freshOpts.body.options.challenge,
            origin: 'https://app.qgbank.local',
            rpId: 'app.qgbank.local',
            counter: staleCounter,
          }),
        });
      expect(badCounterRes.status).toBe(401);
      expect(badCounterRes.body.error).toBe(IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED);
    }

    // Tampered signature rejected (401 PASSKEY_VERIFICATION_FAILED)
    const tamperOpts = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .send({});
    const tamperRes = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .send({
        challenge_id: tamperOpts.body.challenge_id,
        credential: p256Device.createAssertion({
          challenge: tamperOpts.body.options.challenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
          counter: 2,
          tamperSignature: true,
        }),
      });
    expect(tamperRes.status).toBe(401);
    expect(tamperRes.body.error).toBe(IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED);

    // 4) Authenticated Step-Up via Passkey (counter = 2 succeeds; Bob cannot use Alice's passkey for Bob's step-up)
    const bobStepUpOpts = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .set('Authorization', bobFreshAuth)
      .send({ mode: 'step_up' });
    expect(bobStepUpOpts.status).toBe(200);
    const crossUserStepUp = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .set('Authorization', bobFreshAuth)
      .send({
        challenge_id: bobStepUpOpts.body.challenge_id,
        mode: 'step_up',
        credential: p256Device.createAssertion({
          challenge: bobStepUpOpts.body.options.challenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
          counter: 2,
        }),
      });
    expect(crossUserStepUp.status).toBe(401);
    expect(crossUserStepUp.body.error).toBe(IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED);

    // Alice completes Step-Up from her STALE session using her passkey (counter = 2)
    const aliceStepUpOpts = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .set('Authorization', aliceStaleAuth)
      .send({ mode: 'step_up' });
    expect(aliceStepUpOpts.status).toBe(200);
    expect(aliceStepUpOpts.body.options.allowCredentials).toHaveLength(1);

    const aliceStepUpVerify = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .set('Authorization', aliceStaleAuth)
      .send({
        challenge_id: aliceStepUpOpts.body.challenge_id,
        mode: 'step_up',
        credential: p256Device.createAssertion({
          challenge: aliceStepUpOpts.body.options.challenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
          counter: 2,
        }),
      });
    expect(aliceStepUpVerify.status).toBe(200);
    expect(aliceStepUpVerify.body.step_up_verified).toBe(true);
    expect(aliceStepUpVerify.body.access_token).toBeTruthy();

    const upgradedAliceAuth = `Bearer ${aliceStepUpVerify.body.access_token}`;

    // 5) DELETE /:passkeyId protected by Step-Up + BOLA-safe
    const staleDelete = await request(harness.app)
      .delete(`/api/v1/auth/passkeys/${passkeyId}`)
      .set('Authorization', aliceStaleAuth);
    expect(staleDelete.status).toBe(403);
    expect(staleDelete.body.error).toBe(IAM_ERROR_CODES.STEP_UP_REQUIRED);

    // BOLA: Bob cannot delete Alice's passkey -> 404 PASSKEY_NOT_FOUND
    const bobDeleteAlice = await request(harness.app)
      .delete(`/api/v1/auth/passkeys/${passkeyId}`)
      .set('Authorization', bobFreshAuth);
    expect(bobDeleteAlice.status).toBe(404);
    expect(bobDeleteAlice.body.error).toBe(IAM_ERROR_CODES.PASSKEY_NOT_FOUND);

    // Alice with upgraded Step-Up token deletes her passkey cleanly (she has a password)
    const deleteOk = await request(harness.app)
      .delete(`/api/v1/auth/passkeys/${passkeyId}`)
      .set('Authorization', upgradedAliceAuth);
    expect(deleteOk.status).toBe(200);
    expect(deleteOk.body).toEqual({ removed: true, passkey_id: passkeyId });

    // Revoked passkey can no longer log in
    const afterRevokeOpts = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .send({});
    const revokedLogin = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .send({
        challenge_id: afterRevokeOpts.body.challenge_id,
        credential: p256Device.createAssertion({
          challenge: afterRevokeOpts.body.options.challenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
          counter: 3,
        }),
      });
    expect(revokedLogin.status).toBe(401);
    expect(revokedLogin.body.error).toBe(IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED);

    // 6) LAST_AUTH_METHOD_PROTECTED (422) for a passwordless user with zero OAuth identities
    const passwordless = await harness.createUser({
      email: 'passkey-only@example.com',
      displayName: 'Passkey Only',
      password: null,
    });
    const pwlessAuth = harness.createAuthHeader({
      userId: passwordless.userId,
      tokenVersion: passwordless.tokenVersion,
      sessionId: passwordless.sessionId,
      stepUpVerifiedAt: Math.floor(Date.now() / 1_000),
    });
    const soloDevice = createSyntheticP256Authenticator();
    const soloOpts = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/options')
      .set('Authorization', pwlessAuth)
      .send({});
    const soloReg = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/verify')
      .set('Authorization', pwlessAuth)
      .send({
        challenge_id: soloOpts.body.challenge_id,
        device_name: 'Solo Hardware Key',
        credential: soloDevice.createRegistration({
          challenge: soloOpts.body.options.challenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
        }),
      });
    expect(soloReg.status).toBe(201);

    // Simulate user having no remaining active OAuth identity while password_hash === null
    jest.spyOn(harness.repos.iam, 'listActiveIdentitiesByUser').mockResolvedValueOnce([]);

    const blockedDelete = await request(harness.app)
      .delete(`/api/v1/auth/passkeys/${soloReg.body.passkey.id}`)
      .set('Authorization', pwlessAuth);
    expect(blockedDelete.status).toBe(422);
    expect(blockedDelete.body.error).toBe(IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED);
  });

  it('supports RS256 passkey registration + login and authenticated email MFA enable/disable lifecycle', async () => {
    const harness = createStage94Harness();
    const user = await harness.createUser({
      email: 'rs256-and-email@example.com',
      displayName: 'RS256 & Email User',
    });

    const freshAuth = harness.createAuthHeader({
      userId: user.userId,
      tokenVersion: user.tokenVersion,
      sessionId: user.sessionId,
      stepUpVerifiedAt: Math.floor(Date.now() / 1_000),
    });

    // Enable email MFA via authenticated send/verify flow
    const sendEnable = await request(harness.app)
      .post('/api/v1/auth/mfa/email/send')
      .set('Authorization', freshAuth)
      .send({ purpose: 'enable_email_mfa' });
    expect(sendEnable.status).toBe(200);
    const enableCode = harness.sentEmails[0]!.code;

    const verifyEnable = await request(harness.app)
      .post('/api/v1/auth/mfa/email/verify')
      .set('Authorization', freshAuth)
      .send({ purpose: 'enable_email_mfa', code: enableCode });
    expect(verifyEnable.status).toBe(200);
    expect(verifyEnable.body).toEqual({ email_enabled: true });

    const disableEmail = await request(harness.app)
      .delete('/api/v1/auth/mfa/email')
      .set('Authorization', freshAuth);
    expect(disableEmail.status).toBe(200);
    expect(disableEmail.body).toEqual({ email_enabled: false });

    // RS256 passkey registration + login end-to-end
    const rs256Device = createSyntheticRs256Authenticator();
    const regOpts = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/options')
      .set('Authorization', freshAuth)
      .send({});
    expect(regOpts.status).toBe(200);

    const regVerify = await request(harness.app)
      .post('/api/v1/auth/passkeys/register/verify')
      .set('Authorization', freshAuth)
      .send({
        challenge_id: regOpts.body.challenge_id,
        device_name: 'Windows Hello TPM',
        credential: rs256Device.createRegistration({
          challenge: regOpts.body.options.challenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
          counter: 0,
        }),
      });
    expect(regVerify.status).toBe(201);
    expect(regVerify.body.passkey.device_name).toBe('Windows Hello TPM');

    const loginOpts = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/options')
      .send({});
    expect(loginOpts.status).toBe(200);

    const loginVerify = await request(harness.app)
      .post('/api/v1/auth/passkeys/login/verify')
      .send({
        challenge_id: loginOpts.body.challenge_id,
        credential: rs256Device.createAssertion({
          challenge: loginOpts.body.options.challenge,
          origin: 'https://app.qgbank.local',
          rpId: 'app.qgbank.local',
          counter: 1,
        }),
      });
    expect(loginVerify.status).toBe(200);
    expect(loginVerify.body.access_token).toBeTruthy();
    expect(loginVerify.body.user.email).toBe('rs256-and-email@example.com');
  });
});
