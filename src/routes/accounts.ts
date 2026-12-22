import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import type { AccountRecord, AccountRepository } from '../repositories/types';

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
