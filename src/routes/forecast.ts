import { Router } from 'express';
import { z } from 'zod';
import { MAX_FORECAST_MONTHS, MIN_FORECAST_MONTHS } from '../domain/forecast';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedYearMonthSchema, parseWithSchema, uuidSchema } from '../http/validation';
import type { ForecastRepository, RecurringCashflowRecord } from '../repositories/m2-types';

const MAX_AMOUNT_CENTS = 10_000_000_000_000;

const nonNegativeIntQueryString = z
  .string()
  .regex(/^\d+$/, 'Expected a non-negative integer')
  .transform((value) => Number(value))
  .refine((value) => Number.isSafeInteger(value), 'Integer out of safe range');

const cashflowForecastQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    months: nonNegativeIntQueryString
      .refine(
        (v) => v >= MIN_FORECAST_MONTHS && v <= MAX_FORECAST_MONTHS,
        `months must be between ${MIN_FORECAST_MONTHS} and ${MAX_FORECAST_MONTHS}`,
      )
      .optional(),
    from_month: boundedYearMonthSchema.optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code')
      .optional(),
    expected_monthly_income_cents: nonNegativeIntQueryString
      .refine((v) => v >= 0 && v <= MAX_AMOUNT_CENTS, `Value must be in [0, ${MAX_AMOUNT_CENTS}]`)
      .optional(),
    expected_monthly_fixed_expenses_cents: nonNegativeIntQueryString
      .refine((v) => v >= 0 && v <= MAX_AMOUNT_CENTS, `Value must be in [0, ${MAX_AMOUNT_CENTS}]`)
      .optional(),
  })
  .strict();

const listRecurringQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code')
      .optional(),
  })
  .strict();

const createRecurringBodySchema = z
  .object({
    workspace_id: uuidSchema,
    name: z.string().trim().min(1, 'name is required').max(100),
    direction: z.enum(['INCOME', 'EXPENSE']),
    amount_cents: z
      .number()
      .refine(
        (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_AMOUNT_CENTS,
        `amount_cents must be a safe integer in [1, ${MAX_AMOUNT_CENTS}]`,
      ),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code')
      .default('BRL'),
    day_of_month: z
      .number()
      .refine(
        (v) => Number.isSafeInteger(v) && v >= 1 && v <= 28,
        'day_of_month must be an integer in 1..28',
      ),
    visibility: z.enum(['PRIVATE', 'SHARED']).default('PRIVATE'),
  })
  .strict();

const recurringIdParamSchema = z
  .object({
    recurringId: uuidSchema,
  })
  .strict();

function currentUtcYearMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function serializeRecurring(item: RecurringCashflowRecord): Record<string, unknown> {
  return {
    id: item.id,
    workspace_id: item.workspaceId,
    owner_user_id: item.ownerUserId,
    visibility: item.visibility,
    name: item.name,
    direction: item.direction,
    amount_cents: item.amountCents,
    currency: item.currency,
    day_of_month: item.dayOfMonth,
    is_active: item.isActive,
    created_at: item.createdAt,
  };
}

export interface ForecastRouterOptions {
  readonly forecastRepo: ForecastRepository;
}

export function createForecastRouter(options: ForecastRouterOptions): Router {
  const router = Router();
  const { forecastRepo } = options;

  router.get(
    '/cashflow',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(cashflowForecastQuerySchema, req.query);
      const result = await forecastRepo.getCashflowForecast({
        workspaceId: query.workspace_id,
        userId: auth.userId,
        months: query.months ?? 6,
        fromMonth: query.from_month ?? currentUtcYearMonth(),
        currency: query.currency,
        expectedMonthlyIncomeCents: query.expected_monthly_income_cents,
        expectedMonthlyFixedExpensesCents: query.expected_monthly_fixed_expenses_cents,
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        currency: result.currency,
        from_month: result.forecast.fromMonth,
        months_count: result.forecast.monthsCount,
        starting_liquid_balance_cents: result.forecast.startingLiquidBalanceCents,
        baseline_source: {
          income_override_applied: result.baselineSource.incomeOverrideApplied,
          fixed_expenses_override_applied: result.baselineSource.fixedExpensesOverrideApplied,
          expected_monthly_income_cents: result.baselineSource.expectedMonthlyIncomeCents,
          expected_monthly_fixed_expenses_cents:
            result.baselineSource.expectedMonthlyFixedExpensesCents,
        },
        months: result.forecast.months.map((m) => ({
          month: m.month,
          expected_income_cents: m.expectedIncomeCents,
          fixed_expenses_cents: m.fixedExpensesCents,
          card_statements_due_cents: m.cardStatementsDueCents,
          net_cashflow_cents: m.netCashflowCents,
          projected_ending_balance_cents: m.projectedEndingBalanceCents,
          is_deficit: m.isDeficit,
          card_breakdown: m.cardBreakdown.map((b) => ({
            card_id: b.cardId,
            card_name: b.cardName,
            statement_id: b.statementId,
            due_date: b.dueDate,
            amount_cents: b.amountCents,
            installment_count: b.installmentCount,
          })),
        })),
        summary: {
          total_committed_card_cents: result.forecast.summary.totalCommittedCardCents,
          min_projected_balance_cents: result.forecast.summary.minProjectedBalanceCents,
          deficit_months_count: result.forecast.summary.deficitMonthsCount,
          first_deficit_month: result.forecast.summary.firstDeficitMonth,
        },
      });
    }),
  );

  router.get(
    '/recurring',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listRecurringQuerySchema, req.query);
      const result = await forecastRepo.listRecurringCashflows({
        workspaceId: query.workspace_id,
        userId: auth.userId,
        currency: query.currency,
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        items: result.items.map(serializeRecurring),
        totals: {
          monthly_income_cents: result.totals.monthlyIncomeCents,
          monthly_fixed_expenses_cents: result.totals.monthlyFixedExpensesCents,
        },
        count: result.items.length,
      });
    }),
  );

  router.post(
    '/recurring',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const body = parseWithSchema(createRecurringBodySchema, req.body);
      const created = await forecastRepo.createRecurringCashflow({
        workspaceId: body.workspace_id,
        ownerUserId: auth.userId,
        visibility: body.visibility,
        name: body.name,
        direction: body.direction,
        amountCents: body.amount_cents,
        currency: body.currency,
        dayOfMonth: body.day_of_month,
      });

      res.status(201).json(serializeRecurring(created));
    }),
  );

  router.delete(
    '/recurring/:recurringId',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const params = parseWithSchema(recurringIdParamSchema, req.params);
      const deactivated = await forecastRepo.deactivateRecurringCashflow({
        recurringId: params.recurringId,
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
