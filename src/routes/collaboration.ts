import { Router } from 'express';
import { z } from 'zod';
import {
  OWNERSHIP_FILTERS,
  TRANSACTION_REACTION_TAGS,
  TRANSACTION_REVIEW_STATUSES,
} from '../domain/family-collaboration';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { parseWithSchema, uuidSchema } from '../http/validation';
import { extractClientIp } from '../middleware/rate-limit';
import { hashClientIp } from '../repositories/m4-types';
import type { CollaborationRepository } from '../repositories/m11-collaboration-types';

const reviewStatusSchema = z.enum(TRANSACTION_REVIEW_STATUSES);
const reactionTagSchema = z.enum(TRANSACTION_REACTION_TAGS);
const ownershipFilterSchema = z.enum(OWNERSHIP_FILTERS);

const nonNegativeIntQueryParam = z
  .string()
  .regex(/^\d+$/, 'Expected a non-negative integer')
  .transform((v) => Number(v))
  .refine((v) => Number.isSafeInteger(v), 'Integer out of safe range');

const reviewInboxQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    status: z
      .enum(['ALL', ...TRANSACTION_REVIEW_STATUSES])
      .optional()
      .default('ALL'),
    ownership: ownershipFilterSchema.optional().default('all'),
    limit: nonNegativeIntQueryParam
      .refine((v) => v >= 1 && v <= 100, 'limit must be between 1 and 100')
      .optional(),
    offset: nonNegativeIntQueryParam
      .refine((v) => v >= 0, 'offset must be >= 0')
      .optional(),
  })
  .strict();

const transactionIdParamSchema = z
  .object({
    transactionId: uuidSchema,
  })
  .strict();

const commentIdParamSchema = z
  .object({
    transactionId: uuidSchema,
    commentId: uuidSchema,
  })
  .strict();

const upsertReviewBodySchema = z
  .object({
    workspace_id: uuidSchema,
    review_status: reviewStatusSchema,
    assigned_to_user_id: uuidSchema.nullable().optional(),
    note_hint: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();

const bulkReviewBodySchema = z
  .object({
    workspace_id: uuidSchema,
    transaction_ids: z.array(uuidSchema).min(1).max(50),
    review_status: reviewStatusSchema,
  })
  .strict();

const createCommentBodySchema = z
  .object({
    workspace_id: uuidSchema,
    body: z.string().trim().min(1, 'Comment body is required').max(500),
    reaction_tag: reactionTagSchema.nullable().optional().default(null),
    auto_flag_on_question: z.boolean().optional().default(false),
  })
  .strict();

export interface CollaborationRouterOptions {
  readonly collaborationRepo: CollaborationRepository;
}

export function createCollaborationRouter(options: CollaborationRouterOptions): Router {
  const router = Router();
  const { collaborationRepo } = options;

  // 1. GET /api/v1/collaboration/review-inbox
  router.get(
    '/review-inbox',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const query = parseWithSchema(reviewInboxQuerySchema, req.query);
      const result = await collaborationRepo.listReviewInbox({
        workspaceId: query.workspace_id,
        userId: req.auth.userId,
        status: query.status,
        ownership: query.ownership,
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
      });

      res.status(200).json({
        workspace_id: result.workspace_id,
        summary: {
          needs_review_count: result.summary.needsReviewCount,
          flagged_count: result.summary.flaggedCount,
          reviewed_count: result.summary.reviewedCount,
          commented_count: result.summary.commentedCount,
        },
        members: result.members,
        items: result.items,
        pagination: result.pagination,
      });
    }),
  );

  // 2. POST /api/v1/collaboration/transactions/bulk-review (static route BEFORE :transactionId)
  router.post(
    '/transactions/bulk-review',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const body = parseWithSchema(bulkReviewBodySchema, req.body);
      const result = await collaborationRepo.bulkUpdateTransactionReviews({
        workspaceId: body.workspace_id,
        userId: req.auth.userId,
        transactionIds: body.transaction_ids,
        reviewStatus: body.review_status,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json(result);
    }),
  );

  // 3. PUT /api/v1/collaboration/transactions/:transactionId/review
  router.put(
    '/transactions/:transactionId/review',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const params = parseWithSchema(transactionIdParamSchema, req.params);
      const body = parseWithSchema(upsertReviewBodySchema, req.body);
      const review = await collaborationRepo.upsertTransactionReview({
        workspaceId: body.workspace_id,
        transactionId: params.transactionId,
        userId: req.auth.userId,
        reviewStatus: body.review_status,
        assignedToUserId: body.assigned_to_user_id,
        noteHint: body.note_hint,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({ review });
    }),
  );

  // 4. GET /api/v1/collaboration/transactions/:transactionId/comments
  router.get(
    '/transactions/:transactionId/comments',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const params = parseWithSchema(transactionIdParamSchema, req.params);
      const result = await collaborationRepo.listTransactionComments({
        transactionId: params.transactionId,
        userId: req.auth.userId,
      });

      res.status(200).json(result);
    }),
  );

  // 5. POST /api/v1/collaboration/transactions/:transactionId/comments
  router.post(
    '/transactions/:transactionId/comments',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const params = parseWithSchema(transactionIdParamSchema, req.params);
      const body = parseWithSchema(createCommentBodySchema, req.body);
      const result = await collaborationRepo.createTransactionComment({
        workspaceId: body.workspace_id,
        transactionId: params.transactionId,
        authorUserId: req.auth.userId,
        body: body.body,
        reactionTag: body.reaction_tag,
        autoFlagOnQuestion: body.auto_flag_on_question,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(201).json(result);
    }),
  );

  // 6. DELETE /api/v1/collaboration/transactions/:transactionId/comments/:commentId
  router.delete(
    '/transactions/:transactionId/comments/:commentId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const params = parseWithSchema(commentIdParamSchema, req.params);
      const result = await collaborationRepo.deleteTransactionComment({
        transactionId: params.transactionId,
        commentId: params.commentId,
        userId: req.auth.userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json(result);
    }),
  );

  return router;
}
