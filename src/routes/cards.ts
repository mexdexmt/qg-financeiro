import { Router } from 'express';
import { z } from 'zod';
import { MAX_INSTALLMENT_COUNT } from '../domain/money';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import {
  boundedEffectiveDateSchema,
  boundedYearMonthSchema,
  parseWithSchema,
  uuidSchema,
} from '../http/validation';
import {
  computeCardPurchaseRequestHash,
  computeStatementPaymentRequestHash,
  type CardRepository,
  type CreatedCardPurchaseRecord,
  type CreditCardListItem,
  type CreditCardRecord,
  type StatementPaymentRecord,
} from '../repositories/m2-types';

const MAX_AMOUNT_CENTS = 10_000_000_000_000;
const IDEMPOTENCY_KEY_REGEX = /^[!-~]{1,128}$/;

const visibilitySchema = z.enum(['PRIVATE', 'SHARED']);
const statementStatusSchema = z.enum(['OPEN', 'CLOSED', 'PARTIAL', 'PAID', 'OVERDUE']);

const positiveCentsSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v), 'Expected safe integer cents')
  .refine((v) => v >= 1 && v <= MAX_AMOUNT_CENTS, `Amount must be between 1 and ${MAX_AMOUNT_CENTS} cents`);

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
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code')
      .default('BRL'),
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

const listInstallmentsQuerySchema = z
  .object({
    status: z.enum(['ACTIVE', 'COMPLETED', 'CANCELLED', 'ALL']).default('ACTIVE'),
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
}

export function createCardsRouter(options: CardsRouterOptions): Router {
  const router = Router();
  const { cardsRepo } = options;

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
