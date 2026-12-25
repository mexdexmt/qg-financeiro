import { Router } from 'express';
import { z } from 'zod';
import { NOTE_METRIC_TARGET_TYPES } from '../domain/living-notes';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { boundedEffectiveDateSchema, parseWithSchema, uuidSchema } from '../http/validation';
import { extractClientIp } from '../middleware/rate-limit';
import type { CollaborationRepository } from '../repositories/m11-collaboration-types';
import { hashClientIp } from '../repositories/m4-types';
import {
  currentUtcIsoDate,
  MAX_NOTE_CONTENT_LENGTH,
  NOTE_FORMATS,
  resolveDefaultNoteFormat,
  sanitizeMetadataString,
  sanitizeNoteContent,
  type FinancialNoteRecord,
  type NotesRepository,
} from '../repositories/m6-types';

const scopeSchema = z.enum(['personal', 'family']);
const sourceTypeSchema = z.enum(['free', 'plan', 'transaction', 'card']);
const formatSchema = z.enum(NOTE_FORMATS);
const horizonSchema = z.enum(['1y', '5y', '10y']);

const integerQueryParam = z
  .string()
  .regex(/^\d+$/, 'Expected a non-negative integer')
  .transform((v) => Number(v))
  .refine((v) => Number.isSafeInteger(v), 'Integer out of safe range');

const listNotesQuerySchema = z
  .object({
    workspace_id: uuidSchema.optional(),
    scope: z.enum(['personal', 'family', 'both']).optional().default('both'),
    account_id: uuidSchema.optional(),
    year: integerQueryParam
      .refine((v) => v >= 1970 && v <= 2100, 'year must be between 1970 and 2100')
      .optional(),
    month: integerQueryParam
      .refine((v) => v >= 1 && v <= 12, 'month must be between 1 and 12')
      .optional(),
    category: z.string().trim().min(1).max(64).optional(),
    source_type: sourceTypeSchema.optional(),
    horizon: horizonSchema.optional(),
    source_id: uuidSchema.optional(),
    q: z.string().trim().min(1).max(100).optional(),
    limit: integerQueryParam
      .refine((v) => v >= 1 && v <= 100, 'limit must be between 1 and 100')
      .optional(),
    offset: integerQueryParam.refine((v) => v >= 0, 'offset must be >= 0').optional(),
  })
  .strict();

const createNoteBodySchema = z
  .object({
    workspace_id: uuidSchema,
    scope: scopeSchema,
    source_type: sourceTypeSchema,
    format: formatSchema.optional(),
    horizon: horizonSchema.nullable().optional().default(null),
    source_id: uuidSchema.nullable().optional().default(null),
    account_id: uuidSchema.nullable().optional().default(null),
    category: z.string().trim().min(1).max(64).nullable().optional().default(null),
    note_date: boundedEffectiveDateSchema.optional(),
    title: z.string().trim().min(1, 'title is required').max(140),
    content: z.string().trim().min(1, 'content is required').max(MAX_NOTE_CONTENT_LENGTH),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.source_type === 'plan') {
      if (data.horizon === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['horizon'],
          message: 'plan notes require horizon (1y, 5y, or 10y)',
        });
      }
      if (data.source_id !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['source_id'],
          message: 'plan notes must not specify source_id',
        });
      }
    } else {
      if (data.horizon !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['horizon'],
          message: 'horizon is only valid for plan notes',
        });
      }
      if (data.source_type === 'free' && data.source_id !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['source_id'],
          message: 'free notes must not specify source_id',
        });
      }
      if (
        (data.source_type === 'transaction' || data.source_type === 'card') &&
        data.source_id === null
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['source_id'],
          message: `${data.source_type} notes require source_id`,
        });
      }
    }
  });

const updateNoteBodySchema = z
  .object({
    title: z.string().trim().min(1).max(140).optional(),
    content: z.string().trim().min(1).max(MAX_NOTE_CONTENT_LENGTH).optional(),
    format: formatSchema.optional(),
    category: z.string().trim().min(1).max(64).nullable().optional(),
    note_date: boundedEffectiveDateSchema.optional(),
    horizon: horizonSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (payload) =>
      payload.title !== undefined ||
      payload.content !== undefined ||
      payload.format !== undefined ||
      payload.category !== undefined ||
      payload.note_date !== undefined ||
      payload.horizon !== undefined,
    {
      message:
        'At least one of title, content, format, category, note_date, or horizon must be provided',
    },
  );

const noteIdParamSchema = z.object({
  noteId: uuidSchema,
});

const metricCatalogQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    scope: scopeSchema.optional().default('personal'),
  })
  .strict();

const resolveMetricsBodySchema = z
  .object({
    workspace_id: uuidSchema,
    scope: scopeSchema.optional().default('personal'),
    content: z.string().min(1, 'content is required').max(MAX_NOTE_CONTENT_LENGTH),
  })
  .strict();

const backlinksQuerySchema = z
  .object({
    workspace_id: uuidSchema,
    target_type: z.enum(NOTE_METRIC_TARGET_TYPES),
    target_id: uuidSchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.target_type === 'networth' && data.target_id !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['target_id'],
        message: 'networth backlinks must not specify target_id',
      });
    }
    if (data.target_type !== 'networth' && data.target_id === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['target_id'],
        message: `${data.target_type} backlinks require target_id`,
      });
    }
  });

function serializeNote(note: FinancialNoteRecord): Record<string, unknown> {
  return {
    id: note.id,
    workspace_id: note.workspaceId,
    author_user_id: note.authorUserId,
    author_display_name: note.authorDisplayName,
    scope: note.scope,
    source_type: note.sourceType,
    format: note.format,
    horizon: note.horizon,
    source_id: note.sourceId,
    account_id: note.accountId,
    account_name: note.accountName,
    category: note.category,
    note_date: note.noteDate,
    title: note.title,
    content: note.content,
    created_at: note.createdAt,
    updated_at: note.updatedAt,
  };
}

export interface NotesRouterOptions {
  readonly notesRepo: NotesRepository;
  readonly collaborationRepo?: CollaborationRepository;
}

export function createNotesRouter(options: NotesRouterOptions): Router {
  const router = Router();
  const { notesRepo, collaborationRepo } = options;

  // Phase 12A static Living Financial Notes routes MUST be registered BEFORE /:noteId
  if (collaborationRepo !== undefined) {
    router.get(
      '/metric-catalog',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        const query = parseWithSchema(metricCatalogQuerySchema, req.query);
        const result = await collaborationRepo.getNoteMetricCatalog({
          workspaceId: query.workspace_id,
          userId: req.auth.userId,
          scope: query.scope,
        });
        res.status(200).json(result);
      }),
    );

    router.post(
      '/resolve-metrics',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        const payload = parseWithSchema(resolveMetricsBodySchema, req.body);
        const result = await collaborationRepo.resolveNoteMetrics({
          workspaceId: payload.workspace_id,
          userId: req.auth.userId,
          scope: payload.scope,
          content: payload.content,
        });
        res.status(200).json(result);
      }),
    );

    router.get(
      '/backlinks',
      asyncHandler(async (req, res) => {
        if (req.auth === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        const query = parseWithSchema(backlinksQuerySchema, req.query);
        const result = await collaborationRepo.listNoteBacklinks({
          workspaceId: query.workspace_id,
          userId: req.auth.userId,
          targetType: query.target_type,
          targetId: query.target_id ?? null,
        });
        res.status(200).json(result);
      }),
    );
  }

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const query = parseWithSchema(listNotesQuerySchema, req.query);
      const result = await notesRepo.listNotesWithFacets({
        userId: req.auth.userId,
        workspaceId: query.workspace_id,
        scope: query.scope,
        accountId: query.account_id,
        year: query.year,
        month: query.month,
        category: query.category,
        sourceType: query.source_type,
        horizon: query.horizon,
        sourceId: query.source_id,
        q: query.q,
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
      });

      res.status(200).json({
        items: result.items.map(serializeNote),
        total: result.total,
        facets: {
          scope: result.facets.scope,
          account: result.facets.account,
          year: result.facets.year,
          month: result.facets.month,
          category: result.facets.category,
          source_type: result.facets.sourceType,
          horizon: result.facets.horizon,
        },
      });
    }),
  );

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(createNoteBodySchema, req.body);

      const cleanTitle = sanitizeNoteContent(payload.title, 140);
      const cleanContent = sanitizeNoteContent(payload.content, MAX_NOTE_CONTENT_LENGTH);
      if (cleanTitle.length === 0 || cleanContent.length === 0) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Note title and content must contain visible characters',
        );
      }

      let cleanCategory: string | null = null;
      if (payload.category !== null) {
        const sanitized = sanitizeMetadataString(payload.category, 64);
        if (sanitized.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'category must contain valid non-formula characters',
          );
        }
        cleanCategory = sanitized;
      }

      const created = await notesRepo.createNote({
        workspaceId: payload.workspace_id,
        authorUserId: req.auth.userId,
        scope: payload.scope,
        sourceType: payload.source_type,
        format: resolveDefaultNoteFormat(payload.source_type, payload.format),
        horizon: payload.horizon,
        sourceId: payload.source_id,
        accountId: payload.account_id,
        category: cleanCategory,
        noteDate: payload.note_date ?? currentUtcIsoDate(),
        title: cleanTitle,
        content: cleanContent,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(201).json(serializeNote(created));
    }),
  );

  router.patch(
    '/:noteId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { noteId } = parseWithSchema(noteIdParamSchema, req.params);
      const payload = parseWithSchema(updateNoteBodySchema, req.body);

      let cleanTitle: string | undefined;
      if (payload.title !== undefined) {
        cleanTitle = sanitizeNoteContent(payload.title, 140);
        if (cleanTitle.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'title must contain visible characters',
          );
        }
      }

      let cleanContent: string | undefined;
      if (payload.content !== undefined) {
        cleanContent = sanitizeNoteContent(payload.content, MAX_NOTE_CONTENT_LENGTH);
        if (cleanContent.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'content must contain visible characters',
          );
        }
      }

      let cleanCategory: string | null | undefined;
      if (payload.category !== undefined) {
        if (payload.category === null) {
          cleanCategory = null;
        } else {
          const sanitized = sanitizeMetadataString(payload.category, 64);
          if (sanitized.length === 0) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'category must contain valid non-formula characters',
            );
          }
          cleanCategory = sanitized;
        }
      }

      const updated = await notesRepo.updateNote({
        noteId,
        userId: req.auth.userId,
        title: cleanTitle,
        content: cleanContent,
        format: payload.format,
        category: cleanCategory,
        noteDate: payload.note_date,
        horizon: payload.horizon,
      });

      res.status(200).json(serializeNote(updated));
    }),
  );

  router.delete(
    '/:noteId',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { noteId } = parseWithSchema(noteIdParamSchema, req.params);
      const deleted = await notesRepo.deleteNote({
        noteId,
        userId: req.auth.userId,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        id: deleted.id,
        is_active: deleted.isActive,
      });
    }),
  );

  return router;
}
