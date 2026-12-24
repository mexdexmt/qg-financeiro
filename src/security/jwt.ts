import crypto from 'node:crypto';

export interface AccessTokenClaims {
  readonly sub: string;
  readonly ver: number;
  readonly iss: string;
  readonly aud: string;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
  readonly sid?: string;
  readonly suat?: number;
}

export interface SignAccessTokenInput {
  readonly userId: string;
  readonly tokenVersion: number;
  readonly secret: string;
  readonly issuer: string;
  readonly audience: string;
  readonly ttlSeconds: number;
  readonly nowSeconds?: number;
  readonly sessionId?: string;
  readonly stepUpVerifiedAt?: number;
}

export interface VerifyAccessTokenOptions {
  readonly secret: string;
  readonly issuer: string;
  readonly audience: string;
  readonly nowSeconds?: number;
}

export class JwtVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JwtVerificationError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const BASE64URL_SEGMENT_REGEX = /^[A-Za-z0-9_-]+$/;
// Canonical unpadded base64url representation of a 32-byte HMAC-SHA256 digest is strictly 43 chars
const CANONICAL_HS256_SIG_REGEX = /^[A-Za-z0-9_-]{43}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_CLOCK_SKEW_SECONDS = 60;

function encodeBase64UrlJson(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  if (!BASE64URL_SEGMENT_REGEX.test(segment)) {
    throw new JwtVerificationError('Malformed JWT encoding');
  }
  let parsed: unknown;
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    parsed = JSON.parse(raw);
  } catch {
    throw new JwtVerificationError('Malformed JWT JSON payload');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new JwtVerificationError('JWT segment must decode to a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function computeHmacSha256(signingInput: string, secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(signingInput, 'utf8').digest();
}

/**
 * Signs a short-lived HS256 JWT access token with pinned header `{ alg: 'HS256', typ: 'JWT' }`.
 * Optionally embeds Stage 9.2 session ID (`sid`) and Step-Up verification timestamp (`suat`).
 */
export function signAccessToken(input: SignAccessTokenInput): string {
  const iat = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const exp = iat + input.ttlSeconds;
  const jti = crypto.randomUUID();

  if (input.sessionId !== undefined && !UUID_REGEX.test(input.sessionId)) {
    throw new JwtVerificationError('Invalid UUID sessionId claim');
  }
  if (
    input.stepUpVerifiedAt !== undefined &&
    (!Number.isSafeInteger(input.stepUpVerifiedAt) || input.stepUpVerifiedAt <= 0)
  ) {
    throw new JwtVerificationError('Invalid stepUpVerifiedAt claim');
  }

  const payload: Record<string, unknown> = {
    sub: input.userId,
    ver: input.tokenVersion,
    iss: input.issuer,
    aud: input.audience,
    iat,
    exp,
    jti,
  };
  if (input.sessionId !== undefined) {
    payload['sid'] = input.sessionId;
  }
  if (input.stepUpVerifiedAt !== undefined) {
    payload['suat'] = input.stepUpVerifiedAt;
  }

  const headerSegment = encodeBase64UrlJson({ alg: 'HS256', typ: 'JWT' });
  const payloadSegment = encodeBase64UrlJson(payload);

  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signatureSegment = computeHmacSha256(signingInput, input.secret).toString('base64url');

  return `${signingInput}.${signatureSegment}`;
}

/**
 * Strictly verifies an HS256-pinned JWT using canonical 43-char base64url constant-time
 * HMAC comparison (`QG-SEC-008`, `QG-SEC-026`). Rejects `alg: 'none'`, non-HS256 algorithms,
 * malleable signatures, expired or future-`nbf` tokens, non-UUID `sub`, and wrong `iss`/`aud`.
 */
export function verifyAccessToken(
  token: string,
  options: VerifyAccessTokenOptions,
): AccessTokenClaims {
  if (typeof token !== 'string' || token.length === 0) {
    throw new JwtVerificationError('Missing access token');
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    throw new JwtVerificationError('Malformed JWT structure');
  }

  const [headerSegment, payloadSegment, signatureSegment] = segments;
  if (
    headerSegment === undefined ||
    payloadSegment === undefined ||
    signatureSegment === undefined ||
    headerSegment.length === 0 ||
    payloadSegment.length === 0 ||
    !CANONICAL_HS256_SIG_REGEX.test(signatureSegment)
  ) {
    throw new JwtVerificationError('Malformed JWT segments');
  }

  const header = decodeBase64UrlJson(headerSegment);
  if (header['alg'] !== 'HS256') {
    throw new JwtVerificationError('Unsupported or disallowed JWT algorithm');
  }
  if (header['typ'] !== undefined && header['typ'] !== 'JWT') {
    throw new JwtVerificationError('Invalid JWT typ header');
  }

  // Canonical 43-char ASCII constant-time signature comparison prevents trailing-bit malleability (QG-SEC-026)
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const expectedSigSegment = computeHmacSha256(signingInput, options.secret).toString('base64url');
  const expectedSigBuf = Buffer.from(expectedSigSegment, 'ascii');
  const actualSigBuf = Buffer.from(signatureSegment, 'ascii');

  if (
    actualSigBuf.length !== expectedSigBuf.length ||
    !crypto.timingSafeEqual(actualSigBuf, expectedSigBuf)
  ) {
    throw new JwtVerificationError('Invalid JWT signature');
  }

  const payload = decodeBase64UrlJson(payloadSegment);
  const sub = payload['sub'];
  const ver = payload['ver'];
  const iss = payload['iss'];
  const aud = payload['aud'];
  const iat = payload['iat'];
  const exp = payload['exp'];
  const nbf = payload['nbf'];
  const jti = payload['jti'];
  const sid = payload['sid'];
  const suat = payload['suat'];

  if (typeof sub !== 'string' || !UUID_REGEX.test(sub)) {
    throw new JwtVerificationError('Missing or invalid UUID sub claim');
  }
  if (typeof ver !== 'number' || !Number.isSafeInteger(ver) || ver < 1) {
    throw new JwtVerificationError('Missing or invalid ver claim');
  }
  if (iss !== options.issuer) {
    throw new JwtVerificationError('Invalid JWT issuer');
  }
  if (aud !== options.audience) {
    throw new JwtVerificationError('Invalid JWT audience');
  }
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat)) {
    throw new JwtVerificationError('Missing or invalid iat claim');
  }
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp)) {
    throw new JwtVerificationError('Missing or invalid exp claim');
  }
  if (typeof jti !== 'string' || jti.trim().length === 0) {
    throw new JwtVerificationError('Missing or invalid jti claim');
  }

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1_000);
  if (exp <= nowSeconds) {
    throw new JwtVerificationError('Access token has expired');
  }
  if (iat > nowSeconds + ALLOWED_CLOCK_SKEW_SECONDS) {
    throw new JwtVerificationError('Access token iat is in the future');
  }
  if (nbf !== undefined) {
    if (typeof nbf !== 'number' || !Number.isSafeInteger(nbf)) {
      throw new JwtVerificationError('Invalid nbf claim');
    }
    if (nbf > nowSeconds + ALLOWED_CLOCK_SKEW_SECONDS) {
      throw new JwtVerificationError('Access token is not yet valid (nbf)');
    }
  }

  let validatedSid: string | undefined;
  if (sid !== undefined) {
    if (typeof sid !== 'string' || !UUID_REGEX.test(sid)) {
      throw new JwtVerificationError('Invalid UUID sid claim');
    }
    validatedSid = sid;
  }

  let validatedSuat: number | undefined;
  if (suat !== undefined) {
    if (
      typeof suat !== 'number' ||
      !Number.isSafeInteger(suat) ||
      suat <= 0 ||
      suat > nowSeconds + ALLOWED_CLOCK_SKEW_SECONDS
    ) {
      throw new JwtVerificationError('Invalid suat claim');
    }
    validatedSuat = suat;
  }

  return {
    sub,
    ver,
    iss,
    aud,
    iat,
    exp,
    jti,
    ...(validatedSid !== undefined ? { sid: validatedSid } : {}),
    ...(validatedSuat !== undefined ? { suat: validatedSuat } : {}),
  };
}
