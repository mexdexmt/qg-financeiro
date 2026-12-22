import type { RequestHandler } from 'express';
import type { Env } from '../config/env';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import type { AuthRepository } from '../repositories/types';
import { verifyAccessToken } from '../security/jwt';

export interface AuthenticatedUser {
  readonly userId: string;
  readonly tokenVersion: number;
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

/**
 * Validates `Authorization: Bearer <jwt>` with strict HS256 pinning and live
 * `users.token_version` database lookup (BR-105 / QG-SEC-008).
 */
export function createAuthMiddleware(options: AuthMiddlewareOptions): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const token = extractBearerToken(req.header('authorization'));
    if (token === null) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    let claims;
    try {
      claims = verifyAccessToken(token, {
        secret: options.env.JWT_SECRET,
        issuer: options.env.JWT_ISSUER,
        audience: options.env.JWT_AUDIENCE,
      });
    } catch {
      throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or expired access token');
    }

    const userState = await options.authRepo.findUserAuthStateById(claims.sub);
    if (userState === null || userState.tokenVersion !== claims.ver) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Access token has been revoked or user not found');
    }

    req.auth = {
      userId: userState.id,
      tokenVersion: userState.tokenVersion,
    };
    next();
  });
}
