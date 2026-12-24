import type { OAuthProvider } from '../api/types';

const PENDING_OAUTH_STORAGE_KEY = 'qg_bank_oauth_pending_v1';
const PENDING_OAUTH_TTL_MS = 10 * 60 * 1_000;

export type OAuthFlowMode = 'login' | 'link';

export interface PendingOAuthFlow {
  readonly provider: OAuthProvider;
  readonly mode: OAuthFlowMode;
  readonly state: string;
  readonly createdAt: number;
}

export interface ExtractedOAuthCallback {
  readonly provider: OAuthProvider;
  readonly mode: OAuthFlowMode;
  readonly code: string | null;
  readonly state: string | null;
  readonly providerError: string | null;
}

function isOAuthProvider(value: string | null | undefined): value is OAuthProvider {
  return value === 'google' || value === 'apple';
}

export function savePendingOAuthFlow(flow: {
  provider: OAuthProvider;
  mode: OAuthFlowMode;
  state: string;
}): void {
  try {
    const payload: PendingOAuthFlow = {
      provider: flow.provider,
      mode: flow.mode,
      state: flow.state,
      createdAt: Date.now(),
    };
    sessionStorage.setItem(PENDING_OAUTH_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function readPendingOAuthFlow(): PendingOAuthFlow | null {
  try {
    const raw = sessionStorage.getItem(PENDING_OAUTH_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<PendingOAuthFlow>;
    if (
      !isOAuthProvider(parsed.provider) ||
      (parsed.mode !== 'login' && parsed.mode !== 'link') ||
      typeof parsed.state !== 'string' ||
      typeof parsed.createdAt !== 'number'
    ) {
      sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
      return null;
    }
    if (Date.now() - parsed.createdAt > PENDING_OAUTH_TTL_MS) {
      sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
      return null;
    }
    return {
      provider: parsed.provider,
      mode: parsed.mode,
      state: parsed.state,
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

export function clearPendingOAuthFlow(): void {
  try {
    sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

/**
 * Validates that an authorization URL returned by the API uses safe HTTPS
 * (or localhost HTTP in development) to prevent javascript:/open-redirect abuse.
 */
export function isSafeOAuthAuthorizationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (
      import.meta.env.DEV &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Inspects current URL query parameters for an OAuth callback matching `expectedMode`.
 * Immediately strips `code`, `state`, `error`, `error_description`, `oauth_provider`,
 * `provider`, `scope`, `authuser`, `prompt` from browser history via `replaceState`.
 */
export function consumeOAuthCallbackFromUrl(
  expectedMode: OAuthFlowMode,
): ExtractedOAuthCallback | null {
  if (typeof window === 'undefined') {
    return null;
  }

  const sp = new URLSearchParams(window.location.search);
  const code = sp.get('code');
  const state = sp.get('state');
  const providerError = sp.get('error');
  const urlProviderRaw = sp.get('oauth_provider') ?? sp.get('provider');

  if (!code && !state && !providerError) {
    return null;
  }

  const pending = readPendingOAuthFlow();
  const mode: OAuthFlowMode = pending?.mode ?? 'login';

  if (mode !== expectedMode) {
    return null;
  }

  const provider: OAuthProvider | null = isOAuthProvider(urlProviderRaw)
    ? urlProviderRaw
    : pending?.provider ?? null;

  // Strip sensitive OAuth query parameters immediately from URL bar & history
  const keysToStrip = [
    'code',
    'state',
    'error',
    'error_description',
    'oauth_provider',
    'provider',
    'scope',
    'authuser',
    'prompt',
    'hd',
    'iss',
  ];
  for (const key of keysToStrip) {
    sp.delete(key);
  }
  const nextQuery = sp.toString();
  const cleanUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
  window.history.replaceState(null, '', cleanUrl);
  clearPendingOAuthFlow();

  if (!provider) {
    return null;
  }

  // Defense-in-depth against OAuth login/link CSRF when a pending state exists in this tab
  if (pending !== null && state !== null && pending.state !== state) {
    return {
      provider,
      mode,
      code: null,
      state: null,
      providerError: 'state_mismatch',
    };
  }

  return {
    provider,
    mode,
    code,
    state,
    providerError,
  };
}
