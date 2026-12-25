import { Router } from 'express';
import { z } from 'zod';
import type { BillingYearMonth } from '../domain/billing-cycle';
import {
  CreditPayoffError,
  MAX_MONTHLY_REVOLVING_RATE_BPS,
  MIN_MONTHLY_REVOLVING_RATE_BPS,
  simulateStatementPayoff,
} from '../domain/credit-payoff';
import {
  CARD_SKINS,
  MAX_EXIT_PLAN_MONTHS,
  MAX_PLAN_CENTS,
  MIN_EXIT_PLAN_MONTHS,
} from '../domain/credit-plans';
import { MAX_INSTALLMENT_COUNT } from '../domain/money';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import {
  boundedEffectiveDateSchema,
  boundedYearMonthSchema,
  parseWithSchema,
  uuidSchema,
} from '../http/validation';
import { extractClientIp } from '../middleware/rate-limit';
import {
  computeCardPurchaseRequestHash,
  computeStatementPaymentRequestHash,
  type CardRepository,
  type CreatedCardPurchaseRecord,
  type CreditCardListItem,
  type CreditCardRecord,
  type StatementPaymentRecord,
} from '../repositories/m2-types';
import { hashClientIp } from '../repositories/m4-types';
import {
  currentUtcYearMonth,
  type ContainmentPlanResponse,
  type CreditExitPlanResponse,
  type Phase3bRepositories,
} from '../repositories/m7-types';

const MAX_AMOUNT_CENTS = 10_000_000_000_000;
const IDEMPOTENCY_KEY_REGEX = /^[!-~]{1,128}$/;

const visibilitySchema = z.enum(['PRIVATE', 'SHARED']);
const statementStatusSchema = z.enum(['OPEN', 'CLOSED', 'PARTIAL', 'PAID', 'OVERDUE']);

const positiveCentsSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v), 'Expected safe integer cents')
  .refine((v) => v >= 1 && v <= MAX_AMOUNT_CENTS, `Amount must be between 1 and ${MAX_AMOUNT_CENTS} cents`);

const cardSkinSchema = z.enum(CARD_SKINS);
const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code');
const nonNegativePlanCentsSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v), 'Expected safe integer cents')
  .refine(
    (v) => v >= 0 && v <= MAX_PLAN_CENTS,
    `Amount must be between 0 and ${MAX_PLAN_CENTS} cents`,
  );

const createCardBodySchema = z
  .object({
    workspace_id: uuidSchema,
    name: z.string().trim().min(1, 'Card name is required').max(100),
    last_four: z
      .string()
      .regex(/^\d{4}$/, 'last_four must be exactly 4 digits')
      .nullable()
      .optional()
      .default(null),
    skin: cardSkinSchema.optional().default('black'),
    monthly_ceiling_cents: positiveCentsSchema.nullable().optional().default(null),
    currency: currencySchema.default('BRL'),
    credit_limit_cents: positiveCentsSchema,
    closing_day: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v >= 1 && v <= 31, 'closing_day must be an integer in 1..31'),
    due_day: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v >= 1 && v <= 31, 'due_day must be an integer in 1..31'),
    visibility: visibilitySchema.default('PRIVATE'),
    liability_account_id: uuidSchema.optional(),
    auto_create_account: z.boolean().optional().default(false),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasAccount = data.liability_account_id !== undefined;
    if (data.auto_create_account && hasAccount) {
      ctx.addIssue({
        code: 'custom',
        path: ['liability_account_id'],
        message: 'Provide either liability_account_id or auto_create_account=true, not both',
      });
    } else if (!data.auto_create_account && !hasAccount) {
      ctx.addIssue({
        code: 'custom',
        path: ['liability_account_id'],
        message: 'Either liability_account_id or auto_create_account=true is required',
      });
    }
  });

const listCardsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    include_archived: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
  })
  .strict();

const cardIdParamSchema = z.object({ cardId: uuidSchema }).strict();

const cardStatementParamSchema = z
  .object({
    cardId: uuidSchema,
    statementId: uuidSchema,
  })
  .strict();

const createPurchaseBodySchema = z
  .object({
    description: z.string().trim().min(1, 'description is required').max(255),
    purchase_date: boundedEffectiveDateSchema,
    total_cents: positiveCentsSchema,
    installment_count: z
      .number()
      .refine(
        (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_INSTALLMENT_COUNT,
        `installment_count must be an integer in 1..${MAX_INSTALLMENT_COUNT}`,
      ),
    expense_account_id: uuidSchema,
    remainder_strategy: z.enum(['FIRST', 'LAST']).default('FIRST'),
    allow_over_limit: z.boolean().default(false),
  })
  .strict();

const listStatementsQuerySchema = z
  .object({
    status: statementStatusSchema.optional(),
    from_month: boundedYearMonthSchema.optional(),
    to_month: boundedYearMonthSchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.from_month !== undefined &&
      data.to_month !== undefined &&
      data.from_month > data.to_month
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['from_month'],
        message: 'from_month must be less than or equal to to_month',
      });
    }
  });

const payStatementBodySchema = z
  .object({
    source_account_id: uuidSchema,
    amount_cents: positiveCentsSchema.optional(),
    effective_date: boundedEffectiveDateSchema.optional(),
    memo: z.string().max(255).nullable().optional().default(null),
  })
  .strict();

const simulateStatementPaymentBodySchema = z
  .object({
    proposed_payment_cents: nonNegativePlanCentsSchema,
    monthly_revolving_rate_bps: z
      .number()
      .refine(
        (v) =>
          Number.isSafeInteger(v) &&
          v >= MIN_MONTHLY_REVOLVING_RATE_BPS &&
          v <= MAX_MONTHLY_REVOLVING_RATE_BPS,
        `monthly_revolving_rate_bps must be an integer between ${MIN_MONTHLY_REVOLVING_RATE_BPS} and ${MAX_MONTHLY_REVOLVING_RATE_BPS}`,
      )
      .optional(),
  })
  .strict();

const listInstallmentsQuerySchema = z
  .object({
    status: z.enum(['ACTIVE', 'COMPLETED', 'CANCELLED', 'ALL']).default('ACTIVE'),
  })
  .strict();

const updateCardAppearanceBodySchema = z
  .object({
    skin: cardSkinSchema.optional(),
    last_four: z
      .string()
      .regex(/^\d{4}$/, 'last_four must be exactly 4 digits')
      .nullable()
      .optional(),
  })
  .strict()
  .refine((payload) => payload.skin !== undefined || payload.last_four !== undefined, {
    message: 'At least one of skin or last_four must be provided',
  });

const listInvoicesQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    card_id: uuidSchema.optional(),
    month: boundedYearMonthSchema.optional(),
    from_month: boundedYearMonthSchema.optional(),
    months: z
      .string()
      .regex(/^\d+$/, 'months must be an integer between 1 and 12')
      .transform((v) => Number(v))
      .refine((v) => Number.isSafeInteger(v) && v >= 1 && v <= 12, 'months must be between 1 and 12')
      .optional(),
    currency: currencySchema.optional(),
  })
  .strict();

const getContainmentPlanQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    month: boundedYearMonthSchema.optional(),
    visibility: visibilitySchema.optional(),
    currency: currencySchema.optional(),
  })
  .strict();

const putContainmentPlanBodySchema = z
  .object({
    workspace_id: uuidSchema,
    visibility: visibilitySchema.optional(),
    currency: currencySchema.optional(),
    month: boundedYearMonthSchema.optional(),
    global_monthly_ceiling_cents: positiveCentsSchema,
    card_ceilings: z
      .array(
        z
          .object({
            card_id: uuidSchema,
            monthly_ceiling_cents: positiveCentsSchema.nullable(),
          })
          .strict(),
      )
      .max(50)
      .optional()
      .default([]),
  })
  .strict();

const getExitPlanQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    visibility: visibilitySchema.optional(),
    currency: currencySchema.optional(),
  })
  .strict();

const putExitPlanBodySchema = z
  .object({
    workspace_id: uuidSchema,
    visibility: visibilitySchema.optional(),
    currency: currencySchema.optional(),
    monthly_credit_cap_cents: nonNegativePlanCentsSchema,
    target_months: z
      .number()
      .refine(
        (v) =>
          Number.isSafeInteger(v) &&
          v >= MIN_EXIT_PLAN_MONTHS &&
          v <= MAX_EXIT_PLAN_MONTHS,
        `target_months must be an integer in ${MIN_EXIT_PLAN_MONTHS}..${MAX_EXIT_PLAN_MONTHS}`,
      ),
    start_month: boundedYearMonthSchema,
  })
  .strict();

function requireIdempotencyKeyHeader(rawKey: string | undefined): string {
  if (rawKey === undefined || !IDEMPOTENCY_KEY_REGEX.test(rawKey)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Valid Idempotency-Key header is required', [
      {
        path: 'Idempotency-Key',
        message: 'Must be 1 to 128 printable ASCII characters with no whitespace',
      },
    ]);
  }
  return rawKey;
}

function currentUtcIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function serializeCard(card: CreditCardRecord): Record<string, unknown> {
  return {
    id: card.id,
    workspace_id: card.workspaceId,
    owner_user_id: card.ownerUserId,
    liability_account_id: card.liabilityAccountId,
    name: card.name,
    last_four: card.lastFour,
    skin: card.skin,
    monthly_ceiling_cents: card.monthlyCeilingCents,
    currency: card.currency,
    credit_limit_cents: card.creditLimitCents,
    closing_day: card.closingDay,
    due_day: card.dueDay,
    visibility: card.visibility,
    is_archived: card.isArchived,
    used_limit_cents: card.usedLimitCents,
    available_limit_cents: card.availableLimitCents,
    created_at: card.createdAt,
  };
}

function serializeContainmentResponse(res: ContainmentPlanResponse): Record<string, unknown> {
  return {
    workspace_id: res.workspaceId,
    currency: res.currency,
    is_configured: res.isConfigured,
    plan:
      res.plan === null
        ? null
        : {
            id: res.plan.id,
            visibility: res.plan.visibility,
            global_monthly_ceiling_cents: res.plan.globalMonthlyCeilingCents,
            updated_at: res.plan.updatedAt,
          },
    evaluation:
      res.evaluation === null
        ? null
        : {
            month: res.evaluation.month,
            global_monthly_ceiling_cents: res.evaluation.globalMonthlyCeilingCents,
            total_month_cents: res.evaluation.totalMonthCents,
            global_utilization_bps: res.evaluation.globalUtilizationBps,
            remaining_global_cents: res.evaluation.remainingGlobalCents,
            global_status: res.evaluation.globalStatus,
            cards: res.evaluation.cards.map((c) => ({
              card_id: c.cardId,
              card_name: c.cardName,
              monthly_ceiling_cents: c.monthlyCeilingCents,
              month_total_cents: c.monthTotalCents,
              utilization_bps: c.utilizationBps,
              remaining_cents: c.remainingCents,
              status: c.status,
            })),
          },
  };
}

function serializeExitPlanResponse(res: CreditExitPlanResponse): Record<string, unknown> {
  return {
    workspace_id: res.workspaceId,
    currency: res.currency,
    is_configured: res.isConfigured,
    plan:
      res.plan === null
        ? null
        : {
            id: res.plan.id,
            visibility: res.plan.visibility,
            monthly_credit_cap_cents: res.plan.monthlyCreditCapCents,
            target_months: res.plan.targetMonths,
            start_month: res.plan.startMonth,
            updated_at: res.plan.updatedAt,
          },
    evaluation:
      res.evaluation === null
        ? null
        : {
            start_month: res.evaluation.startMonth,
            target_months: res.evaluation.targetMonths,
            monthly_credit_cap_cents: res.evaluation.monthlyCreditCapCents,
            months: res.evaluation.months.map((m) => ({
              month: m.month,
              month_index: m.monthIndex,
              target_cap_cents: m.targetCapCents,
              committed_cents: m.committedCents,
              excess_cents: m.excessCents,
              is_compromised: m.isCompromised,
            })),
            summary: {
              compromised_months_count: res.evaluation.summary.compromisedMonthsCount,
              first_compromised_month: res.evaluation.summary.firstCompromisedMonth,
              total_excess_cents: res.evaluation.summary.totalExcessCents,
              total_committed_horizon_cents: res.evaluation.summary.totalCommittedHorizonCents,
              beyond_horizon_committed_cents: res.evaluation.summary.beyondHorizonCommittedCents,
              projected_zero_month: res.evaluation.summary.projectedZeroMonth,
              within_target_horizon: res.evaluation.summary.withinTargetHorizon,
              plan_status: res.evaluation.summary.planStatus,
            },
          },
  };
}

function serializeCardListItem(card: CreditCardListItem): Record<string, unknown> {
  return {
    ...serializeCard(card),
    next_statement_month: card.nextStatementMonth,
    next_statement_due_date: card.nextStatementDueDate,
    next_statement_total_cents: card.nextStatementTotalCents,
    next_statement_remaining_cents: card.nextStatementRemainingCents,
    active_installment_plans_count: card.activeInstallmentPlansCount,
  };
}

function serializePurchase(purchase: CreatedCardPurchaseRecord): Record<string, unknown> {
  return {
    id: purchase.id,
    workspace_id: purchase.workspaceId,
    owner_user_id: purchase.ownerUserId,
    credit_card_id: purchase.creditCardId,
    expense_account_id: purchase.expenseAccountId,
    ledger_transaction_id: purchase.ledgerTransactionId,
    idempotency_key: purchase.idempotencyKey,
    description: purchase.description,
    purchase_date: purchase.purchaseDate,
    total_cents: purchase.totalCents,
    installment_count: purchase.installmentCount,
    remainder_strategy: purchase.remainderStrategy,
    visibility: purchase.visibility,
    status: purchase.status,
    created_at: purchase.createdAt,
    items: purchase.items.map((item) => ({
      id: item.id,
      card_statement_id: item.cardStatementId,
      installment_number: item.installmentNumber,
      total_installments: item.totalInstallments,
      amount_cents: item.amountCents,
      statement_month: item.statementMonth,
      closing_date: item.closingDate,
      due_date: item.dueDate,
      status: item.status,
    })),
  };
}

function serializeStatementPayment(payment: StatementPaymentRecord): Record<string, unknown> {
  return {
    payment_id: payment.paymentId,
    workspace_id: payment.workspaceId,
    credit_card_id: payment.creditCardId,
    card_statement_id: payment.cardStatementId,
    source_account_id: payment.sourceAccountId,
    ledger_transaction_id: payment.ledgerTransactionId,
    idempotency_key: payment.idempotencyKey,
    amount_cents: payment.amountCents,
    effective_date: payment.effectiveDate,
    statement: {
      id: payment.statement.id,
      statement_month: payment.statement.statementMonth,
      status: payment.statement.status,
      total_cents: payment.statement.totalCents,
      paid_cents: payment.statement.paidCents,
      remaining_cents: payment.statement.remainingCents,
    },
    created_at: payment.createdAt,
  };
}

export interface CardsRouterOptions {
  readonly cardsRepo: CardRepository;
  readonly phase3bRepo?: Phase3bRepositories;
}

export function createCardsRouter(options: CardsRouterOptions): Router {
  const router = Router();
  const { cardsRepo, phase3bRepo } = options;

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const body = parseWithSchema(createCardBodySchema, req.body);
      const created = await cardsRepo.createCard({
        workspaceId: body.workspace_id,
        ownerUserId: auth.userId,
        name: body.name,
        lastFour: body.last_four,
        skin: body.skin,
        monthlyCeilingCents: body.monthly_ceiling_cents,
        currency: body.currency,
        creditLimitCents: body.credit_limit_cents,
        closingDay: body.closing_day,
        dueDay: body.due_day,
        visibility: body.visibility,
        liabilityAccountId: body.liability_account_id,
        autoCreateAccount: body.auto_create_account,
      });

      res.status(201).json(serializeCard(created));
    }),
  );

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listCardsQuerySchema, req.query);
      const cards = await cardsRepo.listVisibleCards({
        workspaceId: query.workspace_id,
        userId: auth.userId,
        includeArchived: query.include_archived,
      });

      res.status(200).json({
        workspace_id: query.workspace_id,
        cards: cards.map(serializeCardListItem),
        count: cards.length,
      });
    }),
  );

  // Phase 3B static routes MUST be registered BEFORE parameterized /:cardId/* routes (INV-706)
  if (phase3bRepo !== undefined) {
    router.get(
      '/invoices',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const query = parseWithSchema(listInvoicesQuerySchema, req.query);
        const result = await phase3bRepo.listCardInvoices({
          workspaceId: query.workspace_id,
          userId: req.auth.userId,
          cardId: query.card_id,
          month: query.month,
          fromMonth: query.from_month,
          months: query.months,
          currency: query.currency,
        });

        res.status(200).json({
          workspace_id: result.workspaceId,
          currency: result.currency,
          card_id: result.cardId,
          from_month: result.fromMonth,
          months_count: result.monthsCount,
          invoices: result.invoices.map((inv) => ({
            month: inv.month,
            status: inv.status,
            total_cents: inv.totalCents,
            paid_cents: inv.paidCents,
            remaining_cents: inv.remainingCents,
            earliest_due_date: inv.earliestDueDate,
            per_card: inv.perCard.map((c) => ({
              card_id: c.cardId,
              card_name: c.cardName,
              skin: c.skin,
              last_four: c.lastFour,
              statement_id: c.statementId,
              closing_date: c.closingDate,
              due_date: c.dueDate,
              status: c.status,
              total_cents: c.totalCents,
              paid_cents: c.paidCents,
              remaining_cents: c.remainingCents,
            })),
            installment_items: inv.installmentItems.map((item) => ({
              id: item.id,
              card_id: item.cardId,
              card_name: item.cardName,
              installment_plan_id: item.installmentPlanId,
              description: item.description,
              purchase_date: item.purchaseDate,
              installment_number: item.installmentNumber,
              total_installments: item.totalInstallments,
              amount_cents: item.amountCents,
              due_date: item.dueDate,
              status: item.status,
            })),
          })),
        });
      }),
    );

    router.get(
      '/containment-plan',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const query = parseWithSchema(getContainmentPlanQuerySchema, req.query);
        const result = await phase3bRepo.getContainmentPlan({
          workspaceId: query.workspace_id,
          userId: req.auth.userId,
          month: query.month ?? currentUtcYearMonth(),
          visibility: query.visibility,
          currency: query.currency,
        });

        res.status(200).json(serializeContainmentResponse(result));
      }),
    );

    router.put(
      '/containment-plan',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const body = parseWithSchema(putContainmentPlanBodySchema, req.body);
        const result = await phase3bRepo.upsertContainmentPlan({
          workspaceId: body.workspace_id,
          userId: req.auth.userId,
          visibility: body.visibility,
          currency: body.currency,
          month: body.month ?? currentUtcYearMonth(),
          globalMonthlyCeilingCents: body.global_monthly_ceiling_cents,
          cardCeilings: body.card_ceilings.map((c) => ({
            cardId: c.card_id,
            monthlyCeilingCents: c.monthly_ceiling_cents,
          })),
          ipHash: hashClientIp(extractClientIp(req)),
        });

        res.status(200).json(serializeContainmentResponse(result));
      }),
    );

    router.get(
      '/credit-exit-plan',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const query = parseWithSchema(getExitPlanQuerySchema, req.query);
        const result = await phase3bRepo.getCreditExitPlan({
          workspaceId: query.workspace_id,
          userId: req.auth.userId,
          visibility: query.visibility,
          currency: query.currency,
        });

        res.status(200).json(serializeExitPlanResponse(result));
      }),
    );

    router.put(
      '/credit-exit-plan',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const body = parseWithSchema(putExitPlanBodySchema, req.body);
        const result = await phase3bRepo.upsertCreditExitPlan({
          workspaceId: body.workspace_id,
          userId: req.auth.userId,
          visibility: body.visibility,
          currency: body.currency,
          monthlyCreditCapCents: body.monthly_credit_cap_cents,
          targetMonths: body.target_months,
          startMonth: body.start_month,
          ipHash: hashClientIp(extractClientIp(req)),
        });

        res.status(200).json(serializeExitPlanResponse(result));
      }),
    );

    router.patch(
      '/:cardId/appearance',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const params = parseWithSchema(cardIdParamSchema, req.params);
        const body = parseWithSchema(updateCardAppearanceBodySchema, req.body);

        const updated = await phase3bRepo.updateCardAppearance({
          cardId: params.cardId,
          userId: req.auth.userId,
          skin: body.skin,
          lastFour: body.last_four,
          ipHash: hashClientIp(extractClientIp(req)),
        });

        res.status(200).json({
          id: updated.id,
          workspace_id: updated.workspaceId,
          skin: updated.skin,
          last_four: updated.lastFour,
          monthly_ceiling_cents: updated.monthlyCeilingCents,
          updated_at: updated.updatedAt,
        });
      }),
    );
  }

  router.post(
    '/:cardId/purchases',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const idempotencyKey = requireIdempotencyKeyHeader(req.header('idempotency-key'));
      const params = parseWithSchema(cardIdParamSchema, req.params);
      const body = parseWithSchema(createPurchaseBodySchema, req.body);

      const requestHash = computeCardPurchaseRequestHash({
        cardId: params.cardId,
        description: body.description,
        purchaseDate: body.purchase_date,
        totalCents: body.total_cents,
        installmentCount: body.installment_count,
        expenseAccountId: body.expense_account_id,
        remainderStrategy: body.remainder_strategy,
        allowOverLimit: body.allow_over_limit,
      });

      const result = await cardsRepo.createCardPurchase({
        cardId: params.cardId,
        ownerUserId: auth.userId,
        idempotencyKey,
        requestHash,
        description: body.description,
        purchaseDate: body.purchase_date,
        totalCents: body.total_cents,
        installmentCount: body.installment_count,
        expenseAccountId: body.expense_account_id,
        remainderStrategy: body.remainder_strategy,
        allowOverLimit: body.allow_over_limit,
      });

      if (result.replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(200).json(serializePurchase(result.purchase));
        return;
      }

      res.status(201).json(serializePurchase(result.purchase));
    }),
  );

  router.get(
    '/:cardId/statements',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const params = parseWithSchema(cardIdParamSchema, req.params);
      const query = parseWithSchema(listStatementsQuerySchema, req.query);

      const result = await cardsRepo.listCardStatements({
        cardId: params.cardId,
        userId: auth.userId,
        status: query.status,
        fromMonth: query.from_month,
        toMonth: query.to_month,
      });

      res.status(200).json({
        credit_card_id: result.creditCardId,
        workspace_id: result.workspaceId,
        currency: result.currency,
        statements: result.statements.map((stmt) => ({
          id: stmt.id,
          statement_month: stmt.statementMonth,
          period_start_date: stmt.periodStartDate,
          closing_date: stmt.closingDate,
          due_date: stmt.dueDate,
          status: stmt.status,
          total_cents: stmt.totalCents,
          paid_cents: stmt.paidCents,
          remaining_cents: stmt.remainingCents,
          installment_count: stmt.installmentCount,
        })),
        count: result.statements.length,
      });
    }),
  );

  router.post(
    '/:cardId/statements/:statementId/pay',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const idempotencyKey = requireIdempotencyKeyHeader(req.header('idempotency-key'));
      const params = parseWithSchema(cardStatementParamSchema, req.params);
      const body = parseWithSchema(payStatementBodySchema, req.body);

      const effectiveDate = body.effective_date ?? currentUtcIsoDate();
      const requestHash = computeStatementPaymentRequestHash({
        cardId: params.cardId,
        statementId: params.statementId,
        sourceAccountId: body.source_account_id,
        amountCents: body.amount_cents ?? null,
        effectiveDate,
        memo: body.memo,
      });

      const result = await cardsRepo.payCardStatement({
        cardId: params.cardId,
        statementId: params.statementId,
        ownerUserId: auth.userId,
        idempotencyKey,
        requestHash,
        sourceAccountId: body.source_account_id,
        amountCents: body.amount_cents ?? null,
        effectiveDate,
        memo: body.memo,
      });

      if (result.replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(200).json(serializeStatementPayment(result.payment));
        return;
      }

      res.status(201).json(serializeStatementPayment(result.payment));
    }),
  );

  // Phase 11B (Stage 11B): Interactive Card Payment Wheel — read-only revolving payoff simulator
  router.post(
    '/:cardId/statements/:statementId/simulate-payment',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const params = parseWithSchema(cardStatementParamSchema, req.params);
      const body = parseWithSchema(simulateStatementPaymentBodySchema, req.body);

      // Enforces workspace membership & card visibility (stealth 404 on cross-workspace / foreign PRIVATE)
      const statementsResult = await cardsRepo.listCardStatements({
        cardId: params.cardId,
        userId: auth.userId,
      });

      const stmt = statementsResult.statements.find((s) => s.id === params.statementId);
      if (stmt === undefined) {
        throw new HttpError(404, 'STATEMENT_NOT_FOUND', 'Credit card statement not found');
      }

      let containmentCapCents: number | null = null;
      let exitPlanMonthlyCapCents: number | null = null;

      if (phase3bRepo !== undefined) {
        const [containmentResp, exitPlanResp] = await Promise.all([
          phase3bRepo.getContainmentPlan({
            workspaceId: statementsResult.workspaceId,
            userId: auth.userId,
            month: stmt.statementMonth as BillingYearMonth,
            currency: statementsResult.currency,
          }),
          phase3bRepo.getCreditExitPlan({
            workspaceId: statementsResult.workspaceId,
            userId: auth.userId,
            currency: statementsResult.currency,
          }),
        ]);

        const cardEval = containmentResp.evaluation?.cards.find(
          (c) => c.cardId === params.cardId,
        );
        containmentCapCents =
          cardEval?.monthlyCeilingCents ??
          containmentResp.plan?.globalMonthlyCeilingCents ??
          null;
        exitPlanMonthlyCapCents = exitPlanResp.plan?.monthlyCreditCapCents ?? null;
      }

      if (containmentCapCents === null) {
        const visibleCards = await cardsRepo.listVisibleCards({
          workspaceId: statementsResult.workspaceId,
          userId: auth.userId,
          includeArchived: true,
        });
        const cardRecord = visibleCards.find((c) => c.id === params.cardId);
        containmentCapCents = cardRecord?.monthlyCeilingCents ?? null;
      }

      let simulation;
      try {
        simulation = simulateStatementPayoff({
          statementTotalCents: stmt.totalCents,
          alreadyPaidCents: stmt.paidCents,
          statementRemainingCents: stmt.remainingCents,
          proposedPaymentCents: body.proposed_payment_cents,
          monthlyRevolvingRateBps: body.monthly_revolving_rate_bps,
          containmentCapCents,
          exitPlanMonthlyCapCents,
        });
      } catch (err) {
        if (err instanceof CreditPayoffError) {
          throw new HttpError(400, 'VALIDATION_ERROR', err.message);
        }
        throw err;
      }

      res.status(200).json({
        card_id: params.cardId,
        statement_id: stmt.id,
        currency: statementsResult.currency,
        statement_total_cents: simulation.statement_total_cents,
        already_paid_cents: simulation.already_paid_cents,
        remaining_due_cents: simulation.remaining_due_cents,
        minimum_payment_cents: simulation.minimum_payment_cents,
        proposed_payment_cents: simulation.proposed_payment_cents,
        unpaid_balance_cents: simulation.unpaid_balance_cents,
        payment_ratio_bps: simulation.payment_ratio_bps,
        monthly_revolving_rate_bps: simulation.monthly_revolving_rate_bps,
        next_cycle_revolving_interest_cents: simulation.next_cycle_revolving_interest_cents,
        interest_avoided_vs_minimum_cents: simulation.interest_avoided_vs_minimum_cents,
        full_payoff_additional_savings_cents: simulation.full_payoff_additional_savings_cents,
        containment_cap_cents: simulation.containment_cap_cents,
        containment_status: simulation.containment_status,
        estimated_exit_months_delta: simulation.estimated_exit_months_delta,
        risk_zone: simulation.risk_zone,
      });
    }),
  );

  router.get(
    '/:cardId/installments',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const params = parseWithSchema(cardIdParamSchema, req.params);
      const query = parseWithSchema(listInstallmentsQuerySchema, req.query);

      const result = await cardsRepo.listCardInstallments({
        cardId: params.cardId,
        userId: auth.userId,
        status: query.status,
      });

      res.status(200).json({
        credit_card_id: result.creditCardId,
        workspace_id: result.workspaceId,
        currency: result.currency,
        installment_plans: result.installmentPlans.map((plan) => ({
          id: plan.id,
          description: plan.description,
          purchase_date: plan.purchaseDate,
          total_cents: plan.totalCents,
          installment_count: plan.installmentCount,
          remainder_strategy: plan.remainderStrategy,
          expense_account_id: plan.expenseAccountId,
          ledger_transaction_id: plan.ledgerTransactionId,
          status: plan.status,
          paid_installments_count: plan.paidInstallmentsCount,
          remaining_cents: plan.remainingCents,
          items: plan.items.map((item) => ({
            id: item.id,
            installment_number: item.installmentNumber,
            total_installments: item.totalInstallments,
            statement_month: item.statementMonth,
            due_date: item.dueDate,
            amount_cents: item.amountCents,
            status: item.status,
          })),
        })),
        count: result.installmentPlans.length,
      });
    }),
  );

  return router;
}
