import { Router } from 'express';
import { z } from 'zod';
import {
  MAX_IMPORT_ROW_ABS_CENTS,
  MAX_IMPORT_ROWS,
} from '../domain/statement-import';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import { extractClientIp } from '../middleware/rate-limit';
import { hashClientIp } from '../repositories/m4-types';
import {
  computeImportCommitRequestHash,
  type ImportRepository,
} from '../repositories/m5-types';

const IDEMPOTENCY_KEY_REGEX = /^[!-~]{1,128}$/;
const FINGERPRINT_REGEX = /^[0-9a-f]{64}$/;

const previewBodySchema = z
  .object({
    workspace_id: uuidSchema,
    target_account_id: uuidSchema,
    format: z.enum(['CSV', 'OFX']),
    content: z.string().min(1, 'Statement content cannot be empty'),
  })
  .strict();

const commitRowSchema = z
  .object({
    external_fingerprint: z
      .string()
      .regex(FINGERPRINT_REGEX, 'external_fingerprint must be a 64-character lowercase hex SHA-256'),
    effective_date: boundedEffectiveDateSchema,
    amount_cents: z
      .number()
      .int('amount_cents must be an integer')
      .refine(
        (value) => value !== 0 && Math.abs(value) <= MAX_IMPORT_ROW_ABS_CENTS,
        `amount_cents must be non-zero with absolute value <= ${MAX_IMPORT_ROW_ABS_CENTS}`,
      ),
    description: z.string().min(1, 'description is required').max(500),
    // Optional preview-echo fields accepted & ignored so preview rows can round-trip safely
    is_duplicate: z.boolean().optional(),
    fitid: z.string().max(128).nullable().optional(),
  })
  .strict();

const commitBodySchema = z
  .object({
    workspace_id: uuidSchema,
    target_account_id: uuidSchema,
    default_income_account_id: uuidSchema,
    default_expense_account_id: uuidSchema,
    visibility: z.enum(['PRIVATE', 'SHARED']).default('PRIVATE'),
    format: z.enum(['CSV', 'OFX']),
    filename: z.string().trim().min(1, 'filename is required').max(255),
    rows: z
      .array(commitRowSchema)
      .min(1, 'rows must contain at least 1 item')
      .max(MAX_IMPORT_ROWS, `rows cannot exceed ${MAX_IMPORT_ROWS} items`),
  })
  .strict();

const listBatchesQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    limit: z
      .string()
      .optional()
      .transform((val) => (val === undefined ? 20 : Number(val)))
      .refine(
        (val) => Number.isInteger(val) && val >= 1 && val <= 50,
        'limit must be an integer between 1 and 50',
      ),
  })
  .strict();

function extractIdempotencyKey(rawHeader: string | undefined): string {
  const trimmed = rawHeader?.trim() ?? '';
  if (!IDEMPOTENCY_KEY_REGEX.test(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Idempotency-Key header is required (1..128 visible ASCII characters, no whitespace)',
    );
  }
  return trimmed;
}

export interface ImportsRouterOptions {
  readonly importsRepo: ImportRepository;
}

export function createImportsRouter(options: ImportsRouterOptions): Router {
  const router = Router();
  const { importsRepo } = options;

  router.post(
    '/preview',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(previewBodySchema, req.body);
      const preview = await importsRepo.previewStatement({
        workspaceId: payload.workspace_id,
        userId: req.auth.userId,
        targetAccountId: payload.target_account_id,
        format: payload.format,
        content: payload.content,
      });

      res.status(200).json({
        format: preview.format,
        target_account_id: preview.targetAccountId,
        total_rows: preview.totalRows,
        duplicate_rows: preview.duplicateRows,
        ready_rows: preview.readyRows,
        total_inflow_cents: preview.totalInflowCents,
        total_outflow_cents: preview.totalOutflowCents,
        rows: preview.rows.map((row) => ({
          external_fingerprint: row.externalFingerprint,
          effective_date: row.effectiveDate,
          amount_cents: row.amountCents,
          description: row.description,
          is_duplicate: row.isDuplicate,
          fitid: row.fitid,
        })),
      });
    }),
  );

  router.post(
    '/commit',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const idempotencyKey = extractIdempotencyKey(req.header('Idempotency-Key'));
      const payload = parseWithSchema(commitBodySchema, req.body);

      const rows = payload.rows.map((row) => ({
        externalFingerprint: row.external_fingerprint,
        effectiveDate: row.effective_date,
        amountCents: row.amount_cents,
        description: row.description,
      }));

      const requestHash = computeImportCommitRequestHash({
        workspaceId: payload.workspace_id,
        targetAccountId: payload.target_account_id,
        defaultIncomeAccountId: payload.default_income_account_id,
        defaultExpenseAccountId: payload.default_expense_account_id,
        visibility: payload.visibility,
        format: payload.format,
        filename: payload.filename,
        rows,
      });

      const result = await importsRepo.commitStatement({
        workspaceId: payload.workspace_id,
        ownerUserId: req.auth.userId,
        targetAccountId: payload.target_account_id,
        defaultIncomeAccountId: payload.default_income_account_id,
        defaultExpenseAccountId: payload.default_expense_account_id,
        visibility: payload.visibility,
        format: payload.format,
        filename: payload.filename,
        idempotencyKey,
        requestHash,
        rows,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      if (result.replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
      }

      res.status(result.replayed ? 200 : 201).json({
        batch_id: result.batch.batchId,
        workspace_id: result.batch.workspaceId,
        target_account_id: result.batch.targetAccountId,
        format: result.batch.format,
        filename: result.batch.filename,
        visibility: result.batch.visibility,
        imported_count: result.batch.importedCount,
        skipped_duplicates_count: result.batch.skippedDuplicatesCount,
        total_inflow_cents: result.batch.totalInflowCents,
        total_outflow_cents: result.batch.totalOutflowCents,
        created_at: result.batch.createdAt,
      });
    }),
  );

  router.get(
    '/batches',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listBatchesQuerySchema, req.query);
      const batches = await importsRepo.listBatches({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        limit: query.limit,
      });

      res.status(200).json({
        workspace_id: query.workspace_id,
        batches: batches.map((b) => ({
          batch_id: b.batchId,
          target_account_id: b.targetAccountId,
          format: b.format,
          filename: b.filename,
          visibility: b.visibility,
          imported_count: b.importedCount,
          skipped_duplicates_count: b.skippedDuplicatesCount,
          total_inflow_cents: b.totalInflowCents,
          total_outflow_cents: b.totalOutflowCents,
          created_at: b.createdAt,
        })),
        count: batches.length,
      });
    }),
  );

  return router;
}
