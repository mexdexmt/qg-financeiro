import { Router } from 'express';
import { z } from 'zod';
import {
  MAX_ACCOUNT_POCKETS,
  MAX_POCKET_CENTS,
  MAX_POCKET_NAME_LENGTH,
  MAX_POCKET_NOTE_LENGTH,
  MAX_POCKET_SORT_ORDER,
} from '../domain/account-pockets';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import { extractClientIp } from '../middleware/rate-limit';
import { hashClientIp } from '../repositories/m4-types';
import { sanitizeMetadataString } from '../repositories/m6-types';
import type {
  AccountPocketRecord,
  AccountRecord,
  AccountRepository,
  UpsertAccountPocketInput,
} from '../repositories/types';

const accountTypeSchema = z.enum(['ASSET', 'LIABILITY', 'INCOME', 'EXPENSE', 'EQUITY']);
const accountSubtypeSchema = z.enum([
  'CHECKING',
  'SAVINGS',
  'CASH',
  'INVESTMENT',
  'CREDIT_CARD',
  'LOAN',
  'SALARY',
  'OPERATING_EXPENSE',
  'OPENING_BALANCE',
  'OTHER',
]);
const visibilitySchema = z.enum(['PRIVATE', 'SHARED']);

const createAccountBodySchema = z
  .object({
    workspace_id: uuidSchema,
    name: z.string().trim().min(1, 'Account name is required').max(100),
    type: accountTypeSchema,
    subtype: accountSubtypeSchema.default('OTHER'),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code')
      .default('BRL'),
    visibility: visibilitySchema.default('PRIVATE'),
  })
  .strict();

const listAccountsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    type: accountTypeSchema.optional(),
    visibility: visibilitySchema.optional(),
    include_archived: z
      .enum(['true', 'false'])
      .optional()
      .transform((value) => value === 'true'),
  })
  .strict();

const accountIdParamSchema = z
  .object({
    accountId: uuidSchema,
  })
  .strict();

const accountBalanceQuerySchema = z
  .object({
    as_of: boundedEffectiveDateSchema.optional(),
  })
  .strict();

const accountPocketItemSchema = z
  .object({
    id: uuidSchema.optional(),
    name: z
      .string()
      .trim()
      .min(1, 'Pocket name is required')
      .max(
        MAX_POCKET_NAME_LENGTH,
        `Pocket name must be at most ${MAX_POCKET_NAME_LENGTH} characters`,
      ),
    allocated_cents: z
      .number()
      .int('allocated_cents must be an integer')
      .min(0, 'allocated_cents must be >= 0')
      .max(MAX_POCKET_CENTS, `allocated_cents must be <= ${MAX_POCKET_CENTS}`)
      .default(0),
    target_cents: z
      .number()
      .int('target_cents must be an integer')
      .min(0, 'target_cents must be >= 0')
      .max(MAX_POCKET_CENTS, `target_cents must be <= ${MAX_POCKET_CENTS}`)
      .nullable()
      .optional()
      .default(null),
    note: z
      .string()
      .trim()
      .min(1, 'Pocket note must contain visible characters when provided')
      .max(
        MAX_POCKET_NOTE_LENGTH,
        `Pocket note must be at most ${MAX_POCKET_NOTE_LENGTH} characters`,
      )
      .nullable()
      .optional()
      .default(null),
    sort_order: z
      .number()
      .int('sort_order must be an integer')
      .min(0, 'sort_order must be >= 0')
      .max(MAX_POCKET_SORT_ORDER, `sort_order must be <= ${MAX_POCKET_SORT_ORDER}`)
      .optional(),
  })
  .strict();

const updateAccountBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Account name is required').max(100).optional(),
    subtype: accountSubtypeSchema.optional(),
    visibility: visibilitySchema.optional(),
    pockets: z
      .array(accountPocketItemSchema)
      .max(
        MAX_ACCOUNT_POCKETS,
        `Account cannot have more than ${MAX_ACCOUNT_POCKETS} active pockets`,
      )
      .optional(),
  })
  .strict()
  .refine(
    (payload) =>
      payload.name !== undefined ||
      payload.subtype !== undefined ||
      payload.visibility !== undefined ||
      payload.pockets !== undefined,
    {
      message: 'At least one of name, subtype, visibility, or pockets must be provided',
    },
  );

function serializeAccountPocket(pocket: AccountPocketRecord): Record<string, unknown> {
  return {
    id: pocket.id,
    account_id: pocket.accountId,
    name: pocket.name,
    allocated_cents: pocket.allocatedCents,
    target_cents: pocket.targetCents,
    note: pocket.note,
    sort_order: pocket.sortOrder,
    created_at: pocket.createdAt,
    updated_at: pocket.updatedAt,
  };
}

function serializeAccount(account: AccountRecord): Record<string, unknown> {
  return {
    id: account.id,
    workspace_id: account.workspaceId,
    owner_user_id: account.ownerUserId,
    name: account.name,
    type: account.type,
    subtype: account.subtype,
    currency: account.currency,
    visibility: account.visibility,
    is_archived: account.isArchived,
    created_at: account.createdAt,
    pockets: account.pockets.map(serializeAccountPocket),
  };
}

export interface AccountsRouterOptions {
  readonly accountsRepo: AccountRepository;
}

export function createAccountsRouter(options: AccountsRouterOptions): Router {
  const router = Router();
  const { accountsRepo } = options;

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listAccountsQuerySchema, req.query);
      const accounts = await accountsRepo.listVisibleAccounts({
        workspaceId: query.workspace_id,
        userId: auth.userId,
        type: query.type,
        visibility: query.visibility,
        includeArchived: query.include_archived,
      });

      res.status(200).json({
        workspace_id: query.workspace_id,
        accounts: accounts.map(serializeAccount),
        count: accounts.length,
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

      const body = parseWithSchema(createAccountBodySchema, req.body);
      const created = await accountsRepo.createAccount({
        workspaceId: body.workspace_id,
        ownerUserId: auth.userId,
        name: body.name,
        type: body.type,
        subtype: body.subtype,
        currency: body.currency,
        visibility: body.visibility,
      });

      res.status(201).json(serializeAccount(created));
    }),
  );

  router.patch(
    '/:accountId',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const params = parseWithSchema(accountIdParamSchema, req.params);
      const body = parseWithSchema(updateAccountBodySchema, req.body);

      let cleanName: string | undefined;
      if (body.name !== undefined) {
        cleanName = sanitizeMetadataString(body.name, 100);
        if (cleanName.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Account name must contain valid non-formula characters',
          );
        }
      }

      let normalizedPockets: UpsertAccountPocketInput[] | undefined;
      if (body.pockets !== undefined) {
        const seenIds = new Set<string>();
        const seenNames = new Set<string>();
        normalizedPockets = [];

        for (let idx = 0; idx < body.pockets.length; idx += 1) {
          const item = body.pockets[idx]!;

          if (item.id !== undefined) {
            if (seenIds.has(item.id)) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                `Duplicate pocket id "${item.id}" in request`,
              );
            }
            seenIds.add(item.id);
          }

          const cleanPocketName = sanitizeMetadataString(item.name, MAX_POCKET_NAME_LENGTH);
          if (cleanPocketName.length === 0) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'Pocket name must contain valid non-formula characters',
            );
          }

          const lowerName = cleanPocketName.toLowerCase();
          if (seenNames.has(lowerName)) {
            throw new HttpError(
              422,
              'DUPLICATE_POCKET_NAME',
              `Duplicate active pocket name "${cleanPocketName}"`,
            );
          }
          seenNames.add(lowerName);

          let cleanNote: string | null = null;
          if (item.note !== null) {
            const sanitizedNote = sanitizeMetadataString(item.note, MAX_POCKET_NOTE_LENGTH);
            if (sanitizedNote.length === 0) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                'Pocket note must contain valid non-formula characters',
              );
            }
            cleanNote = sanitizedNote;
          }

          normalizedPockets.push({
            id: item.id,
            name: cleanPocketName,
            allocatedCents: item.allocated_cents,
            targetCents: item.target_cents,
            note: cleanNote,
            sortOrder: item.sort_order ?? idx,
          });
        }
      }

      const updated = await accountsRepo.updateAccount({
        accountId: params.accountId,
        userId: auth.userId,
        name: cleanName,
        subtype: body.subtype,
        visibility: body.visibility,
        pockets: normalizedPockets,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json(serializeAccount(updated));
    }),
  );

  router.get(
    '/:accountId/balance',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const params = parseWithSchema(accountIdParamSchema, req.params);
      const query = parseWithSchema(accountBalanceQuerySchema, req.query);

      const balance = await accountsRepo.getAccountBalance({
        accountId: params.accountId,
        userId: auth.userId,
        asOf: query.as_of ?? null,
      });

      res.status(200).json({
        account_id: balance.accountId,
        workspace_id: balance.workspaceId,
        name: balance.name,
        type: balance.type,
        currency: balance.currency,
        normal_side: balance.normalSide,
        balance_cents: balance.balanceCents,
        signed_balance_cents: balance.signedBalanceCents,
        entry_count: balance.entryCount,
        as_of: balance.asOf,
        computed_at: balance.computedAt,
      });
    }),
  );

  return router;
}
