import crypto from 'node:crypto';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_DEFAULT_WINDOW_STEPS = 1;
export const TOTP_ISSUER = 'QG Bank';
export const TOTP_SECRET_BYTES = 20;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP: ReadonlyMap<string, number> = new Map(
  [...BASE32_ALPHABET].map((ch, idx) => [ch, idx]),
);
const SIX_DIGIT_CODE_REGEX = /^\d{6}$/;
const TOTP_MODULO = 10 ** TOTP_DIGITS;
const MAX_WINDOW_STEPS = 5;

export interface VerifyTotpCodeOptions {
  readonly nowMs?: number;
  readonly windowSteps?: number;
  readonly window?: number;
  readonly lastUsedStep?: number | null;
}

export interface VerifyTotpCodeInput extends VerifyTotpCodeOptions {
  readonly secretBase32: string;
  readonly code: string;
}

export interface VerifyTotpCodeResult {
  readonly valid: boolean;
  readonly matchedStep: number | null;
}

/**
 * Canonical AES-256-GCM AAD binding a stored TOTP secret to its owning user.
 */
export function buildTotpSecretAad(userId: string): string {
  return `totp:${userId}`;
}

/**
 * Encodes arbitrary bytes into canonical RFC 4648 unpadded uppercase Base32.
 */
export function base32Encode(bytes: Buffer): string {
  if (!Buffer.isBuffer(bytes)) {
    throw new TypeError('base32Encode expects a Buffer');
  }
  if (bytes.length === 0) {
    return '';
  }

  let output = '';
  let bitBuffer = 0;
  let bitsInBuffer = 0;

  for (const byte of bytes) {
    bitBuffer = (bitBuffer << 8) | byte;
    bitsInBuffer += 8;

    while (bitsInBuffer >= 5) {
      bitsInBuffer -= 5;
      const index = (bitBuffer >>> bitsInBuffer) & 0x1f;
      output += BASE32_ALPHABET[index]!;
    }
  }

  if (bitsInBuffer > 0) {
    const index = (bitBuffer << (5 - bitsInBuffer)) & 0x1f;
    output += BASE32_ALPHABET[index]!;
  }

  return output;
}

/**
 * Strictly decodes an RFC 4648 Base32 string (ignoring whitespace, hyphens, and
 * optional trailing `=` padding) into raw bytes.
 */
export function base32Decode(encoded: string): Buffer {
  if (typeof encoded !== 'string') {
    throw new Error('Base32 secret must be a string');
  }

  const stripped = encoded.replace(/[\s-]+/g, '').toUpperCase();
  if (stripped.length === 0) {
    throw new Error('Base32 secret must not be empty');
  }

  // Only trailing '=' padding is permitted (never embedded '=').
  const firstPadIdx = stripped.indexOf('=');
  let unpadded = stripped;
  if (firstPadIdx !== -1) {
    if (!/^=+$/.test(stripped.slice(firstPadIdx))) {
      throw new Error('Malformed Base32 padding');
    }
    if (stripped.length % 8 !== 0) {
      throw new Error('Padded Base32 string length must be a multiple of 8');
    }
    unpadded = stripped.slice(0, firstPadIdx);
  }

  const remainder = unpadded.length % 8;
  if (unpadded.length === 0 || remainder === 1 || remainder === 3 || remainder === 6) {
    throw new Error('Invalid Base32 length');
  }

  const bytes: number[] = [];
  let bitBuffer = 0;
  let bitsInBuffer = 0;

  for (const ch of unpadded) {
    const value = BASE32_LOOKUP.get(ch);
    if (value === undefined) {
      throw new Error(`Invalid Base32 character: ${ch}`);
    }
    bitBuffer = (bitBuffer << 5) | value;
    bitsInBuffer += 5;

    if (bitsInBuffer >= 8) {
      bitsInBuffer -= 8;
      bytes.push((bitBuffer >>> bitsInBuffer) & 0xff);
    }
  }

  // RFC 4648 §3.5: non-zero unused trailing bits indicate malformed Base32
  if (bitsInBuffer > 0) {
    const mask = (1 << bitsInBuffer) - 1;
    if ((bitBuffer & mask) !== 0) {
      throw new Error('Non-zero trailing bits in Base32 input');
    }
  }

  return Buffer.from(bytes);
}

/**
 * Generates a cryptographically secure random Base32 TOTP secret (default 20 bytes / 160 bits).
 */
export function generateTotpSecret(byteLength = TOTP_SECRET_BYTES): string {
  if (!Number.isInteger(byteLength) || byteLength < 16 || byteLength > 64) {
    throw new Error('TOTP secret byteLength must be an integer between 16 and 64');
  }
  return base32Encode(crypto.randomBytes(byteLength));
}

/**
 * Computes the current RFC 6238 30-second time-step counter.
 */
export function getTotpStep(nowMs = Date.now()): number {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new Error('nowMs must be a non-negative finite timestamp');
  }
  return Math.floor(nowMs / (TOTP_PERIOD_SECONDS * 1_000));
}

/**
 * Builds a standard Key URI (`otpauth://totp/...`) compatible with Google Authenticator,
 * Authy, 1Password, and Apple Passwords.
 */
export function buildOtpAuthUri(input: {
  readonly secretBase32: string;
  readonly accountEmail: string;
  readonly issuer?: string;
}): string {
  const decodedSecret = base32Decode(input.secretBase32);
  if (decodedSecret.length < 10) {
    throw new Error('TOTP secret must be at least 80 bits');
  }
  const canonicalSecret = base32Encode(decodedSecret);

  const accountEmail = input.accountEmail.trim().toLowerCase();
  if (accountEmail.length === 0 || /[\u0000-\u001f\u007f]/.test(accountEmail)) {
    throw new Error('accountEmail must be a valid non-empty string');
  }

  const issuer = (input.issuer ?? TOTP_ISSUER).trim();
  if (issuer.length === 0 || issuer.includes(':') || /[\u0000-\u001f\u007f]/.test(issuer)) {
    throw new Error('issuer must be a non-empty string without colons or control characters');
  }

  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountEmail)}`;
  const query = [
    `secret=${encodeURIComponent(canonicalSecret)}`,
    `issuer=${encodeURIComponent(issuer)}`,
    'algorithm=SHA1',
    `digits=${TOTP_DIGITS}`,
    `period=${TOTP_PERIOD_SECONDS}`,
  ].join('&');

  return `otpauth://totp/${label}?${query}`;
}

function computeTotpCodeFromKey(keyBytes: Buffer, stepCounter: number): string {
  if (!Number.isSafeInteger(stepCounter) || stepCounter < 0) {
    throw new Error('stepCounter must be a non-negative safe integer');
  }

  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(stepCounter), 0);

  const digest = crypto.createHmac('sha1', keyBytes).update(counterBuf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;

  const binaryCode =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);

  const otp = binaryCode % TOTP_MODULO;
  return String(otp).padStart(TOTP_DIGITS, '0');
}

/**
 * Computes an RFC 4226 / RFC 6238 HMAC-SHA1 6-digit TOTP code for a specific step counter.
 */
export function computeTotpCode(secretBase32: string, stepCounter: number): string {
  const keyBytes = base32Decode(secretBase32);
  return computeTotpCodeFromKey(keyBytes, stepCounter);
}

/**
 * Constant-time TOTP verifier supporting ±window step tolerance (default ±1 step = 90s)
 * and strict monotonic anti-replay rejection (`step <= lastUsedStep`).
 *
 * Accepts both the canonical object contract (`verifyTotpCode({ secretBase32, code, ... })`)
 * and positional arguments (`verifyTotpCode(secretBase32, code, options)`).
 */
export function verifyTotpCode(input: VerifyTotpCodeInput): VerifyTotpCodeResult;
export function verifyTotpCode(
  secretBase32: string,
  code: string,
  options?: VerifyTotpCodeOptions,
): VerifyTotpCodeResult;
export function verifyTotpCode(
  inputOrSecret: VerifyTotpCodeInput | string,
  maybeCode?: string,
  maybeOptions?: VerifyTotpCodeOptions,
): VerifyTotpCodeResult {
  const params: VerifyTotpCodeInput =
    typeof inputOrSecret === 'string'
      ? {
          secretBase32: inputOrSecret,
          code: maybeCode ?? '',
          ...maybeOptions,
        }
      : inputOrSecret;

  const normalizedCode = typeof params.code === 'string' ? params.code.trim() : '';
  if (!SIX_DIGIT_CODE_REGEX.test(normalizedCode)) {
    return { valid: false, matchedStep: null };
  }

  let keyBytes: Buffer;
  try {
    keyBytes = base32Decode(params.secretBase32);
  } catch {
    return { valid: false, matchedStep: null };
  }

  const nowMs = params.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    return { valid: false, matchedStep: null };
  }

  const rawWindow = params.windowSteps ?? params.window ?? TOTP_DEFAULT_WINDOW_STEPS;
  const windowSteps = Number.isInteger(rawWindow)
    ? Math.max(0, Math.min(MAX_WINDOW_STEPS, rawWindow))
    : TOTP_DEFAULT_WINDOW_STEPS;

  const currentStep = getTotpStep(nowMs);
  const lastUsedStep = params.lastUsedStep ?? null;
  const providedBuf = Buffer.from(normalizedCode, 'ascii');

  // Evaluate every step in the window without early return to avoid step-timing leakage.
  let matchedStep: number | null = null;
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = currentStep + delta;
    if (step < 0) {
      continue;
    }

    const expected = computeTotpCodeFromKey(keyBytes, step);
    const expectedBuf = Buffer.from(expected, 'ascii');
    const isMatch = crypto.timingSafeEqual(expectedBuf, providedBuf);

    if (isMatch && (lastUsedStep === null || step > lastUsedStep)) {
      if (matchedStep === null) {
        matchedStep = step;
      }
    }
  }

  return matchedStep !== null
    ? { valid: true, matchedStep }
    : { valid: false, matchedStep: null };
}
