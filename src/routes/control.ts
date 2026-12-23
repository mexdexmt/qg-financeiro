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
import { parseWithSchema } from '../http/validation';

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

export function createControlRouter(): Router {
  const router = Router();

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

  return router;
}
