import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { loadEnv, parseCorsOrigins, type Env } from './config/env';
import { getPool } from './db/pool';
import {
  resolveIamRateLimitSettings,
  type IamRateLimitOverrides,
} from './domain/iam-errors';
import type { OpenFinanceProvider } from './domain/open-finance';
import { HttpError } from './http/errors';
import { logger } from './logging/logger';
import { createAuthMiddleware } from './middleware/auth';
import {
  createRateLimitMiddleware,
  extractClientIp,
  resolveRateLimitSettings,
  SlidingWindowRateLimiter,
  type RateLimitOverrides,
} from './middleware/rate-limit';
import { createIamSessionService, requireStepUp } from './middleware/step-up';
import type {
  MfaEmailSender,
  OAuthProvider,
  SecurityAlertHook,
} from './repositories/m8-iam-types';
import { createPgM1Repositories } from './repositories/pg-m1-repository';
import type { M1Repositories } from './repositories/types';
import { createAccountsRouter } from './routes/accounts';
import { createAuthRouter } from './routes/auth';
import { createAuthMfaRouter } from './routes/auth-mfa';
import { createAuthOAuthRouter } from './routes/auth-oauth';
import { createAuthPasskeysRouter } from './routes/auth-passkeys';
import { createAuthSessionsRouter } from './routes/auth-sessions';
import { createBucketsRouter } from './routes/buckets';
import { createCardsRouter } from './routes/cards';
import { createCollaborationRouter } from './routes/collaboration';
import { createControlRouter } from './routes/control';
import { createFamiliesRouter } from './routes/families';
import { createForecastRouter } from './routes/forecast';
import { createGoalsRouter } from './routes/goals';
import { createHealthRouter, type DatabaseHealthCheck } from './routes/health';
import { createImportsRouter } from './routes/imports';
import { createMeRouter } from './routes/me';
import { createNotesRouter } from './routes/notes';
import {
  createOpenFinanceRouter,
  createOpenFinanceWebhookRouter,
  type OpenFinanceRateLimitOverrides,
} from './routes/open-finance';
import { createReconciliationRouter } from './routes/reconciliation';
import { createTransactionsRouter } from './routes/transactions';
import { createWorkspacesRouter } from './routes/workspaces';
import { createIamCryptoService } from './security/crypto.service';
import type { OAuthProviderClient } from './security/oauth-oidc';
import {
  createDefaultOpenFinanceProviders,
  type OpenFinanceAggregatorClient,
} from './security/open-finance-provider';

export interface CreateAppOptions {
  readonly env?: Env;
  readonly checkDb?: DatabaseHealthCheck;
  readonly repositories?: M1Repositories;
  readonly rateLimits?: RateLimitOverrides;
  readonly iamRateLimits?: IamRateLimitOverrides;
  readonly oauthProviders?: Partial<Record<OAuthProvider, OAuthProviderClient>>;
  readonly openFinanceProviders?: Partial<Record<OpenFinanceProvider, OpenFinanceAggregatorClient>>;
  readonly openFinanceRateLimits?: OpenFinanceRateLimitOverrides;
  readonly securityAlertHook?: SecurityAlertHook;
  readonly mfaEmailSender?: MfaEmailSender;
  readonly nowProvider?: () => Date;
}

interface HttpBodyParserError extends Error {
  readonly status?: number;
  readonly statusCode?: number;
  readonly type?: string;
}

function isMalformedJsonError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const parserErr = err as HttpBodyParserError;
  if (parserErr.type === 'entity.parse.failed') {
    return true;
  }
  const status = parserErr.status ?? parserErr.statusCode;
  return err instanceof SyntaxError && status === 400;
}

function isPayloadTooLargeError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const parserErr = err as HttpBodyParserError;
  const status = parserErr.status ?? parserErr.statusCode;
  return parserErr.type === 'entity.too.large' || status === 413;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const env = options.env ?? loadEnv();
  const repositories = options.repositories ?? createPgM1Repositories(getPool);
  const rateLimits = resolveRateLimitSettings(options.rateLimits);
  const app = express();

  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: parseCorsOrigins(env.CORS_ORIGIN),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
      exposedHeaders: ['Idempotency-Replayed'],
    }),
  );
  // Prevent browsers and intermediate proxies from caching sensitive financial API responses
  app.use('/api/v1', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  // Protected route middleware chain:
  // 1. Pre-auth IP limiter prevents unauthenticated / revoked-JWT DB pool floods (QG-SEC-022)
  // 2. HS256 JWT + live token_version check (`requireAuth`)
  // 3. Per-user authenticated API rate limiter (`120/1m`)
  const preAuthIpRateLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.preAuthIp),
      keyFn: (req) => `api:preauth:ip:${extractClientIp(req)}`,
    },
  ]);
  const iamCryptoService = createIamCryptoService(env.IAM_ENCRYPTION_KEY);
  const iamRateLimits = resolveIamRateLimitSettings(options.iamRateLimits);
  const iamSessionService = createIamSessionService({
    env,
    iamRepo: repositories.iam,
    cryptoService: iamCryptoService,
    securityAlertHook: options.securityAlertHook,
    nowProvider: options.nowProvider,
  });
  const requireAuth = createAuthMiddleware({
    env,
    authRepo: repositories.auth,
    iamRepo: repositories.iam,
    nowProvider: options.nowProvider,
  });
  const stepUpGuard = requireStepUp(env.IAM_STEP_UP_MAX_AGE_SECONDS, {
    iamRepo: repositories.iam,
    nowProvider: options.nowProvider,
  });
  const apiRateLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.api),
      keyFn: (req) => `api:user:${req.auth?.userId ?? extractClientIp(req)}`,
    },
  ]);

  const openFinanceProviders =
    options.openFinanceProviders ?? createDefaultOpenFinanceProviders(env);

  // Phase 5 (Stage 10) Open Finance signed webhooks:
  // Mounted BEFORE global express.json() so HMAC-SHA256 verification runs over exact raw bytes.
  app.use(
    '/api/v1/open-finance/webhooks',
    express.raw({ type: ['application/json', 'application/*+json'], limit: '256kb' }),
    createOpenFinanceWebhookRouter({
      env,
      openFinanceRepo: repositories.openFinance,
      providers: openFinanceProviders,
      rateLimits: options.openFinanceRateLimits,
      nowProvider: options.nowProvider,
    }),
  );

  // Scoped 768kb JSON body limit ONLY for authenticated bank statement imports (QG-SEC-034):
  // Mounted BEFORE the strict global 100kb JSON parser, gated behind preAuthIpRateLimiter -> requireAuth -> apiRateLimiter
  // so unauthenticated requests never allocate a 768kb body buffer while all non-import routes keep the 100kb cap.
  app.use(
    '/api/v1/imports',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    express.json({ limit: '768kb' }),
    createImportsRouter({ importsRepo: repositories.imports }),
  );

  app.use(express.json({ limit: '100kb' }));

  // Public health probes (M0)
  app.use(createHealthRouter({ checkDb: options.checkDb }));

  // Stage 9 Enterprise IAM sub-routers (9.3 OAuth/OIDC, 9.4 MFA & Passkeys, 9.2 Sessions & Step-Up)
  // Mounted under /api/v1/auth before the base auth router so nested paths resolve deterministically.
  app.use(
    '/api/v1/auth/oauth',
    createAuthOAuthRouter({
      env,
      iamRepo: repositories.iam,
      authRepo: repositories.auth,
      cryptoService: iamCryptoService,
      issueSession: iamSessionService.issueSession,
      issueMfaChallenge: iamSessionService.issueMfaChallenge,
      requireAuth,
      requireStepUp: stepUpGuard,
      preAuthIpRateLimiter,
      apiRateLimiter,
      oauthProviders: options.oauthProviders,
      rateLimits: iamRateLimits,
    }),
  );
  app.use(
    '/api/v1/auth/mfa',
    createAuthMfaRouter({
      env,
      iamRepo: repositories.iam,
      cryptoService: iamCryptoService,
      issueSession: iamSessionService.issueSession,
      requireAuth,
      requireStepUp: stepUpGuard,
      preAuthIpRateLimiter,
      apiRateLimiter,
      iamRateLimits,
      mfaEmailSender: options.mfaEmailSender,
    }),
  );
  app.use(
    '/api/v1/auth/passkeys',
    createAuthPasskeysRouter({
      env,
      iamRepo: repositories.iam,
      authRepo: repositories.auth,
      cryptoService: iamCryptoService,
      issueSession: iamSessionService.issueSession,
      requireAuth,
      requireStepUp: stepUpGuard,
      preAuthIpRateLimiter,
      apiRateLimiter,
      iamRateLimits,
    }),
  );
  app.use(
    '/api/v1/auth',
    createAuthSessionsRouter({
      env,
      iamRepo: repositories.iam,
      cryptoService: iamCryptoService,
      sessionService: iamSessionService,
      preAuthIpRateLimiter,
      requireAuth,
      apiRateLimiter,
      iamRateLimits: options.iamRateLimits,
      nowProvider: options.nowProvider,
    }),
  );

  // M1/Wave 2/Stage 9.2 Authentication routes:
  // - /register, /login: public, pre-KDF rate-limited, issues session + HttpOnly refresh cookie
  // - /password, /logout: protected by preAuthIpRateLimiter -> requireAuth (+ Step-Up on /password)
  app.use(
    '/api/v1/auth',
    createAuthRouter({
      env,
      authRepo: repositories.auth,
      profileRepo: repositories.profile,
      rateLimits,
      preAuthIpRateLimiter,
      requireAuth,
      apiRateLimiter,
      iamRepo: repositories.iam,
      iamSessionService,
      requireStepUp: stepUpGuard,
      nowProvider: options.nowProvider,
    }),
  );

  app.use(
    '/api/v1/me',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createMeRouter({ profileRepo: repositories.profile }),
  );
  app.use(
    '/api/v1/control',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createControlRouter({ ledgerMetadataRepo: repositories.phase3a.ledgerMetadata }),
  );
  // Shared invite create/accept rate limiters across /workspaces and /families (QG-SEC-036)
  const sharedInviteCreateLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.inviteCreate),
      keyFn: (req) => `invite:create:user:${req.auth?.userId ?? 'anonymous'}`,
    },
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.inviteCreate),
      keyFn: (req) => `invite:create:ip:${extractClientIp(req)}`,
    },
  ]);
  const sharedInviteAcceptLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.inviteAccept),
      keyFn: (req) => `invite:accept:user:${req.auth?.userId ?? 'anonymous'}`,
    },
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.inviteAccept),
      keyFn: (req) => `invite:accept:ip:${extractClientIp(req)}`,
    },
  ]);

  app.use(
    '/api/v1/families',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createFamiliesRouter({
      familyRepo: repositories.family,
      familyWizardRepo: repositories.phase3a.families,
      rateLimits,
      inviteCreateLimiter: sharedInviteCreateLimiter,
      inviteAcceptLimiter: sharedInviteAcceptLimiter,
      requireStepUp: stepUpGuard,
    }),
  );
  app.use(
    '/api/v1/notes',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createNotesRouter({
      notesRepo: repositories.phase3a.notes,
      collaborationRepo: repositories.collaboration,
    }),
  );
  app.use(
    '/api/v1/collaboration',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createCollaborationRouter({ collaborationRepo: repositories.collaboration }),
  );

  app.use(
    '/api/v1/workspaces',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createWorkspacesRouter({
      workspacesRepo: repositories.workspaces,
      familyRepo: repositories.family,
      rateLimits,
      inviteCreateLimiter: sharedInviteCreateLimiter,
      inviteAcceptLimiter: sharedInviteAcceptLimiter,
    }),
  );
  app.use(
    '/api/v1/accounts',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createAccountsRouter({ accountsRepo: repositories.accounts }),
  );
  app.use(
    '/api/v1/transactions',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createTransactionsRouter({ ledgerRepo: repositories.ledger }),
  );
  app.use(
    '/api/v1/cards',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createCardsRouter({
      cardsRepo: repositories.cards,
      phase3bRepo: repositories.phase3b,
    }),
  );
  app.use(
    '/api/v1/forecast',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createForecastRouter({ forecastRepo: repositories.forecast }),
  );
  app.use(
    '/api/v1/buckets',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createBucketsRouter({ bucketsRepo: repositories.buckets }),
  );
  app.use(
    '/api/v1/goals',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createGoalsRouter({ goalsRepo: repositories.goals }),
  );
  app.use(
    '/api/v1/open-finance',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createOpenFinanceRouter({
      env,
      openFinanceRepo: repositories.openFinance,
      cryptoService: iamCryptoService,
      requireStepUp: stepUpGuard,
      providers: openFinanceProviders,
      rateLimits: options.openFinanceRateLimits,
      nowProvider: options.nowProvider,
    }),
  );
  app.use(
    '/api/v1/reconciliation',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    createReconciliationRouter({
      reconciliationRepo: repositories.reconciliation,
      nowProvider: options.nowProvider,
    }),
  );

  app.use((_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Route not found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (isMalformedJsonError(err)) {
      res.status(400).json({
        error: 'BAD_REQUEST',
        message: 'Invalid JSON payload',
      });
      return;
    }

    if (isPayloadTooLargeError(err)) {
      res.status(413).json({
        error: 'PAYLOAD_TOO_LARGE',
        message: 'Request payload exceeds maximum allowed size',
      });
      return;
    }

    if (err instanceof HttpError) {
      const payload: Record<string, unknown> = {
        error: err.code,
        message: err.message,
      };
      if (
        err.details !== undefined &&
        err.details.length > 0 &&
        err.status !== 401 &&
        err.status !== 403 &&
        err.status !== 404 &&
        err.status < 500
      ) {
        payload['details'] = err.details;
      }
      res.status(err.status).json(payload);
      return;
    }

    const message = err instanceof Error ? err.message : 'Unexpected server error';
    logger.error('Unhandled request error', {
      method: _req.method,
      path: _req.path,
      errorName: err instanceof Error ? err.name : 'UnknownError',
      errorMessage: env.NODE_ENV === 'development' ? message : 'Internal server error',
    });
    res.status(500).json({
      error: 'INTERNAL_SERVER_ERROR',
      message: env.NODE_ENV === 'development' ? message : 'Internal server error',
    });
  });

  return app;
}
