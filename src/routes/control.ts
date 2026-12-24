import { Router } from 'express';
import { z } from 'zod';
import {
  MAX_ANNUAL_RATE_BPS,
  MAX_INITIAL_BALANCE_CENTS,
  MAX_MONTHLY_CONTRIBUTION_CENTS,
  MAX_SIMULATOR_YEARS,
  MIN_SIMULATOR_YEARS,
  simulateCompoundYield,
  SimulatorError,
} from '../domain/simulator';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import { extractClientIp } from '../middleware/rate-limit';
import { hashClientIp } from '../repositories/m4-types';
import {
  sanitizeMetadataString,
  type LedgerMetadataRepository,
} from '../repositories/m6-types';

const simulatorBodySchema = z
  .object({
    initial_balance_cents: z
      .number()
      .int('initial_balance_cents must be an integer')
      .min(0, 'initial_balance_cents must be non-negative')
      .max(
        MAX_INITIAL_BALANCE_CENTS,
        `initial_balance_cents must be at most ${MAX_INITIAL_BALANCE_CENTS}`,
      ),
    monthly_contribution_cents: z
      .number()
      .int('monthly_contribution_cents must be an integer')
      .min(0, 'monthly_contribution_cents must be non-negative')
      .max(
        MAX_MONTHLY_CONTRIBUTION_CENTS,
        `monthly_contribution_cents must be at most ${MAX_MONTHLY_CONTRIBUTION_CENTS}`,
      ),
    years: z
      .number()
      .int('years must be an integer')
      .min(MIN_SIMULATOR_YEARS, `years must be at least ${MIN_SIMULATOR_YEARS}`)
      .max(MAX_SIMULATOR_YEARS, `years must be at most ${MAX_SIMULATOR_YEARS}`),
    annual_rate_bps: z
      .number()
      .int('annual_rate_bps must be an integer')
      .min(0, 'annual_rate_bps must be non-negative')
      .max(MAX_ANNUAL_RATE_BPS, `annual_rate_bps must be at most ${MAX_ANNUAL_RATE_BPS}`),
  })
  .strict();

const transactionIdParamSchema = z.object({
  transactionId: uuidSchema,
});

const ledgerMetadataBodySchema = z
  .object({
    description: z.string().trim().min(1).max(200).nullable().optional(),
    category: z.string().trim().min(1).max(64).nullable().optional(),
    counterparty: z.string().trim().min(1).max(120).nullable().optional(),
    effective_date: boundedEffectiveDateSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (payload) =>
      payload.description !== undefined ||
      payload.category !== undefined ||
      payload.counterparty !== undefined ||
      payload.effective_date !== undefined,
    {
      message:
        'At least one of description, category, counterparty, or effective_date must be provided',
    },
  );

function sanitizeNullableMetadataField(
  raw: string | null | undefined,
  maxLength: number,
  fieldName: string,
): string | null | undefined {
  if (raw === undefined || raw === null) {
    return raw;
  }
  const sanitized = sanitizeMetadataString(raw, maxLength);
  if (sanitized.length === 0) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${fieldName} must contain valid non-formula characters`,
    );
  }
  return sanitized;
}

export interface ControlRouterOptions {
  readonly ledgerMetadataRepo?: LedgerMetadataRepository;
}

export function createControlRouter(options: ControlRouterOptions = {}): Router {
  const router = Router();
  const { ledgerMetadataRepo } = options;

  router.post(
    '/simulator',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(simulatorBodySchema, req.body);

      let result;
      try {
        result = simulateCompoundYield({
          initialBalanceCents: payload.initial_balance_cents,
          monthlyContributionCents: payload.monthly_contribution_cents,
          years: payload.years,
          annualRateBps: payload.annual_rate_bps,
        });
      } catch (err) {
        if (err instanceof SimulatorError) {
          if (err.code === 'PROJECTION_OVERFLOW') {
            throw new HttpError(422, 'PROJECTION_OVERFLOW', err.message);
          }
          throw new HttpError(400, 'VALIDATION_ERROR', err.message);
        }
        throw err;
      }

      res.status(200).json({
        initial_balance_cents: result.initialBalanceCents,
        total_contributed_cents: result.totalContributedCents,
        total_yield_cents: result.totalYieldCents,
        final_balance_cents: result.finalBalanceCents,
        yearly_series: result.yearlySeries.map((point) => ({
          year: point.year,
          contributed_cents: point.contributedCents,
          yield_cents: point.yieldCents,
          ending_balance_cents: point.endingBalanceCents,
        })),
      });
    }),
  );

  if (ledgerMetadataRepo !== undefined) {
    router.patch(
      '/ledger/:transactionId/metadata',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const { transactionId } = parseWithSchema(transactionIdParamSchema, req.params);
        const payload = parseWithSchema(ledgerMetadataBodySchema, req.body);

        const customDescription = sanitizeNullableMetadataField(
          payload.description,
          200,
          'description',
        );
        const category = sanitizeNullableMetadataField(payload.category, 64, 'category');
        const counterparty = sanitizeNullableMetadataField(
          payload.counterparty,
          120,
          'counterparty',
        );

        const updated = await ledgerMetadataRepo.upsertMetadata({
          transactionId,
          userId: req.auth.userId,
          customDescription,
          category,
          counterparty,
          customDate: payload.effective_date,
          ipHash: hashClientIp(extractClientIp(req)),
        });

        res.status(200).json({
          transaction_id: updated.transactionId,
          workspace_id: updated.workspaceId,
          custom_description: updated.customDescription,
          category: updated.category,
          counterparty: updated.counterparty,
          custom_date: updated.customDate,
          updated_by_user_id: updated.updatedByUserId,
          updated_at: updated.updatedAt,
        });
      }),
    );
  }

  return router;
}
