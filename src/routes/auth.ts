import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { Env } from '../config/env';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { parseWithSchema } from '../http/validation';
import {
  createRateLimitMiddleware,
  extractClientIp,
  SlidingWindowRateLimiter,
  type RateLimitSettings,
} from '../middleware/rate-limit';
import { hashClientIp, type ProfileRepository } from '../repositories/m4-types';
import type { AuthRepository } from '../repositories/types';
import { signAccessToken } from '../security/jwt';
import { hashPassword, verifyDummyPassword, verifyPassword } from '../security/password';

const registerBodySchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(3)
      .max(254)
      .email('Expected a valid email address')
      .transform((value) => value.toLowerCase()),
    password: z
      .string()
      .min(12, 'Password must be at least 12 characters')
      .max(128, 'Password must be at most 128 characters'),
    display_name: z.string().trim().min(1, 'display_name is required').max(100),
  })
  .strict();

const loginBodySchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(3)
      .max(254)
      .email('Expected a valid email address')
      .transform((value) => value.toLowerCase()),
    password: z.string().min(1, 'password is required').max(128),
  })
  .strict();

const changePasswordBodySchema = z
  .object({
    current_password: z.string().min(1, 'current_password is required').max(128),
    new_password: z
      .string()
      .min(12, 'new_password must be at least 12 characters')
      .max(128, 'new_password must be at most 128 characters'),
  })
  .strict();

const logoutBodySchema = z.object({}).strict();

export interface AuthRouterOptions {
  readonly env: Env;
  readonly authRepo: AuthRepository;
  readonly profileRepo: ProfileRepository;
  readonly rateLimits: RateLimitSettings;
  readonly preAuthIpRateLimiter: RequestHandler;
  readonly requireAuth: RequestHandler;
  readonly apiRateLimiter: RequestHandler;
}

export function createAuthRouter(options: AuthRouterOptions): Router {
  const router = Router();
  const {
    env,
    authRepo,
    profileRepo,
    rateLimits,
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
  } = options;

  const passwordChangeLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.passwordChange),
      keyFn: (req) => `auth:password:user:${req.auth?.userId ?? 'anonymous'}`,
    },
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.passwordChange),
      keyFn: (req) => `auth:password:ip:${extractClientIp(req)}`,
    },
  ]);

  const registerLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.register),
      keyFn: (req) => `register:ip:${extractClientIp(req)}`,
    },
  ]);

  const loginLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.loginIp),
      keyFn: (req) => `login:ip:${extractClientIp(req)}`,
    },
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.loginEmail),
      keyFn: (req) => {
        const body = req.body as Record<string, unknown> | undefined;
        const rawEmail = body?.['email'];
        if (typeof rawEmail !== 'string') {
          return null;
        }
        // Skip oversized email strings before bucket allocation (schema rejects >254 with 400; QG-SEC-021)
        const normalized = rawEmail.trim().toLowerCase();
        if (normalized.length === 0 || normalized.length > 254) {
          return null;
        }
        return `login:email:${normalized}`;
      },
    },
  ]);

  router.post(
    '/register',
    registerLimiter,
    asyncHandler(async (req, res) => {
      const payload = parseWithSchema(registerBodySchema, req.body);

      // Fast pre-KDF gate when public registration is disabled and bootstrap owner exists
      if (!env.ALLOW_PUBLIC_REGISTRATION) {
        const hasUsers = await authRepo.hasAnyUser();
        if (hasUsers) {
          throw new HttpError(
            403,
            'REGISTRATION_DISABLED',
            'Public registration is disabled on this instance',
          );
        }
      }

      const passwordHash = await hashPassword(payload.password);

      const registered = await authRepo.registerUserWithPersonalWorkspace({
        email: payload.email,
        passwordHash,
        displayName: payload.display_name,
        allowPublicRegistration: env.ALLOW_PUBLIC_REGISTRATION,
      });

      const accessToken = signAccessToken({
        userId: registered.user.id,
        tokenVersion: registered.user.tokenVersion,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
      });

      res.status(201).json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: env.JWT_ACCESS_TTL_SECONDS,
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

  router.post(
    '/login',
    loginLimiter,
    asyncHandler(async (req, res) => {
      const payload = parseWithSchema(loginBodySchema, req.body);
      const user = await authRepo.findUserByEmail(payload.email);

      if (user === null) {
        // Equalize timing side-channel against unknown emails (BR-104)
        await verifyDummyPassword(payload.password);
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const passwordMatches = await verifyPassword(payload.password, user.passwordHash);
      if (!passwordMatches) {
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const accessToken = signAccessToken({
        userId: user.id,
        tokenVersion: user.tokenVersion,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
      });

      res.status(200).json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: env.JWT_ACCESS_TTL_SECONDS,
        user: {
          id: user.id,
          email: user.email,
          display_name: user.displayName,
        },
      });
    }),
  );

  router.patch(
    '/password',
    preAuthIpRateLimiter,
    requireAuth,
    passwordChangeLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(changePasswordBodySchema, req.body);
      if (payload.new_password === payload.current_password) {
        throw new HttpError(
          422,
          'SAME_PASSWORD_FORBIDDEN',
          'New password must be different from current password',
        );
      }

      const passwordRecord = await profileRepo.getUserPasswordHash(req.auth.userId);
      if (passwordRecord === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const currentMatches = await verifyPassword(
        payload.current_password,
        passwordRecord.passwordHash,
      );
      if (!currentMatches) {
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is invalid');
      }

      const newPasswordHash = await hashPassword(payload.new_password);
      const updated = await profileRepo.changePasswordAndBumpTokenVersion({
        userId: req.auth.userId,
        expectedCurrentPasswordHash: passwordRecord.passwordHash,
        newPasswordHash,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      const accessToken = signAccessToken({
        userId: updated.userId,
        tokenVersion: updated.tokenVersion,
        secret: env.JWT_SECRET,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
      });

      res.status(200).json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: env.JWT_ACCESS_TTL_SECONDS,
      });
    }),
  );

  router.post(
    '/logout',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      if (req.body !== undefined) {
        parseWithSchema(logoutBodySchema, req.body);
      }

      await profileRepo.logoutAndBumpTokenVersion({
        userId: req.auth.userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({ logged_out: true });
    }),
  );

  return router;
}
