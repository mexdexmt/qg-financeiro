import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { Env } from '../config/env';
import {
  DEFAULT_IAM_RATE_LIMITS,
  IAM_BACKUP_CODES_COUNT,
  IAM_EMAIL_MFA_CODE_TTL_SECONDS,
  IAM_EMAIL_MFA_MAX_ATTEMPTS,
  IAM_ERROR_CODES,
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
import type {
  EmailMfaPurpose,
  IamRepository,
  IssueAuthSessionFn,
  MfaEmailSender,
} from '../repositories/m8-iam-types';
import type { UserRecord } from '../repositories/types';
import {
  generateBackupCodes,
  generateNumericCode,
  normalizeBackupCode,
  type IamCryptoService,
  type ScopedChallengeTokenClaims,
} from '../security/crypto.service';
import { signAccessToken, type SignAccessTokenInput } from '../security/jwt';
import {
  buildOtpAuthUri,
  buildTotpSecretAad,
  generateTotpSecret,
  TOTP_DEFAULT_WINDOW_STEPS,
  TOTP_ISSUER,
  verifyTotpCode,
} from '../security/totp';

const emptyBodySchema = z.object({}).strict();

const totpVerifyBodySchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'TOTP code must be a 6-digit numeric string'),
  })
  .strict();

const emailSendBodySchema = z
  .object({
    mfa_challenge_token: z.string().trim().min(1).max(4_096).optional(),
    purpose: z.enum(['login_mfa', 'step_up', 'enable_email_mfa']).optional(),
  })
  .strict();

const emailVerifyBodySchema = z
  .object({
    mfa_challenge_token: z.string().trim().min(1).max(4_096).optional(),
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'Email verification code must be a 6-digit numeric string'),
    purpose: z.enum(['login_mfa', 'step_up', 'enable_email_mfa']).optional(),
  })
  .strict();

const mfaChallengeBodySchema = z
  .object({
    mfa_challenge_token: z.string().trim().min(1).max(4_096).optional(),
    method: z.enum(['totp', 'backup_code', 'email']),
    code: z.string().trim().min(1, 'Verification code is required').max(64),
  })
  .strict();

const SIX_DIGIT_REGEX = /^\d{6}$/;
const NORMALIZED_BACKUP_CODE_REGEX = /^[A-Z0-9]{6,16}$/;

const noopMiddleware: RequestHandler = (_req, _res, next) => {
  next();
};

const defaultMfaEmailSender: MfaEmailSender = () => undefined;

export interface StepUpAccessTokenInput {
  readonly userId: string;
  readonly tokenVersion: number;
  readonly sessionId: string | null;
  readonly stepUpVerifiedAt: number;
}

export interface AuthMfaRouterOptions {
  readonly env: Env;
  readonly iamRepo: IamRepository;
  readonly cryptoService: IamCryptoService;
  readonly issueSession: IssueAuthSessionFn;
  readonly requireAuth: RequestHandler;
  readonly requireStepUp: RequestHandler;
  readonly preAuthIpRateLimiter?: RequestHandler;
  readonly apiRateLimiter?: RequestHandler;
  readonly iamRateLimits?: IamRateLimitSettings;
  readonly rateLimits?: IamRateLimitSettings;
  readonly mfaEmailSender?: MfaEmailSender;
  readonly verifyMfaChallengeToken?: (token: string) => ScopedChallengeTokenClaims;
  readonly issueStepUpToken?: (input: StepUpAccessTokenInput) => string;
}

type ResolvedMfaContext =
  | {
      readonly mode: 'login';
      readonly user: UserRecord;
      readonly claims: ScopedChallengeTokenClaims;
    }
  | {
      readonly mode: 'authenticated';
      readonly user: UserRecord;
      readonly sessionId: string | null;
    };

function getAuthSessionId(auth: Request['auth']): string | null {
  if (auth === undefined) {
    return null;
  }
  const maybeSessionId = (auth as { readonly sessionId?: string | null }).sessionId;
  return typeof maybeSessionId === 'string' && maybeSessionId.length > 0 ? maybeSessionId : null;
}

function runMiddleware(mw: RequestHandler, req: Request, res: Response): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const next = (err?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (err !== undefined && err !== null) {
        reject(err);
        return;
      }
      resolve();
    };

    try {
      const maybePromise = mw(req, res, next) as unknown;
      if (
        maybePromise !== null &&
        typeof maybePromise === 'object' &&
        'catch' in maybePromise &&
        typeof (maybePromise as Promise<unknown>).catch === 'function'
      ) {
        (maybePromise as Promise<unknown>).catch((err: unknown) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      }
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
}

function enforceSlidingLimiter(
  limiter: SlidingWindowRateLimiter,
  key: string,
  res: Response,
): boolean {
  const decision = limiter.consume(key, Date.now());
  if (!decision.allowed) {
    res.setHeader('Retry-After', String(decision.retryAfterSeconds));
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests; please try again later',
    });
    return false;
  }
  return true;
}

export function createAuthMfaRouter(options: AuthMfaRouterOptions): Router {
  const router = Router();
  const {
    env,
    iamRepo,
    cryptoService,
    issueSession,
    requireAuth,
    requireStepUp,
  } = options;

  const preAuthIpRateLimiter = options.preAuthIpRateLimiter ?? noopMiddleware;
  const apiRateLimiter = options.apiRateLimiter ?? noopMiddleware;
  const rateLimits = options.iamRateLimits ?? options.rateLimits ?? DEFAULT_IAM_RATE_LIMITS;
  const mfaEmailSender = options.mfaEmailSender ?? defaultMfaEmailSender;
  const verifyChallengeToken =
    options.verifyMfaChallengeToken ??
    ((token: string) => cryptoService.verifyScopedToken(token, 'mfa_challenge'));

  const issueStepUpAccessToken =
    options.issueStepUpToken ??
    ((input: StepUpAccessTokenInput): string => {
      // Pass optional `sessionId` and `stepUpVerifiedAt` so Stage 9.2 JWT claims (`sid`, `suat`)
      // are embedded seamlessly while staying type-compatible during parallel Stage 9 execution.
      const signInput = {
        userId: input.userId,
        tokenVersion: input.tokenVersion,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
        ...(input.sessionId !== null ? { sessionId: input.sessionId } : {}),
        stepUpVerifiedAt: input.stepUpVerifiedAt,
      } as SignAccessTokenInput;
      return signAccessToken(signInput);
    });

  // Pre-auth IP rate limiters
  const mfaVerifyIpMiddleware = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.mfaVerifyIp),
      keyFn: (req) => `mfa:verify:ip:${extractClientIp(req)}`,
    },
  ]);

  const mfaEmailSendIpMiddleware = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.mfaEmailSendIp),
      keyFn: (req) => `mfa:email:send:ip:${extractClientIp(req)}`,
    },
  ]);

  const mfaEmailVerifyIpMiddleware = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.mfaEmailVerifyIp),
      keyFn: (req) => `mfa:email:verify:ip:${extractClientIp(req)}`,
    },
  ]);

  // Per-user rate limiters (shared across routes for the same factor to prevent cross-endpoint bypass)
  const mfaVerifyUserLimiter = new SlidingWindowRateLimiter(rateLimits.mfaVerifyUser);
  const mfaEmailSendUserLimiter = new SlidingWindowRateLimiter(rateLimits.mfaEmailSendUser);
  const mfaEmailVerifyUserLimiter = new SlidingWindowRateLimiter(rateLimits.mfaEmailVerifyUser);

  async function resolveMfaContext(
    req: Request,
    res: Response,
    mfaChallengeToken: string | undefined,
  ): Promise<ResolvedMfaContext> {
    if (mfaChallengeToken !== undefined) {
      let claims: ScopedChallengeTokenClaims;
      try {
        claims = verifyChallengeToken(mfaChallengeToken);
      } catch {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED,
          'MFA challenge token is invalid or expired',
        );
      }

      const user = await iamRepo.findUserById(claims.sub);
      if (user === null || user.tokenVersion !== claims.ver) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED,
          'MFA challenge token is no longer valid',
        );
      }

      return { mode: 'login', user, claims };
    }

    await runMiddleware(requireAuth, req, res);
    if (req.auth === undefined) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const user = await iamRepo.findUserById(req.auth.userId);
    if (user === null) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    return {
      mode: 'authenticated',
      user,
      sessionId: getAuthSessionId(req.auth),
    };
  }

  async function completeLoginChallenge(
    req: Request,
    res: Response,
    user: UserRecord,
    claims: ScopedChallengeTokenClaims,
    ipHash: string | null,
  ): Promise<void> {
    const consumed = await iamRepo.consumeChallengeById({
      id: claims.jti,
      purpose: 'mfa_login_challenge',
      expectedUserId: user.id,
      nowIso: new Date(Date.now()).toISOString(),
    });
    if (consumed === null) {
      throw new HttpError(
        401,
        IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED,
        'MFA challenge has expired or was already used',
      );
    }

    await iamRepo.appendAuditLog({
      userId: user.id,
      action: 'MFA_CHALLENGE_PASSED',
      ipHash,
    });

    const nowSeconds = Math.floor(Date.now() / 1_000);
    const issued = await issueSession(req, res, {
      userId: user.id,
      email: user.email,
      tokenVersion: user.tokenVersion,
      stepUpVerifiedAtSeconds: nowSeconds,
    });

    res.status(200).json({
      access_token: issued.accessToken,
      token_type: 'Bearer',
      expires_in: issued.expiresIn,
      user: {
        id: user.id,
        email: user.email,
        display_name: user.displayName,
      },
    });
  }

  async function completeAuthenticatedStepUp(
    res: Response,
    user: UserRecord,
    sessionId: string | null,
    ipHash: string | null,
  ): Promise<void> {
    const nowSeconds = Math.floor(Date.now() / 1_000);
    const verifiedAtIso = new Date(nowSeconds * 1_000).toISOString();

    if (sessionId !== null) {
      const updated = await iamRepo.updateSessionStepUp({
        sessionId,
        userId: user.id,
        verifiedAtIso,
        ipHash,
      });
      if (!updated) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Session is no longer active');
      }
    } else {
      await iamRepo.appendAuditLog({
        userId: user.id,
        action: 'STEP_UP_VERIFIED',
        ipHash,
      });
    }

    await iamRepo.appendAuditLog({
      userId: user.id,
      action: 'MFA_CHALLENGE_PASSED',
      ipHash,
    });

    const accessToken = issueStepUpAccessToken({
      userId: user.id,
      tokenVersion: user.tokenVersion,
      sessionId,
      stepUpVerifiedAt: nowSeconds,
    });

    res.status(200).json({
      step_up_verified: true,
      step_up_expires_in: env.IAM_STEP_UP_MAX_AGE_SECONDS,
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: env.JWT_ACCESS_TTL_SECONDS,
    });
  }

  // --------------------------------------------------------------------------
  // GET /api/v1/auth/mfa/status
  // --------------------------------------------------------------------------
  router.get(
    '/status',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const [overview, passkeys] = await Promise.all([
        iamRepo.getMfaOverview(req.auth.userId),
        iamRepo.listActivePasskeysByUser(req.auth.userId),
      ]);

      res.status(200).json({
        totp_enabled: overview.totpEnabled,
        email_enabled: overview.emailEnabled,
        email_fallback_enabled: overview.emailEnabled || overview.totpEnabled,
        backup_codes_remaining: overview.backupCodesRemaining,
        totp_verified_at: overview.totpVerifiedAt,
        passkeys_count: passkeys.length,
        available_methods: overview.availableMethods,
      });
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/mfa/totp/setup
  // --------------------------------------------------------------------------
  router.post(
    '/totp/setup',
    preAuthIpRateLimiter,
    requireAuth,
    requireStepUp,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      parseWithSchema(emptyBodySchema, req.body ?? {});

      const user = await iamRepo.findUserById(req.auth.userId);
      if (user === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const secretBase32 = generateTotpSecret();
      const secretEncrypted = cryptoService.encrypt(
        secretBase32,
        buildTotpSecretAad(user.id),
      );

      await iamRepo.upsertPendingTotpMethod({
        userId: user.id,
        secretEncrypted,
      });

      const otpauthUrl = buildOtpAuthUri({
        secretBase32,
        accountEmail: user.email,
        issuer: TOTP_ISSUER,
      });

      res.status(200).json({
        secret: secretBase32,
        manual_secret: secretBase32,
        otpauth_url: otpauthUrl,
        issuer: TOTP_ISSUER,
      });
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/mfa/totp/verify
  // --------------------------------------------------------------------------
  router.post(
    '/totp/verify',
    preAuthIpRateLimiter,
    mfaVerifyIpMiddleware,
    requireAuth,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      if (!enforceSlidingLimiter(mfaVerifyUserLimiter, `mfa:verify:user:${req.auth.userId}`, res)) {
        return;
      }

      const payload = parseWithSchema(totpVerifyBodySchema, req.body);
      const ipHash = hashClientIp(extractClientIp(req));

      const method = await iamRepo.getActiveMfaMethod(req.auth.userId, 'totp');
      if (method === null || method.secretEncrypted === null) {
        throw new HttpError(404, IAM_ERROR_CODES.MFA_NOT_ENABLED, 'No pending TOTP setup found');
      }
      if (method.enabled) {
        throw new HttpError(
          409,
          IAM_ERROR_CODES.MFA_ALREADY_ENABLED,
          'TOTP MFA is already enabled',
        );
      }

      const secretBase32 = cryptoService.decrypt(
        method.secretEncrypted,
        buildTotpSecretAad(req.auth.userId),
      );

      const verification = verifyTotpCode({
        secretBase32,
        code: payload.code,
        windowSteps: TOTP_DEFAULT_WINDOW_STEPS,
      });

      if (!verification.valid || verification.matchedStep === null) {
        await iamRepo.appendAuditLog({
          userId: req.auth.userId,
          action: 'MFA_CHALLENGE_FAILED',
          ipHash,
        });
        throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid verification code');
      }

      const backupCodes = generateBackupCodes(IAM_BACKUP_CODES_COUNT);
      const backupCodeHashes = backupCodes.map((code) =>
        cryptoService.hashSecret(normalizeBackupCode(code), 'backup_code'),
      );

      await iamRepo.activateTotpAndReplaceBackupCodes({
        userId: req.auth.userId,
        matchedStep: verification.matchedStep,
        backupCodeHashes,
        ipHash,
      });

      res.status(200).json({
        enabled: true,
        totp_enabled: true,
        backup_codes: backupCodes,
      });
    }),
  );

  // --------------------------------------------------------------------------
  // DELETE /api/v1/auth/mfa/totp
  // --------------------------------------------------------------------------
  router.delete(
    '/totp',
    preAuthIpRateLimiter,
    requireAuth,
    requireStepUp,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const ipHash = hashClientIp(extractClientIp(req));
      const disabled = await iamRepo.disableMfaMethod({
        userId: req.auth.userId,
        type: 'totp',
        ipHash,
      });

      if (!disabled) {
        throw new HttpError(404, IAM_ERROR_CODES.MFA_NOT_ENABLED, 'TOTP MFA is not enabled');
      }

      res.status(200).json({
        enabled: false,
        totp_enabled: false,
      });
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/mfa/backup-codes/regenerate
  // --------------------------------------------------------------------------
  router.post(
    '/backup-codes/regenerate',
    preAuthIpRateLimiter,
    requireAuth,
    requireStepUp,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      parseWithSchema(emptyBodySchema, req.body ?? {});

      const method = await iamRepo.getActiveMfaMethod(req.auth.userId, 'totp');
      if (method === null || !method.enabled) {
        throw new HttpError(
          404,
          IAM_ERROR_CODES.MFA_NOT_ENABLED,
          'TOTP MFA must be enabled before regenerating backup codes',
        );
      }

      const backupCodes = generateBackupCodes(IAM_BACKUP_CODES_COUNT);
      const backupCodeHashes = backupCodes.map((code) =>
        cryptoService.hashSecret(normalizeBackupCode(code), 'backup_code'),
      );

      await iamRepo.replaceBackupCodes({
        userId: req.auth.userId,
        backupCodeHashes,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        backup_codes: backupCodes,
      });
    }),
  );

  // --------------------------------------------------------------------------
  // DELETE /api/v1/auth/mfa/email
  // --------------------------------------------------------------------------
  router.delete(
    '/email',
    preAuthIpRateLimiter,
    requireAuth,
    requireStepUp,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const disabled = await iamRepo.disableMfaMethod({
        userId: req.auth.userId,
        type: 'email',
        ipHash: hashClientIp(extractClientIp(req)),
      });

      if (!disabled) {
        throw new HttpError(404, IAM_ERROR_CODES.MFA_NOT_ENABLED, 'Email MFA is not enabled');
      }

      res.status(200).json({
        email_enabled: false,
      });
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/mfa/email/send
  // --------------------------------------------------------------------------
  router.post(
    '/email/send',
    preAuthIpRateLimiter,
    mfaEmailSendIpMiddleware,
    asyncHandler(async (req, res) => {
      const payload = parseWithSchema(emailSendBodySchema, req.body ?? {});
      const context = await resolveMfaContext(req, res, payload.mfa_challenge_token);

      if (
        !enforceSlidingLimiter(
          mfaEmailSendUserLimiter,
          `mfa:email:send:user:${context.user.id}`,
          res,
        )
      ) {
        return;
      }

      let purpose: EmailMfaPurpose;
      if (context.mode === 'login') {
        if (payload.purpose !== undefined && payload.purpose !== 'login_mfa') {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Login MFA email send requires purpose "login_mfa"',
          );
        }
        if (
          context.claims.methods !== undefined &&
          !context.claims.methods.includes('email')
        ) {
          throw new HttpError(
            403,
            IAM_ERROR_CODES.MFA_NOT_ENABLED,
            'Email fallback is not available for this MFA challenge',
          );
        }
        purpose = 'login_mfa';
      } else {
        if (payload.purpose === 'login_mfa') {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Authenticated email send cannot use purpose "login_mfa"',
          );
        }
        purpose = payload.purpose ?? 'step_up';
      }

      const code = generateNumericCode(6);
      const codeHash = cryptoService.hashSecret(code, 'email_code');
      const expiresAt = new Date(
        Date.now() + IAM_EMAIL_MFA_CODE_TTL_SECONDS * 1_000,
      ).toISOString();
      const ipHash = hashClientIp(extractClientIp(req));

      await iamRepo.createEmailMfaCode({
        userId: context.user.id,
        codeHash,
        purpose,
        expiresAt,
        ipHash,
      });

      await mfaEmailSender({
        userId: context.user.id,
        email: context.user.email,
        code,
        purpose,
        expiresInSeconds: IAM_EMAIL_MFA_CODE_TTL_SECONDS,
      });

      res.status(200).json({
        sent: true,
        expires_in: IAM_EMAIL_MFA_CODE_TTL_SECONDS,
      });
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/mfa/email/verify
  // --------------------------------------------------------------------------
  router.post(
    '/email/verify',
    preAuthIpRateLimiter,
    mfaEmailVerifyIpMiddleware,
    asyncHandler(async (req, res) => {
      const payload = parseWithSchema(emailVerifyBodySchema, req.body);
      const context = await resolveMfaContext(req, res, payload.mfa_challenge_token);

      if (
        !enforceSlidingLimiter(
          mfaEmailVerifyUserLimiter,
          `mfa:email:verify:user:${context.user.id}`,
          res,
        )
      ) {
        return;
      }

      let purpose: EmailMfaPurpose;
      if (context.mode === 'login') {
        if (payload.purpose !== undefined && payload.purpose !== 'login_mfa') {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Login MFA email verify requires purpose "login_mfa"',
          );
        }
        purpose = 'login_mfa';
      } else {
        if (payload.purpose === 'login_mfa') {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Authenticated email verify cannot use purpose "login_mfa"',
          );
        }
        purpose = payload.purpose ?? 'step_up';
      }

      const ipHash = hashClientIp(extractClientIp(req));
      const codeHash = cryptoService.hashSecret(payload.code, 'email_code');
      const outcome = await iamRepo.verifyAndConsumeEmailMfaCode({
        userId: context.user.id,
        purpose,
        codeHash,
        maxAttempts: IAM_EMAIL_MFA_MAX_ATTEMPTS,
        nowIso: new Date(Date.now()).toISOString(),
      });

      if (outcome !== 'valid') {
        await iamRepo.appendAuditLog({
          userId: context.user.id,
          action: 'MFA_CHALLENGE_FAILED',
          ipHash,
        });
        throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid or expired email code');
      }

      if (context.mode === 'login') {
        await completeLoginChallenge(req, res, context.user, context.claims, ipHash);
        return;
      }

      if (purpose === 'enable_email_mfa') {
        await iamRepo.enableEmailMfaMethod({
          userId: context.user.id,
          ipHash,
        });
        await iamRepo.appendAuditLog({
          userId: context.user.id,
          action: 'MFA_CHALLENGE_PASSED',
          ipHash,
        });
        res.status(200).json({ email_enabled: true });
        return;
      }

      await completeAuthenticatedStepUp(res, context.user, context.sessionId, ipHash);
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/mfa/challenge
  // --------------------------------------------------------------------------
  router.post(
    '/challenge',
    preAuthIpRateLimiter,
    mfaVerifyIpMiddleware,
    asyncHandler(async (req, res) => {
      const payload = parseWithSchema(mfaChallengeBodySchema, req.body);
      const context = await resolveMfaContext(req, res, payload.mfa_challenge_token);

      if (
        !enforceSlidingLimiter(
          mfaVerifyUserLimiter,
          `mfa:verify:user:${context.user.id}`,
          res,
        )
      ) {
        return;
      }

      // Prevent bypassing stricter email verification rate limit via /challenge
      if (
        payload.method === 'email' &&
        !enforceSlidingLimiter(
          mfaEmailVerifyUserLimiter,
          `mfa:email:verify:user:${context.user.id}`,
          res,
        )
      ) {
        return;
      }

      const ipHash = hashClientIp(extractClientIp(req));

      if (payload.method === 'totp') {
        const totpMethod = await iamRepo.getActiveMfaMethod(context.user.id, 'totp');
        if (
          totpMethod === null ||
          !totpMethod.enabled ||
          totpMethod.secretEncrypted === null
        ) {
          await iamRepo.appendAuditLog({
            userId: context.user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid verification code');
        }

        const secretBase32 = cryptoService.decrypt(
          totpMethod.secretEncrypted,
          buildTotpSecretAad(context.user.id),
        );

        const verification = verifyTotpCode({
          secretBase32,
          code: payload.code,
          windowSteps: TOTP_DEFAULT_WINDOW_STEPS,
          lastUsedStep: totpMethod.lastUsedStep,
        });

        if (!verification.valid || verification.matchedStep === null) {
          await iamRepo.appendAuditLog({
            userId: context.user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid verification code');
        }

        const recorded = await iamRepo.recordTotpStepUsed({
          userId: context.user.id,
          matchedStep: verification.matchedStep,
        });
        if (!recorded) {
          await iamRepo.appendAuditLog({
            userId: context.user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid verification code');
        }
      } else if (payload.method === 'backup_code') {
        const normalized = normalizeBackupCode(payload.code);
        if (!NORMALIZED_BACKUP_CODE_REGEX.test(normalized)) {
          await iamRepo.appendAuditLog({
            userId: context.user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid backup code');
        }

        const codeHash = cryptoService.hashSecret(normalized, 'backup_code');
        const consumed = await iamRepo.consumeBackupCode({
          userId: context.user.id,
          codeHash,
          ipHash,
        });
        if (!consumed) {
          await iamRepo.appendAuditLog({
            userId: context.user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid backup code');
        }
      } else {
        // method === 'email'
        if (!SIX_DIGIT_REGEX.test(payload.code)) {
          await iamRepo.appendAuditLog({
            userId: context.user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid email code');
        }

        const purpose: EmailMfaPurpose = context.mode === 'login' ? 'login_mfa' : 'step_up';
        const codeHash = cryptoService.hashSecret(payload.code, 'email_code');
        const outcome = await iamRepo.verifyAndConsumeEmailMfaCode({
          userId: context.user.id,
          purpose,
          codeHash,
          maxAttempts: IAM_EMAIL_MFA_MAX_ATTEMPTS,
          nowIso: new Date(Date.now()).toISOString(),
        });
        if (outcome !== 'valid') {
          await iamRepo.appendAuditLog({
            userId: context.user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(
            401,
            IAM_ERROR_CODES.INVALID_MFA_CODE,
            'Invalid or expired email code',
          );
        }
      }

      if (context.mode === 'login') {
        await completeLoginChallenge(req, res, context.user, context.claims, ipHash);
        return;
      }

      await completeAuthenticatedStepUp(res, context.user, context.sessionId, ipHash);
    }),
  );

  return router;
}
