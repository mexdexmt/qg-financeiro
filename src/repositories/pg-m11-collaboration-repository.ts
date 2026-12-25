import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import {
  COLLABORATION_ERROR_CODES,
  summarizeReviewInbox,
  type OwnershipFilter,
  type TransactionReactionTag,
  type TransactionReviewStatus,
} from '../domain/family-collaboration';
import { deriveTransactionDirection, type NoteHorizon, type NoteScope, type NoteSourceType } from '../domain/notes-facets';
import { HttpError } from '../http/errors';
import { sanitizeMetadataString, sanitizeNoteContent } from './m6-types';
import {
  buildWorkspaceMetricCatalog,
  resolveWorkspaceNoteMetrics,
  type LiveMetricsResolverDeps,
} from './m11-living-metrics-helper';
import type {
  BulkUpdateTransactionReviewsInput,
  BulkUpdateTransactionReviewsResult,
  CollaborationRepository,
  CreateTransactionCommentInput,
  CreateTransactionCommentResult,
  DeleteTransactionCommentInput,
  DeleteTransactionCommentResult,
  GetNoteMetricCatalogInput,
  GetNoteMetricCatalogResult,
  ListNoteBacklinksInput,
  ListNoteBacklinksResult,
  ListReviewInboxInput,
  ListReviewInboxResult,
  ListTransactionCommentsInput,
  ListTransactionCommentsResult,
  NoteBacklinkRecord,
  ResolveNoteMetricsInput,
  ResolveNoteMetricsResult,
  ReviewInboxItemRecord,
  TransactionCommentRecord,
  TransactionReviewRecord,
  UpsertTransactionReviewInput,
  WorkspaceMemberPreview,
} from './m11-collaboration-types';
import {
  parseSafeBigIntCents,
  type AccountType,
  type Visibility,
  type WorkspaceRole,
  type WorkspaceType,
} from './types';

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoTimestamp(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIsoTimestamp(value);
}

interface WorkspaceContextRow {
  readonly id: string;
  readonly type: WorkspaceType;
  readonly default_currency: string;
  readonly role: WorkspaceRole;
}

async function queryWorkspaceContext(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceContextRow> {
  const res = await queryable.query<WorkspaceContextRow>(
    `SELECT w.id, w.type, w.default_currency, wm.role
       FROM public.workspaces w
       JOIN public.workspace_members wm
         ON wm.workspace_id = w.id
        AND wm.user_id = $2
        AND wm.status = 'ACTIVE'
      WHERE w.id = $1`,
    [workspaceId, userId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  }
  return {
    ...row,
    default_currency: row.default_currency.trim(),
  };
}

function assertWriteRole(role: WorkspaceRole, message: string): void {
  if (role === 'VIEWER') {
    throw new HttpError(403, 'INSUFFICIENT_ROLE', message);
  }
}

function computeHeadlineAmountCents(
  entries: ReadonlyArray<{ readonly amountCents: number }>,
  direction: 'inflow' | 'outflow' | 'transfer',
): number {
  let debitBig = 0n;
  for (const e of entries) {
    if (e.amountCents > 0) {
      debitBig += BigInt(e.amountCents);
    }
  }
  const abs = parseSafeBigIntCents(debitBig, 'amount_cents');
  return direction === 'outflow' ? -abs : abs;
}

interface RawReviewRow {
  readonly transaction_id: string;
  readonly workspace_id: string;
  readonly review_status: TransactionReviewStatus;
  readonly assigned_to_user_id: string | null;
  readonly assigned_to_display_name: string | null;
  readonly reviewed_by_user_id: string | null;
  readonly reviewed_by_display_name: string | null;
  readonly reviewed_at: Date | string | null;
  readonly note_hint: string | null;
  readonly updated_at: Date | string;
}

function mapReviewRow(row: RawReviewRow): TransactionReviewRecord {
  return {
    transaction_id: row.transaction_id,
    workspace_id: row.workspace_id,
    review_status: row.review_status,
    assigned_to_user_id: row.assigned_to_user_id,
    assigned_to_display_name: row.assigned_to_display_name,
    reviewed_by_user_id: row.reviewed_by_user_id,
    reviewed_by_display_name: row.reviewed_by_display_name,
    reviewed_at: toNullableIsoTimestamp(row.reviewed_at),
    note_hint: row.note_hint,
    updated_at: toIsoTimestamp(row.updated_at),
  };
}

function defaultReviewRecord(transactionId: string, workspaceId: string, fallbackIso: string): TransactionReviewRecord {
  return {
    transaction_id: transactionId,
    workspace_id: workspaceId,
    review_status: 'NEEDS_REVIEW',
    assigned_to_user_id: null,
    assigned_to_display_name: null,
    reviewed_by_user_id: null,
    reviewed_by_display_name: null,
    reviewed_at: null,
    note_hint: null,
    updated_at: fallbackIso,
  };
}

async function queryHydratedReview(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  transactionId: string,
  fallbackIso: string,
): Promise<TransactionReviewRecord> {
  const res = await queryable.query<RawReviewRow>(
    `SELECT tr.transaction_id,
            tr.workspace_id,
            tr.review_status,
            tr.assigned_to_user_id,
            ua.display_name AS assigned_to_display_name,
            tr.reviewed_by_user_id,
            ur.display_name AS reviewed_by_display_name,
            tr.reviewed_at,
            tr.note_hint,
            tr.updated_at
       FROM public.transaction_reviews tr
       LEFT JOIN public.users ua ON ua.id = tr.assigned_to_user_id
       LEFT JOIN public.users ur ON ur.id = tr.reviewed_by_user_id
      WHERE tr.workspace_id = $1
        AND tr.transaction_id = $2`,
    [workspaceId, transactionId],
  );
  const row = res.rows[0];
  return row !== undefined ? mapReviewRow(row) : defaultReviewRecord(transactionId, workspaceId, fallbackIso);
}

/**
 * Production PostgreSQL 16 repository for Phase 7A (Stage 12A):
 * Living Financial Notes (metric catalog, resolver, backlinks) &
 * Family Collaborative Review Inbox (reviews, bulk review, comments & reactions).
 *
 * Uses ONLY `SELECT`, `INSERT`, and `UPDATE` (zero `DELETE` / `TRUNCATE`) and NEVER
 * issues `FOR UPDATE` / `FOR SHARE` on append-only tables.
 */
export function createPgM11CollaborationRepository(
  poolOrGetter: Pool | (() => Pool),
  deps: LiveMetricsResolverDeps,
): CollaborationRepository {
  const resolvePool = (): Pool =>
    typeof poolOrGetter === 'function' ? poolOrGetter() : poolOrGetter;

  return {
    async getNoteMetricCatalog(
      input: GetNoteMetricCatalogInput,
    ): Promise<GetNoteMetricCatalogResult> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      if (input.scope === 'family' && ws.type !== 'FAMILY') {
        throw new HttpError(
          422,
          'INVALID_NOTE_SCOPE',
          'Family metric catalog requires a FAMILY workspace',
        );
      }

      return buildWorkspaceMetricCatalog({
        workspaceId: ws.id,
        userId: input.userId,
        scope: input.scope,
        defaultCurrency: ws.default_currency,
        deps,
      });
    },

    async resolveNoteMetrics(
      input: ResolveNoteMetricsInput,
    ): Promise<ResolveNoteMetricsResult> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      if (input.scope === 'family' && ws.type !== 'FAMILY') {
        throw new HttpError(
          422,
          'INVALID_NOTE_SCOPE',
          'Family scope resolution requires a FAMILY workspace',
        );
      }

      return resolveWorkspaceNoteMetrics({
        workspaceId: ws.id,
        userId: input.userId,
        scope: input.scope,
        defaultCurrency: ws.default_currency,
        content: input.content,
        deps,
      });
    },

    async listNoteBacklinks(
      input: ListNoteBacklinksInput,
    ): Promise<ListNoteBacklinksResult> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      const targetKey =
        input.targetType === 'networth' ? 'networth' : (input.targetId ?? '').toLowerCase();

      const res = await pool.query<{
        id: string;
        workspace_id: string;
        title: string;
        scope: NoteScope;
        source_type: NoteSourceType;
        horizon: NoteHorizon | null;
        note_date: string;
        author_display_name: string;
        updated_at: Date | string;
      }>(
        `SELECT DISTINCT
                fn.id,
                fn.workspace_id,
                fn.title,
                fn.scope,
                fn.source_type,
                fn.horizon,
                to_char(fn.note_date, 'YYYY-MM-DD') AS note_date,
                u.display_name AS author_display_name,
                fn.updated_at
           FROM public.financial_note_references fnr
           JOIN public.financial_notes fn
             ON fn.id = fnr.note_id
            AND fn.workspace_id = fnr.workspace_id
            AND fn.is_active = true
           JOIN public.workspaces w ON w.id = fn.workspace_id
           JOIN public.users u ON u.id = fn.author_user_id
           LEFT JOIN public.family_workspace_settings fws ON fws.workspace_id = fn.workspace_id
          WHERE fnr.workspace_id = $1
            AND fnr.is_active = true
            AND fnr.target_type = $2
            AND fnr.target_key = $3
            AND (
              (fn.scope = 'personal' AND fn.author_user_id = $4)
              OR (
                fn.scope = 'family'
                AND w.type = 'FAMILY'
                AND (COALESCE(fws.share_notes, true) = true OR fn.author_user_id = $4)
              )
            )
          ORDER BY fn.updated_at DESC, fn.id DESC`,
        [ws.id, input.targetType, targetKey, input.userId],
      );

      const backlinks: NoteBacklinkRecord[] = res.rows.map((r) => ({
        id: r.id,
        workspace_id: r.workspace_id,
        title: r.title,
        scope: r.scope,
        source_type: r.source_type,
        horizon: r.horizon,
        note_date: r.note_date,
        author_display_name: r.author_display_name,
        updated_at: toIsoTimestamp(r.updated_at),
      }));

      return {
        workspace_id: ws.id,
        target_type: input.targetType,
        target_id: input.targetType === 'networth' ? null : (input.targetId?.toLowerCase() ?? null),
        backlinks,
      };
    },

    async listReviewInbox(input: ListReviewInboxInput): Promise<ListReviewInboxResult> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      const ownership: OwnershipFilter = input.ownership ?? 'all';
      const statusFilter = input.status ?? 'ALL';

      const membersRes = await pool.query<{
        user_id: string;
        display_name: string;
        role: WorkspaceRole;
      }>(
        `SELECT wm.user_id, u.display_name, wm.role
           FROM public.workspace_members wm
           JOIN public.users u ON u.id = wm.user_id
          WHERE wm.workspace_id = $1
            AND wm.status = 'ACTIVE'
          ORDER BY CASE wm.role WHEN 'OWNER' THEN 0 WHEN 'PARTNER' THEN 1 ELSE 2 END,
                   u.display_name ASC`,
        [ws.id],
      );
      const members: WorkspaceMemberPreview[] = membersRes.rows.map((m) => ({
        user_id: m.user_id,
        display_name: m.display_name,
        role: m.role,
      }));

      // Privacy-safe ownership WHERE clause (INV-1206: NEVER exposes another member's PRIVATE tx)
      const params: unknown[] = [ws.id, input.userId];
      const clauses: string[] = [
        'lt.workspace_id = $1',
        "(lt.visibility = 'SHARED' OR (lt.visibility = 'PRIVATE' AND lt.owner_user_id = $2))",
      ];
      if (ownership === 'mine') {
        clauses.push('lt.owner_user_id = $2');
      } else if (ownership === 'partner') {
        clauses.push("lt.visibility = 'SHARED' AND lt.owner_user_id <> $2");
      } else if (ownership === 'shared') {
        clauses.push("lt.visibility = 'SHARED'");
      }

      const txRes = await pool.query<{
        id: string;
        workspace_id: string;
        owner_user_id: string;
        owner_display_name: string;
        visibility: Visibility;
        currency: string;
        effective_date: string;
        description: string;
        custom_description: string | null;
        category: string | null;
        counterparty: string | null;
        review_status: TransactionReviewStatus;
        assigned_to_user_id: string | null;
        assigned_to_display_name: string | null;
        reviewed_by_user_id: string | null;
        reviewed_by_display_name: string | null;
        reviewed_at: Date | string | null;
        note_hint: string | null;
        comments_count: number;
        latest_reaction_tag: TransactionReactionTag | null;
      }>(
        `SELECT lt.id,
                lt.workspace_id,
                lt.owner_user_id,
                uo.display_name AS owner_display_name,
                lt.visibility,
                lt.currency,
                to_char(lt.effective_date, 'YYYY-MM-DD') AS effective_date,
                lt.description,
                tm.custom_description,
                tm.category,
                tm.counterparty,
                COALESCE(tr.review_status, 'NEEDS_REVIEW') AS review_status,
                tr.assigned_to_user_id,
                ua.display_name AS assigned_to_display_name,
                tr.reviewed_by_user_id,
                ur.display_name AS reviewed_by_display_name,
                tr.reviewed_at,
                tr.note_hint,
                COALESCE(cs.comments_count, 0)::int AS comments_count,
                cs.latest_reaction_tag
           FROM public.ledger_transactions lt
           JOIN public.users uo ON uo.id = lt.owner_user_id
           LEFT JOIN public.transaction_metadata tm
             ON tm.transaction_id = lt.id
            AND tm.workspace_id = lt.workspace_id
           LEFT JOIN public.transaction_reviews tr
             ON tr.transaction_id = lt.id
            AND tr.workspace_id = lt.workspace_id
           LEFT JOIN public.users ua ON ua.id = tr.assigned_to_user_id
           LEFT JOIN public.users ur ON ur.id = tr.reviewed_by_user_id
           LEFT JOIN LATERAL (
             SELECT COUNT(*)::int AS comments_count,
                    (
                      SELECT tc2.reaction_tag
                        FROM public.transaction_comments tc2
                       WHERE tc2.workspace_id = lt.workspace_id
                         AND tc2.transaction_id = lt.id
                         AND tc2.is_active = true
                         AND tc2.reaction_tag IS NOT NULL
                       ORDER BY tc2.created_at DESC, tc2.id DESC
                       LIMIT 1
                    ) AS latest_reaction_tag
               FROM public.transaction_comments tc
              WHERE tc.workspace_id = lt.workspace_id
                AND tc.transaction_id = lt.id
                AND tc.is_active = true
           ) cs ON true
          WHERE ${clauses.join(' AND ')}
          ORDER BY CASE COALESCE(tr.review_status, 'NEEDS_REVIEW')
                     WHEN 'FLAGGED' THEN 0
                     WHEN 'NEEDS_REVIEW' THEN 1
                     ELSE 2
                   END,
                   lt.effective_date DESC,
                   lt.created_at DESC,
                   lt.id DESC`,
        params,
      );

      const summary = summarizeReviewInbox(
        txRes.rows.map((r) => ({
          reviewStatus: r.review_status,
          commentsCount: Number(r.comments_count),
        })),
      );

      const filteredRows =
        statusFilter === 'ALL'
          ? txRes.rows
          : txRes.rows.filter((r) => r.review_status === statusFilter);

      const total = filteredRows.length;
      const pageRows = filteredRows.slice(input.offset, input.offset + input.limit);
      const pageTxIds = pageRows.map((r) => r.id);

      const entriesByTxId = new Map<
        string,
        Array<{ readonly accountType: AccountType; readonly amountCents: number }>
      >();
      if (pageTxIds.length > 0) {
        const entriesRes = await pool.query<{
          transaction_id: string;
          amount_cents: string | number;
          account_type: AccountType;
        }>(
          `SELECT le.transaction_id, le.amount_cents, a.type AS account_type
             FROM public.ledger_entries le
             JOIN public.accounts a
               ON a.id = le.account_id
              AND a.workspace_id = le.workspace_id
            WHERE le.workspace_id = $1
              AND le.transaction_id = ANY($2::uuid[])`,
          [ws.id, pageTxIds],
        );
        for (const e of entriesRes.rows) {
          const list = entriesByTxId.get(e.transaction_id) ?? [];
          list.push({
            accountType: e.account_type,
            amountCents: parseSafeBigIntCents(e.amount_cents, 'amount_cents'),
          });
          entriesByTxId.set(e.transaction_id, list);
        }
      }

      const items: ReviewInboxItemRecord[] = pageRows.map((r) => {
        const dirEntries = entriesByTxId.get(r.id) ?? [];
        const direction = deriveTransactionDirection(dirEntries);
        return {
          transaction_id: r.id,
          workspace_id: r.workspace_id,
          owner_user_id: r.owner_user_id,
          owner_display_name: r.owner_display_name,
          visibility: r.visibility,
          currency: r.currency.trim(),
          effective_date: r.effective_date,
          description: r.description,
          custom_description: r.custom_description,
          category: r.category,
          counterparty: r.counterparty,
          direction,
          amount_cents: computeHeadlineAmountCents(dirEntries, direction),
          review_status: r.review_status,
          assigned_to_user_id: r.assigned_to_user_id,
          assigned_to_display_name: r.assigned_to_display_name,
          reviewed_by_user_id: r.reviewed_by_user_id,
          reviewed_by_display_name: r.reviewed_by_display_name,
          reviewed_at: toNullableIsoTimestamp(r.reviewed_at),
          note_hint: r.note_hint,
          comments_count: Number(r.comments_count),
          latest_reaction_tag: r.latest_reaction_tag,
        };
      });

      return {
        workspace_id: ws.id,
        summary,
        members,
        items,
        pagination: {
          limit: input.limit,
          offset: input.offset,
          total,
          has_more: input.offset + items.length < total,
        },
      };
    },

    async upsertTransactionReview(
      input: UpsertTransactionReviewInput,
    ): Promise<TransactionReviewRecord> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        assertWriteRole(ws.role, 'VIEWER members cannot update transaction review status');

        // Plain SELECT on append-only ledger_transactions (NEVER FOR UPDATE)
        const txRes = await client.query<{
          id: string;
          owner_user_id: string;
          visibility: Visibility;
          created_at: Date | string;
        }>(
          `SELECT id, owner_user_id, visibility, created_at
             FROM public.ledger_transactions
            WHERE id = $1
              AND workspace_id = $2`,
          [input.transactionId, ws.id],
        );
        const tx = txRes.rows[0];
        if (tx === undefined || (tx.visibility === 'PRIVATE' && tx.owner_user_id !== input.userId)) {
          throw new HttpError(
            404,
            COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
            'Transaction not found',
          );
        }

        if (input.assignedToUserId !== undefined && input.assignedToUserId !== null) {
          if (tx.visibility === 'PRIVATE' && input.assignedToUserId !== tx.owner_user_id) {
            throw new HttpError(
              422,
              COLLABORATION_ERROR_CODES.VISIBILITY_MISMATCH,
              'Cannot assign a PRIVATE transaction to another workspace member',
            );
          }
          const assigneeRes = await client.query<{ user_id: string }>(
            `SELECT user_id
               FROM public.workspace_members
              WHERE workspace_id = $1
                AND user_id = $2
                AND status = 'ACTIVE'`,
            [ws.id, input.assignedToUserId],
          );
          if (assigneeRes.rows[0] === undefined) {
            throw new HttpError(
              422,
              COLLABORATION_ERROR_CODES.ASSIGNEE_NOT_FOUND,
              'Assigned user is not an active member of this workspace',
            );
          }
        }

        let cleanHint: string | null | undefined;
        if (input.noteHint !== undefined) {
          if (input.noteHint === null) {
            cleanHint = null;
          } else {
            const sanitized = sanitizeMetadataString(input.noteHint, 200);
            if (sanitized.length === 0) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                'note_hint must contain valid non-formula characters',
              );
            }
            cleanHint = sanitized;
          }
        }

        const existingRes = await client.query<{
          assigned_to_user_id: string | null;
          note_hint: string | null;
        }>(
          `SELECT assigned_to_user_id, note_hint
             FROM public.transaction_reviews
            WHERE transaction_id = $1
              AND workspace_id = $2
              FOR UPDATE`,
          [tx.id, ws.id],
        );
        const existing = existingRes.rows[0];
        const nextAssignee =
          input.assignedToUserId !== undefined
            ? input.assignedToUserId
            : (existing?.assigned_to_user_id ?? null);
        const nextHint = cleanHint !== undefined ? cleanHint : (existing?.note_hint ?? null);
        const isReviewed = input.reviewStatus === 'REVIEWED';

        await client.query(
          `INSERT INTO public.transaction_reviews (
             transaction_id, workspace_id, review_status,
             assigned_to_user_id, reviewed_by_user_id, reviewed_at, note_hint
           )
           VALUES (
             $1, $2, $3, $4,
             CASE WHEN $5 THEN $6::uuid ELSE NULL END,
             CASE WHEN $5 THEN now() ELSE NULL END,
             $7
           )
           ON CONFLICT (transaction_id) DO UPDATE SET
             review_status = EXCLUDED.review_status,
             assigned_to_user_id = EXCLUDED.assigned_to_user_id,
             reviewed_by_user_id = EXCLUDED.reviewed_by_user_id,
             reviewed_at = EXCLUDED.reviewed_at,
             note_hint = EXCLUDED.note_hint,
             updated_at = now()`,
          [tx.id, ws.id, input.reviewStatus, nextAssignee, isReviewed, input.userId, nextHint],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'TRANSACTION_REVIEW_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        return queryHydratedReview(client, ws.id, tx.id, toIsoTimestamp(tx.created_at));
      }, resolvePool());
    },

    async bulkUpdateTransactionReviews(
      input: BulkUpdateTransactionReviewsInput,
    ): Promise<BulkUpdateTransactionReviewsResult> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        assertWriteRole(ws.role, 'VIEWER members cannot bulk-update transaction review status');

        const uniqueTxIds = [...new Set(input.transactionIds)];
        // Plain SELECT on append-only ledger_transactions (NEVER FOR UPDATE)
        const visibleRes = await client.query<{ id: string }>(
          `SELECT id
             FROM public.ledger_transactions
            WHERE workspace_id = $1
              AND id = ANY($2::uuid[])
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $3))`,
          [ws.id, uniqueTxIds, input.userId],
        );
        if (visibleRes.rows.length !== uniqueTxIds.length) {
          throw new HttpError(
            404,
            COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
            'One or more transactions were not found',
          );
        }

        const isReviewed = input.reviewStatus === 'REVIEWED';
        for (const txId of uniqueTxIds) {
          await client.query(
            `INSERT INTO public.transaction_reviews (
               transaction_id, workspace_id, review_status,
               reviewed_by_user_id, reviewed_at
             )
             VALUES (
               $1, $2, $3,
               CASE WHEN $4 THEN $5::uuid ELSE NULL END,
               CASE WHEN $4 THEN now() ELSE NULL END
             )
             ON CONFLICT (transaction_id) DO UPDATE SET
               review_status = EXCLUDED.review_status,
               reviewed_by_user_id = EXCLUDED.reviewed_by_user_id,
               reviewed_at = EXCLUDED.reviewed_at,
               updated_at = now()`,
            [txId, ws.id, input.reviewStatus, isReviewed, input.userId],
          );
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'TRANSACTION_REVIEW_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        return {
          workspace_id: ws.id,
          review_status: input.reviewStatus,
          updated_count: uniqueTxIds.length,
          transaction_ids: uniqueTxIds,
        };
      }, resolvePool());
    },

    async listTransactionComments(
      input: ListTransactionCommentsInput,
    ): Promise<ListTransactionCommentsResult> {
      const pool = resolvePool();

      // Plain SELECT validating workspace membership + tx visibility
      const txRes = await pool.query<{
        id: string;
        workspace_id: string;
        owner_user_id: string;
        visibility: Visibility;
        created_at: Date | string;
        role: WorkspaceRole;
      }>(
        `SELECT lt.id, lt.workspace_id, lt.owner_user_id, lt.visibility, lt.created_at, wm.role
           FROM public.ledger_transactions lt
           JOIN public.workspace_members wm
             ON wm.workspace_id = lt.workspace_id
            AND wm.user_id = $2
            AND wm.status = 'ACTIVE'
          WHERE lt.id = $1`,
        [input.transactionId, input.userId],
      );
      const tx = txRes.rows[0];
      if (tx === undefined || (tx.visibility === 'PRIVATE' && tx.owner_user_id !== input.userId)) {
        throw new HttpError(
          404,
          COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
          'Transaction not found',
        );
      }

      const [review, commentsRes] = await Promise.all([
        queryHydratedReview(pool, tx.workspace_id, tx.id, toIsoTimestamp(tx.created_at)),
        pool.query<{
          id: string;
          transaction_id: string;
          workspace_id: string;
          author_user_id: string;
          author_display_name: string;
          body: string;
          reaction_tag: TransactionReactionTag | null;
          created_at: Date | string;
          updated_at: Date | string;
        }>(
          `SELECT tc.id, tc.transaction_id, tc.workspace_id, tc.author_user_id,
                  u.display_name AS author_display_name, tc.body, tc.reaction_tag,
                  tc.created_at, tc.updated_at
             FROM public.transaction_comments tc
             JOIN public.users u ON u.id = tc.author_user_id
            WHERE tc.workspace_id = $1
              AND tc.transaction_id = $2
              AND tc.is_active = true
            ORDER BY tc.created_at ASC, tc.id ASC`,
          [tx.workspace_id, tx.id],
        ),
      ]);

      const comments: TransactionCommentRecord[] = commentsRes.rows.map((c) => ({
        id: c.id,
        transaction_id: c.transaction_id,
        workspace_id: c.workspace_id,
        author_user_id: c.author_user_id,
        author_display_name: c.author_display_name,
        body: c.body,
        reaction_tag: c.reaction_tag,
        created_at: toIsoTimestamp(c.created_at),
        updated_at: toIsoTimestamp(c.updated_at),
        can_delete:
          tx.role !== 'VIEWER' &&
          (c.author_user_id === input.userId || tx.role === 'OWNER'),
      }));

      return {
        transaction_id: tx.id,
        workspace_id: tx.workspace_id,
        review,
        comments,
      };
    },

    async createTransactionComment(
      input: CreateTransactionCommentInput,
    ): Promise<CreateTransactionCommentResult> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.authorUserId);
        assertWriteRole(ws.role, 'VIEWER members cannot post transaction comments');

        // Plain SELECT on append-only ledger_transactions (NEVER FOR UPDATE)
        const txRes = await client.query<{
          id: string;
          owner_user_id: string;
          visibility: Visibility;
          created_at: Date | string;
        }>(
          `SELECT id, owner_user_id, visibility, created_at
             FROM public.ledger_transactions
            WHERE id = $1
              AND workspace_id = $2`,
          [input.transactionId, ws.id],
        );
        const tx = txRes.rows[0];
        if (
          tx === undefined ||
          (tx.visibility === 'PRIVATE' && tx.owner_user_id !== input.authorUserId)
        ) {
          throw new HttpError(
            404,
            COLLABORATION_ERROR_CODES.TRANSACTION_NOT_FOUND,
            'Transaction not found',
          );
        }

        const cleanBody = sanitizeMetadataString(sanitizeNoteContent(input.body, 500), 500);
        if (cleanBody.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Comment body must contain valid non-formula characters',
          );
        }

        const insRes = await client.query<{
          id: string;
          created_at: Date | string;
          updated_at: Date | string;
        }>(
          `INSERT INTO public.transaction_comments (
             transaction_id, workspace_id, author_user_id, body, reaction_tag, is_active
           )
           VALUES ($1, $2, $3, $4, $5, true)
           RETURNING id, created_at, updated_at`,
          [tx.id, ws.id, input.authorUserId, cleanBody, input.reactionTag],
        );
        const created = insRes.rows[0]!;

        const authorRes = await client.query<{ display_name: string }>(
          `SELECT display_name FROM public.users WHERE id = $1`,
          [input.authorUserId],
        );

        if (input.reactionTag === 'QUESTION' && input.autoFlagOnQuestion) {
          await client.query(
            `INSERT INTO public.transaction_reviews (
               transaction_id, workspace_id, review_status, reviewed_by_user_id, reviewed_at
             )
             VALUES ($1, $2, 'FLAGGED', NULL, NULL)
             ON CONFLICT (transaction_id) DO UPDATE SET
               review_status = 'FLAGGED',
               reviewed_by_user_id = NULL,
               reviewed_at = NULL,
               updated_at = now()`,
            [tx.id, ws.id],
          );
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'TRANSACTION_COMMENT_CREATED', $2)`,
          [input.authorUserId, input.ipHash],
        );

        const review = await queryHydratedReview(
          client,
          ws.id,
          tx.id,
          toIsoTimestamp(tx.created_at),
        );

        return {
          comment: {
            id: created.id,
            transaction_id: tx.id,
            workspace_id: ws.id,
            author_user_id: input.authorUserId,
            author_display_name: authorRes.rows[0]?.display_name ?? 'Member',
            body: cleanBody,
            reaction_tag: input.reactionTag,
            created_at: toIsoTimestamp(created.created_at),
            updated_at: toIsoTimestamp(created.updated_at),
            can_delete: true,
          },
          review,
        };
      }, resolvePool());
    },

    async deleteTransactionComment(
      input: DeleteTransactionCommentInput,
    ): Promise<DeleteTransactionCommentResult> {
      return withTransaction(async (client) => {
        const res = await client.query<{
          id: string;
          transaction_id: string;
          workspace_id: string;
          author_user_id: string;
          tx_owner_user_id: string;
          tx_visibility: Visibility;
          role: WorkspaceRole;
        }>(
          `SELECT tc.id,
                  tc.transaction_id,
                  tc.workspace_id,
                  tc.author_user_id,
                  lt.owner_user_id AS tx_owner_user_id,
                  lt.visibility AS tx_visibility,
                  wm.role
             FROM public.transaction_comments tc
             JOIN public.ledger_transactions lt
               ON lt.id = tc.transaction_id
              AND lt.workspace_id = tc.workspace_id
             JOIN public.workspace_members wm
               ON wm.workspace_id = tc.workspace_id
              AND wm.user_id = $3
              AND wm.status = 'ACTIVE'
            WHERE tc.id = $1
              AND tc.transaction_id = $2
              AND tc.is_active = true
              FOR UPDATE OF tc`,
          [input.commentId, input.transactionId, input.userId],
        );
        const existing = res.rows[0];
        if (
          existing === undefined ||
          (existing.tx_visibility === 'PRIVATE' && existing.tx_owner_user_id !== input.userId)
        ) {
          throw new HttpError(
            404,
            COLLABORATION_ERROR_CODES.COMMENT_NOT_FOUND,
            'Transaction comment not found',
          );
        }

        if (existing.role === 'VIEWER') {
          throw new HttpError(403, 'INSUFFICIENT_ROLE', 'VIEWER members cannot delete comments');
        }
        if (existing.author_user_id !== input.userId && existing.role !== 'OWNER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'Only the comment author or workspace OWNER can delete this comment',
          );
        }

        // Soft-deactivate ONLY (ZERO SQL DELETE — qg_app least-privilege compliant)
        await client.query(
          `UPDATE public.transaction_comments
              SET is_active = false,
                  updated_at = now()
            WHERE id = $1`,
          [existing.id],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'TRANSACTION_COMMENT_DELETED', $2)`,
          [input.userId, input.ipHash],
        );

        return {
          deleted: true,
          comment_id: existing.id,
          transaction_id: existing.transaction_id,
        };
      }, resolvePool());
    },
  };
}
