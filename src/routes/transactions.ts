import { Router } from 'express';
import { z } from 'zod';
import { OWNERSHIP_FILTERS } from '../domain/family-collaboration';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import {
  computeTransactionRequestHash,
  type LedgerRepository,
  type LedgerTransactionRecord,
} from '../repositories/types';

// Operational per-entry cap: R$ 100 billion keeps cumulative sums well below Number.MAX_SAFE_INTEGER (QG-SEC-009)
const MAX_SINGLE_ENTRY_CENTS = 10_000_000_000_000;
const IDEMPOTENCY_KEY_REGEX = /^[!-~]{1,128}$/;

const visibilitySchema = z.enum(['PRIVATE', 'SHARED']);
const ownershipSchema = z.enum(OWNERSHIP_FILTERS);
const ledgerDirectionSchema = z.enum(['inflow', 'outflow', 'transfer']);

const ledgerEntryInputSchema = z
  .object({
    account_id: uuidSchema,
    amount_cents: z
      .number()
      .refine((v) => Number.isSafeInteger(v), 'Expected safe integer cents')
      .refine((v) => v !== 0, 'amount_cents must be non-zero')
      .refine(
        (v) => Math.abs(v) <= MAX_SINGLE_ENTRY_CENTS,
        `Absolute amount_cents must not exceed ${MAX_SINGLE_ENTRY_CENTS}`,
      ),
    memo: z.string().max(255).nullable().optional().default(null),
  })
  .strict();

const createTransactionBodySchema = z
  .object({
    workspace_id: uuidSchema,
    effective_date: boundedEffectiveDateSchema,
    description: z.string().trim().min(1, 'description is required').max(255),
    visibility: visibilitySchema.default('PRIVATE'),
    reversal_of_transaction_id: uuidSchema.nullable().optional().default(null),
    entries: z
      .array(ledgerEntryInputSchema)
      .min(2, 'At least 2 ledger entries are required')
      .max(50, 'At most 50 ledger entries are allowed per transaction'),
  })
  .strict();

const nonNegativeIntString = z
  .string()
  .regex(/^\d+$/, 'Expected a non-negative integer')
  .transform((value) => Number(value))
  .refine((value) => Number.isSafeInteger(value), 'Integer out of safe range');

const listTransactionsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    account_id: uuidSchema.optional(),
    from_date: boundedEffectiveDateSchema.optional(),
    to_date: boundedEffectiveDateSchema.optional(),
    visibility: visibilitySchema.optional(),
    ownership: ownershipSchema.optional(),
    direction: ledgerDirectionSchema.optional(),
    limit: nonNegativeIntString
      .refine((v) => v >= 1 && v <= 100, 'limit must be between 1 and 100')
      .optional(),
    offset: nonNegativeIntString
      .refine((v) => v >= 0, 'offset must be >= 0')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.from_date !== undefined &&
      data.to_date !== undefined &&
      data.from_date > data.to_date
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['from_date'],
        message: 'from_date must be less than or equal to to_date',
      });
    }
  });

function serializeTransaction(tx: LedgerTransactionRecord): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: tx.id,
    workspace_id: tx.workspaceId,
    owner_user_id: tx.ownerUserId,
    idempotency_key: tx.idempotencyKey,
    currency: tx.currency,
    effective_date: tx.effectiveDate,
    description: tx.description,
    visibility: tx.visibility,
    reversal_of_transaction_id: tx.reversalOfTransactionId,
    created_at: tx.createdAt,
    entries: tx.entries.map((entry) => ({
      id: entry.id,
      account_id: entry.accountId,
      amount_cents: entry.amountCents,
      memo: entry.memo,
    })),
  };

  if (tx.direction !== undefined) {
    base['custom_description'] = tx.customDescription ?? null;
    base['category'] = tx.category ?? null;
    base['counterparty'] = tx.counterparty ?? null;
    base['custom_date'] = tx.customDate ?? null;
    base['notes_count'] = tx.notesCount ?? 0;
    base['direction'] = tx.direction;
  }

  return base;
}

export interface TransactionsRouterOptions {
  readonly ledgerRepo: LedgerRepository;
}

export function createTransactionsRouter(options: TransactionsRouterOptions): Router {
  const router = Router();
  const { ledgerRepo } = options;

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listTransactionsQuerySchema, req.query);
      const result = await ledgerRepo.listVisibleTransactions({
        workspaceId: query.workspace_id,
        userId: auth.userId,
        accountId: query.account_id,
        fromDate: query.from_date,
        toDate: query.to_date,
        visibility: query.visibility,
        ownership: query.ownership,
        direction: query.direction,
        limit: query.limit ?? 20,
        offset: query.offset ?? 0,
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        transactions: result.transactions.map(serializeTransaction),
        pagination: {
          limit: result.pagination.limit,
          offset: result.pagination.offset,
          total: result.pagination.total,
          has_more: result.pagination.hasMore,
        },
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

      const idempotencyKey = req.header('idempotency-key');
      if (idempotencyKey === undefined || !IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Valid Idempotency-Key header is required', [
          {
            path: 'Idempotency-Key',
            message: 'Must be 1 to 128 printable ASCII characters with no whitespace',
          },
        ]);
      }

      const body = parseWithSchema(createTransactionBodySchema, req.body);
      const entries = body.entries.map((entry) => ({
        accountId: entry.account_id,
        amountCents: entry.amount_cents,
        memo: entry.memo,
      }));

      const requestHash = computeTransactionRequestHash({
        workspaceId: body.workspace_id,
        effectiveDate: body.effective_date,
        description: body.description,
        visibility: body.visibility,
        reversalOfTransactionId: body.reversal_of_transaction_id,
        entries,
      });

      const result = await ledgerRepo.createLedgerTransaction({
        workspaceId: body.workspace_id,
        ownerUserId: auth.userId,
        idempotencyKey,
        requestHash,
        effectiveDate: body.effective_date,
        description: body.description,
        visibility: body.visibility,
        reversalOfTransactionId: body.reversal_of_transaction_id,
        entries,
      });

      if (result.replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(200).json(serializeTransaction(result.transaction));
        return;
      }

      res.status(201).json(serializeTransaction(result.transaction));
    }),
  );

  return router;
}
