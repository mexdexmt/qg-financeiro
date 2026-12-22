import { Router } from 'express';
import { z } from 'zod';
import { MAX_ALLOCATION_BUCKETS } from '../domain/buckets-and-goals';
import { BASIS_POINTS_TOTAL } from '../domain/money';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import {
  computeBucketSplitRequestHash,
  type AllocationBucketsResult,
  type BucketRepository,
  type BucketSplitExecutionRecord,
} from '../repositories/m3-types';

const MAX_AMOUNT_CENTS = 10_000_000_000_000;
const IDEMPOTENCY_KEY_REGEX = /^[!-~]{1,128}$/;

const visibilitySchema = z.enum(['PRIVATE', 'SHARED']);
const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Currency must be an ISO-4217 3-letter uppercase code');
const bucketCategorySchema = z.enum([
  'EMERGENCY_RESERVE',
  'FIXED_INCOME',
  'VARIABLE_INCOME',
  'ESSENTIALS',
  'GOALS',
  'CUSTOM',
]);

const positiveCentsSchema = z
  .number()
  .refine(
    (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_AMOUNT_CENTS,
    `Amount must be a safe integer in [1, ${MAX_AMOUNT_CENTS}]`,
  );

const getBucketsQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    currency: currencySchema.optional(),
    visibility: visibilitySchema.optional(),
  })
  .strict();

const replaceBucketItemSchema = z
  .object({
    id: uuidSchema.optional(),
    name: z.string().trim().min(1, 'Bucket name is required').max(100),
    category: bucketCategorySchema.default('CUSTOM'),
    target_bps: z
      .number()
      .refine(
        (v) => Number.isSafeInteger(v) && v >= 0 && v <= BASIS_POINTS_TOTAL,
        `target_bps must be a safe integer in [0, ${BASIS_POINTS_TOTAL}]`,
      ),
    linked_account_id: uuidSchema.nullable().optional().default(null),
    sort_order: z
      .number()
      .refine(
        (v) => Number.isSafeInteger(v) && v >= 0 && v <= 32_767,
        'sort_order must be an integer in 0..32767',
      )
      .optional(),
  })
  .strict();

const replaceBucketsBodySchema = z
  .object({
    workspace_id: uuidSchema,
    visibility: visibilitySchema.default('PRIVATE'),
    currency: currencySchema.optional(),
    buckets: z
      .array(replaceBucketItemSchema)
      .min(1, 'At least 1 allocation bucket is required')
      .max(MAX_ALLOCATION_BUCKETS, `At most ${MAX_ALLOCATION_BUCKETS} allocation buckets are allowed`),
  })
  .strict();

const previewSplitBodySchema = z
  .object({
    workspace_id: uuidSchema,
    total_cents: positiveCentsSchema,
    currency: currencySchema.optional(),
    visibility: visibilitySchema.optional(),
  })
  .strict();

const applySplitBodySchema = z
  .object({
    workspace_id: uuidSchema,
    source_account_id: uuidSchema,
    total_cents: positiveCentsSchema,
    effective_date: boundedEffectiveDateSchema,
    description: z.string().trim().min(1).max(255).optional(),
    currency: currencySchema.optional(),
    visibility: visibilitySchema.optional(),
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

function serializeBucketsResult(result: AllocationBucketsResult): Record<string, unknown> {
  return {
    workspace_id: result.workspaceId,
    currency: result.currency,
    visibility: result.visibility,
    buckets: result.buckets.map((bucket) => ({
      id: bucket.id,
      workspace_id: bucket.workspaceId,
      owner_user_id: bucket.ownerUserId,
      name: bucket.name,
      category: bucket.category,
      target_bps: bucket.targetBps,
      linked_account_id: bucket.linkedAccountId,
      linked_account_name: bucket.linkedAccountName,
      actual_cents: bucket.actualCents,
      actual_bps: bucket.actualBps,
      drift_bps: bucket.driftBps,
      target_cents: bucket.targetCents,
      rebalance_delta_cents: bucket.rebalanceDeltaCents,
      visibility: bucket.visibility,
      sort_order: bucket.sortOrder,
    })),
    summary: {
      total_allocated_assets_cents: result.summary.totalAllocatedAssetsCents,
      target_bps_total: result.summary.targetBpsTotal,
      is_configured: result.summary.isConfigured,
      max_abs_drift_bps: result.summary.maxAbsDriftBps,
    },
  };
}

function serializeSplitExecution(exec: BucketSplitExecutionRecord): Record<string, unknown> {
  return {
    execution_id: exec.executionId,
    workspace_id: exec.workspaceId,
    source_account_id: exec.sourceAccountId,
    ledger_transaction_id: exec.ledgerTransactionId,
    idempotency_key: exec.idempotencyKey,
    currency: exec.currency,
    visibility: exec.visibility,
    effective_date: exec.effectiveDate,
    description: exec.description,
    total_cents: exec.totalCents,
    net_transferred_cents: exec.netTransferredCents,
    retained_in_source_cents: exec.retainedInSourceCents,
    allocations: exec.allocations.map((item) => ({
      bucket_id: item.bucketId,
      name: item.name,
      target_bps: item.targetBps,
      allocated_cents: item.allocatedCents,
      transferred_cents: item.transferredCents,
      retained_in_source: item.retainedInSource,
      target_account_id: item.targetAccountId,
    })),
    created_at: exec.createdAt,
  };
}

export interface BucketsRouterOptions {
  readonly bucketsRepo: BucketRepository;
}

export function createBucketsRouter(options: BucketsRouterOptions): Router {
  const router = Router();
  const { bucketsRepo } = options;

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(getBucketsQuerySchema, req.query);
      const result = await bucketsRepo.getBuckets({
        workspaceId: query.workspace_id,
        userId: auth.userId,
        currency: query.currency,
        visibility: query.visibility,
      });

      res.status(200).json(serializeBucketsResult(result));
    }),
  );

  router.put(
    '/',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const body = parseWithSchema(replaceBucketsBodySchema, req.body);
      const result = await bucketsRepo.replaceBuckets({
        workspaceId: body.workspace_id,
        ownerUserId: auth.userId,
        visibility: body.visibility,
        currency: body.currency,
        buckets: body.buckets.map((item, idx) => ({
          id: item.id,
          name: item.name,
          category: item.category,
          targetBps: item.target_bps,
          linkedAccountId: item.linked_account_id,
          sortOrder: item.sort_order ?? idx,
        })),
      });

      res.status(200).json(serializeBucketsResult(result));
    }),
  );

  router.post(
    '/preview-split',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const body = parseWithSchema(previewSplitBodySchema, req.body);
      const result = await bucketsRepo.previewBucketSplit({
        workspaceId: body.workspace_id,
        userId: auth.userId,
        totalCents: body.total_cents,
        currency: body.currency,
        visibility: body.visibility,
      });

      res.status(200).json({
        workspace_id: result.workspaceId,
        currency: result.currency,
        visibility: result.visibility,
        total_cents: result.totalCents,
        allocations: result.allocations.map((item) => ({
          bucket_id: item.bucketId,
          name: item.name,
          target_bps: item.targetBps,
          allocated_cents: item.allocatedCents,
          linked_account_id: item.linkedAccountId,
          linked_account_name: item.linkedAccountName,
        })),
      });
    }),
  );

  router.post(
    '/apply-split',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const idempotencyKey = requireIdempotencyKeyHeader(req.header('idempotency-key'));
      const body = parseWithSchema(applySplitBodySchema, req.body);
      const description = body.description ?? `Alocação por baldes (${body.effective_date})`;

      const requestHash = computeBucketSplitRequestHash({
        workspaceId: body.workspace_id,
        sourceAccountId: body.source_account_id,
        totalCents: body.total_cents,
        effectiveDate: body.effective_date,
        description,
        currency: body.currency ?? null,
        visibility: body.visibility ?? null,
      });

      const result = await bucketsRepo.applyBucketSplit({
        workspaceId: body.workspace_id,
        ownerUserId: auth.userId,
        idempotencyKey,
        requestHash,
        sourceAccountId: body.source_account_id,
        totalCents: body.total_cents,
        effectiveDate: body.effective_date,
        description,
        currency: body.currency,
        visibility: body.visibility,
      });

      if (result.replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(200).json(serializeSplitExecution(result.execution));
        return;
      }

      res.status(201).json(serializeSplitExecution(result.execution));
    }),
  );

  return router;
}
