import crypto from 'node:crypto';
import { HttpError } from '../http/errors';

export const SCRYPT_N = 65_536;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
export const SCRYPT_KEYLEN = 64;
export const SCRYPT_MAXMEM = 128 * 1024 * 1024; // 128 MiB baseline
export const MAX_SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MiB hard ceiling (QG-SEC-025)

const SALT_BYTES = 16;
const MIN_SCRYPT_N = 16_384;
const MAX_SCRYPT_N = 131_072;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 4;
const MAX_CONCURRENT_SCRYPT = 4;
const MAX_QUEUED_SCRYPT = 32;

// Static valid scrypt hash with identical N/r/p/keylen parameters used solely to
// equalize login timing when a requested email does not exist (BR-104 / QG-SEC-008).
const DUMMY_PASSWORD_HASH =
  'scrypt$65536$8$1$00112233445566778899aabbccddeeff$' +
  '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f' +
  '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f';

interface ParsedScryptHash {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

const HEX_REGEX = /^[0-9a-f]+$/i;

// Bounded concurrency semaphore prevents parallel KDF bursts from exhausting
// the libuv threadpool or pushing container RSS past memory limits (QG-SEC-025).
let activeScryptOps = 0;
const scryptWaitQueue: Array<() => void> = [];

async function acquireScryptSlot(): Promise<void> {
  if (activeScryptOps < MAX_CONCURRENT_SCRYPT) {
    activeScryptOps += 1;
    return;
  }

  if (scryptWaitQueue.length >= MAX_QUEUED_SCRYPT) {
    throw new HttpError(
      503,
      'SERVICE_BUSY',
      'Authentication service is temporarily busy; please retry shortly',
    );
  }

  await new Promise<void>((resolve) => {
    scryptWaitQueue.push(resolve);
  });
}

function releaseScryptSlot(): void {
  const nextWaiter = scryptWaitQueue.shift();
  if (nextWaiter !== undefined) {
    nextWaiter();
    return;
  }
  activeScryptOps = Math.max(0, activeScryptOps - 1);
}

async function scryptAsync(
  plaintext: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  await acquireScryptSlot();
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(plaintext, salt, keylen, options, (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      });
    });
  } finally {
    releaseScryptSlot();
  }
}

function parseParamToken(token: string, expectedPrefix: string): number | null {
  const raw = token.startsWith(expectedPrefix) ? token.slice(expectedPrefix.length) : token;
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseStoredScryptHash(storedHash: string): ParsedScryptHash | null {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return null;
  }

  const [, rawN, rawR, rawP, saltHex, hashHex] = parts;
  if (
    rawN === undefined ||
    rawR === undefined ||
    rawP === undefined ||
    saltHex === undefined ||
    hashHex === undefined
  ) {
    return null;
  }

  const N = parseParamToken(rawN, 'N=');
  const r = parseParamToken(rawR, 'r=');
  const p = parseParamToken(rawP, 'p=');
  if (N === null || r === null || p === null) {
    return null;
  }

  // Enforce strict power-of-two cost factor & upper memory ceiling (QG-SEC-025)
  const isPowerOfTwo = (N & (N - 1)) === 0;
  if (
    !isPowerOfTwo ||
    N < MIN_SCRYPT_N ||
    N > MAX_SCRYPT_N ||
    r > MAX_SCRYPT_R ||
    p > MAX_SCRYPT_P
  ) {
    return null;
  }

  // OpenSSL scrypt requires ~128 * N * r bytes (+ small overhead); keep strictly <= 256 MiB
  const estimatedScryptBytes = 128 * N * r;
  if (estimatedScryptBytes >= MAX_SCRYPT_MAXMEM) {
    return null;
  }

  if (
    saltHex.length < 16 ||
    saltHex.length > 128 ||
    saltHex.length % 2 !== 0 ||
    !HEX_REGEX.test(saltHex) ||
    hashHex.length < 32 ||
    hashHex.length > 256 ||
    hashHex.length % 2 !== 0 ||
    !HEX_REGEX.test(hashHex)
  ) {
    return null;
  }

  return {
    N,
    r,
    p,
    salt: Buffer.from(saltHex, 'hex'),
    hash: Buffer.from(hashHex, 'hex'),
  };
}

/**
 * Hashes a plaintext password using memory-hard Node.js `crypto.scrypt`
 * (`N=65536, r=8, p=1, keylen=64, maxmem=128 MiB`) with a 16-byte random salt.
 */
export async function hashPassword(plaintext: string): Promise<string> {
  const salt = crypto.randomBytes(SALT_BYTES);
  const derivedKey = await scryptAsync(plaintext, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });

  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
}

/**
 * Verifies a plaintext password against a stored `scrypt` hash using constant-time comparison.
 */
export async function verifyPassword(plaintext: string, storedHash: string): Promise<boolean> {
  const parsed = parseStoredScryptHash(storedHash);
  if (parsed === null) {
    return false;
  }

  const requiredMemory = 256 * parsed.N * parsed.r;
  const maxmem = Math.min(MAX_SCRYPT_MAXMEM, Math.max(SCRYPT_MAXMEM, requiredMemory));

  const derivedKey = await scryptAsync(plaintext, parsed.salt, parsed.hash.length, {
    N: parsed.N,
    r: parsed.r,
    p: parsed.p,
    maxmem,
  });

  if (derivedKey.length !== parsed.hash.length) {
    return false;
  }

  return crypto.timingSafeEqual(derivedKey, parsed.hash);
}

/**
 * Executes a full `scrypt` verification against a precomputed dummy hash when a login email
 * is unknown, mitigating account-enumeration timing side channels (BR-104).
 */
export async function verifyDummyPassword(plaintext: string): Promise<false> {
  await verifyPassword(plaintext, DUMMY_PASSWORD_HASH);
  return false;
}
