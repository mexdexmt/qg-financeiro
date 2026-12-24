import type {
  PasskeyCredentialDescriptor,
  PasskeyLoginOptionsPayload,
  PasskeyRegistrationOptionsPayload,
  WebAuthnAssertionCredentialPayload,
  WebAuthnRegistrationCredentialPayload,
} from '../api/types';

export type PasskeyBrowserErrorCode =
  | 'NOT_SUPPORTED'
  | 'CANCELLED'
  | 'INVALID_STATE'
  | 'FAILED';

export class PasskeyBrowserError extends Error {
  public readonly code: PasskeyBrowserErrorCode;

  constructor(code: PasskeyBrowserErrorCode, message: string) {
    super(message);
    this.name = 'PasskeyBrowserError';
    this.code = code;
  }
}

export function isPasskeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials !== 'undefined' &&
    typeof navigator.credentials.create === 'function' &&
    typeof navigator.credentials.get === 'function'
  );
}

export function base64UrlToArrayBuffer(base64url: string): ArrayBuffer {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const base64 = padded + '='.repeat(padLen);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function arrayBufferToBase64Url(buffer: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

const VALID_TRANSPORTS = new Set<AuthenticatorTransport>([
  'ble',
  'hybrid',
  'internal',
  'nfc',
  'usb',
]);

function toPublicKeyCredentialDescriptor(
  desc: PasskeyCredentialDescriptor,
): PublicKeyCredentialDescriptor {
  const transports = desc.transports?.filter((t): t is AuthenticatorTransport =>
    VALID_TRANSPORTS.has(t as AuthenticatorTransport),
  );
  return {
    id: base64UrlToArrayBuffer(desc.id),
    type: 'public-key',
    ...(transports && transports.length > 0 ? { transports } : {}),
  };
}

function classifyDomException(err: unknown): PasskeyBrowserError {
  if (err instanceof PasskeyBrowserError) {
    return err;
  }
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
      return new PasskeyBrowserError('CANCELLED', 'Passkey prompt was cancelled or timed out.');
    }
    if (err.name === 'InvalidStateError') {
      return new PasskeyBrowserError(
        'INVALID_STATE',
        'A passkey is already registered on this authenticator.',
      );
    }
    if (err.name === 'NotSupportedError' || err.name === 'SecurityError') {
      return new PasskeyBrowserError('NOT_SUPPORTED', err.message || 'Passkeys are not supported.');
    }
  }
  return new PasskeyBrowserError(
    'FAILED',
    err instanceof Error ? err.message : 'Unable to complete WebAuthn operation.',
  );
}

/**
 * Wraps `navigator.credentials.create` for Passkey registration.
 */
export async function createPasskeyCredential(
  options: PasskeyRegistrationOptionsPayload,
): Promise<WebAuthnRegistrationCredentialPayload> {
  if (!isPasskeySupported()) {
    throw new PasskeyBrowserError('NOT_SUPPORTED', 'WebAuthn passkeys are not supported.');
  }

  const publicKey: PublicKeyCredentialCreationOptions = {
    rp: {
      id: options.rp.id,
      name: options.rp.name,
    },
    user: {
      id: base64UrlToArrayBuffer(options.user.id),
      name: options.user.name,
      displayName: options.user.displayName,
    },
    challenge: base64UrlToArrayBuffer(options.challenge),
    pubKeyCredParams: options.pubKeyCredParams.map((p) => ({
      type: 'public-key' as const,
      alg: p.alg,
    })),
    timeout: options.timeout,
    attestation: options.attestation,
    excludeCredentials: options.excludeCredentials.map(toPublicKeyCredentialDescriptor),
    authenticatorSelection: options.authenticatorSelection,
  };

  let created: Credential | null;
  try {
    created = await navigator.credentials.create({ publicKey });
  } catch (err) {
    throw classifyDomException(err);
  }

  if (!(created instanceof PublicKeyCredential)) {
    throw new PasskeyBrowserError('FAILED', 'No credential returned by authenticator.');
  }

  const response = created.response as AuthenticatorAttestationResponse;
  const rawIdB64 = arrayBufferToBase64Url(created.rawId);
  const transports =
    typeof response.getTransports === 'function'
      ? response.getTransports().filter((t) => typeof t === 'string' && t.length > 0)
      : undefined;

  return {
    id: created.id || rawIdB64,
    rawId: rawIdB64,
    type: 'public-key',
    response: {
      clientDataJSON: arrayBufferToBase64Url(response.clientDataJSON),
      attestationObject: arrayBufferToBase64Url(response.attestationObject),
      ...(transports && transports.length > 0 ? { transports } : {}),
    },
  };
}

/**
 * Wraps `navigator.credentials.get` for Passkey sign-in and Step-Up authentication.
 */
export async function getPasskeyAssertion(
  options: PasskeyLoginOptionsPayload,
): Promise<WebAuthnAssertionCredentialPayload> {
  if (!isPasskeySupported()) {
    throw new PasskeyBrowserError('NOT_SUPPORTED', 'WebAuthn passkeys are not supported.');
  }

  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: base64UrlToArrayBuffer(options.challenge),
    rpId: options.rpId,
    timeout: options.timeout,
    userVerification: options.userVerification,
    allowCredentials: options.allowCredentials.map(toPublicKeyCredentialDescriptor),
  };

  let asserted: Credential | null;
  try {
    asserted = await navigator.credentials.get({ publicKey });
  } catch (err) {
    throw classifyDomException(err);
  }

  if (!(asserted instanceof PublicKeyCredential)) {
    throw new PasskeyBrowserError('FAILED', 'No passkey assertion returned by authenticator.');
  }

  const response = asserted.response as AuthenticatorAssertionResponse;
  const rawIdB64 = arrayBufferToBase64Url(asserted.rawId);

  return {
    id: asserted.id || rawIdB64,
    rawId: rawIdB64,
    type: 'public-key',
    response: {
      clientDataJSON: arrayBufferToBase64Url(response.clientDataJSON),
      authenticatorData: arrayBufferToBase64Url(response.authenticatorData),
      signature: arrayBufferToBase64Url(response.signature),
      userHandle: response.userHandle ? arrayBufferToBase64Url(response.userHandle) : null,
    },
  };
}
