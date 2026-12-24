import crypto from 'node:crypto';
import type { Env } from '../config/env';
import { IAM_ERROR_CODES } from '../domain/iam-errors';
import { HttpError } from '../http/errors';
import type { OAuthProvider } from '../repositories/m8-iam-types';
import { constantTimeEqualStrings, generateOpaqueToken } from './crypto.service';

export const OAUTH_PROVIDER_NOT_CONFIGURED_CODE = 'OAUTH_PROVIDER_NOT_CONFIGURED' as const;
export const INVALID_OIDC_TOKEN_CODE = 'INVALID_OIDC_TOKEN' as const;
export const OAUTH_CODE_EXCHANGE_FAILED_CODE = 'OAUTH_CODE_EXCHANGE_FAILED' as const;

export const GOOGLE_AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth' as const;
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token' as const;
export const GOOGLE_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs' as const;

export const APPLE_AUTHORIZATION_ENDPOINT = 'https://appleid.apple.com/auth/authorize' as const;
export const APPLE_TOKEN_ENDPOINT = 'https://appleid.apple.com/auth/token' as const;
export const APPLE_JWKS_URI = 'https://appleid.apple.com/auth/keys' as const;

const ALLOWED_OIDC_ALGS = new Set(['RS256', 'ES256'] as const);
type AllowedOidcAlg = 'RS256' | 'ES256';

const ALLOWED_ISSUERS: Readonly<Record<OAuthProvider, readonly string[]>> = {
  google: ['https://accounts.google.com', 'accounts.google.com'],
  apple: ['https://appleid.apple.com'],
};

const JWKS_URIS: Readonly<Record<OAuthProvider, string>> = {
  google: GOOGLE_JWKS_URI,
  apple: APPLE_JWKS_URI,
};

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const PKCE_VERIFIER_REGEX = /^[A-Za-z0-9._~-]{43,128}$/;
const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MAX_ID_TOKEN_LENGTH = 16_384;
const ALLOWED_CLOCK_SKEW_SECONDS = 60;
const MIN_RSA_MODULUS_BITS = 2_048;
const ES256_SIGNATURE_BYTES = 64;

const DEFAULT_JWKS_MIN_TTL_SECONDS = 60;
const DEFAULT_JWKS_MAX_TTL_SECONDS = 3_600;
const DEFAULT_JWKS_TTL_SECONDS = 300;
const DEFAULT_JWKS_UNKNOWN_KID_REFRESH_COOLDOWN_MS = 30_000;
const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const DEFAULT_TOKEN_EXCHANGE_TIMEOUT_MS = 10_000;
const APPLE_CLIENT_SECRET_TTL_SECONDS = 300;

export class OidcVerificationError extends HttpError {
  constructor(message: string, status = 401, code: string = INVALID_OIDC_TOKEN_CODE) {
    super(status, code, message);
    this.name = 'OidcVerificationError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly method: 'S256';
}

export interface VerifiedOidcIdentity {
  readonly provider: OAuthProvider;
  readonly providerUserId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly displayName: string | null;
}

export interface JwkKey {
  readonly kty: 'RSA' | 'EC';
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly n?: string;
  readonly e?: string;
  readonly crv?: string;
  readonly x?: string;
  readonly y?: string;
}

export type JwksResolver = (
  provider: OAuthProvider,
  kid: string | undefined,
) => Promise<readonly JwkKey[]>;

export interface OAuthProviderClient {
  readonly provider: OAuthProvider;
  readonly clientId: string;
  readonly redirectUri: string;
  buildAuthorizationUrl(params: {
    readonly state: string;
    readonly nonce: string;
    readonly codeChallenge: string;
    readonly redirectUri?: string;
  }): string;
  exchangeCodeForIdToken(params: {
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
  }): Promise<{ readonly idToken: string }>;
  verifyIdToken(params: {
    readonly idToken: string;
    readonly expectedNonce: string;
    readonly nowSeconds?: number;
  }): Promise<VerifiedOidcIdentity>;
}

interface ParsedJwtHeader {
  readonly alg: AllowedOidcAlg;
  readonly kid: string | undefined;
}

interface ParsedJwtEnvelope {
  readonly headerSegment: string;
  readonly payloadSegment: string;
  readonly signatureBytes: Buffer;
  readonly header: ParsedJwtHeader;
  readonly payloadRaw: Buffer;
}

// ============================================================================
// PKCE (RFC 7636 S256) & CSPRNG State / Nonce Helpers
// ============================================================================

export function computePkceChallengeS256(codeVerifier: string): string {
  if (!PKCE_VERIFIER_REGEX.test(codeVerifier)) {
    throw new OidcVerificationError('Invalid PKCE code_verifier format', 400, 'INVALID_PKCE_VERIFIER');
  }
  return crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = computePkceChallengeS256(codeVerifier);
  return {
    codeVerifier,
    codeChallenge,
    method: 'S256',
  };
}

export function generateOAuthState(): string {
  return generateOpaqueToken(32);
}

export function generateOAuthNonce(): string {
  return generateOpaqueToken(32);
}

// ============================================================================
// Pure Node `node:crypto` OIDC ID Token Verification (RS256 & ES256 Only)
// ============================================================================

function decodeStrictBase64Url(segment: string, label: string): Buffer {
  if (!BASE64URL_REGEX.test(segment)) {
    throw new OidcVerificationError(`Malformed base64url in OIDC token ${label}`);
  }
  const decoded = Buffer.from(segment, 'base64url');
  if (decoded.toString('base64url') !== segment) {
    throw new OidcVerificationError(`Non-canonical base64url in OIDC token ${label}`);
  }
  return decoded;
}

function parseJsonObject(bytes: Buffer, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new OidcVerificationError(`Malformed JSON in OIDC token ${label}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OidcVerificationError(`OIDC token ${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Parses JWT envelope and validates header algorithm pinning BEFORE any JWKS fetch
 * or cryptographic verification, preventing `alg: none`, `HS256` confusion, and
 * header-injected key (`jwk`/`jku`/`x5u`/`x5c`) attacks.
 */
function parseAndValidateJwtEnvelope(idToken: string): ParsedJwtEnvelope {
  if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > MAX_ID_TOKEN_LENGTH) {
    throw new OidcVerificationError('Malformed or oversized OIDC ID token');
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new OidcVerificationError('Malformed OIDC ID token structure');
  }

  const [headerSegment, payloadSegment, signatureSegment] = parts;
  if (
    headerSegment === undefined ||
    payloadSegment === undefined ||
    signatureSegment === undefined ||
    headerSegment.length === 0 ||
    payloadSegment.length === 0 ||
    signatureSegment.length === 0
  ) {
    throw new OidcVerificationError('Malformed OIDC ID token segments');
  }

  const headerBytes = decodeStrictBase64Url(headerSegment, 'header');
  const payloadRaw = decodeStrictBase64Url(payloadSegment, 'payload');
  const signatureBytes = decodeStrictBase64Url(signatureSegment, 'signature');

  const headerObj = parseJsonObject(headerBytes, 'header');

  // Block embedded attacker key material / remote key URL headers
  if (
    headerObj['jwk'] !== undefined ||
    headerObj['jku'] !== undefined ||
    headerObj['x5u'] !== undefined ||
    headerObj['x5c'] !== undefined
  ) {
    throw new OidcVerificationError('Embedded key headers are forbidden in OIDC ID tokens');
  }

  const rawAlg = headerObj['alg'];
  if (typeof rawAlg !== 'string' || !ALLOWED_OIDC_ALGS.has(rawAlg as AllowedOidcAlg)) {
    throw new OidcVerificationError('Unsupported or disallowed OIDC ID token algorithm');
  }
  const alg = rawAlg as AllowedOidcAlg;

  const rawTyp = headerObj['typ'];
  if (rawTyp !== undefined && (typeof rawTyp !== 'string' || rawTyp.toUpperCase() !== 'JWT')) {
    throw new OidcVerificationError('Invalid OIDC ID token typ header');
  }

  const rawKid = headerObj['kid'];
  let kid: string | undefined;
  if (rawKid !== undefined) {
    if (typeof rawKid !== 'string' || rawKid.trim().length === 0 || rawKid.length > 256) {
      throw new OidcVerificationError('Invalid OIDC ID token kid header');
    }
    kid = rawKid;
  }

  return {
    headerSegment,
    payloadSegment,
    signatureBytes,
    header: { alg, kid },
    payloadRaw,
  };
}

function buildPublicKeyFromJwk(jwk: JwkKey, alg: AllowedOidcAlg): crypto.KeyObject | null {
  if (jwk.use !== undefined && jwk.use !== 'sig') {
    return null;
  }
  if (jwk.alg !== undefined && jwk.alg !== alg) {
    return null;
  }

  try {
    if (alg === 'RS256') {
      if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') {
        return null;
      }
      const keyObj = crypto.createPublicKey({
        key: { kty: 'RSA', n: jwk.n, e: jwk.e },
        format: 'jwk',
      });
      if (keyObj.type !== 'public' || keyObj.asymmetricKeyType !== 'rsa') {
        return null;
      }
      const modulusLength = keyObj.asymmetricKeyDetails?.modulusLength ?? 0;
      if (modulusLength < MIN_RSA_MODULUS_BITS) {
        return null;
      }
      return keyObj;
    }

    if (
      jwk.kty !== 'EC' ||
      jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' ||
      typeof jwk.y !== 'string'
    ) {
      return null;
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
      format: 'jwk',
    });
    if (
      keyObj.type !== 'public' ||
      keyObj.asymmetricKeyType !== 'ec' ||
      keyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    ) {
      return null;
    }
    return keyObj;
  } catch {
    return null;
  }
}

function verifySignatureAgainstJwks(
  envelope: ParsedJwtEnvelope,
  jwks: readonly JwkKey[],
): boolean {
  const { alg, kid } = envelope.header;
  const candidates =
    kid !== undefined ? jwks.filter((jwk) => jwk.kid === kid) : [...jwks];

  if (candidates.length === 0) {
    return false;
  }

  const signingInput = Buffer.from(
    `${envelope.headerSegment}.${envelope.payloadSegment}`,
    'ascii',
  );

  for (const jwk of candidates) {
    const publicKey = buildPublicKeyFromJwk(jwk, alg);
    if (publicKey === null) {
      continue;
    }

    try {
      if (alg === 'RS256') {
        if (crypto.verify('sha256', signingInput, publicKey, envelope.signatureBytes)) {
          return true;
        }
      } else {
        // JWS ES256 signatures (RFC 7515/7518) use fixed 64-byte IEEE P1363 (R || S) format
        if (
          envelope.signatureBytes.length === ES256_SIGNATURE_BYTES &&
          crypto.verify(
            'sha256',
            signingInput,
            { key: publicKey, dsaEncoding: 'ieee-p1363' },
            envelope.signatureBytes,
          )
        ) {
          return true;
        }
      }
    } catch {
      // Try next candidate key if any
    }
  }

  return false;
}

function validateAudienceClaims(
  payload: Record<string, unknown>,
  expectedAudience: string,
): void {
  if (expectedAudience.trim().length === 0) {
    throw new OidcVerificationError('Expected OIDC audience must be non-empty');
  }

  const aud = payload['aud'];
  const azp = payload['azp'];

  if (typeof aud === 'string') {
    if (!constantTimeEqualStrings(aud, expectedAudience)) {
      throw new OidcVerificationError('OIDC ID token audience mismatch');
    }
  } else if (Array.isArray(aud) && aud.length > 0 && aud.length <= 20) {
    const validStrings = aud.every((entry): entry is string => typeof entry === 'string');
    if (!validStrings) {
      throw new OidcVerificationError('OIDC ID token aud array contains non-string entries');
    }
    const matched = aud.some((entry) => constantTimeEqualStrings(entry, expectedAudience));
    if (!matched) {
      throw new OidcVerificationError('OIDC ID token audience mismatch');
    }
    if (aud.length > 1) {
      if (typeof azp !== 'string' || !constantTimeEqualStrings(azp, expectedAudience)) {
        throw new OidcVerificationError('OIDC ID token azp mismatch for multi-audience token');
      }
    }
  } else {
    throw new OidcVerificationError('Missing or invalid OIDC ID token aud claim');
  }

  if (azp !== undefined) {
    if (typeof azp !== 'string' || !constantTimeEqualStrings(azp, expectedAudience)) {
      throw new OidcVerificationError('OIDC ID token azp claim mismatch');
    }
  }
}

function parseDisplayNameClaim(rawName: unknown): string | null {
  if (typeof rawName !== 'string') {
    return null;
  }
  const cleaned = rawName
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) {
    return null;
  }
  return cleaned.length > 100 ? cleaned.slice(0, 100).trim() : cleaned;
}

/**
 * Pure `node:crypto` OIDC ID Token verifier (`RS256` & `ES256` strictly pinned).
 * Validates JWT structure, cryptographic signature against provided JWKS, `iss`, `aud`/`azp`,
 * `exp`, `iat`, `nbf`, timing-safe `nonce`, `sub`, `email`, and `email_verified`.
 *
 * When `requireEmailVerified` is `true` (default), rejects unverified emails with
 * `HttpError(403, 'OAUTH_EMAIL_NOT_VERIFIED')`.
 */
export function verifyOidcIdToken(input: {
  readonly provider: OAuthProvider;
  readonly idToken: string;
  readonly expectedAudience: string;
  readonly expectedNonce: string;
  readonly jwks: readonly JwkKey[];
  readonly nowSeconds?: number;
  readonly requireEmailVerified?: boolean;
}): VerifiedOidcIdentity {
  const envelope = parseAndValidateJwtEnvelope(input.idToken);

  if (!verifySignatureAgainstJwks(envelope, input.jwks)) {
    throw new OidcVerificationError('OIDC ID token signature verification failed');
  }

  const payload = parseJsonObject(envelope.payloadRaw, 'payload');

  // 1. Issuer (`iss`)
  const iss = payload['iss'];
  const allowedIssuers = ALLOWED_ISSUERS[input.provider];
  if (typeof iss !== 'string' || !allowedIssuers.includes(iss)) {
    throw new OidcVerificationError('OIDC ID token issuer mismatch');
  }

  // 2. Audience (`aud` / `azp`)
  validateAudienceClaims(payload, input.expectedAudience);

  // 3. Timestamps (`exp`, `iat`, optional `nbf`)
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const exp = payload['exp'];
  const iat = payload['iat'];
  const nbf = payload['nbf'];

  if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= 0) {
    throw new OidcVerificationError('Missing or invalid OIDC ID token exp claim');
  }
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat <= 0) {
    throw new OidcVerificationError('Missing or invalid OIDC ID token iat claim');
  }
  if (exp <= nowSeconds) {
    throw new OidcVerificationError('OIDC ID token has expired');
  }
  if (iat > nowSeconds + ALLOWED_CLOCK_SKEW_SECONDS) {
    throw new OidcVerificationError('OIDC ID token iat is in the future');
  }
  if (iat >= exp) {
    throw new OidcVerificationError('OIDC ID token lifetime is invalid');
  }
  if (nbf !== undefined) {
    if (typeof nbf !== 'number' || !Number.isSafeInteger(nbf) || nbf <= 0) {
      throw new OidcVerificationError('Invalid OIDC ID token nbf claim');
    }
    if (nbf > nowSeconds + ALLOWED_CLOCK_SKEW_SECONDS) {
      throw new OidcVerificationError('OIDC ID token is not yet valid');
    }
  }

  // 4. Timing-safe Nonce (`nonce`)
  const nonce = payload['nonce'];
  if (
    typeof nonce !== 'string' ||
    nonce.length === 0 ||
    input.expectedNonce.length === 0 ||
    !constantTimeEqualStrings(nonce, input.expectedNonce)
  ) {
    throw new OidcVerificationError('OIDC ID token nonce mismatch');
  }

  // 5. Subject (`sub`)
  const rawSub = payload['sub'];
  const sub = typeof rawSub === 'string' ? rawSub.trim() : '';
  if (sub.length === 0 || sub.length > 255) {
    throw new OidcVerificationError('Missing or invalid OIDC ID token sub claim');
  }

  // 6. Email (`email`)
  const rawEmail = payload['email'];
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (email.length < 3 || email.length > 254 || !SIMPLE_EMAIL_REGEX.test(email)) {
    throw new OidcVerificationError('Missing or invalid OIDC ID token email claim');
  }

  // 7. Strict `email_verified` enforcement (coercing Apple's string `'true'` ONLY per OIDC/Apple spec)
  const rawEmailVerified = payload['email_verified'];
  const emailVerified =
    rawEmailVerified === true ||
    (input.provider === 'apple' && rawEmailVerified === 'true');

  if (input.requireEmailVerified !== false && !emailVerified) {
    throw new HttpError(
      403,
      IAM_ERROR_CODES.OAUTH_EMAIL_NOT_VERIFIED,
      'OAuth provider email address is not verified',
    );
  }

  return {
    provider: input.provider,
    providerUserId: sub,
    email,
    emailVerified,
    displayName: parseDisplayNameClaim(payload['name']),
  };
}

/**
 * Async OIDC ID Token verifier that validates JWT header/algorithm BEFORE resolving
 * public signing keys via an injectable `JwksResolver`.
 */
export async function verifyOidcIdTokenWithResolver(input: {
  readonly provider: OAuthProvider;
  readonly idToken: string;
  readonly expectedAudience: string;
  readonly expectedNonce: string;
  readonly jwksResolver: JwksResolver;
  readonly nowSeconds?: number;
  readonly requireEmailVerified?: boolean;
}): Promise<VerifiedOidcIdentity> {
  // Validate envelope & alg BEFORE triggering external JWKS resolution
  const envelope = parseAndValidateJwtEnvelope(input.idToken);
  const jwks = await input.jwksResolver(input.provider, envelope.header.kid);

  return verifyOidcIdToken({
    provider: input.provider,
    idToken: input.idToken,
    expectedAudience: input.expectedAudience,
    expectedNonce: input.expectedNonce,
    jwks,
    nowSeconds: input.nowSeconds,
    requireEmailVerified: input.requireEmailVerified,
  });
}

// ============================================================================
// Cached Production JWKS Resolver (Google & Apple — Native `fetch`)
// ============================================================================

interface CachedJwksEntry {
  readonly keys: readonly JwkKey[];
  readonly fetchedAtMs: number;
  readonly expiresAtMs: number;
}

function parseCacheControlMaxAgeSeconds(cacheControl: string | null): number | null {
  if (cacheControl === null) {
    return null;
  }
  const match = /(?:^|,|\s)max-age=(\d+)/i.exec(cacheControl);
  if (match === null || match[1] === undefined) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function sanitizeFetchedJwks(raw: unknown): JwkKey[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(
      503,
      IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
      'Invalid JWKS payload from OAuth provider',
    );
  }

  const keysRaw = (raw as Record<string, unknown>)['keys'];
  if (!Array.isArray(keysRaw)) {
    throw new HttpError(
      503,
      IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
      'Missing keys array in OAuth provider JWKS payload',
    );
  }

  const sanitized: JwkKey[] = [];
  for (const entry of keysRaw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const kty = obj['kty'];
    if (kty !== 'RSA' && kty !== 'EC') {
      continue;
    }
    sanitized.push({
      kty,
      kid: typeof obj['kid'] === 'string' ? obj['kid'] : undefined,
      alg: typeof obj['alg'] === 'string' ? obj['alg'] : undefined,
      use: typeof obj['use'] === 'string' ? obj['use'] : undefined,
      n: typeof obj['n'] === 'string' ? obj['n'] : undefined,
      e: typeof obj['e'] === 'string' ? obj['e'] : undefined,
      crv: typeof obj['crv'] === 'string' ? obj['crv'] : undefined,
      x: typeof obj['x'] === 'string' ? obj['x'] : undefined,
      y: typeof obj['y'] === 'string' ? obj['y'] : undefined,
    });
  }

  if (sanitized.length === 0) {
    throw new HttpError(
      503,
      IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
      'OAuth provider JWKS contained no supported RSA/EC signing keys',
    );
  }

  return sanitized;
}

export interface CachedJwksResolverOptions {
  readonly fetchImpl?: typeof fetch;
  readonly minTtlSeconds?: number;
  readonly maxTtlSeconds?: number;
  readonly defaultTtlSeconds?: number;
  readonly unknownKidRefreshCooldownMs?: number;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
}

export function createCachedJwksResolver(options: CachedJwksResolverOptions = {}): JwksResolver {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const minTtlSeconds = options.minTtlSeconds ?? DEFAULT_JWKS_MIN_TTL_SECONDS;
  const maxTtlSeconds = options.maxTtlSeconds ?? DEFAULT_JWKS_MAX_TTL_SECONDS;
  const defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_JWKS_TTL_SECONDS;
  const cooldownMs =
    options.unknownKidRefreshCooldownMs ?? DEFAULT_JWKS_UNKNOWN_KID_REFRESH_COOLDOWN_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const getNowMs = options.nowMs ?? (() => Date.now());

  const cache = new Map<OAuthProvider, CachedJwksEntry>();

  return async (provider: OAuthProvider, kid: string | undefined): Promise<readonly JwkKey[]> => {
    const now = getNowMs();
    const cached = cache.get(provider);

    if (cached !== undefined && now < cached.expiresAtMs) {
      if (kid === undefined || cached.keys.some((key) => key.kid === kid)) {
        return cached.keys;
      }
      // Rate-limit cache-miss refreshes to prevent unknown-kid outbound DoS
      if (now - cached.fetchedAtMs < cooldownMs) {
        return cached.keys;
      }
    }

    const uri = JWKS_URIS[provider];
    let response: Response;
    try {
      response = await fetchFn(uri, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new HttpError(
        503,
        IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
        'Unable to reach OAuth provider JWKS endpoint',
      );
    }

    if (!response.ok) {
      throw new HttpError(
        503,
        IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
        'OAuth provider JWKS endpoint returned an error',
      );
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new HttpError(
        503,
        IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
        'OAuth provider JWKS endpoint returned malformed JSON',
      );
    }

    const keys = sanitizeFetchedJwks(rawJson);
    const headerMaxAge = parseCacheControlMaxAgeSeconds(response.headers.get('cache-control'));
    const ttlSeconds = Math.min(
      maxTtlSeconds,
      Math.max(minTtlSeconds, headerMaxAge ?? defaultTtlSeconds),
    );

    cache.set(provider, {
      keys,
      fetchedAtMs: now,
      expiresAtMs: now + ttlSeconds * 1_000,
    });

    return keys;
  };
}

// ============================================================================
// Production Google & Apple OAuth 2.0 / OIDC Provider Clients
// ============================================================================

async function exchangeTokenForm(input: {
  readonly endpoint: string;
  readonly params: Record<string, string>;
  readonly fetchFn: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<{ readonly idToken: string }> {
  const body = new URLSearchParams(input.params);
  let response: Response;
  try {
    response = await input.fetchFn(input.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TOKEN_EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(
      503,
      IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
      'Unable to reach OAuth provider token endpoint',
    );
  }

  if (response.status >= 500) {
    throw new HttpError(
      503,
      IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
      'OAuth provider token endpoint is temporarily unavailable',
    );
  }

  if (!response.ok) {
    throw new HttpError(
      401,
      OAUTH_CODE_EXCHANGE_FAILED_CODE,
      'OAuth authorization code exchange failed',
    );
  }

  let rawJson: unknown;
  try {
    rawJson = await response.json();
  } catch {
    throw new HttpError(
      503,
      IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
      'OAuth provider token endpoint returned malformed JSON',
    );
  }

  if (rawJson === null || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    throw new HttpError(
      503,
      IAM_ERROR_CODES.OAUTH_PROVIDER_UNAVAILABLE,
      'Unexpected OAuth provider token response format',
    );
  }

  const idToken = (rawJson as Record<string, unknown>)['id_token'];
  if (typeof idToken !== 'string' || idToken.trim().length === 0) {
    throw new OidcVerificationError('OAuth provider token response did not include an id_token');
  }

  return { idToken };
}

export interface GoogleOAuthClientConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly jwksResolver?: JwksResolver;
  readonly fetchImpl?: typeof fetch;
}

export function createGoogleOAuthProviderClient(
  config: GoogleOAuthClientConfig,
): OAuthProviderClient {
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const jwksResolver = config.jwksResolver ?? createCachedJwksResolver({ fetchImpl: fetchFn });

  return {
    provider: 'google',
    clientId: config.clientId,
    redirectUri: config.redirectUri,

    buildAuthorizationUrl(params): string {
      const url = new URL(GOOGLE_AUTHORIZATION_ENDPOINT);
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('redirect_uri', params.redirectUri ?? config.redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid email profile');
      url.searchParams.set('state', params.state);
      url.searchParams.set('nonce', params.nonce);
      url.searchParams.set('code_challenge', params.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('prompt', 'select_account');
      return url.toString();
    },

    async exchangeCodeForIdToken(params): Promise<{ readonly idToken: string }> {
      return exchangeTokenForm({
        endpoint: GOOGLE_TOKEN_ENDPOINT,
        fetchFn,
        params: {
          grant_type: 'authorization_code',
          code: params.code,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: params.redirectUri,
          code_verifier: params.codeVerifier,
        },
      });
    },

    async verifyIdToken(params): Promise<VerifiedOidcIdentity> {
      return verifyOidcIdTokenWithResolver({
        provider: 'google',
        idToken: params.idToken,
        expectedAudience: config.clientId,
        expectedNonce: params.expectedNonce,
        jwksResolver,
        nowSeconds: params.nowSeconds,
      });
    },
  };
}

/**
 * Generates an ES256 client_secret JWT for Apple Sign-In token exchange using pure `node:crypto`.
 */
export function buildAppleClientSecretJwt(input: {
  readonly clientId: string;
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly nowSeconds?: number;
  readonly ttlSeconds?: number;
}): string {
  const iat = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const exp = iat + (input.ttlSeconds ?? APPLE_CLIENT_SECRET_TTL_SECONDS);

  const normalizedPem = input.privateKeyPem.includes('\\n')
    ? input.privateKeyPem.replace(/\\n/g, '\n')
    : input.privateKeyPem;

  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey({ key: normalizedPem, format: 'pem' });
  } catch {
    throw new HttpError(
      503,
      OAUTH_PROVIDER_NOT_CONFIGURED_CODE,
      'Apple OAuth signing key is invalid or misconfigured',
    );
  }

  if (
    privateKey.asymmetricKeyType !== 'ec' ||
    privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    throw new HttpError(
      503,
      OAUTH_PROVIDER_NOT_CONFIGURED_CODE,
      'Apple OAuth signing key must be an EC P-256 private key',
    );
  }

  const headerB64 = Buffer.from(
    JSON.stringify({ alg: 'ES256', kid: input.keyId, typ: 'JWT' }),
    'utf8',
  ).toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iss: input.teamId,
      iat,
      exp,
      aud: 'https://appleid.apple.com',
      sub: input.clientId,
    }),
    'utf8',
  ).toString('base64url');

  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'ascii'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });

  return `${signingInput}.${signature.toString('base64url')}`;
}

export interface AppleOAuthClientConfig {
  readonly clientId: string;
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly redirectUri: string;
  readonly jwksResolver?: JwksResolver;
  readonly fetchImpl?: typeof fetch;
}

export function createAppleOAuthProviderClient(
  config: AppleOAuthClientConfig,
): OAuthProviderClient {
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const jwksResolver = config.jwksResolver ?? createCachedJwksResolver({ fetchImpl: fetchFn });

  return {
    provider: 'apple',
    clientId: config.clientId,
    redirectUri: config.redirectUri,

    buildAuthorizationUrl(params): string {
      const url = new URL(APPLE_AUTHORIZATION_ENDPOINT);
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('redirect_uri', params.redirectUri ?? config.redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('response_mode', 'form_post');
      url.searchParams.set('scope', 'name email');
      url.searchParams.set('state', params.state);
      url.searchParams.set('nonce', params.nonce);
      url.searchParams.set('code_challenge', params.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      return url.toString();
    },

    async exchangeCodeForIdToken(params): Promise<{ readonly idToken: string }> {
      const clientSecret = buildAppleClientSecretJwt({
        clientId: config.clientId,
        teamId: config.teamId,
        keyId: config.keyId,
        privateKeyPem: config.privateKeyPem,
      });

      return exchangeTokenForm({
        endpoint: APPLE_TOKEN_ENDPOINT,
        fetchFn,
        params: {
          grant_type: 'authorization_code',
          code: params.code,
          client_id: config.clientId,
          client_secret: clientSecret,
          redirect_uri: params.redirectUri,
          code_verifier: params.codeVerifier,
        },
      });
    },

    async verifyIdToken(params): Promise<VerifiedOidcIdentity> {
      return verifyOidcIdTokenWithResolver({
        provider: 'apple',
        idToken: params.idToken,
        expectedAudience: config.clientId,
        expectedNonce: params.expectedNonce,
        jwksResolver,
        nowSeconds: params.nowSeconds,
      });
    },
  };
}

/**
 * Instantiates production Google and/or Apple OAuth provider clients from `Env`.
 * Unconfigured providers are intentionally omitted so routes fail gracefully with
 * `503 OAUTH_PROVIDER_NOT_CONFIGURED`.
 */
export function createDefaultOAuthProviders(
  env: Env,
  options?: {
    readonly jwksResolver?: JwksResolver;
    readonly fetchImpl?: typeof fetch;
  },
): Partial<Record<OAuthProvider, OAuthProviderClient>> {
  const jwksResolver =
    options?.jwksResolver ?? createCachedJwksResolver({ fetchImpl: options?.fetchImpl });

  const providers: Partial<Record<OAuthProvider, OAuthProviderClient>> = {};

  if (
    env.OAUTH_GOOGLE_CLIENT_ID !== undefined &&
    env.OAUTH_GOOGLE_CLIENT_SECRET !== undefined &&
    env.OAUTH_GOOGLE_REDIRECT_URI !== undefined
  ) {
    providers.google = createGoogleOAuthProviderClient({
      clientId: env.OAUTH_GOOGLE_CLIENT_ID,
      clientSecret: env.OAUTH_GOOGLE_CLIENT_SECRET,
      redirectUri: env.OAUTH_GOOGLE_REDIRECT_URI,
      jwksResolver,
      fetchImpl: options?.fetchImpl,
    });
  }

  if (
    env.OAUTH_APPLE_CLIENT_ID !== undefined &&
    env.OAUTH_APPLE_TEAM_ID !== undefined &&
    env.OAUTH_APPLE_KEY_ID !== undefined &&
    env.OAUTH_APPLE_PRIVATE_KEY !== undefined &&
    env.OAUTH_APPLE_REDIRECT_URI !== undefined
  ) {
    providers.apple = createAppleOAuthProviderClient({
      clientId: env.OAUTH_APPLE_CLIENT_ID,
      teamId: env.OAUTH_APPLE_TEAM_ID,
      keyId: env.OAUTH_APPLE_KEY_ID,
      privateKeyPem: env.OAUTH_APPLE_PRIVATE_KEY,
      redirectUri: env.OAUTH_APPLE_REDIRECT_URI,
      jwksResolver,
      fetchImpl: options?.fetchImpl,
    });
  }

  return providers;
}
