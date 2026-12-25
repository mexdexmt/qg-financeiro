import { Router } from 'express';
import { z } from 'zod';
import {
  RULE_DIRECTION_FILTERS,
  RULE_MATCH_FIELDS,
  RULE_MATCH_OPERATORS,
} from '../domain/reconciliation-and-rules';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import {
  boundedEffectiveDateSchema,
  boundedYearMonthSchema,
  parseWithSchema,
  uuidSchema,
} from '../http/validation';
import { extractClientIp } from '../middleware/rate-limit';
import type {
  DetectedSubscriptionRecord,
  InternalTransferItemRecord,
  PaydayAllocationLineRecord,
  PaydayRuleRecord,
  PaydaySuggestionRecord,
  ReconciliationRepository,
  TransactionRuleRecord,
} from '../repositories/m10-reconciliation-types';
import { hashClientIp } from '../repositories/m4-types';

const MAX_AMOUNT_CENTS = 10_000_000_000_000;
const IDEMPOTENCY_KEY_REGEX = /^[!-~]{1,128}$/;

const visibilitySchema = z.enum(['PRIVATE', 'SHARED']);
const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code');

const positiveCentsSchema = z
  .number()
  .refine(
    (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_AMOUNT_CENTS,
    `Amount must be a safe integer in [1, ${MAX_AMOUNT_CENTS}]`,
  );

const nonNegativeCentsSchema = z
  .number()
  .refine(
    (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_AMOUNT_CENTS,
    `Amount must be a safe integer in [0, ${MAX_AMOUNT_CENTS}]`,
  );

const booleanQueryFlagSchema = z
  .enum(['true', 'false'])
  .optional()
  .transform((val) => val === 'true');

const overviewQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    month: boundedYearMonthSchema.optional(),
    months: z
      .string()
      .regex(/^\d{1,2}$/, 'months must be an integer between 3 and 24')
      .transform((v) => Number(v))
      .refine((v) => Number.isInteger(v) && v >= 3 && v <= 24, 'months must be between 3 and 24')
      .optional(),
  })
  .strict();

const listTransfersQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    include_dismissed: booleanQueryFlagSchema,
  })
  .strict();

const confirmTransferBodySchema = z
  .object({
    workspace_id: uuidSchema,
    outflow_transaction_id: uuidSchema,
    inflow_transaction_id: uuidSchema,
    action: z.enum(['CONFIRM', 'DISMISS']),
  })
  .strict();

const workspaceIdQuerySchema = z
  .object({
    workspace_id: uuidSchema,
  })
  .strict();

const ruleIdParamSchema = z.object({
  ruleId: uuidSchema,
});

const subscriptionIdParamSchema = z.object({
  subscriptionId: uuidSchema,
});

const createRuleBodySchema = z
  .object({
    workspace_id: uuidSchema,
    visibility: visibilitySchema.optional().default('PRIVATE'),
    name: z.string().trim().min(1, 'name is required').max(100),
    priority: z
      .number()
      .int('priority must be an integer')
      .min(1)
      .max(10_000)
      .optional()
      .default(100),
    match_field: z.enum(RULE_MATCH_FIELDS),
    match_operator: z.enum(RULE_MATCH_OPERATORS),
    match_pattern: z.string().trim().min(1, 'match_pattern is required').max(120),
    direction_filter: z.enum(RULE_DIRECTION_FILTERS).nullable().optional().default(null),
    min_amount_cents: positiveCentsSchema.nullable().optional().default(null),
    max_amount_cents: positiveCentsSchema.nullable().optional().default(null),
    target_category: z.string().trim().min(1, 'target_category is required').max(64),
    target_counterparty: z.string().trim().min(1).max(120).nullable().optional().default(null),
    mark_as_internal_transfer: z.boolean().optional().default(false),
  })
  .strict()
  .refine(
    (p) =>
      p.min_amount_cents === null ||
      p.max_amount_cents === null ||
      p.min_amount_cents <= p.max_amount_cents,
    { message: 'min_amount_cents must be less than or equal to max_amount_cents' },
  );

const updateRuleBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    priority: z.number().int().min(1).max(10_000).optional(),
    match_field: z.enum(RULE_MATCH_FIELDS).optional(),
    match_operator: z.enum(RULE_MATCH_OPERATORS).optional(),
    match_pattern: z.string().trim().min(1).max(120).optional(),
    direction_filter: z.enum(RULE_DIRECTION_FILTERS).nullable().optional(),
    min_amount_cents: positiveCentsSchema.nullable().optional(),
    max_amount_cents: positiveCentsSchema.nullable().optional(),
    target_category: z.string().trim().min(1).max(64).optional(),
    target_counterparty: z.string().trim().min(1).max(120).nullable().optional(),
    mark_as_internal_transfer: z.boolean().optional(),
    is_active: z.boolean().optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length >= 1, {
    message: 'At least one field must be provided to update a transaction rule',
  });

const applyRulesBodySchema = z
  .object({
    workspace_id: uuidSchema,
    dry_run: z.boolean().optional().default(false),
    only_uncategorized: z.boolean().optional().default(false),
  })
  .strict();

const listSubscriptionsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    include_ignored: booleanQueryFlagSchema,
  })
  .strict();

const updateSubscriptionBodySchema = z
  .object({
    status: z.enum(['CONFIRMED', 'IGNORED', 'CANCELLED']).optional(),
    display_name: z.string().trim().min(1).max(120).optional(),
    category: z.string().trim().min(1).max(64).optional(),
    expected_amount_cents: positiveCentsSchema.optional(),
    expected_day_of_month: z.number().int().min(1).max(31).optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length >= 1, {
    message: 'At least one field must be provided to update a subscription',
  });

const listBudgetsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    month: boundedYearMonthSchema.optional(),
  })
  .strict();

const upsertBudgetBodySchema = z
  .object({
    workspace_id: uuidSchema,
    visibility: visibilitySchema.optional().default('PRIVATE'),
    category: z.string().trim().min(1, 'category is required').max(64),
    currency: currencySchema.optional(),
    monthly_limit_cents: positiveCentsSchema,
    rollover_enabled: z.boolean(),
    rollover_cap_cents: nonNegativeCentsSchema.nullable().optional().default(null),
    effective_from_month: boundedYearMonthSchema.optional(),
    is_active: z.boolean().optional().default(true),
  })
  .strict();

// Phase 11B (Stage 11B) — Contextual Salary Sorter & Interactive Cash-Flow Sankey Schemas
const listPaydaySuggestionsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    include_history: booleanQueryFlagSchema,
  })
  .strict();

const upsertPaydayRuleBodySchema = z
  .object({
    workspace_id: uuidSchema,
    visibility: visibilitySchema.optional().default('PRIVATE'),
    name: z.string().trim().min(1, 'name is required').max(100),
    match_pattern: z
      .string()
      .trim()
      .max(120)
      .transform((val) => (val.length === 0 ? null : val))
      .nullable()
      .optional()
      .default(null),
    min_amount_cents: positiveCentsSchema,
    source_account_id: uuidSchema.nullable().optional().default(null),
    prioritize_drift: z.boolean(),
    is_active: z.boolean().optional().default(true),
  })
  .strict();

const paydayTransactionParamSchema = z
  .object({
    transactionId: uuidSchema,
  })
  .strict();

const applyPaydaySuggestionBodySchema = z
  .object({
    workspace_id: uuidSchema,
    prioritize_drift: z.boolean().optional().default(false),
    save_as_default_rule: z.boolean().optional().default(false),
    custom_allocations: z
      .array(
        z
          .object({
            bucket_id: uuidSchema,
            target_bps: z
              .number()
              .refine(
                (v) => Number.isSafeInteger(v) && v >= 0 && v <= 10_000,
                'target_bps must be an integer between 0 and 10000',
              ),
          })
          .strict(),
      )
      .min(1)
      .max(20)
      .optional(),
  })
  .strict();

const dismissPaydaySuggestionBodySchema = z
  .object({
    workspace_id: uuidSchema,
  })
  .strict();

const sankeyQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    from: boundedEffectiveDateSchema.optional(),
    to: boundedEffectiveDateSchema.optional(),
    months: z
      .string()
      .regex(/^\d{1,2}$/, 'months must be an integer between 1 and 12')
      .transform((v) => Number(v))
      .refine((v) => Number.isInteger(v) && v >= 1 && v <= 12, 'months must be between 1 and 12')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.from !== undefined && data.to !== undefined && data.from > data.to) {
      ctx.addIssue({
        code: 'custom',
        path: ['from'],
        message: 'from date must be less than or equal to to date',
      });
    }
  });

function lastDayOfCalendarMonth(ym: string): string {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${ym}-${String(lastDay).padStart(2, '0')}`;
}

function shiftCalendarYearMonth(ym: string, deltaMonths: number): string {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  const total = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(total / 12);
  const nextMonth = (total % 12) + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

function resolveSankeyWindow(
  from: string | undefined,
  to: string | undefined,
  months: number,
  now: Date,
): { readonly fromDate: string; readonly toDate: string } {
  if (from !== undefined && to !== undefined) {
    return { fromDate: from, toDate: to };
  }
  const currentYm = now.toISOString().slice(0, 7);
  if (to !== undefined) {
    const startYm = shiftCalendarYearMonth(to.slice(0, 7), -(months - 1));
    return { fromDate: `${startYm}-01`, toDate: to };
  }
  if (from !== undefined) {
    const defaultTo = lastDayOfCalendarMonth(currentYm);
    return { fromDate: from, toDate: defaultTo >= from ? defaultTo : from };
  }
  const startYm = shiftCalendarYearMonth(currentYm, -(months - 1));
  return {
    fromDate: `${startYm}-01`,
    toDate: lastDayOfCalendarMonth(currentYm),
  };
}

function resolveOptionalIdempotencyKey(rawKey: string | undefined, fallback: string): string {
  if (rawKey === undefined) {
    return fallback;
  }
  if (!IDEMPOTENCY_KEY_REGEX.test(rawKey)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid Idempotency-Key header', [
      {
        path: 'Idempotency-Key',
        message: 'Must be 1 to 128 printable ASCII characters with no whitespace',
      },
    ]);
  }
  return rawKey;
}

function serializePaydayRule(rule: PaydayRuleRecord): Record<string, unknown> {
  return {
    id: rule.id,
    workspace_id: rule.workspaceId,
    owner_user_id: rule.ownerUserId,
    visibility: rule.visibility,
    name: rule.name,
    match_pattern: rule.matchPattern,
    min_amount_cents: rule.minAmountCents,
    source_account_id: rule.sourceAccountId,
    prioritize_drift: rule.prioritizeDrift,
    is_active: rule.isActive,
    created_at: rule.createdAt,
    updated_at: rule.updatedAt,
  };
}

function serializePaydayAllocationLine(line: PaydayAllocationLineRecord): Record<string, unknown> {
  return {
    bucket_id: line.bucketId,
    bucket_name: line.bucketName,
    category: line.category,
    target_bps: line.targetBps,
    effective_bps: line.effectiveBps,
    allocated_cents: line.allocatedCents,
    linked_account_id: line.linkedAccountId,
    drift_bps: line.driftBps,
  };
}

function serializePaydaySuggestion(item: PaydaySuggestionRecord): Record<string, unknown> {
  return {
    id: item.id,
    workspace_id: item.workspaceId,
    transaction_id: item.transactionId,
    source_account_id: item.sourceAccountId,
    source_account_name: item.sourceAccountName,
    amount_cents: item.amountCents,
    currency: item.currency,
    payday_date: item.paydayDate,
    description: item.description,
    status: item.status,
    applied_execution_id: item.appliedExecutionId,
    applied_at: item.appliedAt,
    standard_allocations: item.standardAllocations.map(serializePaydayAllocationLine),
    drift_allocations: item.driftAllocations.map(serializePaydayAllocationLine),
  };
}

function serializeTransfer(t: InternalTransferItemRecord): Record<string, unknown> {
  return {
    id: t.id,
    workspace_id: t.workspaceId,
    outflow_transaction_id: t.outflowTransactionId,
    inflow_transaction_id: t.inflowTransactionId,
    outflow_account_id: t.outflowAccountId,
    outflow_account_name: t.outflowAccountName,
    inflow_account_id: t.inflowAccountId,
    inflow_account_name: t.inflowAccountName,
    outflow_description: t.outflowDescription,
    inflow_description: t.inflowDescription,
    amount_cents: t.amountCents,
    currency: t.currency,
    transfer_date: t.transferDate,
    match_confidence_bps: t.matchConfidenceBps,
    status: t.status,
    confirmed_at: t.confirmedAt,
  };
}

function serializeRule(r: TransactionRuleRecord): Record<string, unknown> {
  return {
    id: r.id,
    workspace_id: r.workspaceId,
    owner_user_id: r.ownerUserId,
    visibility: r.visibility,
    name: r.name,
    priority: r.priority,
    match_field: r.matchField,
    match_operator: r.matchOperator,
    match_pattern: r.matchPattern,
    direction_filter: r.directionFilter,
    min_amount_cents: r.minAmountCents,
    max_amount_cents: r.maxAmountCents,
    target_category: r.targetCategory,
    target_counterparty: r.targetCounterparty,
    mark_as_internal_transfer: r.markAsInternalTransfer,
    is_active: r.isActive,
    times_applied: r.timesApplied,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

function serializeSubscription(s: DetectedSubscriptionRecord): Record<string, unknown> {
  return {
    id: s.id,
    workspace_id: s.workspaceId,
    owner_user_id: s.ownerUserId,
    visibility: s.visibility,
    normalized_merchant: s.normalizedMerchant,
    display_name: s.displayName,
    category: s.category,
    cadence: s.cadence,
    expected_amount_cents: s.expectedAmountCents,
    previous_amount_cents: s.previousAmountCents,
    price_delta_cents: s.priceDeltaCents,
    annualized_cost_cents: s.annualizedCostCents,
    expected_day_of_month: s.expectedDayOfMonth,
    currency: s.currency,
    status: s.status,
    last_seen_date: s.lastSeenDate,
    next_expected_date: s.nextExpectedDate,
    linked_account_id: s.linkedAccountId,
  };
}

export interface ReconciliationRouterOptions {
  readonly reconciliationRepo: ReconciliationRepository;
  readonly nowProvider?: () => Date;
}

export function createReconciliationRouter(options: ReconciliationRouterOptions): Router {
  const router = Router();
  const { reconciliationRepo } = options;
  const resolveNow = (): Date => (options.nowProvider !== undefined ? options.nowProvider() : new Date());

  // 1. GET /api/v1/reconciliation/overview
  router.get(
    '/overview',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const query = parseWithSchema(overviewQuerySchema, req.query);
      const now = resolveNow();
      const month = query.month ?? now.toISOString().slice(0, 7);
      const months = query.months ?? 6;

      const overview = await reconciliationRepo.getOverview({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        month,
        months,
        now,
      });

      res.status(200).json({
        workspace_id: overview.workspaceId,
        month: overview.month,
        safe_to_spend: overview.safeToSpend,
        profitability: overview.profitability,
        alerts: overview.alerts,
        kpis: {
          deduplicated_transfers_count: overview.kpis.deduplicatedTransfersCount,
          deduplicated_volume_cents: overview.kpis.deduplicatedVolumeCents,
          pending_transfer_suggestions_count: overview.kpis.pendingTransferSuggestionsCount,
          active_rules_count: overview.kpis.activeRulesCount,
          active_subscriptions_monthly_cents: overview.kpis.activeSubscriptionsMonthlyCents,
          active_subscriptions_annual_cents: overview.kpis.activeSubscriptionsAnnualCents,
          price_hikes_count: overview.kpis.priceHikesCount,
          over_budget_categories_count: overview.kpis.overBudgetCategoriesCount,
        },
      });
    }),
  );

  // 2. GET /api/v1/reconciliation/transfers
  router.get(
    '/transfers',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const query = parseWithSchema(listTransfersQuerySchema, req.query);
      const result = await reconciliationRepo.listTransfers({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        includeDismissed: query.include_dismissed,
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        confirmed_count: result.confirmedCount,
        suggested_count: result.suggestedCount,
        deduplicated_volume_cents: result.deduplicatedVolumeCents,
        transfers: result.transfers.map(serializeTransfer),
      });
    }),
  );

  // 3. POST /api/v1/reconciliation/transfers/confirm
  router.post(
    '/transfers/confirm',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const payload = parseWithSchema(confirmTransferBodySchema, req.body);
      const transfer = await reconciliationRepo.confirmTransfer({
        workspaceId: payload.workspace_id,
        userId: req.auth.userId,
        outflowTransactionId: payload.outflow_transaction_id,
        inflowTransactionId: payload.inflow_transaction_id,
        action: payload.action,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({ transfer: serializeTransfer(transfer) });
    }),
  );

  // 4. GET /api/v1/reconciliation/rules
  router.get(
    '/rules',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const query = parseWithSchema(workspaceIdQuerySchema, req.query);
      const rules = await reconciliationRepo.listRules({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
      });

      res.status(200).json({
        workspace_id: query.workspace_id,
        rules: rules.map(serializeRule),
      });
    }),
  );

  // 5. POST /api/v1/reconciliation/rules
  router.post(
    '/rules',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const payload = parseWithSchema(createRuleBodySchema, req.body);
      const rule = await reconciliationRepo.createRule({
        workspaceId: payload.workspace_id,
        ownerUserId: req.auth.userId,
        visibility: payload.visibility,
        name: payload.name,
        priority: payload.priority,
        matchField: payload.match_field,
        matchOperator: payload.match_operator,
        matchPattern: payload.match_pattern,
        directionFilter: payload.direction_filter,
        minAmountCents: payload.min_amount_cents,
        maxAmountCents: payload.max_amount_cents,
        targetCategory: payload.target_category,
        targetCounterparty: payload.target_counterparty,
        markAsInternalTransfer: payload.mark_as_internal_transfer,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(201).json({ rule: serializeRule(rule) });
    }),
  );

  // 8. POST /api/v1/reconciliation/rules/apply
  router.post(
    '/rules/apply',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const payload = parseWithSchema(applyRulesBodySchema, req.body);
      const result = await reconciliationRepo.applyRules({
        workspaceId: payload.workspace_id,
        userId: req.auth.userId,
        dryRun: payload.dry_run,
        onlyUncategorized: payload.only_uncategorized,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        dry_run: result.dryRun,
        matched_count: result.matchedCount,
        updated_count: result.updatedCount,
        matches: result.matches.map((m) => ({
          transaction_id: m.transactionId,
          rule_id: m.ruleId,
          rule_name: m.ruleName,
          description: m.description,
          target_category: m.targetCategory,
          target_counterparty: m.targetCounterparty,
        })),
      });
    }),
  );

  // 6. PATCH /api/v1/reconciliation/rules/:ruleId
  router.patch(
    '/rules/:ruleId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const { ruleId } = parseWithSchema(ruleIdParamSchema, req.params);
      const payload = parseWithSchema(updateRuleBodySchema, req.body);
      const rule = await reconciliationRepo.updateRule({
        ruleId,
        userId: req.auth.userId,
        name: payload.name,
        priority: payload.priority,
        matchField: payload.match_field,
        matchOperator: payload.match_operator,
        matchPattern: payload.match_pattern,
        directionFilter: payload.direction_filter,
        minAmountCents: payload.min_amount_cents,
        maxAmountCents: payload.max_amount_cents,
        targetCategory: payload.target_category,
        targetCounterparty: payload.target_counterparty,
        markAsInternalTransfer: payload.mark_as_internal_transfer,
        isActive: payload.is_active,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({ rule: serializeRule(rule) });
    }),
  );

  // 7. DELETE /api/v1/reconciliation/rules/:ruleId
  router.delete(
    '/rules/:ruleId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const { ruleId } = parseWithSchema(ruleIdParamSchema, req.params);
      const result = await reconciliationRepo.deleteRule({
        ruleId,
        userId: req.auth.userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        deleted: result.deleted,
        rule_id: result.ruleId,
      });
    }),
  );

  // 9. GET /api/v1/reconciliation/subscriptions
  router.get(
    '/subscriptions',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const query = parseWithSchema(listSubscriptionsQuerySchema, req.query);
      const result = await reconciliationRepo.listSubscriptions({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        includeIgnored: query.include_ignored,
        referenceDate: resolveNow().toISOString().slice(0, 10),
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        monthly_total_cents: result.monthlyTotalCents,
        annual_total_cents: result.annualTotalCents,
        price_hikes_count: result.priceHikesCount,
        subscriptions: result.subscriptions.map(serializeSubscription),
      });
    }),
  );

  // 10. PATCH /api/v1/reconciliation/subscriptions/:subscriptionId
  router.patch(
    '/subscriptions/:subscriptionId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const { subscriptionId } = parseWithSchema(subscriptionIdParamSchema, req.params);
      const payload = parseWithSchema(updateSubscriptionBodySchema, req.body);
      const subscription = await reconciliationRepo.updateSubscription({
        subscriptionId,
        userId: req.auth.userId,
        status: payload.status,
        displayName: payload.display_name,
        category: payload.category,
        expectedAmountCents: payload.expected_amount_cents,
        expectedDayOfMonth: payload.expected_day_of_month,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({ subscription: serializeSubscription(subscription) });
    }),
  );

  // 11. GET /api/v1/reconciliation/budgets
  router.get(
    '/budgets',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const query = parseWithSchema(listBudgetsQuerySchema, req.query);
      const month = query.month ?? resolveNow().toISOString().slice(0, 7);
      const result = await reconciliationRepo.listBudgets({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        month,
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        month: result.month,
        total_effective_limit_cents: result.totalEffectiveLimitCents,
        total_spent_cents: result.totalSpentCents,
        budgets: result.budgets,
      });
    }),
  );

  // 12. PUT /api/v1/reconciliation/budgets
  router.put(
    '/budgets',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const payload = parseWithSchema(upsertBudgetBodySchema, req.body);
      const currentMonth = resolveNow().toISOString().slice(0, 7);
      const budget = await reconciliationRepo.upsertBudget({
        workspaceId: payload.workspace_id,
        ownerUserId: req.auth.userId,
        visibility: payload.visibility,
        category: payload.category,
        currency: payload.currency,
        monthlyLimitCents: payload.monthly_limit_cents,
        rolloverEnabled: payload.rollover_enabled,
        rolloverCapCents: payload.rollover_cap_cents,
        effectiveFromMonth: payload.effective_from_month,
        isActive: payload.is_active,
        evaluationMonth: currentMonth,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({ budget });
    }),
  );

  // ==========================================================================
  // Phase 11B (Stage 11B) — Contextual Salary Sorter & Cash-Flow Sankey
  // ==========================================================================

  // 13. GET /api/v1/reconciliation/payday-suggestions
  router.get(
    '/payday-suggestions',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const query = parseWithSchema(listPaydaySuggestionsQuerySchema, req.query);
      const result = await reconciliationRepo.listPaydaySuggestions({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        includeHistory: query.include_history,
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        rule: result.rule !== null ? serializePaydayRule(result.rule) : null,
        suggestions: result.suggestions.map(serializePaydaySuggestion),
      });
    }),
  );

  // 14. PUT /api/v1/reconciliation/payday-rules
  router.put(
    '/payday-rules',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const payload = parseWithSchema(upsertPaydayRuleBodySchema, req.body);
      const rule = await reconciliationRepo.upsertPaydayRule({
        workspaceId: payload.workspace_id,
        ownerUserId: req.auth.userId,
        visibility: payload.visibility,
        name: payload.name,
        matchPattern: payload.match_pattern,
        minAmountCents: payload.min_amount_cents,
        sourceAccountId: payload.source_account_id,
        prioritizeDrift: payload.prioritize_drift,
        isActive: payload.is_active,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({ rule: serializePaydayRule(rule) });
    }),
  );

  // 15. POST /api/v1/reconciliation/payday-suggestions/:transactionId/apply
  router.post(
    '/payday-suggestions/:transactionId/apply',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const params = parseWithSchema(paydayTransactionParamSchema, req.params);
      const payload = parseWithSchema(applyPaydaySuggestionBodySchema, req.body);
      const idempotencyKey = resolveOptionalIdempotencyKey(
        req.header('idempotency-key'),
        `payday-sort:${params.transactionId}`,
      );

      const result = await reconciliationRepo.applyPaydaySuggestion({
        workspaceId: payload.workspace_id,
        userId: req.auth.userId,
        transactionId: params.transactionId,
        idempotencyKey,
        prioritizeDrift: payload.prioritize_drift,
        saveAsDefaultRule: payload.save_as_default_rule,
        customAllocations: payload.custom_allocations?.map((item) => ({
          bucketId: item.bucket_id,
          targetBps: item.target_bps,
        })),
        ipHash: hashClientIp(extractClientIp(req)),
      });

      if (result.replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
      }

      res.status(200).json({
        suggestion: serializePaydaySuggestion(result.suggestion),
        applied_allocations: result.appliedAllocations.map(serializePaydayAllocationLine),
        execution_id: result.executionId,
        replayed: result.replayed,
      });
    }),
  );

  // 16. POST /api/v1/reconciliation/payday-suggestions/:transactionId/dismiss
  router.post(
    '/payday-suggestions/:transactionId/dismiss',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const params = parseWithSchema(paydayTransactionParamSchema, req.params);
      const payload = parseWithSchema(dismissPaydaySuggestionBodySchema, req.body);

      const suggestion = await reconciliationRepo.dismissPaydaySuggestion({
        workspaceId: payload.workspace_id,
        userId: req.auth.userId,
        transactionId: params.transactionId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        suggestion: serializePaydaySuggestion(suggestion),
      });
    }),
  );

  // 17. GET /api/v1/reconciliation/sankey
  router.get(
    '/sankey',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const query = parseWithSchema(sankeyQuerySchema, req.query);
      const { fromDate, toDate } = resolveSankeyWindow(
        query.from,
        query.to,
        query.months ?? 3,
        resolveNow(),
      );

      const result = await reconciliationRepo.getCashFlowSankey({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        fromDate,
        toDate,
      });

      res.status(200).json(result);
    }),
  );

  return router;
}
