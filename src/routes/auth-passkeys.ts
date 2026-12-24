import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { Env } from '../config/env';
import {
  DEFAULT_IAM_RATE_LIMITS,
  IAM_ERROR_CODES,
  IAM_WEBAUTHN_CHALLENGE_TTL_SECONDS,
  type IamRateLimitSettings,
} from '../domain/iam-errors';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { parseWithSchema, uuidSchema } from '../http/validation';
import {
  createRateLimitMiddleware,
  extractClientIp,
  SlidingWindowRateLimiter,
} from '../middleware/rate-limit';
import { hashClientIp } from '../repositories/m4-types';
import type {
  IamRepository,
  IssueAuthSessionFn,
  UserPasskeyRecord,
  WebAuthnChallengePurpose,
} from '../repositories/m8-iam-types';
import type { AuthRepository } from '../repositories/types';
import {
  formatDeviceInfo,
  generateOpaqueToken,
  type IamCryptoService,
} from '../security/crypto.service';
import { signAccessToken, type SignAccessTokenInput } from '../security/jwt';
import {
  extractClientDataChallenge,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '../security/webauthn';

const emptyBodySchema = z.object({}).strict();

function sanitizeDeviceName(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const registrationCredentialSchema = z
  .object({
    id: z.string().trim().min(16).max(1_024),
    rawId: z.string().trim().min(16).max(1_024),
    type: z.literal('public-key'),
    response: z
      .object({
        clientDataJSON: z.string().trim().min(1).max(16_384),
        attestationObject: z.string().trim().min(1).max(32_768),
        transports: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
      })
      .strict(),
  })
  .strict();

const assertionCredentialSchema = z
  .object({
    id: z.string().trim().min(16).max(1_024),
    rawId: z.string().trim().min(16).max(1_024),
    type: z.literal('public-key'),
    response: z
      .object({
        clientDataJSON: z.string().trim().min(1).max(16_384),
        authenticatorData: z.string().trim().min(1).max(16_384),
        signature: z.string().trim().min(1).max(2_048),
        userHandle: z.string().trim().max(1_024).nullable().optional(),
      })
      .strict(),
  })
  .strict();

const registerVerifyBodySchema = z
  .object({
    challenge_id: uuidSchema,
    device_name: z
      .string()
      .transform(sanitizeDeviceName)
      .refine(
        (v) => v.length >= 1 && v.length <= 100,
        'device_name must be between 1 and 100 characters',
      )
      .optional(),
    credential: registrationCredentialSchema,
  })
  .strict();

const loginOptionsBodySchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(3)
      .max(254)
      .email('Expected a valid email address')
      .transform((value) => value.toLowerCase())
      .optional(),
    mode: z.enum(['login', 'step_up']).default('login'),
  })
  .strict();

const loginVerifyBodySchema = z
  .object({
    challenge_id: uuidSchema,
    mode: z.enum(['login', 'step_up']).default('login'),
    credential: assertionCredentialSchema,
  })
  .strict();

const passkeyIdParamSchema = z
  .object({
    passkeyId: uuidSchema,
  })
  .strict();

const noopMiddleware: RequestHandler = (_req, _res, next) => {
  next();
};

export interface PasskeyStepUpTokenInput {
  readonly userId: string;
  readonly tokenVersion: number;
  readonly sessionId: string | null;
  readonly stepUpVerifiedAt: number;
}

export interface AuthPasskeysRouterOptions {
  readonly env: Env;
  readonly iamRepo: IamRepository;
  readonly authRepo?: AuthRepository;
  readonly cryptoService: IamCryptoService;
  readonly issueSession: IssueAuthSessionFn;
  readonly requireAuth: RequestHandler;
  readonly requireStepUp: RequestHandler;
  readonly preAuthIpRateLimiter?: RequestHandler;
  readonly apiRateLimiter?: RequestHandler;
  readonly iamRateLimits?: IamRateLimitSettings;
  readonly rateLimits?: IamRateLimitSettings;
  readonly issueStepUpToken?: (input: PasskeyStepUpTokenInput) => string;
}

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

function serializePasskey(passkey: UserPasskeyRecord) {
  return {
    id: passkey.id,
    credential_id: passkey.credentialId,
    device_name: passkey.deviceName,
    transports: [...passkey.transports],
    backed_up: passkey.backedUp,
    created_at: passkey.createdAt,
    last_used_at: passkey.lastUsedAt,
  };
}

function toCredentialDescriptor(passkey: UserPasskeyRecord) {
  return passkey.transports.length > 0
    ? {
        id: passkey.credentialId,
        type: 'public-key' as const,
        transports: [...passkey.transports],
      }
    : {
        id: passkey.credentialId,
        type: 'public-key' as const,
      };
}

export function createAuthPasskeysRouter(options: AuthPasskeysRouterOptions): Router {
  const router = Router();
  const {
    env,
    iamRepo,
    authRepo,
    cryptoService,
    issueSession,
    requireAuth,
    requireStepUp,
  } = options;

  const preAuthIpRateLimiter = options.preAuthIpRateLimiter ?? noopMiddleware;
  const apiRateLimiter = options.apiRateLimiter ?? noopMiddleware;
  const rateLimits = options.iamRateLimits ?? options.rateLimits ?? DEFAULT_IAM_RATE_LIMITS;

  const issueStepUpAccessToken =
    options.issueStepUpToken ??
    ((input: PasskeyStepUpTokenInput): string => {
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

  const passkeyOptionsIpLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.passkeyOptionsIp),
      keyFn: (req) => `passkey:options:ip:${extractClientIp(req)}`,
    },
  ]);

  const passkeyVerifyIpLimiter = createRateLimitMiddleware([
    {
      limiter: new SlidingWindowRateLimiter(rateLimits.passkeyVerifyIp),
      keyFn: (req) => `passkey:verify:ip:${extractClientIp(req)}`,
    },
  ]);

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/passkeys/register/options
  // --------------------------------------------------------------------------
  router.post(
    '/register/options',
    preAuthIpRateLimiter,
    passkeyOptionsIpLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      parseWithSchema(emptyBodySchema, req.body ?? {});

      const user = await iamRepo.findUserById(req.auth.userId);
      if (user === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const existingPasskeys = await iamRepo.listActivePasskeysByUser(user.id);
      const challenge = generateOpaqueToken(32);
      const challengeHash = cryptoService.hashSecret(challenge, 'webauthn_challenge');
      const expiresAt = new Date(
        Date.now() + IAM_WEBAUTHN_CHALLENGE_TTL_SECONDS * 1_000,
      ).toISOString();

      const created = await iamRepo.createChallenge({
        userId: user.id,
        challengeHash,
        purpose: 'passkey_register',
        expiresAt,
      });

      res.status(200).json({
        challenge_id: created.id,
        options: {
          rp: {
            id: env.WEBAUTHN_RP_ID,
            name: env.WEBAUTHN_RP_NAME,
          },
          user: {
            id: Buffer.from(user.id, 'utf8').toString('base64url'),
            name: user.email,
            displayName: user.displayName,
          },
          challenge,
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          timeout: IAM_WEBAUTHN_CHALLENGE_TTL_SECONDS * 1_000,
          attestation: 'none',
          excludeCredentials: existingPasskeys.map(toCredentialDescriptor),
          authenticatorSelection: {
            residentKey: 'preferred',
            userVerification: 'preferred',
          },
        },
      });
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/passkeys/register/verify
  // --------------------------------------------------------------------------
  router.post(
    '/register/verify',
    preAuthIpRateLimiter,
    passkeyVerifyIpLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(registerVerifyBodySchema, req.body);

      const consumed = await iamRepo.consumeChallengeById({
        id: payload.challenge_id,
        purpose: 'passkey_register',
        expectedUserId: req.auth.userId,
        nowIso: new Date(Date.now()).toISOString(),
      });
      if (consumed === null) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.PASSKEY_CHALLENGE_EXPIRED,
          'Passkey registration challenge has expired or was already used',
        );
      }

      const receivedChallenge = extractClientDataChallenge(
        payload.credential.response.clientDataJSON,
      );
      if (
        !cryptoService.verifyHashedSecret(
          receivedChallenge,
          consumed.challengeHash,
          'webauthn_challenge',
        )
      ) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
          'WebAuthn challenge mismatch',
        );
      }

      const verified = verifyRegistrationResponse({
        credential: payload.credential,
        expectedChallenge: receivedChallenge,
        expectedRpId: env.WEBAUTHN_RP_ID,
        allowedOrigins: env.WEBAUTHN_ALLOWED_ORIGINS,
      });

      const fallbackName = formatDeviceInfo(req.header('user-agent')).slice(0, 100).trim();
      const deviceName = payload.device_name ?? (fallbackName.length > 0 ? fallbackName : 'Passkey');

      const passkey = await iamRepo.createPasskey({
        userId: req.auth.userId,
        credentialId: verified.credentialId,
        publicKeyPem: verified.publicKeyPem,
        publicKeyAlg: verified.publicKeyAlg,
        counter: verified.counter,
        transports: verified.transports,
        deviceName,
        aaguid: verified.aaguid,
        backedUp: verified.backedUp,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(201).json({
        passkey: serializePasskey(passkey),
      });
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/passkeys/login/options
  // --------------------------------------------------------------------------
  router.post(
    '/login/options',
    preAuthIpRateLimiter,
    passkeyOptionsIpLimiter,
    asyncHandler(async (req, res) => {
      const payload = parseWithSchema(loginOptionsBodySchema, req.body ?? {});

      let challengeUserId: string | null = null;
      let purpose: WebAuthnChallengePurpose = 'passkey_login';
      let allowCredentials: ReturnType<typeof toCredentialDescriptor>[] = [];

      if (payload.mode === 'step_up') {
        await runMiddleware(requireAuth, req, res);
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        challengeUserId = req.auth.userId;
        purpose = 'passkey_step_up';
        const passkeys = await iamRepo.listActivePasskeysByUser(req.auth.userId);
        allowCredentials = passkeys.map(toCredentialDescriptor);
      } else if (payload.email !== undefined && authRepo !== undefined) {
        // Anti-enumeration: unknown email still succeeds (200) with a valid challenge & empty allowCredentials.
        const user = await authRepo.findUserByEmail(payload.email);
        if (user !== null) {
          const passkeys = await iamRepo.listActivePasskeysByUser(user.id);
          allowCredentials = passkeys.map(toCredentialDescriptor);
        }
      }

      const challenge = generateOpaqueToken(32);
      const challengeHash = cryptoService.hashSecret(challenge, 'webauthn_challenge');
      const expiresAt = new Date(
        Date.now() + IAM_WEBAUTHN_CHALLENGE_TTL_SECONDS * 1_000,
      ).toISOString();

      const created = await iamRepo.createChallenge({
        userId: challengeUserId,
        challengeHash,
        purpose,
        expiresAt,
      });

      res.status(200).json({
        challenge_id: created.id,
        options: {
          challenge,
          rpId: env.WEBAUTHN_RP_ID,
          timeout: IAM_WEBAUTHN_CHALLENGE_TTL_SECONDS * 1_000,
          userVerification: 'preferred',
          allowCredentials,
        },
      });
    }),
  );

  // --------------------------------------------------------------------------
  // POST /api/v1/auth/passkeys/login/verify
  // --------------------------------------------------------------------------
  router.post(
    '/login/verify',
    preAuthIpRateLimiter,
    passkeyVerifyIpLimiter,
    asyncHandler(async (req, res) => {
      const payload = parseWithSchema(loginVerifyBodySchema, req.body);

      let purpose: WebAuthnChallengePurpose = 'passkey_login';
      let expectedUserId: string | null = null;

      if (payload.mode === 'step_up') {
        await runMiddleware(requireAuth, req, res);
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        purpose = 'passkey_step_up';
        expectedUserId = req.auth.userId;
      }

      const consumed = await iamRepo.consumeChallengeById({
        id: payload.challenge_id,
        purpose,
        expectedUserId,
        nowIso: new Date(Date.now()).toISOString(),
      });
      if (consumed === null) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.PASSKEY_CHALLENGE_EXPIRED,
          'Passkey authentication challenge has expired or was already used',
        );
      }

      const receivedChallenge = extractClientDataChallenge(
        payload.credential.response.clientDataJSON,
      );
      if (
        !cryptoService.verifyHashedSecret(
          receivedChallenge,
          consumed.challengeHash,
          'webauthn_challenge',
        )
      ) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
          'WebAuthn challenge mismatch',
        );
      }

      const normalizedCredId = payload.credential.id.replace(/=+$/, '');
      const passkey = await iamRepo.findActivePasskeyByCredentialId(normalizedCredId);
      if (passkey === null) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
          'Unknown or revoked passkey credential',
        );
      }

      if (payload.mode === 'step_up' && passkey.userId !== expectedUserId) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
          'Passkey does not belong to the authenticated user',
        );
      }

      const verified = verifyAuthenticationResponse({
        credential: payload.credential,
        expectedChallenge: receivedChallenge,
        expectedRpId: env.WEBAUTHN_RP_ID,
        allowedOrigins: env.WEBAUTHN_ALLOWED_ORIGINS,
        storedPublicKeyPem: passkey.publicKeyPem,
        storedPublicKeyAlg: passkey.publicKeyAlg,
        storedCounter: passkey.counter,
      });

      const counterUpdated = await iamRepo.updatePasskeyCounter({
        passkeyId: passkey.id,
        expectedPreviousCounter: passkey.counter,
        nextCounter: verified.newCounter,
      });
      if (!counterUpdated) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
          'Passkey counter update failed (replayed or concurrent assertion)',
        );
      }

      const user = await iamRepo.findUserById(passkey.userId);
      if (user === null) {
        throw new HttpError(
          401,
          IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
          'Passkey user account not found',
        );
      }

      const ipHash = hashClientIp(extractClientIp(req));
      const nowSeconds = Math.floor(Date.now() / 1_000);

      if (payload.mode === 'step_up') {
        const sessionId = getAuthSessionId(req.auth);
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
        return;
      }

      await iamRepo.appendAuditLog({
        userId: user.id,
        action: 'PASSKEY_LOGIN',
        ipHash,
      });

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
    }),
  );

  // --------------------------------------------------------------------------
  // GET /api/v1/auth/passkeys
  // --------------------------------------------------------------------------
  router.get(
    '/',
    preAuthIpRateLimiter,
    requireAuth,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const passkeys = await iamRepo.listActivePasskeysByUser(req.auth.userId);
      res.status(200).json({
        passkeys: passkeys.map(serializePasskey),
      });
    }),
  );

  // --------------------------------------------------------------------------
  // DELETE /api/v1/auth/passkeys/:passkeyId
  // --------------------------------------------------------------------------
  router.delete(
    '/:passkeyId',
    preAuthIpRateLimiter,
    requireAuth,
    requireStepUp,
    apiRateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { passkeyId } = parseWithSchema(passkeyIdParamSchema, req.params);

      const activePasskeys = await iamRepo.listActivePasskeysByUser(req.auth.userId);
      const target = activePasskeys.find((p) => p.id === passkeyId);
      if (target === undefined) {
        throw new HttpError(404, IAM_ERROR_CODES.PASSKEY_NOT_FOUND, 'Passkey not found');
      }

      const [user, identities] = await Promise.all([
        iamRepo.findUserById(req.auth.userId),
        iamRepo.listActiveIdentitiesByUser(req.auth.userId),
      ]);
      if (user === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      // Protect passwordless users with no OAuth provider from removing their last passkey
      if (
        user.passwordHash === null &&
        identities.length === 0 &&
        activePasskeys.length <= 1
      ) {
        throw new HttpError(
          422,
          IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED,
          'Cannot remove your last authentication method',
        );
      }

      const revoked = await iamRepo.revokePasskeyById({
        passkeyId,
        userId: req.auth.userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });
      if (!revoked) {
        throw new HttpError(404, IAM_ERROR_CODES.PASSKEY_NOT_FOUND, 'Passkey not found');
      }

      res.status(200).json({
        removed: true,
        passkey_id: passkeyId,
      });
    }),
  );

  return router;
}
