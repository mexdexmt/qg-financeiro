import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { parseCorsOrigins, type Env } from '../config/env';
import {
  IAM_ERROR_CODES,
  IAM_OAUTH_STATE_TTL_SECONDS,
  resolveIamRateLimitSettings,
  type IamRateLimitSettings,
} from '../domain/iam-errors';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { parseWithSchema } from '../http/validation';
import {
  createRateLimitMiddleware,
  extractClientIp,
  SlidingWindowRateLimiter,
} from '../middleware/rate-limit';
import { hashClientIp } from '../repositories/m4-types';
import {
  OAUTH_PROVIDERS,
  type IamRepository,
  type IssueAuthSessionFn,
  type IssueMfaChallengeFn,
  type OAuthProvider,
  type UserIdentityRecord,
} from '../repositories/m8-iam-types';
import type { AuthRepository } from '../repositories/types';
import type { IamCryptoService } from '../security/crypto.service';
import {
  createDefaultOAuthProviders,
  generateOAuthNonce,
  generateOAuthState,
  generatePkcePair,
  OAUTH_PROVIDER_NOT_CONFIGURED_CODE,
  type OAuthProviderClient,
} from '../security/oauth-oidc';

const VALID_PROVIDER_SET = new Set<string>(OAUTH_PROVIDERS);

const startQuerySchema = z
  .object({
    flow: z.enum(['login', 'link']).optional(),
    mode: z.enum(['login', 'link']).optional(),
    redirect_uri: z.string().trim().min(1).max(512).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.flow !== undefined && data.mode !== undefined && data.flow !== data.mode) {
      ctx.addIssue({
        code: 'custom',
        path: ['mode'],
        message: 'Conflicting flow and mode query parameters',
      });
    }
  });

const callbackBodySchema = z
  .object({
    code: z.string().trim().min(1, 'code is required').max(2_048),
    state: z.string().trim().min(16, 'state is required').max(512),
    display_name: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

const linkBodySchema = z
  .object({
    code: z.string().trim().min(1, 'code is required').max(2_048),
    state: z.string().trim().min(16, 'state is required').max(512),
  })
  .strict();

const passthroughMiddleware: RequestHandler = (_req, _res, next) => {
  next();
};

export interface AuthOAuthRouterOptions {
  readonly env: Env;
  readonly iamRepo: IamRepository;
  readonly authRepo?: AuthRepository;
  readonly cryptoService: IamCryptoService;
  readonly issueSession: IssueAuthSessionFn;
  readonly issueMfaChallenge: IssueMfaChallengeFn;
  readonly requireAuth: RequestHandler;
  readonly requireStepUp: RequestHandler;
  readonly preAuthIpRateLimiter?: RequestHandler;
  readonly apiRateLimiter?: RequestHandler;
  readonly oauthProviders?: Partial<Record<OAuthProvider, OAuthProviderClient>>;
  readonly rateLimits?: IamRateLimitSettings;
}

interface EncryptedPkcePayload {
  readonly v: string;
  readonly n: string;
}

function parseProviderParam(rawProvider: string | undefined): OAuthProvider {
  if (rawProvider === undefined || !VALID_PROVIDER_SET.has(rawProvider)) {
    throw new HttpError(
      400,
      IAM_ERROR_CODES.OAUTH_PROVIDER_NOT_SUPPORTED,
      'Unsupported OAuth provider; expected "google" or "apple"',
    );
  }
  return rawProvider as OAuthProvider;
}

function resolveConfiguredProvider(
  providers: Partial<Record<OAuthProvider, OAuthProviderClient>>,
  provider: OAuthProvider,
): OAuthProviderClient {
  const client = providers[provider];
  if (client === undefined) {
    throw new HttpError(
      503,
      OAUTH_PROVIDER_NOT_CONFIGURED_CODE,
      `OAuth provider "${provider}" is not configured`,
    );
  }
  return client;
}

function buildPkceAad(
  provider: OAuthProvider,
  flowType: 'login' | 'link',
  stateHash: string,
  initiatingUserId: string | null,
): string {
  if (flowType === 'link') {
    return `oauth_pkce:${provider}:link:${stateHash}:${initiatingUserId ?? ''}`;
  }
  return `oauth_pkce:${provider}:login:${stateHash}`;
}

function decryptPkcePayload(input: {
  readonly cryptoService: IamCryptoService;
  readonly encrypted: string;
  readonly expectedNonceHash: string;
  readonly aad: string;
}): { readonly codeVerifier: string; readonly nonce: string } {
  let rawJson: string;
  try {
    rawJson = input.cryptoService.decrypt(input.encrypted, input.aad);
  } catch {
    throw new HttpError(
      400,
      IAM_ERROR_CODES.INVALID_OAUTH_STATE,
      'Invalid or corrupted OAuth state',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new HttpError(
      400,
      IAM_ERROR_CODES.INVALID_OAUTH_STATE,
      'Invalid or corrupted OAuth state payload',
    );
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(
      400,
      IAM_ERROR_CODES.INVALID_OAUTH_STATE,
      'Invalid or corrupted OAuth state payload',
    );
  }

  const record = parsed as Partial<EncryptedPkcePayload>;
  if (
    typeof record.v !== 'string' ||
    record.v.length === 0 ||
    typeof record.n !== 'string' ||
    record.n.length === 0
  ) {
    throw new HttpError(
      400,
      IAM_ERROR_CODES.INVALID_OAUTH_STATE,
      'Invalid or corrupted OAuth state payload',
    );
  }

  if (!input.cryptoService.verifyHashedSecret(record.n, input.expectedNonceHash, 'oauth_nonce')) {
    throw new HttpError(
      400,
      IAM_ERROR_CODES.INVALID_OAUTH_STATE,
      'OAuth state nonce integrity check failed',
    );
  }

  return { codeVerifier: record.v, nonce: record.n };
}

function resolveAllowedRedirectUri(
  requestedRedirectUri: string | undefined,
  configuredRedirectUri: string,
  env: Env,
): string {
  if (requestedRedirectUri === undefined) {
    return configuredRedirectUri;
  }

  const trimmed = requestedRedirectUri.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 512 ||
    /[\u0000-\u001F\u007F\s\\]/.test(trimmed)
  ) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid redirect_uri parameter');
  }

  if (trimmed === configuredRedirectUri) {
    return configuredRedirectUri;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'VALIDATION_ERROR', 'redirect_uri must be a valid URL');
  }

  const allowedProtocol =
    env.NODE_ENV === 'production'
      ? parsed.protocol === 'https:'
      : parsed.protocol === 'http:' || parsed.protocol === 'https:';

  if (!allowedProtocol || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'redirect_uri is not allowed');
  }

  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new HttpError(400, 'VALIDATION_ERROR', 'redirect_uri path encoding is invalid');
  }

  if (
    parsed.pathname.includes('//') ||
    decodedPath.includes('..') ||
    decodedPath.includes('\\')
  ) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'redirect_uri contains forbidden path segments');
  }

  const corsOrigins = parseCorsOrigins(env.CORS_ORIGIN);
  const allowedOrigins = new Set<string>(Array.isArray(corsOrigins) ? corsOrigins : [corsOrigins]);

  if (!allowedOrigins.has(parsed.origin)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'redirect_uri origin is not in the configured allowlist',
    );
  }

  return parsed.toString();
}

function sanitizeDisplayNameCandidate(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) {
    return null;
  }
  return cleaned.length > 100 ? cleaned.slice(0, 100).trim() : cleaned;
}

function resolveOAuthDisplayName(
  requestedDisplayName: string | undefined,
  tokenDisplayName: string | null,
  email: string,
): string {
  const fromRequest = sanitizeDisplayNameCandidate(requestedDisplayName);
  if (fromRequest !== null) {
    return fromRequest;
  }

  const fromToken = sanitizeDisplayNameCandidate(tokenDisplayName);
  if (fromToken !== null) {
    return fromToken;
  }

  const emailPrefix = email.split('@')[0] ?? '';
  const fromEmail = sanitizeDisplayNameCandidate(emailPrefix);
  if (fromEmail !== null) {
    return fromEmail;
  }

  return 'QG Bank User';
}

function serializeIdentity(identity: UserIdentityRecord): {
  readonly id: string;
  readonly provider: OAuthProvider;
  readonly email: string;
  readonly email_verified: boolean;
  readonly created_at: string;
} {
  return {
    id: identity.id,
    provider: identity.provider,
    email: identity.email,
    email_verified: identity.emailVerified,
    created_at: identity.createdAt,
  };
}

function queryParamIndicatesLink(raw: unknown): boolean {
  if (raw === 'link') {
    return true;
  }
  if (Array.isArray(raw)) {
    return raw.includes('link');
  }
  return false;
}

/**
 * OAuth 2.0 / OIDC (Google & Apple) and Safe Anti-ATO Account Linking Router (Stage 9.3).
 * Mounted at `/api/v1/auth/oauth`.
 */
export function createAuthOAuthRouter(options: AuthOAuthRouterOptions): Router {
  const router = Router();
  const {
    env,
    iamRepo,
    authRepo,
    cryptoService,
    issueSession,
    issueMfaChallenge,
    requireAuth,
    requireStepUp,
  } = options;

  const preAuthIpRateLimiter = options.preAuthIpRateLimiter ?? passthroughMiddleware;
  const apiRateLimiter = options.apiRateLimiter ?? passthroughMiddleware;
  const providers = options.oauthProviders ?? createDefaultOAuthProviders(env);
  const rateLimits = options.rateLimits ?? resolveIamRateLimitSettings();

  const oauthStartLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.oauthStartIp),
      keyFn: (req) => `oauth:start:ip:${extractClientIp(req)}`,
    },
  ]);

  const oauthCallbackLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.oauthCallbackIp),
      keyFn: (req) => `oauth:callback:ip:${extractClientIp(req)}`,
    },
  ]);

  const requireAuthIfLinkMode: RequestHandler = (req, res, next) => {
    const isLinkFlow =
      queryParamIndicatesLink(req.query['flow']) || queryParamIndicatesLink(req.query['mode']);
    if (!isLinkFlow) {
      next();
      return;
    }

    preAuthIpRateLimiter(req, res, (preAuthErr) => {
      if (preAuthErr !== undefined) {
        next(preAuthErr);
        return;
      }
      requireAuth(req, res, next);
    });
  };

  // ===========================================================================
  // GET /api/v1/auth/oauth/identities — Active Linked Providers & Password Info
  // ===========================================================================
  router.get(
    '/identities',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const [user, identities, passkeys] = await Promise.all([
        iamRepo.findUserById(req.auth.userId),
        iamRepo.listActiveIdentitiesByUser(req.auth.userId),
        iamRepo.listActivePasskeysByUser(req.auth.userId),
      ]);

      if (user === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      res.status(200).json({
        identities: identities.map(serializeIdentity),
        has_password: user.passwordHash !== null,
        passkey_count: passkeys.length,
      });
    }),
  );

  // ===========================================================================
  // GET /api/v1/auth/oauth/:provider/start — Initiate Authorization Code + PKCE
  // ===========================================================================
  router.get(
    '/:provider/start',
    oauthStartLimiter,
    requireAuthIfLinkMode,
    asyncHandler(async (req, res) => {
      const provider = parseProviderParam(req.params['provider']);
      const providerClient = resolveConfiguredProvider(providers, provider);
      const query = parseWithSchema(startQuerySchema, req.query);
      const flowType: 'login' | 'link' = query.flow ?? query.mode ?? 'login';

      let initiatingUserId: string | null = null;
      if (flowType === 'link') {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        initiatingUserId = req.auth.userId;
      }

      const redirectUri = resolveAllowedRedirectUri(
        query.redirect_uri,
        providerClient.redirectUri,
        env,
      );

      const state = generateOAuthState();
      const nonce = generateOAuthNonce();
      const pkce = generatePkcePair();

      const stateHash = cryptoService.hashSecret(state, 'oauth_state');
      const nonceHash = cryptoService.hashSecret(nonce, 'oauth_nonce');
      const aad = buildPkceAad(provider, flowType, stateHash, initiatingUserId);
      const codeVerifierEncrypted = cryptoService.encrypt(
        JSON.stringify({ v: pkce.codeVerifier, n: nonce } satisfies EncryptedPkcePayload),
        aad,
      );

      const expiresAt = new Date(
        Date.now() + IAM_OAUTH_STATE_TTL_SECONDS * 1_000,
      ).toISOString();

      await iamRepo.createOAuthPkceState({
        provider,
        stateHash,
        nonceHash,
        codeVerifierEncrypted,
        redirectUri,
        flowType,
        initiatingUserId,
        expiresAt,
      });

      const authorizationUrl = providerClient.buildAuthorizationUrl({
        state,
        nonce,
        codeChallenge: pkce.codeChallenge,
        redirectUri,
      });

      res.status(200).json({
        provider,
        authorization_url: authorizationUrl,
        state,
        expires_in: IAM_OAUTH_STATE_TTL_SECONDS,
      });
    }),
  );

  // ===========================================================================
  // POST /api/v1/auth/oauth/:provider/callback — Login / Signup with Anti-ATO
  // ===========================================================================
  router.post(
    '/:provider/callback',
    oauthCallbackLimiter,
    asyncHandler(async (req, res) => {
      const provider = parseProviderParam(req.params['provider']);
      const providerClient = resolveConfiguredProvider(providers, provider);
      const payload = parseWithSchema(callbackBodySchema, req.body);

      const stateHash = cryptoService.hashSecret(payload.state, 'oauth_state');
      const pkceState = await iamRepo.consumeOAuthPkceState({
        provider,
        stateHash,
        flowType: 'login',
      });

      if (pkceState === null) {
        throw new HttpError(
          400,
          IAM_ERROR_CODES.INVALID_OAUTH_STATE,
          'Invalid, expired, or already used OAuth state',
        );
      }

      const { codeVerifier, nonce } = decryptPkcePayload({
        cryptoService,
        encrypted: pkceState.codeVerifierEncrypted,
        expectedNonceHash: pkceState.nonceHash,
        aad: buildPkceAad(provider, 'login', stateHash, null),
      });

      const { idToken } = await providerClient.exchangeCodeForIdToken({
        code: payload.code,
        codeVerifier,
        redirectUri: pkceState.redirectUri,
      });

      const identity = await providerClient.verifyIdToken({
        idToken,
        expectedNonce: nonce,
      });

      if (identity.emailVerified !== true) {
        throw new HttpError(
          403,
          IAM_ERROR_CODES.OAUTH_EMAIL_NOT_VERIFIED,
          'OAuth provider email address is not verified',
        );
      }

      const normalizedEmail = identity.email.trim().toLowerCase();
      const ipHash = hashClientIp(extractClientIp(req));
      const existingIdentity = await iamRepo.findActiveIdentityByProviderSubject(
        provider,
        identity.providerUserId,
      );

      // Case 1: Existing linked `(provider, sub)` — authenticate returning user
      if (existingIdentity !== null) {
        const user = await iamRepo.findUserById(existingIdentity.userId);
        if (user === null) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Account not found');
        }

        const mfaOverview = await iamRepo.getMfaOverview(user.id);
        if (mfaOverview.totpEnabled || mfaOverview.emailEnabled) {
          const challenge = await issueMfaChallenge({
            userId: user.id,
            tokenVersion: user.tokenVersion,
            availableMethods: mfaOverview.availableMethods,
          });
          res.status(200).json(challenge);
          return;
        }

        const issued = await issueSession(req, res, {
          userId: user.id,
          email: user.email,
          tokenVersion: user.tokenVersion,
          stepUpVerifiedAtSeconds: Math.floor(Date.now() / 1_000),
        });

        await iamRepo.appendAuditLog({
          userId: user.id,
          action: 'OAUTH_LOGIN',
          ipHash,
        });

        res.status(200).json({
          access_token: issued.accessToken,
          token_type: 'Bearer',
          expires_in: issued.expiresIn,
          is_new_user: false,
          provider,
          user: {
            id: user.id,
            email: user.email,
            display_name: user.displayName,
          },
        });
        return;
      }

      // Case 2 (fast check when authRepo provided): NEVER silently link existing local email!
      if (authRepo !== undefined) {
        const existingLocalUser = await authRepo.findUserByEmail(normalizedEmail);
        if (existingLocalUser !== null) {
          throw new HttpError(
            409,
            IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED,
            'An account with this email already exists; sign in and explicitly link this provider via POST /api/v1/auth/oauth/:provider/link',
          );
        }
      }

      // Case 3 (atomic DB check + signup):
      // - Rejects existing email collision with 409 ACCOUNT_LINK_REQUIRED (Anti-ATO)
      // - Enforces ALLOW_PUBLIC_REGISTRATION gate
      // - Atomically creates passwordless user + Personal HQ OWNER workspace + identity + OAUTH_LOGIN audit log
      const displayName = resolveOAuthDisplayName(
        payload.display_name,
        identity.displayName,
        normalizedEmail,
      );

      const registered = await iamRepo.registerOAuthUserWithPersonalWorkspace({
        provider,
        providerUserId: identity.providerUserId,
        email: normalizedEmail,
        emailVerified: true,
        displayName,
        allowPublicRegistration: env.ALLOW_PUBLIC_REGISTRATION,
        ipHash,
      });

      const issued = await issueSession(req, res, {
        userId: registered.user.id,
        email: registered.user.email,
        tokenVersion: registered.user.tokenVersion,
        stepUpVerifiedAtSeconds: Math.floor(Date.now() / 1_000),
      });

      res.status(201).json({
        access_token: issued.accessToken,
        token_type: 'Bearer',
        expires_in: issued.expiresIn,
        is_new_user: true,
        provider,
        user: {
          id: registered.user.id,
          email: registered.user.email,
          display_name: registered.user.displayName,
          created_at: registered.user.createdAt,
        },
        default_workspace: {
          id: registered.defaultWorkspace.id,
          name: registered.defaultWorkspace.name,
          type: registered.defaultWorkspace.type,
          default_currency: registered.defaultWorkspace.defaultCurrency,
          role: registered.defaultWorkspace.role,
        },
      });
    }),
  );

  // ===========================================================================
  // POST /api/v1/auth/oauth/:provider/link — Explicit Authenticated Account Link
  // ===========================================================================
  router.post(
    '/:provider/link',
    oauthCallbackLimiter,
    preAuthIpRateLimiter,
    requireAuth,
    requireStepUp,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const provider = parseProviderParam(req.params['provider']);
      const providerClient = resolveConfiguredProvider(providers, provider);
      const payload = parseWithSchema(linkBodySchema, req.body);

      const stateHash = cryptoService.hashSecret(payload.state, 'oauth_state');
      const pkceState = await iamRepo.consumeOAuthPkceState({
        provider,
        stateHash,
        flowType: 'link',
        expectedUserId: req.auth.userId,
      });

      if (pkceState === null) {
        throw new HttpError(
          400,
          IAM_ERROR_CODES.INVALID_OAUTH_STATE,
          'Invalid, expired, or already used OAuth link state',
        );
      }

      const { codeVerifier, nonce } = decryptPkcePayload({
        cryptoService,
        encrypted: pkceState.codeVerifierEncrypted,
        expectedNonceHash: pkceState.nonceHash,
        aad: buildPkceAad(provider, 'link', stateHash, req.auth.userId),
      });

      const { idToken } = await providerClient.exchangeCodeForIdToken({
        code: payload.code,
        codeVerifier,
        redirectUri: pkceState.redirectUri,
      });

      const identity = await providerClient.verifyIdToken({
        idToken,
        expectedNonce: nonce,
      });

      if (identity.emailVerified !== true) {
        throw new HttpError(
          403,
          IAM_ERROR_CODES.OAUTH_EMAIL_NOT_VERIFIED,
          'OAuth provider email address is not verified',
        );
      }

      const linked = await iamRepo.linkOAuthIdentity({
        userId: req.auth.userId,
        provider,
        providerUserId: identity.providerUserId,
        email: identity.email.trim().toLowerCase(),
        emailVerified: true,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        linked: true,
        identity: serializeIdentity(linked),
      });
    }),
  );

  // ===========================================================================
  // DELETE /api/v1/auth/oauth/:provider/unlink — Safe Unlink (Anti-Lockout)
  // ===========================================================================
  router.delete(
    '/:provider/unlink',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    requireStepUp,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const provider = parseProviderParam(req.params['provider']);

      await iamRepo.unlinkOAuthIdentity({
        userId: req.auth.userId,
        provider,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        unlinked: true,
        provider,
      });
    }),
  );

  return router;
}
