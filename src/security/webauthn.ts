import crypto from 'node:crypto';
import { IAM_ERROR_CODES } from '../domain/iam-errors';
import { HttpError } from '../http/errors';
import { constantTimeEqualStrings } from './crypto.service';

export interface WebAuthnRegistrationCredentialPayload {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string; // base64url
    readonly attestationObject: string; // base64url CBOR
    readonly transports?: readonly string[];
  };
}

export interface WebAuthnAssertionCredentialPayload {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string; // base64url
    readonly authenticatorData: string; // base64url
    readonly signature: string; // base64url
    readonly userHandle?: string | null;
  };
}

export interface VerifiedPasskeyRegistration {
  readonly credentialId: string; // base64url
  readonly publicKeyPem: string; // SPKI PEM
  readonly publicKeyAlg: -7 | -257;
  readonly counter: number;
  readonly aaguid: string | null;
  readonly backedUp: boolean;
  readonly transports: readonly string[];
}

export interface VerifiedPasskeyAssertion {
  readonly credentialId: string;
  readonly newCounter: number;
  readonly userVerified: boolean;
}

const MAX_CBOR_BYTES = 16_384;
const MAX_CBOR_DEPTH = 16;
const MAX_CBOR_ITEMS = 512;
const MAX_CLIENT_DATA_BYTES = 8_192;
const MAX_SIGNATURE_BYTES = 1_024;
const MIN_AUTH_DATA_BYTES = 37;
const MIN_ATTESTED_AUTH_DATA_BYTES = 55;
const MIN_RSA_MODULUS_BYTES = 256; // 2048-bit security floor
const MAX_RSA_MODULUS_BYTES = 1_024;

const FLAG_UP = 0x01; // User Present
const FLAG_UV = 0x04; // User Verified
const FLAG_BS = 0x10; // Backup State
const FLAG_AT = 0x40; // Attested Credential Data Included
const FLAG_ED = 0x80; // Extension Data Included

const BASE64URL_WITH_OPT_PAD_REGEX = /^[A-Za-z0-9_-]+={0,2}$/;

const ALLOWED_TRANSPORTS = new Set([
  'usb',
  'nfc',
  'ble',
  'smart-card',
  'hybrid',
  'internal',
]);

function failPasskey(message: string): never {
  throw new HttpError(401, IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED, message);
}

function decodeBase64UrlStrict(raw: string, fieldName: string, maxBytes: number): Buffer {
  if (typeof raw !== 'string' || raw.length === 0 || !BASE64URL_WITH_OPT_PAD_REGEX.test(raw)) {
    failPasskey(`Malformed base64url encoding in ${fieldName}`);
  }
  const unpadded = raw.replace(/=+$/, '');
  if (unpadded.length === 0 || unpadded.length > Math.ceil((maxBytes * 4) / 3) + 4) {
    failPasskey(`Invalid base64url length in ${fieldName}`);
  }
  const decoded = Buffer.from(unpadded, 'base64url');
  if (decoded.length === 0 || decoded.length > maxBytes) {
    failPasskey(`Decoded ${fieldName} exceeds allowed bounds`);
  }
  if (decoded.toString('base64url') !== unpadded) {
    failPasskey(`Non-canonical base64url encoding in ${fieldName}`);
  }
  return decoded;
}

// ============================================================================
// Minimal Strict CBOR Decoder (RFC 8949 subset for WebAuthn & COSE Keys)
// ============================================================================

interface CborDecodeState {
  offset: number;
  itemsRead: number;
}

function readCborArgument(buffer: Buffer, state: CborDecodeState, additionalInfo: number): number {
  if (additionalInfo < 24) {
    return additionalInfo;
  }
  if (additionalInfo === 24) {
    if (state.offset + 1 > buffer.length) {
      failPasskey('Truncated CBOR 1-byte argument');
    }
    const val = buffer.readUInt8(state.offset);
    state.offset += 1;
    return val;
  }
  if (additionalInfo === 25) {
    if (state.offset + 2 > buffer.length) {
      failPasskey('Truncated CBOR 2-byte argument');
    }
    const val = buffer.readUInt16BE(state.offset);
    state.offset += 2;
    return val;
  }
  if (additionalInfo === 26) {
    if (state.offset + 4 > buffer.length) {
      failPasskey('Truncated CBOR 4-byte argument');
    }
    const val = buffer.readUInt32BE(state.offset);
    state.offset += 4;
    return val;
  }
  if (additionalInfo === 27) {
    if (state.offset + 8 > buffer.length) {
      failPasskey('Truncated CBOR 8-byte argument');
    }
    const bigVal = buffer.readBigUInt64BE(state.offset);
    state.offset += 8;
    if (bigVal > BigInt(Number.MAX_SAFE_INTEGER)) {
      failPasskey('CBOR 64-bit integer exceeds JS safe integer range');
    }
    return Number(bigVal);
  }
  failPasskey(`Unsupported CBOR additional info: ${additionalInfo}`);
}

function decodeCborItem(buffer: Buffer, state: CborDecodeState, depth: number): unknown {
  if (depth > MAX_CBOR_DEPTH) {
    failPasskey('CBOR nesting depth exceeds security limit');
  }
  state.itemsRead += 1;
  if (state.itemsRead > MAX_CBOR_ITEMS) {
    failPasskey('CBOR item count exceeds security limit');
  }
  if (state.offset >= buffer.length) {
    failPasskey('Unexpected end of CBOR payload');
  }

  const initialByte = buffer[state.offset]!;
  state.offset += 1;

  const majorType = initialByte >>> 5;
  const additionalInfo = initialByte & 0x1f;

  switch (majorType) {
    case 0: {
      // Unsigned integer
      return readCborArgument(buffer, state, additionalInfo);
    }
    case 1: {
      // Negative integer (-1 - n)
      const n = readCborArgument(buffer, state, additionalInfo);
      const neg = -1 - n;
      if (!Number.isSafeInteger(neg)) {
        failPasskey('CBOR negative integer out of safe range');
      }
      return neg;
    }
    case 2: {
      // Byte string
      const byteLength = readCborArgument(buffer, state, additionalInfo);
      if (byteLength > buffer.length - state.offset) {
        failPasskey('Truncated CBOR byte string');
      }
      const bytes = Buffer.from(buffer.subarray(state.offset, state.offset + byteLength));
      state.offset += byteLength;
      return bytes;
    }
    case 3: {
      // UTF-8 text string
      const byteLength = readCborArgument(buffer, state, additionalInfo);
      if (byteLength > buffer.length - state.offset) {
        failPasskey('Truncated CBOR text string');
      }
      const text = buffer.subarray(state.offset, state.offset + byteLength).toString('utf8');
      state.offset += byteLength;
      return text;
    }
    case 4: {
      // Array
      const itemCount = readCborArgument(buffer, state, additionalInfo);
      if (itemCount > buffer.length - state.offset || itemCount > MAX_CBOR_ITEMS) {
        failPasskey('CBOR array length exceeds payload bounds');
      }
      const arr: unknown[] = [];
      for (let i = 0; i < itemCount; i += 1) {
        arr.push(decodeCborItem(buffer, state, depth + 1));
      }
      return arr;
    }
    case 5: {
      // Map (returned as Map preserving integer/string keys; duplicate keys rejected)
      const pairCount = readCborArgument(buffer, state, additionalInfo);
      if (pairCount * 2 > buffer.length - state.offset || pairCount > MAX_CBOR_ITEMS) {
        failPasskey('CBOR map length exceeds payload bounds');
      }
      const map = new Map<unknown, unknown>();
      for (let i = 0; i < pairCount; i += 1) {
        const key = decodeCborItem(buffer, state, depth + 1);
        const value = decodeCborItem(buffer, state, depth + 1);
        if (map.has(key)) {
          failPasskey('Duplicate key in CBOR map');
        }
        map.set(key, value);
      }
      return map;
    }
    case 6: {
      // Semantic tag: consume tag number and decode tagged item
      readCborArgument(buffer, state, additionalInfo);
      return decodeCborItem(buffer, state, depth + 1);
    }
    case 7: {
      // Simple values
      if (additionalInfo === 20) {
        return false;
      }
      if (additionalInfo === 21) {
        return true;
      }
      if (additionalInfo === 22) {
        return null;
      }
      if (additionalInfo === 23) {
        return undefined;
      }
      failPasskey(`Unsupported CBOR simple/float value: ${additionalInfo}`);
    }
    default:
      failPasskey(`Unsupported CBOR major type: ${majorType}`);
  }
}

function decodeCborPrefix(
  buffer: Buffer,
  startOffset: number,
): { readonly value: unknown; readonly nextOffset: number } {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_CBOR_BYTES) {
    failPasskey('Invalid CBOR buffer size');
  }
  if (startOffset < 0 || startOffset >= buffer.length) {
    failPasskey('Invalid CBOR start offset');
  }
  const state: CborDecodeState = { offset: startOffset, itemsRead: 0 };
  const value = decodeCborItem(buffer, state, 0);
  return { value, nextOffset: state.offset };
}

/**
 * Strictly decodes a single top-level CBOR payload and rejects any trailing bytes.
 */
export function decodeCbor(buffer: Buffer): unknown {
  const { value, nextOffset } = decodeCborPrefix(buffer, 0);
  if (nextOffset !== buffer.length) {
    failPasskey('Unexpected trailing bytes in CBOR payload');
  }
  return value;
}

// ============================================================================
// COSE Public Key -> SPKI PEM Conversion (`ES256` / `RS256`)
// ============================================================================

function stripLeadingZeroBytes(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) {
    start += 1;
  }
  return start === 0 ? buf : buf.subarray(start);
}

/**
 * Converts a COSE_Key Map (`ES256` alg `-7` P-256 or `RS256` alg `-257`) into a
 * validated SubjectPublicKeyInfo (SPKI) PEM string using Node.js `node:crypto`.
 */
export function coseKeyToSpkiPem(coseKey: Map<number, unknown>): {
  readonly publicKeyPem: string;
  readonly alg: -7 | -257;
} {
  if (!(coseKey instanceof Map)) {
    failPasskey('COSE public key must be a CBOR map');
  }

  const kty = coseKey.get(1);
  const alg = coseKey.get(3);

  // ES256 (ECDSA w/ SHA-256 on NIST P-256)
  if (kty === 2 && alg === -7) {
    const crv = coseKey.get(-1);
    const x = coseKey.get(-2);
    const y = coseKey.get(-3);

    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      failPasskey('Invalid ES256 P-256 COSE public key parameters');
    }

    try {
      const keyObject = crypto.createPublicKey({
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: x.toString('base64url'),
          y: y.toString('base64url'),
        },
        format: 'jwk',
      });
      const publicKeyPem = keyObject.export({ type: 'spki', format: 'pem' }).toString();
      return { publicKeyPem, alg: -7 };
    } catch {
      failPasskey('Invalid P-256 public key point in COSE key');
    }
  }

  // RS256 (RSASSA-PKCS1-v1_5 w/ SHA-256)
  if (kty === 3 && alg === -257) {
    const rawN = coseKey.get(-1);
    const rawE = coseKey.get(-2);

    if (!Buffer.isBuffer(rawN) || !Buffer.isBuffer(rawE) || rawN.length === 0 || rawE.length === 0) {
      failPasskey('Invalid RS256 COSE public key parameters');
    }

    const n = stripLeadingZeroBytes(rawN);
    const e = stripLeadingZeroBytes(rawE);

    if (
      n.length < MIN_RSA_MODULUS_BYTES ||
      n.length > MAX_RSA_MODULUS_BYTES ||
      e.length < 1 ||
      e.length > 8
    ) {
      failPasskey('RS256 modulus or exponent size outside allowed security bounds');
    }

    // Reject weak or even RSA public exponents (e.g., e = 0, 1, 2)
    const lastExpByte = e[e.length - 1]!;
    if ((lastExpByte & 1) === 0 || (e.length === 1 && lastExpByte < 3)) {
      failPasskey('Invalid RS256 public exponent');
    }

    try {
      const keyObject = crypto.createPublicKey({
        key: {
          kty: 'RSA',
          n: n.toString('base64url'),
          e: e.toString('base64url'),
        },
        format: 'jwk',
      });
      const publicKeyPem = keyObject.export({ type: 'spki', format: 'pem' }).toString();
      return { publicKeyPem, alg: -257 };
    } catch {
      failPasskey('Invalid RSA public key in COSE key');
    }
  }

  failPasskey('Unsupported COSE public key type or algorithm (only ES256 and RS256 are allowed)');
}

// ============================================================================
// WebAuthn Level 2 Verification Helpers
// ============================================================================

function parseClientDataJson(clientDataJsonB64Url: string): {
  readonly rawBytes: Buffer;
  readonly parsed: Record<string, unknown>;
} {
  const rawBytes = decodeBase64UrlStrict(
    clientDataJsonB64Url,
    'clientDataJSON',
    MAX_CLIENT_DATA_BYTES,
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch {
    failPasskey('Malformed clientDataJSON');
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    failPasskey('clientDataJSON must decode to a JSON object');
  }

  return { rawBytes, parsed: parsed as Record<string, unknown> };
}

/**
 * Extracts and validates the `challenge` string from base64url-encoded `clientDataJSON`
 * so routes can verify it against the single-use hashed challenge persisted in PostgreSQL.
 */
export function extractClientDataChallenge(clientDataJsonB64Url: string): string {
  const { parsed } = parseClientDataJson(clientDataJsonB64Url);
  const challenge = parsed['challenge'];
  if (typeof challenge !== 'string' || challenge.length < 16 || challenge.length > 512) {
    failPasskey('Missing or invalid challenge in clientDataJSON');
  }
  return challenge;
}

function verifyClientData(input: {
  readonly clientDataJsonB64Url: string;
  readonly expectedType: 'webauthn.create' | 'webauthn.get';
  readonly expectedChallenge: string;
  readonly allowedOrigins: readonly string[];
}): Buffer {
  const { rawBytes, parsed } = parseClientDataJson(input.clientDataJsonB64Url);

  const type = parsed['type'];
  const challenge = parsed['challenge'];
  const origin = parsed['origin'];
  const crossOrigin = parsed['crossOrigin'];

  if (type !== input.expectedType) {
    failPasskey(`Unexpected WebAuthn clientDataJSON type: expected ${input.expectedType}`);
  }
  if (typeof challenge !== 'string' || !constantTimeEqualStrings(challenge, input.expectedChallenge)) {
    failPasskey('WebAuthn challenge mismatch');
  }
  if (typeof origin !== 'string' || !input.allowedOrigins.includes(origin)) {
    failPasskey('WebAuthn origin is not in allowed origins');
  }
  if (crossOrigin === true) {
    failPasskey('Cross-origin WebAuthn ceremonies are not allowed');
  }

  return crypto.createHash('sha256').update(rawBytes).digest();
}

function verifyRpIdHash(authData: Buffer, expectedRpId: string): void {
  const rpIdNormalized = expectedRpId.trim().toLowerCase();
  if (rpIdNormalized.length === 0) {
    failPasskey('Invalid Relying Party ID configuration');
  }
  const actualHash = authData.subarray(0, 32);
  const expectedHash = crypto.createHash('sha256').update(rpIdNormalized, 'utf8').digest();
  if (!crypto.timingSafeEqual(actualHash, expectedHash)) {
    failPasskey('WebAuthn rpIdHash mismatch');
  }
}

function formatAaguid(bytes: Buffer): string | null {
  if (bytes.length !== 16) {
    return null;
  }
  let allZero = true;
  for (const byte of bytes) {
    if (byte !== 0) {
      allZero = false;
      break;
    }
  }
  if (allZero) {
    return null;
  }
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sanitizeTransports(transports: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(transports)) {
    return [];
  }
  const unique = new Set<string>();
  for (const raw of transports) {
    if (typeof raw === 'string') {
      const normalized = raw.trim().toLowerCase();
      if (ALLOWED_TRANSPORTS.has(normalized)) {
        unique.add(normalized);
      }
    }
  }
  return [...unique];
}

function toNumericCoseMap(decoded: unknown): Map<number, unknown> {
  if (!(decoded instanceof Map)) {
    failPasskey('COSE public key in authenticatorData must be a CBOR map');
  }
  const numericMap = new Map<number, unknown>();
  for (const [key, value] of decoded.entries()) {
    if (typeof key !== 'number' || !Number.isSafeInteger(key)) {
      failPasskey('COSE public key map contains non-integer key');
    }
    numericMap.set(key, value);
  }
  return numericMap;
}

/**
 * Verifies a W3C WebAuthn Level 2 registration ceremony (`navigator.credentials.create`),
 * validating `clientDataJSON`, `attestationObject`, `rpIdHash`, flags (`UP`, `AT`),
 * credential ID consistency, and extracting the COSE public key as SPKI PEM.
 */
export function verifyRegistrationResponse(input: {
  readonly credential: WebAuthnRegistrationCredentialPayload;
  readonly expectedChallenge: string;
  readonly expectedRpId: string;
  readonly allowedOrigins: readonly string[];
}): VerifiedPasskeyRegistration {
  const { credential } = input;
  if (credential.type !== 'public-key') {
    failPasskey('Credential type must be public-key');
  }

  verifyClientData({
    clientDataJsonB64Url: credential.response.clientDataJSON,
    expectedType: 'webauthn.create',
    expectedChallenge: input.expectedChallenge,
    allowedOrigins: input.allowedOrigins,
  });

  const attestationBytes = decodeBase64UrlStrict(
    credential.response.attestationObject,
    'attestationObject',
    MAX_CBOR_BYTES,
  );
  const decodedAttestation = decodeCbor(attestationBytes);
  if (!(decodedAttestation instanceof Map)) {
    failPasskey('attestationObject must decode to a CBOR map');
  }

  const fmt = decodedAttestation.get('fmt');
  const authData = decodedAttestation.get('authData');
  const attStmt = decodedAttestation.get('attStmt');

  if (typeof fmt !== 'string' || fmt.length === 0 || fmt.length > 64) {
    failPasskey('Missing or invalid attestation format');
  }
  if (attStmt !== undefined && !(attStmt instanceof Map)) {
    failPasskey('Invalid attestation statement structure');
  }
  if (!Buffer.isBuffer(authData) || authData.length < MIN_ATTESTED_AUTH_DATA_BYTES) {
    failPasskey('Missing or truncated authenticatorData in attestationObject');
  }

  verifyRpIdHash(authData, input.expectedRpId);

  const flags = authData[32]!;
  if ((flags & FLAG_UP) === 0) {
    failPasskey('User Presence (UP) flag must be set during passkey registration');
  }
  if ((flags & FLAG_AT) === 0) {
    failPasskey('Attested Credential Data (AT) flag must be set during passkey registration');
  }

  const backedUp = (flags & FLAG_BS) !== 0;
  const counter = authData.readUInt32BE(33);
  const aaguid = formatAaguid(authData.subarray(37, 53));
  const credentialIdLength = authData.readUInt16BE(53);

  if (
    credentialIdLength < 12 ||
    credentialIdLength > 768 ||
    MIN_ATTESTED_AUTH_DATA_BYTES + credentialIdLength >= authData.length
  ) {
    failPasskey('Invalid attested credential ID length');
  }

  const credentialIdBytes = authData.subarray(
    MIN_ATTESTED_AUTH_DATA_BYTES,
    MIN_ATTESTED_AUTH_DATA_BYTES + credentialIdLength,
  );
  const credentialId = credentialIdBytes.toString('base64url');
  if (credentialId.length < 16 || credentialId.length > 1_024) {
    failPasskey('Encoded credential ID length outside allowed bounds');
  }

  // Enforce consistency between attested credentialId and outer credential id/rawId
  const normalizedOuterId = credential.id.replace(/=+$/, '');
  const normalizedOuterRawId = credential.rawId.replace(/=+$/, '');
  if (
    !constantTimeEqualStrings(normalizedOuterId, credentialId) ||
    !constantTimeEqualStrings(normalizedOuterRawId, credentialId)
  ) {
    failPasskey('Credential ID does not match attested authenticatorData');
  }

  const coseStart = MIN_ATTESTED_AUTH_DATA_BYTES + credentialIdLength;
  const { value: decodedCoseKey, nextOffset } = decodeCborPrefix(authData, coseStart);
  const coseKey = toNumericCoseMap(decodedCoseKey);
  const { publicKeyPem, alg } = coseKeyToSpkiPem(coseKey);

  const hasExtensions = (flags & FLAG_ED) !== 0;
  if (hasExtensions) {
    if (nextOffset >= authData.length) {
      failPasskey('ED flag set but authenticatorData has no extension payload');
    }
    const extDecoded = decodeCborPrefix(authData, nextOffset);
    if (!(extDecoded.value instanceof Map) || extDecoded.nextOffset !== authData.length) {
      failPasskey('Malformed extension data in authenticatorData');
    }
  } else if (nextOffset !== authData.length) {
    failPasskey('Unexpected trailing bytes in authenticatorData');
  }

  return {
    credentialId,
    publicKeyPem,
    publicKeyAlg: alg,
    counter,
    aaguid,
    backedUp,
    transports: sanitizeTransports(credential.response.transports),
  };
}

/**
 * Verifies a W3C WebAuthn Level 2 authentication assertion (`navigator.credentials.get`),
 * validating `clientDataJSON`, `authenticatorData` (`rpIdHash`, `UP`, optional `UV`),
 * ECDSA/RSA cryptographic signature, and strict `signCount` anti-replay monotonicity.
 */
export function verifyAuthenticationResponse(input: {
  readonly credential: WebAuthnAssertionCredentialPayload;
  readonly expectedChallenge: string;
  readonly expectedRpId: string;
  readonly allowedOrigins: readonly string[];
  readonly storedPublicKeyPem: string;
  readonly storedPublicKeyAlg: -7 | -257;
  readonly storedCounter: number;
  readonly requireUserVerification?: boolean;
}): VerifiedPasskeyAssertion {
  const { credential } = input;
  if (credential.type !== 'public-key') {
    failPasskey('Credential type must be public-key');
  }

  const normalizedId = credential.id.replace(/=+$/, '');
  const normalizedRawId = credential.rawId.replace(/=+$/, '');
  if (
    normalizedId.length < 16 ||
    normalizedId.length > 1_024 ||
    !/^[A-Za-z0-9_-]+$/.test(normalizedId) ||
    !constantTimeEqualStrings(normalizedId, normalizedRawId)
  ) {
    failPasskey('Malformed or inconsistent credential id/rawId');
  }

  const clientDataHash = verifyClientData({
    clientDataJsonB64Url: credential.response.clientDataJSON,
    expectedType: 'webauthn.get',
    expectedChallenge: input.expectedChallenge,
    allowedOrigins: input.allowedOrigins,
  });

  const authData = decodeBase64UrlStrict(
    credential.response.authenticatorData,
    'authenticatorData',
    MAX_CBOR_BYTES,
  );
  if (authData.length < MIN_AUTH_DATA_BYTES) {
    failPasskey('Truncated authenticatorData in assertion');
  }

  verifyRpIdHash(authData, input.expectedRpId);

  const flags = authData[32]!;
  if ((flags & FLAG_UP) === 0) {
    failPasskey('User Presence (UP) flag must be set in passkey assertion');
  }
  const userVerified = (flags & FLAG_UV) !== 0;
  if (input.requireUserVerification === true && !userVerified) {
    failPasskey('User Verification (UV) flag is required');
  }
  if ((flags & FLAG_AT) !== 0) {
    failPasskey('Attested Credential Data (AT) flag must not be set in assertion');
  }

  const hasExtensions = (flags & FLAG_ED) !== 0;
  if (hasExtensions) {
    if (authData.length <= MIN_AUTH_DATA_BYTES) {
      failPasskey('ED flag set but assertion authenticatorData has no extension payload');
    }
    const extDecoded = decodeCborPrefix(authData, MIN_AUTH_DATA_BYTES);
    if (!(extDecoded.value instanceof Map) || extDecoded.nextOffset !== authData.length) {
      failPasskey('Malformed extension data in assertion authenticatorData');
    }
  } else if (authData.length !== MIN_AUTH_DATA_BYTES) {
    failPasskey('Unexpected trailing bytes in assertion authenticatorData');
  }

  const newCounter = authData.readUInt32BE(33);
  const signature = decodeBase64UrlStrict(
    credential.response.signature,
    'signature',
    MAX_SIGNATURE_BYTES,
  );

  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey(input.storedPublicKeyPem);
  } catch {
    failPasskey('Invalid stored passkey public key');
  }

  const expectedKeyType = input.storedPublicKeyAlg === -7 ? 'ec' : input.storedPublicKeyAlg === -257 ? 'rsa' : null;
  if (expectedKeyType === null || publicKey.asymmetricKeyType !== expectedKeyType) {
    failPasskey('Stored passkey algorithm does not match key type');
  }

  const signedData = Buffer.concat([authData, clientDataHash]);
  let signatureValid = false;
  try {
    signatureValid = crypto.verify('sha256', signedData, publicKey, signature);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    failPasskey('Invalid passkey assertion signature');
  }

  // W3C WebAuthn Level 2 §7.2 step 21 — strict signCount anti-replay monotonicity:
  // If either storedCounter > 0 or newCounter > 0, newCounter MUST be strictly greater.
  if (
    !Number.isSafeInteger(input.storedCounter) ||
    input.storedCounter < 0 ||
    ((input.storedCounter > 0 || newCounter > 0) && newCounter <= input.storedCounter)
  ) {
    failPasskey('Passkey signature counter replay or rollback detected');
  }

  return {
    credentialId: normalizedId,
    newCounter,
    userVerified,
  };
}
