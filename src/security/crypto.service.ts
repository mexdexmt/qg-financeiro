import crypto from 'node:crypto';
import net from 'node:net';
import { parseIamEncryptionKey } from '../config/env';
import { REFRESH_COOKIE_NAME } from '../repositories/m8-iam-types';

const HKDF_SALT = Buffer.from('qg-financeiro:iam:v1', 'utf8');
const HKDF_INFO_ENCRYPTION = Buffer.from('aes-256-gcm-encryption', 'utf8');
const HKDF_INFO_PEPPER = Buffer.from('hmac-sha256-token-pepper', 'utf8');
const HKDF_INFO_SCOPED_TOKENS = Buffer.from('hmac-sha256-scoped-tokens', 'utf8');

const CIPHERTEXT_VERSION = 'v1';
const SCOPED_TOKEN_VERSION = 'v1';
const AES_GCM_ALGORITHM = 'aes-256-gcm';
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

const BASE64URL_NON_EMPTY_REGEX = /^[A-Za-z0-9_-]+$/;
const BASE64URL_OPTIONAL_REGEX = /^[A-Za-z0-9_-]*$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const BACKUP_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const VALID_MFA_CHALLENGE_METHODS = new Set(['totp', 'email', 'backup_code']);
const COOKIE_VALUE_SAFE_REGEX = /^[A-Za-z0-9._~+-]+$/;
const COOKIE_DOMAIN_SAFE_REGEX =
  /^\.?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export type SecretHashDomain =
  | 'refresh_token'
  | 'backup_code'
  | 'email_code'
  | 'oauth_state'
  | 'oauth_nonce'
  | 'webauthn_challenge';

export type ScopedTokenPurpose = 'mfa_challenge';

export interface ScopedChallengeTokenClaims {
  readonly purpose: ScopedTokenPurpose;
  readonly sub: string;
  readonly ver: number;
  readonly jti: string;
  readonly iat: number;
  readonly exp: number;
  readonly methods?: readonly ('totp' | 'email' | 'backup_code')[];
}

export class IamCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IamCryptoError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface IamCryptoService {
  /**
   * Encrypts UTF-8 plaintext with AES-256-GCM (random 12-byte IV, 16-byte tag).
   * Returns `v1:<iv_b64url>:<tag_b64url>:<ciphertext_b64url>`.
   * Optional `aad` (e.g. `totp:${userId}`) prevents cross-user ciphertext transplantation.
   */
  encrypt(plaintext: string, aad?: string): string;

  /**
   * Decrypts `v1:<iv>:<tag>:<ciphertext>` and verifies GCM auth tag + optional `aad`.
   * Throws `IamCryptoError` on any tampering, wrong key, malformed format, or AAD mismatch.
   */
  decrypt(encryptedPayload: string, aad?: string): string;

  /**
   * Computes domain-separated peppered HMAC-SHA256 (64 lowercase hex chars).
   */
  hashSecret(plaintext: string, domain: SecretHashDomain): string;

  /**
   * Constant-time verification (`crypto.timingSafeEqual`) of plaintext against stored 64-hex hash.
   */
  verifyHashedSecret(
    plaintext: string,
    expectedHashHex: string,
    domain: SecretHashDomain,
  ): boolean;

  /**
   * Signs an ephemeral scoped challenge token (`v1.<payload_b64url>.<sig_b64url>`).
   */
  signScopedToken(input: {
    readonly purpose: ScopedTokenPurpose;
    readonly userId: string;
    readonly tokenVersion: number;
    readonly challengeId: string;
    readonly ttlSeconds: number;
    readonly methods?: readonly ('totp' | 'email' | 'backup_code')[];
    readonly nowSeconds?: number;
  }): string;

  /**
   * Verifies signature, format, purpose, and expiration of a scoped challenge token.
   * Throws `IamCryptoError` on failure.
   */
  verifyScopedToken(
    token: string,
    expectedPurpose: ScopedTokenPurpose,
    nowSeconds?: number,
  ): ScopedChallengeTokenClaims;
}

/**
 * Decodes a 32-byte encryption key from 64 hex chars or base64/base64url.
 * Throws `IamCryptoError` when invalid or not exactly 32 bytes.
 */
export function parseEncryptionKey(rawKey: string): Buffer {
  const decoded = parseIamEncryptionKey(rawKey);
  if (decoded === null || decoded.length !== 32) {
    throw new IamCryptoError(
      'IAM_ENCRYPTION_KEY must decode strictly to 32 bytes (64 hex chars or base64/base64url)',
    );
  }
  return decoded;
}

function buildAadBuffer(aad?: string): Buffer {
  if (aad === undefined) {
    return Buffer.from(`${CIPHERTEXT_VERSION}:no-aad`, 'utf8');
  }
  return Buffer.from(`${CIPHERTEXT_VERSION}:aad:${aad}`, 'utf8');
}

function deriveSubkey(masterKey: Buffer, info: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', masterKey, HKDF_SALT, info, 32));
}

function decodeStrictBase64Url(segment: string, allowEmpty: boolean): Buffer {
  const regex = allowEmpty ? BASE64URL_OPTIONAL_REGEX : BASE64URL_NON_EMPTY_REGEX;
  if (!regex.test(segment)) {
    throw new IamCryptoError('Malformed base64url segment');
  }
  const decoded = Buffer.from(segment, 'base64url');
  if (decoded.toString('base64url') !== segment) {
    throw new IamCryptoError('Non-canonical base64url segment');
  }
  return decoded;
}

/**
 * Creates a zero-dependency IAM cryptography service backed by Node.js `node:crypto`.
 * Uses HKDF-SHA256 to derive strictly domain-separated subkeys (`encKey`, `pepperKey`, `scopedTokenKey`).
 */
export function createIamCryptoService(rawKey: string): IamCryptoService {
  const masterKey = parseEncryptionKey(rawKey);
  const encKey = deriveSubkey(masterKey, HKDF_INFO_ENCRYPTION);
  const pepperKey = deriveSubkey(masterKey, HKDF_INFO_PEPPER);
  const scopedTokenKey = deriveSubkey(masterKey, HKDF_INFO_SCOPED_TOKENS);

  function encrypt(plaintext: string, aad?: string): string {
    const iv = crypto.randomBytes(AES_GCM_IV_BYTES);
    const cipher = crypto.createCipheriv(AES_GCM_ALGORITHM, encKey, iv, {
      authTagLength: AES_GCM_TAG_BYTES,
    });
    cipher.setAAD(buildAadBuffer(aad));

    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return [
      CIPHERTEXT_VERSION,
      iv.toString('base64url'),
      authTag.toString('base64url'),
      ciphertext.toString('base64url'),
    ].join(':');
  }

  function decrypt(encryptedPayload: string, aad?: string): string {
    if (typeof encryptedPayload !== 'string' || encryptedPayload.length === 0) {
      throw new IamCryptoError('Encrypted payload must be a non-empty string');
    }

    const parts = encryptedPayload.split(':');
    if (parts.length !== 4) {
      throw new IamCryptoError('Malformed encrypted payload structure');
    }

    const [version, ivB64, tagB64, ciphertextB64] = parts;
    if (
      version !== CIPHERTEXT_VERSION ||
      ivB64 === undefined ||
      tagB64 === undefined ||
      ciphertextB64 === undefined
    ) {
      throw new IamCryptoError('Unsupported encrypted payload version');
    }

    const iv = decodeStrictBase64Url(ivB64, false);
    const authTag = decodeStrictBase64Url(tagB64, false);
    const ciphertext = decodeStrictBase64Url(ciphertextB64, true);

    if (iv.length !== AES_GCM_IV_BYTES || authTag.length !== AES_GCM_TAG_BYTES) {
      throw new IamCryptoError('Invalid IV or authentication tag length');
    }

    try {
      const decipher = crypto.createDecipheriv(AES_GCM_ALGORITHM, encKey, iv, {
        authTagLength: AES_GCM_TAG_BYTES,
      });
      decipher.setAAD(buildAadBuffer(aad));
      decipher.setAuthTag(authTag);

      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return plaintext.toString('utf8');
    } catch {
      throw new IamCryptoError('Failed to decrypt or authenticate ciphertext');
    }
  }

  function hashSecret(plaintext: string, domain: SecretHashDomain): string {
    return crypto
      .createHmac('sha256', pepperKey)
      .update(domain, 'utf8')
      .update('\0', 'utf8')
      .update(plaintext, 'utf8')
      .digest('hex');
  }

  function verifyHashedSecret(
    plaintext: string,
    expectedHashHex: string,
    domain: SecretHashDomain,
  ): boolean {
    if (!SHA256_HEX_REGEX.test(expectedHashHex)) {
      return false;
    }
    const computedHex = hashSecret(plaintext, domain);
    const computedBuf = Buffer.from(computedHex, 'hex');
    const expectedBuf = Buffer.from(expectedHashHex, 'hex');
    if (computedBuf.length !== expectedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(computedBuf, expectedBuf);
  }

  function signScopedToken(input: {
    readonly purpose: ScopedTokenPurpose;
    readonly userId: string;
    readonly tokenVersion: number;
    readonly challengeId: string;
    readonly ttlSeconds: number;
    readonly methods?: readonly ('totp' | 'email' | 'backup_code')[];
    readonly nowSeconds?: number;
  }): string {
    if (
      input.userId.trim().length === 0 ||
      input.challengeId.trim().length === 0 ||
      !Number.isSafeInteger(input.tokenVersion) ||
      input.tokenVersion < 1 ||
      !Number.isSafeInteger(input.ttlSeconds) ||
      input.ttlSeconds <= 0
    ) {
      throw new IamCryptoError('Invalid scoped token claims');
    }

    const iat = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
    const exp = iat + input.ttlSeconds;

    const payload: ScopedChallengeTokenClaims =
      input.methods !== undefined
        ? {
            purpose: input.purpose,
            sub: input.userId,
            ver: input.tokenVersion,
            jti: input.challengeId,
            iat,
            exp,
            methods: [...input.methods],
          }
        : {
            purpose: input.purpose,
            sub: input.userId,
            ver: input.tokenVersion,
            jti: input.challengeId,
            iat,
            exp,
          };

    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signingInput = `${SCOPED_TOKEN_VERSION}.${payloadB64}`;
    const signatureB64 = crypto
      .createHmac('sha256', scopedTokenKey)
      .update(signingInput, 'utf8')
      .digest('base64url');

    return `${signingInput}.${signatureB64}`;
  }

  function verifyScopedToken(
    token: string,
    expectedPurpose: ScopedTokenPurpose,
    nowSeconds = Math.floor(Date.now() / 1_000),
  ): ScopedChallengeTokenClaims {
    if (typeof token !== 'string' || token.length === 0 || token.length > 4_096) {
      throw new IamCryptoError('Malformed scoped token');
    }

    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new IamCryptoError('Malformed scoped token segments');
    }

    const [version, payloadB64, signatureB64] = parts;
    if (
      version !== SCOPED_TOKEN_VERSION ||
      payloadB64 === undefined ||
      signatureB64 === undefined
    ) {
      throw new IamCryptoError('Unsupported scoped token version');
    }

    const payloadBytes = decodeStrictBase64Url(payloadB64, false);
    const providedSig = decodeStrictBase64Url(signatureB64, false);

    const signingInput = `${version}.${payloadB64}`;
    const expectedSig = crypto
      .createHmac('sha256', scopedTokenKey)
      .update(signingInput, 'utf8')
      .digest();

    if (providedSig.length !== expectedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
      throw new IamCryptoError('Invalid scoped token signature');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadBytes.toString('utf8'));
    } catch {
      throw new IamCryptoError('Invalid scoped token payload JSON');
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new IamCryptoError('Invalid scoped token claims object');
    }

    const claims = parsed as Record<string, unknown>;
    const purpose = claims['purpose'];
    const sub = claims['sub'];
    const ver = claims['ver'];
    const jti = claims['jti'];
    const iat = claims['iat'];
    const exp = claims['exp'];
    const methods = claims['methods'];

    if (purpose !== expectedPurpose) {
      throw new IamCryptoError('Scoped token purpose mismatch');
    }
    if (typeof sub !== 'string' || sub.trim().length === 0) {
      throw new IamCryptoError('Invalid scoped token subject');
    }
    if (typeof ver !== 'number' || !Number.isSafeInteger(ver) || ver < 1) {
      throw new IamCryptoError('Invalid scoped token version claim');
    }
    if (typeof jti !== 'string' || jti.trim().length === 0) {
      throw new IamCryptoError('Invalid scoped token jti');
    }
    if (
      typeof iat !== 'number' ||
      !Number.isSafeInteger(iat) ||
      typeof exp !== 'number' ||
      !Number.isSafeInteger(exp) ||
      exp <= iat
    ) {
      throw new IamCryptoError('Invalid scoped token timestamps');
    }
    if (iat > nowSeconds + 60) {
      throw new IamCryptoError('Scoped token issued in the future');
    }
    if (exp <= nowSeconds) {
      throw new IamCryptoError('Scoped token has expired');
    }

    let validatedMethods: readonly ('totp' | 'email' | 'backup_code')[] | undefined;
    if (methods !== undefined) {
      if (
        !Array.isArray(methods) ||
        methods.some((m) => typeof m !== 'string' || !VALID_MFA_CHALLENGE_METHODS.has(m))
      ) {
        throw new IamCryptoError('Invalid scoped token methods');
      }
      validatedMethods = methods as ('totp' | 'email' | 'backup_code')[];
    }

    return validatedMethods !== undefined
      ? { purpose, sub, ver, jti, iat, exp, methods: validatedMethods }
      : { purpose, sub, ver, jti, iat, exp };
  }

  return {
    encrypt,
    decrypt,
    hashSecret,
    verifyHashedSecret,
    signScopedToken,
    verifyScopedToken,
  };
}

// ============================================================================
// Stateless Cryptographically Secure Generators & Privacy Helpers
// ============================================================================

export function generateOpaqueToken(byteLength = 32): string {
  if (!Number.isInteger(byteLength) || byteLength < 16 || byteLength > 128) {
    throw new IamCryptoError('Opaque token byteLength must be an integer between 16 and 128');
  }
  return crypto.randomBytes(byteLength).toString('base64url');
}

export function generateNumericCode(digits = 6): string {
  if (!Number.isInteger(digits) || digits < 4 || digits > 12) {
    throw new IamCryptoError('Numeric code digits must be an integer between 4 and 12');
  }
  let code = '';
  for (let i = 0; i < digits; i += 1) {
    code += String(crypto.randomInt(0, 10));
  }
  return code;
}

export function generateBackupCodes(count = 8): string[] {
  if (!Number.isInteger(count) || count < 1 || count > 32) {
    throw new IamCryptoError('Backup code count must be an integer between 1 and 32');
  }

  const codes = new Set<string>();
  const alphabetLen = BACKUP_CODE_ALPHABET.length;

  while (codes.size < count) {
    let raw = '';
    for (let i = 0; i < 8; i += 1) {
      raw += BACKUP_CODE_ALPHABET[crypto.randomInt(0, alphabetLen)]!;
    }
    codes.add(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }

  return [...codes];
}

export function normalizeBackupCode(raw: string): string {
  return raw.replace(/[\s\-_]+/g, '').toUpperCase();
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === bufB.length) {
    return crypto.timingSafeEqual(bufA, bufB);
  }
  // Perform equal-length digest compare to avoid fast early-return timing leak
  const digestA = crypto.createHash('sha256').update(bufA).digest();
  const digestB = crypto.createHash('sha256').update(bufB).digest();
  crypto.timingSafeEqual(digestA, digestB);
  return false;
}

function anonymizeIpv4(ipv4: string): string | null {
  const octets = ipv4.split('.');
  if (octets.length !== 4) {
    return null;
  }
  const nums = octets.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return `${nums[0]}.${nums[1]}.${nums[2]}.0/24`;
}

function expandIpv6ToGroups(ipv6: string): number[] | null {
  const halves = ipv6.split('::');
  if (halves.length > 2) {
    return null;
  }

  const parseSegmentList = (segmentStr: string): number[] | null => {
    if (segmentStr === '') {
      return [];
    }
    const parts = segmentStr.split(':');
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (part.includes('.')) {
        if (i !== parts.length - 1 || !net.isIPv4(part)) {
          return null;
        }
        const octets = part.split('.').map((o) => Number(o));
        groups.push((octets[0]! << 8) | octets[1]!);
        groups.push((octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) {
          return null;
        }
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };

  const left = parseSegmentList(halves[0]!);
  if (left === null) {
    return null;
  }

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSegmentList(halves[1]!);
  if (right === null) {
    return null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Privacy-preserving IP anonymization: masks IPv4 to `/24` and IPv6 to `/48`.
 * Normalizes IPv4-mapped IPv6 (`::ffff:x.x.x.x`) to IPv4 `/24`.
 */
export function anonymizeClientIp(rawIp: string | null | undefined): string | null {
  if (rawIp === null || rawIp === undefined) {
    return null;
  }
  const stripped = rawIp.trim().split('%')[0]?.trim() ?? '';
  if (stripped.length === 0 || stripped.toLowerCase() === 'unknown') {
    return null;
  }

  if (net.isIPv4(stripped)) {
    return anonymizeIpv4(stripped);
  }

  if (net.isIPv6(stripped)) {
    const groups = expandIpv6ToGroups(stripped);
    if (groups === null || groups.length !== 8) {
      return null;
    }

    // Detect IPv4-mapped IPv6 (`::ffff:a.b.c.d` or `::ffff:xxxx:yyyy`)
    const isIpv4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff;
    if (isIpv4Mapped) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      const c = (groups[7]! >> 8) & 0xff;
      return `${a}.${b}.${c}.0/24`;
    }

    const prefix = [groups[0]!, groups[1]!, groups[2]!];
    while (prefix.length > 0 && prefix[prefix.length - 1] === 0) {
      prefix.pop();
    }
    if (prefix.length === 0) {
      return '::/48';
    }
    return `${prefix.map((g) => g.toString(16)).join(':')}::/48`;
  }

  return null;
}

export const anonymizeIpAddress = anonymizeClientIp;

export function formatDeviceInfo(userAgent: string | null | undefined): string {
  if (userAgent === null || userAgent === undefined) {
    return 'Unknown device';
  }
  const cleaned = userAgent
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) {
    return 'Unknown device';
  }
  return cleaned.length > 200 ? cleaned.slice(0, 200).trim() : cleaned;
}

export function computeDeviceFingerprintHash(
  deviceInfo: string,
  approxIp: string | null,
): string {
  const normalizedDevice = formatDeviceInfo(deviceInfo).toLowerCase();
  const normalizedIp = approxIp ?? 'none';
  return crypto
    .createHash('sha256')
    .update(`${normalizedDevice}|${normalizedIp}`, 'utf8')
    .digest('hex');
}

export function parseCookieHeader(
  cookieHeader: string | undefined,
  cookieName: string,
): string | null {
  if (cookieHeader === undefined || cookieHeader.trim().length === 0) {
    return null;
  }

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = pair.slice(0, eqIndex).trim();
    if (name !== cookieName) {
      continue;
    }
    const rawValue = pair.slice(eqIndex + 1).trim();
    if (rawValue.length === 0) {
      return null;
    }
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }

  return null;
}

export function buildRefreshCookieHeader(input: {
  readonly value: string;
  readonly maxAgeSeconds: number;
  readonly secure: boolean;
  readonly sameSite: 'lax' | 'strict';
  readonly domain?: string;
}): string {
  if (!COOKIE_VALUE_SAFE_REGEX.test(input.value)) {
    throw new IamCryptoError('Invalid refresh cookie token characters');
  }
  if (input.domain !== undefined && !COOKIE_DOMAIN_SAFE_REGEX.test(input.domain)) {
    throw new IamCryptoError('Invalid refresh cookie domain');
  }

  const sameSiteLabel = input.sameSite === 'strict' ? 'Strict' : 'Lax';
  const maxAge = Math.max(0, Math.trunc(input.maxAgeSeconds));

  const directives = [
    `${REFRESH_COOKIE_NAME}=${input.value}`,
    'Path=/api/v1/auth',
    'HttpOnly',
    `SameSite=${sameSiteLabel}`,
    `Max-Age=${maxAge}`,
  ];
  if (input.secure) {
    directives.push('Secure');
  }
  if (input.domain !== undefined) {
    directives.push(`Domain=${input.domain}`);
  }
  return directives.join('; ');
}

export function buildClearRefreshCookieHeader(input: {
  readonly secure: boolean;
  readonly sameSite: 'lax' | 'strict';
  readonly domain?: string;
}): string {
  if (input.domain !== undefined && !COOKIE_DOMAIN_SAFE_REGEX.test(input.domain)) {
    throw new IamCryptoError('Invalid refresh cookie domain');
  }

  const sameSiteLabel = input.sameSite === 'strict' ? 'Strict' : 'Lax';
  const directives = [
    `${REFRESH_COOKIE_NAME}=`,
    'Path=/api/v1/auth',
    'HttpOnly',
    `SameSite=${sameSiteLabel}`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (input.secure) {
    directives.push('Secure');
  }
  if (input.domain !== undefined) {
    directives.push(`Domain=${input.domain}`);
  }
  return directives.join('; ');
}
