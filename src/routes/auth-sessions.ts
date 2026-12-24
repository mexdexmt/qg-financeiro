import crypto from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { Env } from '../config/env';
import {
  IAM_EMAIL_MFA_MAX_ATTEMPTS,
  IAM_ERROR_CODES,
  resolveIamRateLimitSettings,
  type IamRateLimitOverrides,
} from '../domain/iam-errors';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { parseWithSchema, uuidSchema } from '../http/validation';
import {
  createRateLimitMiddleware,
  extractClientIp,
  SlidingWindowRateLimiter,
} from '../middleware/rate-limit';
import {
  createIamSessionService,
  type IamSessionService,
  type IamSessionServiceOptions,
  type VerifiedMfaChallengeToken,
} from '../middleware/step-up';
import { hashClientIp } from '../repositories/m4-types';
import { REFRESH_COOKIE_NAME, type IamRepository } from '../repositories/m8-iam-types';
import {
  anonymizeClientIp,
  computeDeviceFingerprintHash,
  constantTimeEqualStrings,
  formatDeviceInfo,
  generateOpaqueToken,
  normalizeBackupCode,
  parseCookieHeader,
  type IamCryptoService,
} from '../security/crypto.service';
import { signAccessToken } from '../security/jwt';
import { verifyDummyPassword, verifyPassword } from '../security/password';

export {
  createIamSessionService,
  type IamSessionService,
  type IamSessionServiceOptions,
  type VerifiedMfaChallengeToken,
};

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_PERIOD_SECONDS = 30;
const TOTP_WINDOW_STEPS = 1;

const emptyBodySchema = z.object({}).strict();

const sessionIdParamSchema = z.object({
  sessionId: uuidSchema,
});

const logoutAllBodySchema = z
  .object({
    except_current: z.boolean().optional(),
    include_current: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.except_current !== undefined && data.include_current !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['include_current'],
        message: 'Specify either except_current or include_current, not both',
      });
    }
  });

const stepUpBodySchema = z.discriminatedUnion('method', [
  z
    .object({
      method: z.literal('password'),
      password: z.string().min(1, 'password is required').max(128),
    })
    .strict(),
  z
    .object({
      method: z.literal('totp'),
      code: z.string().trim().regex(/^\d{6}$/, 'Expected a 6-digit TOTP code'),
    })
    .strict(),
  z
    .object({
      method: z.literal('backup_code'),
      code: z.string().trim().min(4, 'code is required').max(32),
    })
    .strict(),
  z
    .object({
      method: z.literal('email'),
      code: z.string().trim().regex(/^\d{6}$/, 'Expected a 6-digit email code'),
    })
    .strict(),
]);

function parseIsoToUnixSeconds(iso: string | null): number | null {
  if (iso === null) {
    return null;
  }
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) {
    return null;
  }
  return Math.floor(parsedMs / 1_000);
}

function decodeBase32Safe(encoded: string): Buffer | null {
  const cleaned = encoded.replace(/[\s\-=]+/g, '').toUpperCase();
  if (cleaned.length === 0) {
    return null;
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx === -1) {
      return null;
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }

  return bytes.length > 0 ? Buffer.from(bytes) : null;
}

function computeTotpCodeForStep(secretBytes: Buffer, step: number): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', secretBytes).update(counterBuf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

function verifyRfc6238Totp(input: {
  readonly secretBase32: string;
  readonly code: string;
  readonly nowMs: number;
  readonly lastUsedStep: number | null;
}): number | null {
  if (!/^\d{6}$/.test(input.code)) {
    return null;
  }
  const secretBytes = decodeBase32Safe(input.secretBase32);
  if (secretBytes === null) {
    return null;
  }

  const currentStep = Math.floor(input.nowMs / 1_000 / TOTP_PERIOD_SECONDS);
  for (let delta = -TOTP_WINDOW_STEPS; delta <= TOTP_WINDOW_STEPS; delta += 1) {
    const candidateStep = currentStep + delta;
    if (candidateStep < 0) {
      continue;
    }
    if (input.lastUsedStep !== null && candidateStep <= input.lastUsedStep) {
      continue;
    }
    const expected = computeTotpCodeForStep(secretBytes, candidateStep);
    if (constantTimeEqualStrings(expected, input.code)) {
      return candidateStep;
    }
  }

  return null;
}

export type StepUpMfaVerifier = (input: {
  readonly userId: string;
  readonly method: 'totp' | 'backup_code' | 'email';
  readonly code: string;
  readonly ipHash: string | null;
}) => Promise<boolean>;

export interface AuthSessionsRouterOptions {
  readonly env: Env;
  readonly iamRepo: IamRepository;
  readonly cryptoService: IamCryptoService;
  readonly sessionService: IamSessionService;
  readonly preAuthIpRateLimiter: RequestHandler;
  readonly requireAuth: RequestHandler;
  readonly apiRateLimiter: RequestHandler;
  readonly iamRateLimits?: IamRateLimitOverrides;
  readonly verifyMfaForStepUp?: StepUpMfaVerifier;
  readonly nowProvider?: () => Date;
}

export function createAuthSessionsRouter(options: AuthSessionsRouterOptions): Router {
  const router = Router();
  const {
    env,
    iamRepo,
    cryptoService,
    sessionService,
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    verifyMfaForStepUp,
  } = options;
  const resolveNow = options.nowProvider ?? (() => new Date());
  const iamLimits = resolveIamRateLimitSettings(options.iamRateLimits);

  const refreshIpLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(iamLimits.refreshIp),
      keyFn: (req) => `auth:refresh:ip:${extractClientIp(req)}`,
    },
  ]);

  const stepUpLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(iamLimits.stepUpUser),
      keyFn: (req) => `auth:stepup:user:${req.auth?.userId ?? 'anonymous'}`,
    },
    {
      limiter: new SlidingWindowRateLimiter(iamLimits.stepUpIp),
      keyFn: (req) => `auth:stepup:ip:${extractClientIp(req)}`,
    },
  ]);

  // =========================================================================
  // POST /api/v1/auth/refresh — Refresh Token Rotation & Reuse Detection
  // =========================================================================
  router.post(
    '/refresh',
    refreshIpLimiter,
    asyncHandler(async (req, res) => {
      if (req.body !== undefined) {
        parseWithSchema(emptyBodySchema, req.body);
      }

      const rawRefreshToken = parseCookieHeader(req.header('cookie'), REFRESH_COOKIE_NAME);
      if (
        rawRefreshToken === null ||
        rawRefreshToken.length < 16 ||
        rawRefreshToken.length > 512
      ) {
        sessionService.clearRefreshCookie(res);
        throw new HttpError(
          401,
          IAM_ERROR_CODES.INVALID_REFRESH_TOKEN,
          'Missing or invalid refresh token',
        );
      }

      const now = resolveNow();
      const nowSeconds = Math.floor(now.getTime() / 1_000);
      const nowIso = new Date(nowSeconds * 1_000).toISOString();

      const expiryBaseSeconds = Math.max(nowSeconds, Math.floor(Date.now() / 1_000));
      const nextExpiresAt = new Date(
        (expiryBaseSeconds + env.IAM_REFRESH_TTL_SECONDS) * 1_000,
      ).toISOString();

      const rawIp = extractClientIp(req);
      const approxIp = anonymizeClientIp(rawIp);
      const ipHash = hashClientIp(rawIp);
      const deviceInfo = formatDeviceInfo(req.header('user-agent'));
      const deviceFingerprintHash = computeDeviceFingerprintHash(deviceInfo, approxIp);

      const currentRefreshTokenHash = cryptoService.hashSecret(rawRefreshToken, 'refresh_token');
      const nextRefreshToken = generateOpaqueToken(32);
      const nextRefreshTokenHash = cryptoService.hashSecret(nextRefreshToken, 'refresh_token');

      const rotationResult = await iamRepo.rotateSessionByRefreshHash({
        currentRefreshTokenHash,
        nextRefreshTokenHash,
        deviceInfo,
        deviceFingerprintHash,
        ipAddress: approxIp,
        ipHash,
        nextExpiresAt,
        nowIso,
      });

      if (rotationResult.status === 'reused') {
        sessionService.clearRefreshCookie(res);
        throw new HttpError(
          401,
          IAM_ERROR_CODES.TOKEN_REUSE_DETECTED,
          'Refresh token reuse detected; all sessions in this token family have been revoked',
        );
      }

      if (rotationResult.status !== 'rotated') {
        sessionService.clearRefreshCookie(res);
        throw new HttpError(
          401,
          IAM_ERROR_CODES.INVALID_REFRESH_TOKEN,
          'Refresh token is invalid or expired',
        );
      }

      // Preserve original step_up_verified_at (refresh MUST NEVER extend the Step-Up window)
      const preservedSuat = parseIsoToUnixSeconds(rotationResult.session.stepUpVerifiedAt);

      const accessToken = signAccessToken({
        userId: rotationResult.user.id,
        tokenVersion: rotationResult.user.tokenVersion,
        sessionId: rotationResult.session.id,
        ...(preservedSuat !== undefined && preservedSuat !== null
          ? { stepUpVerifiedAt: preservedSuat }
          : {}),
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
        nowSeconds,
      });

      sessionService.setRefreshCookie(res, nextRefreshToken);

      res.status(200).json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: env.JWT_ACCESS_TTL_SECONDS,
      });
    }),
  );

  // =========================================================================
  // GET /api/v1/auth/sessions — Active Devices & Sessions Listing
  // =========================================================================
  router.get(
    '/sessions',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const sessions = await iamRepo.listActiveSessions(
        req.auth.userId,
        resolveNow().toISOString(),
      );

      res.status(200).json({
        sessions: sessions.map((session) => ({
          id: session.id,
          device_info: session.deviceInfo,
          ip_address: session.ipAddress,
          created_at: session.createdAt,
          last_used_at: session.lastUsedAt,
          expires_at: session.expiresAt,
          is_current: req.auth?.sessionId !== null && session.id === req.auth?.sessionId,
        })),
      });
    }),
  );

  // =========================================================================
  // DELETE /api/v1/auth/sessions/:sessionId — Individual Device Revocation
  // =========================================================================
  router.delete(
    '/sessions/:sessionId',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { sessionId } = parseWithSchema(sessionIdParamSchema, req.params);
      const ipHash = hashClientIp(extractClientIp(req));

      const revoked = await iamRepo.revokeSessionById({
        sessionId,
        userId: req.auth.userId,
        reason: 'USER_REVOKED',
        ipHash,
      });

      if (!revoked) {
        throw new HttpError(404, IAM_ERROR_CODES.SESSION_NOT_FOUND, 'Session not found');
      }

      if (req.auth.sessionId !== null && req.auth.sessionId === sessionId) {
        sessionService.clearRefreshCookie(res);
      }

      res.status(200).json({
        revoked: true,
        session_id: sessionId,
      });
    }),
  );

  // =========================================================================
  // POST /api/v1/auth/logout-all — Terminate All / All Other Sessions
  // =========================================================================
  router.post(
    '/logout-all',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload =
        req.body !== undefined ? parseWithSchema(logoutAllBodySchema, req.body) : {};

      // Support canonical Spec 09 (`except_current`, default false) and alias (`include_current`)
      let keepCurrent: boolean;
      if (payload.except_current !== undefined) {
        keepCurrent = payload.except_current;
      } else if (payload.include_current !== undefined) {
        keepCurrent = !payload.include_current;
      } else {
        keepCurrent = false;
      }

      const ipHash = hashClientIp(extractClientIp(req));
      const result = await iamRepo.revokeAllUserSessions({
        userId: req.auth.userId,
        exceptSessionId: keepCurrent ? req.auth.sessionId : null,
        reason: 'LOGOUT_ALL',
        bumpTokenVersion: !keepCurrent,
        ipHash,
      });

      if (!keepCurrent) {
        sessionService.clearRefreshCookie(res);
      }

      res.status(200).json({
        revoked_count: result.revokedCount,
        current_session_kept: keepCurrent,
      });
    }),
  );

  // =========================================================================
  // POST /api/v1/auth/step-up — Fresh Re-Authentication for Sensitive Actions
  // =========================================================================
  router.post(
    '/step-up',
    preAuthIpRateLimiter,
    requireAuth,
    stepUpLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(stepUpBodySchema, req.body);
      const user = await iamRepo.findUserById(req.auth.userId);
      if (user === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const ipHash = hashClientIp(extractClientIp(req));
      const now = resolveNow();
      const nowSeconds = Math.floor(now.getTime() / 1_000);
      const nowIso = new Date(nowSeconds * 1_000).toISOString();

      if (payload.method === 'password') {
        if (user.passwordHash === null) {
          await verifyDummyPassword(payload.password);
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid credentials');
        }
        const matches = await verifyPassword(payload.password, user.passwordHash);
        if (!matches) {
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid credentials');
        }
      } else if (verifyMfaForStepUp !== undefined) {
        const verified = await verifyMfaForStepUp({
          userId: user.id,
          method: payload.method,
          code: payload.code,
          ipHash,
        });
        if (!verified) {
          await iamRepo.appendAuditLog({
            userId: user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid verification code');
        }
      } else if (payload.method === 'backup_code') {
        const normalized = normalizeBackupCode(payload.code);
        const codeHash = cryptoService.hashSecret(normalized, 'backup_code');
        const consumed = await iamRepo.consumeBackupCode({
          userId: user.id,
          codeHash,
          ipHash,
        });
        if (!consumed) {
          await iamRepo.appendAuditLog({
            userId: user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid backup code');
        }
      } else if (payload.method === 'email') {
        const codeHash = cryptoService.hashSecret(payload.code, 'email_code');
        const status = await iamRepo.verifyAndConsumeEmailMfaCode({
          userId: user.id,
          purpose: 'step_up',
          codeHash,
          maxAttempts: IAM_EMAIL_MFA_MAX_ATTEMPTS,
          nowIso,
        });
        if (status !== 'valid') {
          await iamRepo.appendAuditLog({
            userId: user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(
            401,
            IAM_ERROR_CODES.INVALID_MFA_CODE,
            'Invalid or expired email verification code',
          );
        }
      } else {
        // method === 'totp'
        const totpMethod = await iamRepo.getActiveMfaMethod(user.id, 'totp');
        if (totpMethod === null || !totpMethod.enabled || totpMethod.secretEncrypted === null) {
          await iamRepo.appendAuditLog({
            userId: user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid TOTP code');
        }

        let secretBase32: string;
        try {
          secretBase32 = cryptoService.decrypt(totpMethod.secretEncrypted, `totp:${user.id}`);
        } catch {
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid TOTP code');
        }

        const matchedStep = verifyRfc6238Totp({
          secretBase32,
          code: payload.code,
          nowMs: nowSeconds * 1_000,
          lastUsedStep: totpMethod.lastUsedStep,
        });

        if (matchedStep === null) {
          await iamRepo.appendAuditLog({
            userId: user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid TOTP code');
        }

        const recorded = await iamRepo.recordTotpStepUsed({
          userId: user.id,
          matchedStep,
        });
        if (!recorded) {
          await iamRepo.appendAuditLog({
            userId: user.id,
            action: 'MFA_CHALLENGE_FAILED',
            ipHash,
          });
          throw new HttpError(401, IAM_ERROR_CODES.INVALID_MFA_CODE, 'Invalid TOTP code');
        }
      }

      if (req.auth.sessionId !== null) {
        const updated = await iamRepo.updateSessionStepUp({
          sessionId: req.auth.sessionId,
          userId: user.id,
          verifiedAtIso: nowIso,
          ipHash,
        });
        if (!updated) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Session has been revoked or expired');
        }
      } else {
        await iamRepo.appendAuditLog({
          userId: user.id,
          action: 'STEP_UP_VERIFIED',
          ipHash,
        });
      }

      const accessToken = signAccessToken({
        userId: user.id,
        tokenVersion: user.tokenVersion,
        ...(req.auth.sessionId !== null ? { sessionId: req.auth.sessionId } : {}),
        stepUpVerifiedAt: nowSeconds,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
        nowSeconds,
      });

      res.status(200).json({
        step_up_verified: true,
        step_up_expires_in: env.IAM_STEP_UP_MAX_AGE_SECONDS,
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: env.JWT_ACCESS_TTL_SECONDS,
      });
    }),
  );

  return router;
}
