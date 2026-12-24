import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { parseWithSchema, uuidSchema } from '../http/validation';
import {
  createRateLimitMiddleware,
  extractClientIp,
  SlidingWindowRateLimiter,
  type RateLimitSettings,
} from '../middleware/rate-limit';
import { hashClientIp } from '../repositories/m4-types';
import type { FamilyRepository } from '../repositories/m5-types';
import type { WorkspaceRepository } from '../repositories/types';

const createWorkspaceBodySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'name must be at least 2 characters')
      .max(80, 'name must be at most 80 characters'),
    default_currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/, 'default_currency must be a 3-letter uppercase ISO-4217 code')
      .default('BRL'),
  })
  .strict();

const createInviteBodySchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(3)
      .max(254)
      .email('Expected a valid email address')
      .transform((value) => value.toLowerCase()),
    role: z.enum(['PARTNER', 'VIEWER']),
    expires_in_hours: z
      .number()
      .int('expires_in_hours must be an integer')
      .min(1, 'expires_in_hours must be at least 1 hour')
      .max(720, 'expires_in_hours must be at most 720 hours')
      .default(72),
  })
  .strict();

const acceptInviteBodySchema = z
  .object({
    token: z.string().trim().min(1, 'token is required').max(256),
  })
  .strict();

const updateMemberRoleBodySchema = z
  .object({
    role: z.enum(['OWNER', 'PARTNER', 'VIEWER']),
  })
  .strict();

const workspaceIdParamSchema = z.object({
  workspaceId: uuidSchema,
});

const workspaceInviteParamSchema = z.object({
  workspaceId: uuidSchema,
  inviteId: uuidSchema,
});

const workspaceMemberParamSchema = z.object({
  workspaceId: uuidSchema,
  userId: uuidSchema,
});

export interface WorkspacesRouterOptions {
  readonly workspacesRepo: WorkspaceRepository;
  readonly familyRepo: FamilyRepository;
  readonly rateLimits: RateLimitSettings;
  readonly inviteCreateLimiter?: RequestHandler;
  readonly inviteAcceptLimiter?: RequestHandler;
}

export function createWorkspacesRouter(options: WorkspacesRouterOptions): Router {
  const router = Router();
  const { workspacesRepo, familyRepo, rateLimits } = options;

  const inviteCreateLimiter =
    options.inviteCreateLimiter ??
    createRateLimitMiddleware([
      {
        limiter: new SlidingWindowRateLimiter(rateLimits.inviteCreate),
        keyFn: (req) => `workspaces:invite:create:user:${req.auth?.userId ?? 'anonymous'}`,
      },
      {
        limiter: new SlidingWindowRateLimiter(rateLimits.inviteCreate),
        keyFn: (req) => `workspaces:invite:create:ip:${extractClientIp(req)}`,
      },
    ]);

  const inviteAcceptLimiter =
    options.inviteAcceptLimiter ??
    createRateLimitMiddleware([
      {
        limiter: new SlidingWindowRateLimiter(rateLimits.inviteAccept),
        keyFn: (req) => `workspaces:invite:accept:user:${req.auth?.userId ?? 'anonymous'}`,
      },
      {
        limiter: new SlidingWindowRateLimiter(rateLimits.inviteAccept),
        keyFn: (req) => `workspaces:invite:accept:ip:${extractClientIp(req)}`,
      },
    ]);

  router.get(
    '/me',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const workspaces = await workspacesRepo.listUserWorkspaces(auth.userId);
      const defaultWorkspaceId = workspaces[0]?.id ?? null;

      res.status(200).json({
        default_workspace_id: defaultWorkspaceId,
        workspaces: workspaces.map((ws) => ({
          id: ws.id,
          name: ws.name,
          type: ws.type,
          default_currency: ws.defaultCurrency,
          role: ws.role,
          joined_at: ws.joinedAt,
        })),
      });
    }),
  );

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(createWorkspaceBodySchema, req.body);
      const workspace = await familyRepo.createFamilyWorkspace({
        ownerUserId: req.auth.userId,
        name: payload.name,
        defaultCurrency: payload.default_currency,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(201).json({
        workspace: {
          id: workspace.id,
          name: workspace.name,
          type: workspace.type,
          default_currency: workspace.defaultCurrency,
          role: workspace.role,
          joined_at: workspace.joinedAt,
        },
      });
    }),
  );

  // Register static path BEFORE /:workspaceId routes so 'invites' is never matched as a UUID param
  router.post(
    '/invites/accept',
    inviteAcceptLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(acceptInviteBodySchema, req.body);
      const workspace = await familyRepo.acceptInvite({
        token: payload.token,
        userId: req.auth.userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        workspace: {
          id: workspace.id,
          name: workspace.name,
          type: workspace.type,
          default_currency: workspace.defaultCurrency,
          role: workspace.role,
          joined_at: workspace.joinedAt,
        },
      });
    }),
  );

  router.post(
    '/:workspaceId/invites',
    inviteCreateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { workspaceId } = parseWithSchema(workspaceIdParamSchema, req.params);
      const payload = parseWithSchema(createInviteBodySchema, req.body);

      const created = await familyRepo.createInvite({
        workspaceId,
        invitedByUserId: req.auth.userId,
        inviteeEmail: payload.email,
        role: payload.role,
        expiresInHours: payload.expires_in_hours,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(201).json({
        invite: {
          id: created.invite.id,
          workspace_id: created.invite.workspaceId,
          invitee_email: created.invite.inviteeEmail,
          role: created.invite.role,
          status: created.invite.status,
          expires_at: created.invite.expiresAt,
          created_at: created.invite.createdAt,
        },
        invite_token: created.inviteToken,
      });
    }),
  );

  router.get(
    '/:workspaceId/invites',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { workspaceId } = parseWithSchema(workspaceIdParamSchema, req.params);
      const invites = await familyRepo.listInvites({
        workspaceId,
        userId: req.auth.userId,
      });

      res.status(200).json({
        workspace_id: workspaceId,
        invites: invites.map((inv) => ({
          id: inv.id,
          invitee_email: inv.inviteeEmail,
          role: inv.role,
          status: inv.status,
          invited_by_user_id: inv.invitedByUserId,
          expires_at: inv.expiresAt,
          created_at: inv.createdAt,
          accepted_at: inv.acceptedAt,
          revoked_at: inv.revokedAt,
        })),
        count: invites.length,
      });
    }),
  );

  router.delete(
    '/:workspaceId/invites/:inviteId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { workspaceId, inviteId } = parseWithSchema(workspaceInviteParamSchema, req.params);
      const revoked = await familyRepo.revokeInvite({
        workspaceId,
        inviteId,
        userId: req.auth.userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        id: revoked.id,
        status: revoked.status,
      });
    }),
  );

  router.get(
    '/:workspaceId/members',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { workspaceId } = parseWithSchema(workspaceIdParamSchema, req.params);
      const members = await familyRepo.listMembers({
        workspaceId,
        userId: req.auth.userId,
      });

      res.status(200).json({
        workspace_id: workspaceId,
        members: members.map((m) => ({
          user_id: m.userId,
          display_name: m.displayName,
          email: m.email,
          role: m.role,
          joined_at: m.joinedAt,
        })),
        count: members.length,
      });
    }),
  );

  router.patch(
    '/:workspaceId/members/:userId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { workspaceId, userId } = parseWithSchema(workspaceMemberParamSchema, req.params);
      const payload = parseWithSchema(updateMemberRoleBodySchema, req.body);

      const updated = await familyRepo.updateMemberRole({
        workspaceId,
        actorUserId: req.auth.userId,
        targetUserId: userId,
        role: payload.role,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        member: {
          user_id: updated.userId,
          display_name: updated.displayName,
          email: updated.email,
          role: updated.role,
          joined_at: updated.joinedAt,
        },
      });
    }),
  );

  router.delete(
    '/:workspaceId/members/:userId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { workspaceId, userId } = parseWithSchema(workspaceMemberParamSchema, req.params);
      const removed = await familyRepo.removeMember({
        workspaceId,
        actorUserId: req.auth.userId,
        targetUserId: userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        user_id: removed.userId,
        status: removed.status,
      });
    }),
  );

  return router;
}
