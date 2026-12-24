import crypto from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { Env } from '../config/env';
import {
  IAM_ERROR_CODES,
  IAM_MFA_CHALLENGE_TTL_SECONDS,
  IAM_STEP_UP_MAX_AGE_SECONDS_DEFAULT,
} from '../domain/iam-errors';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { logger } from '../logging/logger';
import { hashClientIp } from '../repositories/m4-types';
import type {
  IamRepository,
  IssueAuthSessionFn,
  IssuedAuthSession,
  IssueMfaChallengeFn,
  MfaChallengeIssuedResult,
  MfaChallengeMethod,
  SecurityAlertHook,
} from '../repositories/m8-iam-types';
import type { UserRecord } from '../repositories/types';
import {
  anonymizeClientIp,
  buildClearRefreshCookieHeader,
  buildRefreshCookieHeader,
  computeDeviceFingerprintHash,
  formatDeviceInfo,
  generateOpaqueToken,
  IamCryptoError,
  type IamCryptoService,
  type ScopedChallengeTokenClaims,
} from '../security/crypto.service';
import { signAccessToken } from '../security/jwt';
import { extractClientIp } from './rate-limit';

const ALLOWED_CLOCK_SKEW_SECONDS = 60;

export interface StepUpMiddlewareOptions {
  readonly iamRepo?: IamRepository;
  readonly nowProvider?: () => Date;
}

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

/**
 * Step-Up Authentication guard (`Stage 9.2`).
 * Enforces that the authenticated session completed strong interactive verification
 * within `maxAgeSeconds` (default 300s / 5 min). Checks live session `stepUpVerifiedAt`
 * when `sid` + `iamRepo` are available, falling back to `req.auth.stepUpVerifiedAt`
 * (populated by `requireAuth` from live session and/or JWT `suat` claim).
 */
export function requireStepUp(
  maxAgeSeconds = IAM_STEP_UP_MAX_AGE_SECONDS_DEFAULT,
  options?: StepUpMiddlewareOptions,
): RequestHandler {
  const resolvedMaxAge =
    Number.isSafeInteger(maxAgeSeconds) && maxAgeSeconds > 0
      ? maxAgeSeconds
      : IAM_STEP_UP_MAX_AGE_SECONDS_DEFAULT;
  const resolveNow = options?.nowProvider ?? (() => new Date());

  return asyncHandler(async (req, res, next) => {
    if (req.auth === undefined) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const now = resolveNow();
    const nowSeconds = Math.floor(now.getTime() / 1_000);

    let verifiedAtSeconds = req.auth.stepUpVerifiedAt;

    if (options?.iamRepo !== undefined && req.auth.sessionId !== null) {
      const activeSession = await options.iamRepo.findActiveSessionById(
        req.auth.sessionId,
        req.auth.userId,
        now.toISOString(),
      );
      if (activeSession === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Session has been revoked or expired');
      }
      const liveStepUpSeconds = parseIsoToUnixSeconds(activeSession.stepUpVerifiedAt);
      if (liveStepUpSeconds !== null) {
        verifiedAtSeconds =
          verifiedAtSeconds === null
            ? liveStepUpSeconds
            : Math.max(verifiedAtSeconds, liveStepUpSeconds);
      }
    }

    const isFresh =
      verifiedAtSeconds !== null &&
      nowSeconds - verifiedAtSeconds <= resolvedMaxAge &&
      verifiedAtSeconds - nowSeconds <= ALLOWED_CLOCK_SKEW_SECONDS;

    if (!isFresh) {
      res.status(403).json({
        error: IAM_ERROR_CODES.STEP_UP_REQUIRED,
        message: 'Recent authentication verification is required for this sensitive action',
        max_age_seconds: resolvedMaxAge,
      });
      return;
    }

    next();
  });
}

/**
 * Canonical Spec 09 §3.2 alias for `requireStepUp`.
 */
export const createStepUpMiddleware = requireStepUp;

export interface VerifiedMfaChallengeToken {
  readonly claims: ScopedChallengeTokenClaims;
  readonly user: UserRecord;
}

export interface IamSessionServiceOptions {
  readonly env: Env;
  readonly iamRepo: IamRepository;
  readonly cryptoService: IamCryptoService;
  readonly securityAlertHook?: SecurityAlertHook;
  readonly nowProvider?: () => Date;
}

export interface IamSessionService {
  readonly issueSession: IssueAuthSessionFn;
  readonly issueMfaChallenge: IssueMfaChallengeFn;
  verifyMfaChallengeToken(
    token: string,
    options?: { readonly consume?: boolean },
  ): Promise<VerifiedMfaChallengeToken>;
  setRefreshCookie(res: Response, refreshToken: string): void;
  clearRefreshCookie(res: Response): void;
}

/**
 * Shared Stage 9 IAM session & MFA-challenge service injected across Stages 9.2, 9.3, and 9.4.
 * Handles opaque refresh token issuance, `HttpOnly` cookie formatting, new-device alerting,
 * and single-use scoped MFA challenge tokens.
 */
export function createIamSessionService(options: IamSessionServiceOptions): IamSessionService {
  const { env, iamRepo, cryptoService, securityAlertHook } = options;
  const resolveNow = options.nowProvider ?? (() => new Date());
  const secureCookie = env.NODE_ENV === 'production';

  function setRefreshCookie(res: Response, refreshToken: string): void {
    const header = buildRefreshCookieHeader({
      value: refreshToken,
      maxAgeSeconds: env.IAM_REFRESH_TTL_SECONDS,
      secure: secureCookie,
      sameSite: env.IAM_COOKIE_SAMESITE,
      ...(env.IAM_COOKIE_DOMAIN !== undefined ? { domain: env.IAM_COOKIE_DOMAIN } : {}),
    });
    res.setHeader('Set-Cookie', header);
  }

  function clearRefreshCookie(res: Response): void {
    const header = buildClearRefreshCookieHeader({
      secure: secureCookie,
      sameSite: env.IAM_COOKIE_SAMESITE,
      ...(env.IAM_COOKIE_DOMAIN !== undefined ? { domain: env.IAM_COOKIE_DOMAIN } : {}),
    });
    res.setHeader('Set-Cookie', header);
  }

  async function issueSession(
    req: Request,
    res: Response,
    input: {
      readonly userId: string;
      readonly email: string;
      readonly tokenVersion: number;
      readonly stepUpVerifiedAtSeconds?: number;
    },
  ): Promise<IssuedAuthSession> {
    const now = resolveNow();
    const nowSeconds = Math.floor(now.getTime() / 1_000);
    const stepUpAtSeconds = input.stepUpVerifiedAtSeconds ?? nowSeconds;
    const stepUpVerifiedAtIso = new Date(stepUpAtSeconds * 1_000).toISOString();

    // Ensure expires_at strictly exceeds both injected clock and DB wall clock (chk_user_sessions_expiry)
    const expiryBaseSeconds = Math.max(nowSeconds, Math.floor(Date.now() / 1_000));
    const expiresAt = new Date((expiryBaseSeconds + env.IAM_REFRESH_TTL_SECONDS) * 1_000).toISOString();

    const rawIp = extractClientIp(req);
    const approxIp = anonymizeClientIp(rawIp);
    const ipHash = hashClientIp(rawIp);
    const deviceInfo = formatDeviceInfo(req.header('user-agent'));
    const deviceFingerprintHash = computeDeviceFingerprintHash(deviceInfo, approxIp);

    const refreshToken = generateOpaqueToken(32);
    const refreshTokenHash = cryptoService.hashSecret(refreshToken, 'refresh_token');
    const tokenFamilyId = crypto.randomUUID();

    const { session, isNewDevice } = await iamRepo.createSession({
      userId: input.userId,
      tokenFamilyId,
      refreshTokenHash,
      deviceInfo,
      deviceFingerprintHash,
      ipAddress: approxIp,
      ipHash,
      stepUpVerifiedAt: stepUpVerifiedAtIso,
      expiresAt,
    });

    if (isNewDevice) {
      await iamRepo.appendAuditLog({
        userId: input.userId,
        action: 'NEW_DEVICE_LOGIN_ALERT',
        ipHash,
      });

      if (securityAlertHook !== undefined) {
        try {
          await securityAlertHook({
            userId: input.userId,
            email: input.email,
            deviceInfo,
            approxIp,
            occurredAt: session.createdAt,
          });
        } catch (err) {
          logger.warn('Security alert hook threw an error', {
            userId: input.userId,
            errorName: err instanceof Error ? err.name : 'UnknownError',
          });
        }
      }
    }

    const accessToken = signAccessToken({
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      sessionId: session.id,
      stepUpVerifiedAt: stepUpAtSeconds,
      secret: env.JWT_SECRET,
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
      ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
      nowSeconds,
    });

    setRefreshCookie(res, refreshToken);

    return {
      accessToken,
      expiresIn: env.JWT_ACCESS_TTL_SECONDS,
      session,
      isNewDevice,
    };
  }

  async function issueMfaChallenge(input: {
    readonly userId: string;
    readonly tokenVersion: number;
    readonly availableMethods: readonly MfaChallengeMethod[];
  }): Promise<MfaChallengeIssuedResult> {
    const now = resolveNow();
    const nowSeconds = Math.floor(now.getTime() / 1_000);
    const ttlSeconds = IAM_MFA_CHALLENGE_TTL_SECONDS;
    const challengeId = crypto.randomUUID();
    const challengeHash = cryptoService.hashSecret(challengeId, 'webauthn_challenge');

    const expiryBaseSeconds = Math.max(nowSeconds, Math.floor(Date.now() / 1_000));
    const expiresAt = new Date((expiryBaseSeconds + ttlSeconds) * 1_000).toISOString();

    await iamRepo.createChallenge({
      id: challengeId,
      userId: input.userId,
      challengeHash,
      purpose: 'mfa_login_challenge',
      expiresAt,
    });

    const mfaChallengeToken = cryptoService.signScopedToken({
      purpose: 'mfa_challenge',
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      challengeId,
      ttlSeconds,
      methods: input.availableMethods,
      nowSeconds,
    });

    return {
      mfa_required: true,
      error: 'MFA_REQUIRED',
      mfa_challenge_token: mfaChallengeToken,
      expires_in: ttlSeconds,
      available_methods: [...input.availableMethods],
    };
  }

  async function verifyMfaChallengeToken(
    token: string,
    verifyOptions?: { readonly consume?: boolean },
  ): Promise<VerifiedMfaChallengeToken> {
    const now = resolveNow();
    const nowSeconds = Math.floor(now.getTime() / 1_000);

    let claims: ScopedChallengeTokenClaims;
    try {
      claims = cryptoService.verifyScopedToken(token, 'mfa_challenge', nowSeconds);
    } catch (err) {
      if (err instanceof IamCryptoError) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED,
          'MFA challenge token is invalid or expired',
        );
      }
      throw err;
    }

    const user = await iamRepo.findUserById(claims.sub);
    if (user === null || user.tokenVersion !== claims.ver) {
      throw new HttpError(
        401,
        IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED,
        'MFA challenge token is invalid or expired',
      );
    }

    if (verifyOptions?.consume === true) {
      const consumed = await iamRepo.consumeChallengeById({
        id: claims.jti,
        purpose: 'mfa_login_challenge',
        expectedUserId: user.id,
        nowIso: now.toISOString(),
      });
      if (
        consumed === null ||
        !cryptoService.verifyHashedSecret(claims.jti, consumed.challengeHash, 'webauthn_challenge')
      ) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.MFA_CHALLENGE_EXPIRED,
          'MFA challenge token is invalid or expired',
        );
      }
    }

    return { claims, user };
  }

  return {
    issueSession,
    issueMfaChallenge,
    verifyMfaChallengeToken,
    setRefreshCookie,
    clearRefreshCookie,
  };
}
