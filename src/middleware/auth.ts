import type { RequestHandler } from 'express';
import type { Env } from '../config/env';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import type { IamRepository } from '../repositories/m8-iam-types';
import type { AuthRepository } from '../repositories/types';
import { verifyAccessToken } from '../security/jwt';

export interface AuthenticatedUser {
  readonly userId: string;
  readonly tokenVersion: number;
  readonly sessionId: string | null;
  readonly stepUpVerifiedAt: number | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthenticatedUser;
    }
  }
}

export interface AuthMiddlewareOptions {
  readonly env: Env;
  readonly authRepo: AuthRepository;
  readonly iamRepo?: IamRepository;
  readonly nowProvider?: () => Date;
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (authorizationHeader === undefined) {
    return null;
  }
  const parts = authorizationHeader.split(' ');
  if (parts.length !== 2) {
    return null;
  }
  const [scheme, token] = parts;
  if (
    scheme === undefined ||
    token === undefined ||
    scheme.toLowerCase() !== 'bearer' ||
    token.length === 0 ||
    /\s/.test(token)
  ) {
    return null;
  }
  return token;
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
 * Validates `Authorization: Bearer <jwt>` with strict HS256 pinning, live
 * `users.token_version` lookup (BR-105 / QG-SEC-008), and Stage 9.2 live
 * `user_sessions` liveness verification whenever `sid` and `iamRepo` are present.
 */
export function createAuthMiddleware(options: AuthMiddlewareOptions): RequestHandler {
  const resolveNow = options.nowProvider ?? (() => new Date());

  return asyncHandler(async (req, _res, next) => {
    const token = extractBearerToken(req.header('authorization'));
    if (token === null) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const now = resolveNow();
    const nowSeconds = Math.floor(now.getTime() / 1_000);

    let claims;
    try {
      claims = verifyAccessToken(token, {
        secret: options.env.JWT_SECRET,
        issuer: options.env.JWT_ISSUER,
        audience: options.env.JWT_AUDIENCE,
        nowSeconds,
      });
    } catch {
      throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or expired access token');
    }

    const userState = await options.authRepo.findUserAuthStateById(claims.sub);
    if (userState === null || userState.tokenVersion !== claims.ver) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Access token has been revoked or user not found');
    }

    const sessionId = claims.sid ?? null;
    let sessionStepUpSeconds: number | null = null;

    if (sessionId !== null && options.iamRepo !== undefined) {
      const activeSession = await options.iamRepo.findActiveSessionById(
        sessionId,
        userState.id,
        now.toISOString(),
      );
      if (activeSession === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Session has been revoked or expired');
      }
      sessionStepUpSeconds = parseIsoToUnixSeconds(activeSession.stepUpVerifiedAt);
    }

    let stepUpVerifiedAt: number | null = claims.suat ?? null;
    if (sessionStepUpSeconds !== null) {
      stepUpVerifiedAt =
        stepUpVerifiedAt === null
          ? sessionStepUpSeconds
          : Math.max(stepUpVerifiedAt, sessionStepUpSeconds);
    }

    req.auth = {
      userId: userState.id,
      tokenVersion: userState.tokenVersion,
      sessionId,
      stepUpVerifiedAt,
    };
    next();
  });
}
