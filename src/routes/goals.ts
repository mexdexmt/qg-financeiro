import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import type { GoalRepository, SavingsGoalView } from '../repositories/m3-types';

const MAX_AMOUNT_CENTS = 10_000_000_000_000;

const visibilitySchema = z.enum(['PRIVATE', 'SHARED']);
const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code');

const positiveCentsSchema = z
  .number()
  .refine(
    (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_AMOUNT_CENTS,
    `Value must be a safe integer in [1, ${MAX_AMOUNT_CENTS}]`,
  );

const nonNegativeCentsSchema = z
  .number()
  .refine(
    (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_AMOUNT_CENTS,
    `Value must be a safe integer in [0, ${MAX_AMOUNT_CENTS}]`,
  );

const listGoalsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    currency: currencySchema.optional(),
    include_inactive: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
  })
  .strict();

const createGoalBodySchema = z
  .object({
    workspace_id: uuidSchema,
    name: z.string().trim().min(1, 'Goal name is required').max(120),
    currency: currencySchema.optional(),
    target_cents: positiveCentsSchema,
    target_date: boundedEffectiveDateSchema.nullable().optional().default(null),
    monthly_contribution_cents: nonNegativeCentsSchema.optional().default(0),
    manual_current_cents: nonNegativeCentsSchema.optional().default(0),
    allocation_bucket_id: uuidSchema.nullable().optional().default(null),
    linked_account_id: uuidSchema.nullable().optional().default(null),
    visibility: visibilitySchema.default('PRIVATE'),
  })
  .strict();

const goalIdParamSchema = z
  .object({
    goalId: uuidSchema,
  })
  .strict();

const updateGoalBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Goal name is required').max(120).optional(),
    target_cents: positiveCentsSchema.optional(),
    target_date: boundedEffectiveDateSchema.nullable().optional(),
    monthly_contribution_cents: nonNegativeCentsSchema.optional(),
    manual_current_cents: nonNegativeCentsSchema.optional(),
    allocation_bucket_id: uuidSchema.nullable().optional(),
    linked_account_id: uuidSchema.nullable().optional(),
    status: z.enum(['ACTIVE', 'PAUSED']).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasField = Object.values(data).some((v) => v !== undefined);
    if (!hasField) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one updatable field is required',
      });
    }
  });

function currentUtcYearMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function serializeGoal(goal: SavingsGoalView): Record<string, unknown> {
  return {
    id: goal.id,
    workspace_id: goal.workspaceId,
    owner_user_id: goal.ownerUserId,
    name: goal.name,
    currency: goal.currency,
    target_cents: goal.targetCents,
    current_cents: goal.currentCents,
    manual_current_cents: goal.manualCurrentCents,
    remaining_cents: goal.remainingCents,
    progress_bps: goal.progressBps,
    target_date: goal.targetDate,
    monthly_contribution_cents: goal.monthlyContributionCents,
    required_monthly_cents: goal.requiredMonthlyCents,
    months_to_completion: goal.monthsToCompletion,
    estimated_completion_month: goal.estimatedCompletionMonth,
    projection_status: goal.projectionStatus,
    allocation_bucket_id: goal.allocationBucketId,
    linked_account_id: goal.linkedAccountId,
    linked_account_name: goal.linkedAccountName,
    visibility: goal.visibility,
    status: goal.status,
    is_active: goal.isActive,
    created_at: goal.createdAt,
  };
}

export interface GoalsRouterOptions {
  readonly goalsRepo: GoalRepository;
}

export function createGoalsRouter(options: GoalsRouterOptions): Router {
  const router = Router();
  const { goalsRepo } = options;

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listGoalsQuerySchema, req.query);
      const result = await goalsRepo.listGoals({
        workspaceId: query.workspace_id,
        userId: auth.userId,
        currency: query.currency,
        includeInactive: query.include_inactive,
        currentMonth: currentUtcYearMonth(),
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        current_month: result.currentMonth,
        goals: result.goals.map(serializeGoal),
        summary: {
          total_target_cents: result.summary.totalTargetCents,
          total_current_cents: result.summary.totalCurrentCents,
          total_remaining_cents: result.summary.totalRemainingCents,
          completed_count: result.summary.completedCount,
          active_count: result.summary.activeCount,
        },
        count: result.goals.length,
      });
    }),
  );

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const body = parseWithSchema(createGoalBodySchema, req.body);
      const created = await goalsRepo.createGoal({
        workspaceId: body.workspace_id,
        ownerUserId: auth.userId,
        name: body.name,
        currency: body.currency,
        targetCents: body.target_cents,
        targetDate: body.target_date,
        monthlyContributionCents: body.monthly_contribution_cents,
        manualCurrentCents: body.manual_current_cents,
        allocationBucketId: body.allocation_bucket_id,
        linkedAccountId: body.linked_account_id,
        visibility: body.visibility,
        currentMonth: currentUtcYearMonth(),
      });

      res.status(201).json(serializeGoal(created));
    }),
  );

  router.patch(
    '/:goalId',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const params = parseWithSchema(goalIdParamSchema, req.params);
      const body = parseWithSchema(updateGoalBodySchema, req.body);

      const updated = await goalsRepo.updateGoal({
        goalId: params.goalId,
        userId: auth.userId,
        name: body.name,
        targetCents: body.target_cents,
        targetDate: body.target_date,
        monthlyContributionCents: body.monthly_contribution_cents,
        manualCurrentCents: body.manual_current_cents,
        allocationBucketId: body.allocation_bucket_id,
        linkedAccountId: body.linked_account_id,
        status: body.status,
        currentMonth: currentUtcYearMonth(),
      });

      res.status(200).json(serializeGoal(updated));
    }),
  );

  router.delete(
    '/:goalId',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const params = parseWithSchema(goalIdParamSchema, req.params);
      const deactivated = await goalsRepo.deactivateGoal({
        goalId: params.goalId,
        userId: auth.userId,
      });

      res.status(200).json({
        id: deactivated.id,
        is_active: deactivated.isActive,
      });
    }),
  );

  return router;
}
