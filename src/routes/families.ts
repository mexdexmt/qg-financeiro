import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { IAM_STEP_UP_MAX_AGE_SECONDS_DEFAULT } from '../domain/iam-errors';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import {
  createRateLimitMiddleware,
  extractClientIp,
  SlidingWindowRateLimiter,
  type RateLimitSettings,
} from '../middleware/rate-limit';
import { requireStepUp } from '../middleware/step-up';
import { hashClientIp } from '../repositories/m4-types';
import type { FamilyRepository } from '../repositories/m5-types';
import { MAX_NOTE_CONTENT_LENGTH, type FamilyWizardRepository } from '../repositories/m6-types';

const MAX_GOAL_CENTS = 10_000_000_000_000;

const familySettingsSchema = z
  .object({
    share_accounts: z.boolean().default(true),
    share_goals: z.boolean().default(true),
    share_notes: z.boolean().default(true),
    share_cards: z.boolean().default(true),
    members_can_edit_plans: z.boolean().default(true),
  })
  .strict();

const initialInviteSchema = z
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
      .min(1)
      .max(168)
      .default(72),
  })
  .strict();

const customBucketSchema = z
  .object({
    name: z.string().trim().min(1, 'bucket name is required').max(100),
    target_bps: z
      .number()
      .int('target_bps must be an integer')
      .min(0, 'target_bps must be >= 0')
      .max(10_000, 'target_bps must be <= 10000'),
  })
  .strict();

const initialGoalSchema = z
  .object({
    name: z.string().trim().min(1, 'goal name is required').max(120),
    target_cents: z
      .number()
      .int('target_cents must be an integer')
      .min(1, 'target_cents must be >= 1')
      .max(MAX_GOAL_CENTS, `target_cents must be <= ${MAX_GOAL_CENTS}`),
    target_date: boundedEffectiveDateSchema.nullable().optional().default(null),
    monthly_contribution_cents: z
      .number()
      .int('monthly_contribution_cents must be an integer')
      .min(0)
      .max(MAX_GOAL_CENTS)
      .default(0),
  })
  .strict();

const initialPlanNoteSchema = z
  .object({
    horizon: z.enum(['1y', '5y', '10y']),
    title: z.string().trim().min(1, 'title is required').max(140),
    content: z.string().trim().min(1, 'content is required').max(MAX_NOTE_CONTENT_LENGTH),
    category: z.string().trim().min(1).max(64).nullable().optional().default(null),
  })
  .strict();

const initialSetupSchema = z
  .object({
    create_shared_accounts: z.boolean().default(false),
    bucket_preset: z.enum(['50_20_22_8', 'custom', 'none']).default('none'),
    custom_buckets: z.array(customBucketSchema).max(20).optional().default([]),
    initial_goal: initialGoalSchema.nullable().optional().default(null),
    initial_plan_note: initialPlanNoteSchema.nullable().optional().default(null),
  })
  .strict();

const createFamilyWizardBodySchema = z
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
    settings: familySettingsSchema.optional(),
    initial_invites: z.array(initialInviteSchema).max(10).optional().default([]),
    initial_setup: initialSetupSchema.optional(),
  })
  .strict();

const joinFamilyBodySchema = z
  .object({
    token: z.string().trim().min(1, 'token is required').max(256),
  })
  .strict();

const workspaceIdParamSchema = z.object({
  workspaceId: uuidSchema,
});

export interface FamiliesRouterOptions {
  readonly familyRepo: FamilyRepository;
  readonly familyWizardRepo: FamilyWizardRepository;
  readonly rateLimits: RateLimitSettings;
  readonly inviteCreateLimiter?: RequestHandler;
  readonly inviteAcceptLimiter?: RequestHandler;
  readonly requireStepUp?: RequestHandler;
}

export function createFamiliesRouter(options: FamiliesRouterOptions): Router {
  const router = Router();
  const { familyRepo, familyWizardRepo, rateLimits } = options;
  const stepUpGuard =
    options.requireStepUp ?? requireStepUp(IAM_STEP_UP_MAX_AGE_SECONDS_DEFAULT);

  const inviteCreateLimiter =
    options.inviteCreateLimiter ??
    createRateLimitMiddleware([
      {
        limiter: new SlidingWindowRateLimiter(rateLimits.inviteCreate),
        keyFn: (req) => `families:invite:create:user:${req.auth?.userId ?? 'anonymous'}`,
      },
      {
        limiter: new SlidingWindowRateLimiter(rateLimits.inviteCreate),
        keyFn: (req) => `families:invite:create:ip:${extractClientIp(req)}`,
      },
    ]);

  const conditionalInviteCreateLimiter: RequestHandler = (req, res, next) => {
    const body = req.body as Record<string, unknown> | undefined;
    const invites = body?.['initial_invites'];
    if (Array.isArray(invites) && invites.length > 0) {
      inviteCreateLimiter(req, res, next);
      return;
    }
    next();
  };

  const inviteAcceptLimiter =
    options.inviteAcceptLimiter ??
    createRateLimitMiddleware([
      {
        limiter: new SlidingWindowRateLimiter(rateLimits.inviteAccept),
        keyFn: (req) => `families:invite:accept:user:${req.auth?.userId ?? 'anonymous'}`,
      },
      {
        limiter: new SlidingWindowRateLimiter(rateLimits.inviteAccept),
        keyFn: (req) => `families:invite:accept:ip:${extractClientIp(req)}`,
      },
    ]);

  router.post(
    '/',
    conditionalInviteCreateLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(createFamilyWizardBodySchema, req.body);
      const settings = payload.settings ?? {
        share_accounts: true,
        share_goals: true,
        share_notes: true,
        share_cards: true,
        members_can_edit_plans: true,
      };
      const setup = payload.initial_setup ?? {
        create_shared_accounts: false,
        bucket_preset: 'none' as const,
        custom_buckets: [],
        initial_goal: null,
        initial_plan_note: null,
      };

      const created = await familyWizardRepo.createFamilyWizard({
        ownerUserId: req.auth.userId,
        name: payload.name,
        defaultCurrency: payload.default_currency,
        settings: {
          shareAccounts: settings.share_accounts,
          shareGoals: settings.share_goals,
          shareNotes: settings.share_notes,
          shareCards: settings.share_cards,
          membersCanEditPlans: settings.members_can_edit_plans,
        },
        initialInvites: payload.initial_invites.map((inv) => ({
          email: inv.email,
          role: inv.role,
          expiresInHours: inv.expires_in_hours,
        })),
        initialSetup: {
          createSharedAccounts: setup.create_shared_accounts,
          bucketPreset: setup.bucket_preset,
          customBuckets: setup.custom_buckets.map((b) => ({
            name: b.name,
            targetBps: b.target_bps,
          })),
          initialGoal:
            setup.initial_goal !== null
              ? {
                  name: setup.initial_goal.name,
                  targetCents: setup.initial_goal.target_cents,
                  targetDate: setup.initial_goal.target_date,
                  monthlyContributionCents: setup.initial_goal.monthly_contribution_cents,
                }
              : null,
          initialPlanNote:
            setup.initial_plan_note !== null
              ? {
                  horizon: setup.initial_plan_note.horizon,
                  title: setup.initial_plan_note.title,
                  content: setup.initial_plan_note.content,
                  category: setup.initial_plan_note.category,
                }
              : null,
        },
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(201).json({
        workspace: {
          id: created.workspace.id,
          name: created.workspace.name,
          type: created.workspace.type,
          default_currency: created.workspace.defaultCurrency,
          role: created.workspace.role,
          joined_at: created.workspace.joinedAt,
        },
        settings: {
          share_accounts: created.settings.shareAccounts,
          share_goals: created.settings.shareGoals,
          share_notes: created.settings.shareNotes,
          share_cards: created.settings.shareCards,
          members_can_edit_plans: created.settings.membersCanEditPlans,
          updated_at: created.settings.updatedAt,
        },
        invites: created.invites.map((item) => ({
          invite: {
            id: item.invite.id,
            workspace_id: item.invite.workspaceId,
            invitee_email: item.invite.inviteeEmail,
            role: item.invite.role,
            status: item.invite.status,
            expires_at: item.invite.expiresAt,
            created_at: item.invite.createdAt,
          },
          invite_token: item.inviteToken,
        })),
        starter_summary: {
          accounts_created: created.starterSummary.accountsCreated,
          buckets_created: created.starterSummary.bucketsCreated,
          goals_created: created.starterSummary.goalsCreated,
          plan_notes_created: created.starterSummary.planNotesCreated,
        },
      });
    }),
  );

  // Register static path BEFORE /:workspaceId routes
  router.post(
    '/join',
    inviteAcceptLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(joinFamilyBodySchema, req.body);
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

  router.delete(
    '/:workspaceId/leave',
    stepUpGuard,
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { workspaceId } = parseWithSchema(workspaceIdParamSchema, req.params);
      const result = await familyWizardRepo.leaveFamily({
        workspaceId,
        userId: req.auth.userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        user_id: result.userId,
        status: result.status,
      });
    }),
  );

  return router;
}
