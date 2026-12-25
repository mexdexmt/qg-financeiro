import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import { parseLiveMetricTokens } from '../domain/living-notes';
import { BASIS_POINTS_TOTAL } from '../domain/money';
import {
  FAMILY_PRESET_50_20_22_8,
  filterAndComputeNoteFacets,
  type FilteredNotesResult,
  type NoteHorizon,
  type NoteScope,
  type NoteSourceType,
} from '../domain/notes-facets';
import { HttpError } from '../http/errors';
import {
  generateInviteToken,
  hashInviteToken,
  type CreateWorkspaceInviteResult,
  type InviteRole,
  type InviteStatus,
} from './m5-types';
import {
  currentUtcIsoDate,
  MAX_NOTE_CONTENT_LENGTH,
  resolveDefaultNoteFormat,
  sanitizeMetadataString,
  sanitizeNoteContent,
  type CreateFamilyWizardInput,
  type CreateFamilyWizardResult,
  type CreateNoteInput,
  type DeleteNoteInput,
  type FinancialNoteRecord,
  type LeaveFamilyInput,
  type LeaveFamilyResult,
  type ListNotesInput,
  type NoteFormat,
  type Phase3aRepositories,
  type TransactionMetadataRecord,
  type UpdateNoteInput,
  type UpsertTransactionMetadataInput,
} from './m6-types';
import type { Visibility, WorkspaceRole, WorkspaceType } from './types';

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function syncNoteReferencesInTx(
  client: PoolClient,
  noteId: string,
  workspaceId: string,
  content: string,
): Promise<void> {
  // Soft-deactivate prior links first (ZERO SQL DELETE — qg_app least-privilege compliant)
  await client.query(
    `UPDATE public.financial_note_references
        SET is_active = false,
            updated_at = now()
      WHERE note_id = $1
        AND is_active = true`,
    [noteId],
  );

  const tokens = parseLiveMetricTokens(content);
  for (const token of tokens) {
    await client.query(
      `INSERT INTO public.financial_note_references (
         note_id, workspace_id, target_type, target_id, target_key, is_active
       )
       VALUES ($1, $2, $3, $4, $5, true)
       ON CONFLICT (note_id, target_type, target_key)
       DO UPDATE SET
         is_active = true,
         updated_at = now()`,
      [noteId, workspaceId, token.targetType, token.targetId, token.targetKey],
    );
  }
}

interface RawNoteRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly author_user_id: string;
  readonly author_display_name: string;
  readonly scope: NoteScope;
  readonly source_type: NoteSourceType;
  readonly format: NoteFormat;
  readonly horizon: NoteHorizon | null;
  readonly source_id: string | null;
  readonly account_id: string | null;
  readonly account_name: string | null;
  readonly category: string | null;
  readonly note_date: string;
  readonly title: string;
  readonly content: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function mapNoteRow(row: RawNoteRow): FinancialNoteRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    authorUserId: row.author_user_id,
    authorDisplayName: row.author_display_name,
    scope: row.scope,
    sourceType: row.source_type,
    format: row.format === 'document' ? 'document' : 'sticky',
    horizon: row.horizon,
    sourceId: row.source_id,
    accountId: row.account_id,
    accountName: row.account_name,
    category: row.category,
    noteDate: row.note_date,
    title: row.title,
    content: row.content,
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
  };
}

async function queryHydratedNoteById(
  client: Pool | PoolClient,
  noteId: string,
): Promise<FinancialNoteRecord> {
  const res = await client.query<RawNoteRow>(
    `SELECT fn.id,
            fn.workspace_id,
            fn.author_user_id,
            u.display_name AS author_display_name,
            fn.scope,
            fn.source_type,
            fn.format,
            fn.horizon,
            fn.source_id,
            fn.account_id,
            a.name AS account_name,
            fn.category,
            to_char(fn.note_date, 'YYYY-MM-DD') AS note_date,
            fn.title,
            fn.content,
            fn.created_at,
            fn.updated_at
       FROM public.financial_notes fn
       JOIN public.users u ON u.id = fn.author_user_id
       LEFT JOIN public.accounts a
         ON a.id = fn.account_id
        AND a.workspace_id = fn.workspace_id
      WHERE fn.id = $1`,
    [noteId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found');
  }
  return mapNoteRow(row);
}

export function createPgM6Repositories(resolvePool: () => Pool): Phase3aRepositories {
  return {
    families: {
      async createFamilyWizard(input: CreateFamilyWizardInput): Promise<CreateFamilyWizardResult> {
        return withTransaction(async (client) => {
          // 1. Validate creator user & self-invite guard
          const userRes = await client.query<{ email: string }>(
            `SELECT email FROM public.users WHERE id = $1`,
            [input.ownerUserId],
          );
          const creator = userRes.rows[0];
          if (creator === undefined) {
            throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
          }
          const creatorEmailLower = creator.email.trim().toLowerCase();

          const seenInviteEmails = new Set<string>();
          for (const inv of input.initialInvites) {
            const normalized = inv.email.trim().toLowerCase();
            if (seenInviteEmails.has(normalized)) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                `Duplicate invitation email "${normalized}" in initial_invites`,
              );
            }
            seenInviteEmails.add(normalized);
            if (normalized === creatorEmailLower) {
              throw new HttpError(
                422,
                'SELF_INVITE_FORBIDDEN',
                'Cannot invite your own email address when creating a family workspace',
              );
            }
          }

          // 2. Validate custom_buckets if bucketPreset === 'custom'
          if (input.initialSetup.bucketPreset === 'custom') {
            const custom = input.initialSetup.customBuckets;
            if (custom.length < 1 || custom.length > 20) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                'custom_buckets must contain between 1 and 20 items when bucket_preset is "custom"',
              );
            }
            const seenNames = new Set<string>();
            let sumBps = 0;
            for (const b of custom) {
              const lowerName = b.name.trim().toLowerCase();
              if (seenNames.has(lowerName)) {
                throw new HttpError(
                  422,
                  'DUPLICATE_BUCKET_NAME',
                  `Duplicate allocation bucket name "${b.name.trim()}"`,
                );
              }
              seenNames.add(lowerName);
              sumBps += b.targetBps;
            }
            if (sumBps !== BASIS_POINTS_TOTAL) {
              throw new HttpError(
                422,
                'INVALID_BASIS_POINTS_SUM',
                `Custom allocation buckets must sum to exactly ${BASIS_POINTS_TOTAL} bps (got ${sumBps})`,
              );
            }
          }

          // 3. Create FAMILY workspace, OWNER membership & family_workspace_settings
          const wsRes = await client.query<{
            id: string;
            name: string;
            type: WorkspaceType;
            default_currency: string;
          }>(
            `INSERT INTO public.workspaces (name, type, default_currency, created_by_user_id)
             VALUES ($1, 'FAMILY', $2, $3)
             RETURNING id, name, type, default_currency`,
            [input.name, input.defaultCurrency, input.ownerUserId],
          );
          const ws = wsRes.rows[0];
          if (ws === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create FAMILY workspace');
          }

          const memRes = await client.query<{ joined_at: Date | string }>(
            `INSERT INTO public.workspace_members (workspace_id, user_id, role, status)
             VALUES ($1, $2, 'OWNER', 'ACTIVE')
             RETURNING joined_at`,
            [ws.id, input.ownerUserId],
          );

          const settingsRes = await client.query<{
            share_accounts: boolean;
            share_goals: boolean;
            share_notes: boolean;
            share_cards: boolean;
            members_can_edit_plans: boolean;
            updated_at: Date | string;
          }>(
            `INSERT INTO public.family_workspace_settings (
               workspace_id, share_accounts, share_goals, share_notes,
               share_cards, members_can_edit_plans
             )
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING share_accounts, share_goals, share_notes,
                       share_cards, members_can_edit_plans, updated_at`,
            [
              ws.id,
              input.settings.shareAccounts,
              input.settings.shareGoals,
              input.settings.shareNotes,
              input.settings.shareCards,
              input.settings.membersCanEditPlans,
            ],
          );
          const settingsRow = settingsRes.rows[0]!;

          // 4. Optional starter SHARED accounts (BR-601 item 3)
          let accountsCreated = 0;
          if (input.initialSetup.createSharedAccounts) {
            const starterAccounts: ReadonlyArray<{
              readonly name: string;
              readonly type: 'ASSET' | 'INCOME' | 'EXPENSE';
              readonly subtype: 'CHECKING' | 'SALARY' | 'OPERATING_EXPENSE';
            }> = [
              { name: 'Conta Conjunta', type: 'ASSET', subtype: 'CHECKING' },
              { name: 'Receitas da Família', type: 'INCOME', subtype: 'SALARY' },
              { name: 'Despesas da Família', type: 'EXPENSE', subtype: 'OPERATING_EXPENSE' },
            ];
            for (const acct of starterAccounts) {
              await client.query(
                `INSERT INTO public.accounts (
                   workspace_id, owner_user_id, name, type, subtype, currency, visibility
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, 'SHARED')`,
                [ws.id, input.ownerUserId, acct.name, acct.type, acct.subtype, input.defaultCurrency],
              );
              accountsCreated += 1;
            }
          }

          // 5. Optional starter SHARED allocation buckets (BR-601 item 4)
          let bucketsCreated = 0;
          if (input.initialSetup.bucketPreset === '50_20_22_8') {
            for (const b of FAMILY_PRESET_50_20_22_8) {
              await client.query(
                `INSERT INTO public.allocation_buckets (
                   workspace_id, owner_user_id, name, category, target_bps,
                   currency, linked_account_id, visibility, is_active, sort_order
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, NULL, 'SHARED', true, $7)`,
                [
                  ws.id,
                  input.ownerUserId,
                  b.name,
                  b.category,
                  b.targetBps,
                  input.defaultCurrency,
                  b.sortOrder,
                ],
              );
              bucketsCreated += 1;
            }
          } else if (input.initialSetup.bucketPreset === 'custom') {
            for (let idx = 0; idx < input.initialSetup.customBuckets.length; idx += 1) {
              const b = input.initialSetup.customBuckets[idx]!;
              await client.query(
                `INSERT INTO public.allocation_buckets (
                   workspace_id, owner_user_id, name, category, target_bps,
                   currency, linked_account_id, visibility, is_active, sort_order
                 )
                 VALUES ($1, $2, $3, 'CUSTOM', $4, $5, NULL, 'SHARED', true, $6)`,
                [
                  ws.id,
                  input.ownerUserId,
                  b.name.trim(),
                  b.targetBps,
                  input.defaultCurrency,
                  idx,
                ],
              );
              bucketsCreated += 1;
            }
          }

          // 6. Optional starter SHARED goal (BR-601 item 5)
          let goalsCreated = 0;
          if (input.initialSetup.initialGoal !== null) {
            const g = input.initialSetup.initialGoal;
            await client.query(
              `INSERT INTO public.savings_goals (
                 workspace_id, owner_user_id, allocation_bucket_id, linked_account_id,
                 name, currency, target_cents, target_date,
                 manual_current_cents, monthly_contribution_cents,
                 visibility, status, is_active
               )
               VALUES ($1, $2, NULL, NULL, $3, $4, $5, $6::date, 0, $7, 'SHARED', 'ACTIVE', true)`,
              [
                ws.id,
                input.ownerUserId,
                g.name.trim(),
                input.defaultCurrency,
                g.targetCents,
                g.targetDate,
                g.monthlyContributionCents,
              ],
            );
            goalsCreated += 1;
          }

          // 7. Optional initial family plan note (BR-601 item 6, BR-803 'document' format)
          let planNotesCreated = 0;
          if (input.initialSetup.initialPlanNote !== null) {
            const p = input.initialSetup.initialPlanNote;
            const cleanTitle = sanitizeNoteContent(p.title, 140);
            const cleanContent = sanitizeNoteContent(p.content, MAX_NOTE_CONTENT_LENGTH);
            const cleanCategory =
              p.category !== null ? sanitizeMetadataString(p.category, 64) || null : null;
            if (cleanTitle.length === 0 || cleanContent.length === 0) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                'initial_plan_note title and content cannot be empty',
              );
            }
            await client.query(
              `INSERT INTO public.financial_notes (
                 workspace_id, author_user_id, scope, source_type, format, horizon,
                 source_id, account_id, category, note_date, title, content, is_active
               )
               VALUES ($1, $2, 'family', 'plan', 'document', $3, NULL, NULL, $4, $5::date, $6, $7, true)`,
              [
                ws.id,
                input.ownerUserId,
                p.horizon,
                cleanCategory,
                currentUtcIsoDate(),
                cleanTitle,
                cleanContent,
              ],
            );
            planNotesCreated += 1;
          }

          // 8. Optional initial invitations (BR-601 item 7)
          const createdInvites: CreateWorkspaceInviteResult[] = [];
          for (const inv of input.initialInvites) {
            const normalizedEmail = inv.email.trim().toLowerCase();
            const rawToken = generateInviteToken();
            const tokenHash = hashInviteToken(rawToken);
            const expiresAt = new Date(Date.now() + inv.expiresInHours * 3_600_000).toISOString();

            const invRes = await client.query<{
              id: string;
              workspace_id: string;
              invitee_email: string;
              role: InviteRole;
              status: InviteStatus;
              invited_by_user_id: string;
              expires_at: Date | string;
              created_at: Date | string;
              accepted_at: Date | string | null;
              revoked_at: Date | string | null;
            }>(
              `INSERT INTO public.workspace_invitations (
                 workspace_id, invited_by_user_id, invitee_email, role,
                 token_hash, status, expires_at
               )
               VALUES ($1, $2, $3, $4, $5, 'PENDING', $6::timestamptz)
               RETURNING id, workspace_id, invitee_email, role, status,
                         invited_by_user_id, expires_at, created_at, accepted_at, revoked_at`,
              [ws.id, input.ownerUserId, normalizedEmail, inv.role, tokenHash, expiresAt],
            );
            const invRow = invRes.rows[0]!;
            createdInvites.push({
              invite: {
                id: invRow.id,
                workspaceId: invRow.workspace_id,
                inviteeEmail: invRow.invitee_email,
                role: invRow.role,
                status: invRow.status,
                invitedByUserId: invRow.invited_by_user_id,
                expiresAt: toIsoTimestamp(invRow.expires_at),
                createdAt: toIsoTimestamp(invRow.created_at),
                acceptedAt: null,
                revokedAt: null,
              },
              inviteToken: rawToken,
            });
          }

          // 9. Audit log (BR-601 item 8)
          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'FAMILY_WIZARD_CREATED', $2)`,
            [input.ownerUserId, input.ipHash],
          );

          return {
            workspace: {
              id: ws.id,
              name: ws.name,
              type: ws.type,
              defaultCurrency: ws.default_currency.trim(),
              role: 'OWNER',
              joinedAt: toIsoTimestamp(memRes.rows[0]?.joined_at ?? new Date()),
            },
            settings: {
              shareAccounts: settingsRow.share_accounts,
              shareGoals: settingsRow.share_goals,
              shareNotes: settingsRow.share_notes,
              shareCards: settingsRow.share_cards,
              membersCanEditPlans: settingsRow.members_can_edit_plans,
              updatedAt: toIsoTimestamp(settingsRow.updated_at),
            },
            invites: createdInvites,
            starterSummary: {
              accountsCreated,
              bucketsCreated,
              goalsCreated,
              planNotesCreated,
            },
          };
        }, resolvePool());
      },

      async leaveFamily(input: LeaveFamilyInput): Promise<LeaveFamilyResult> {
        return withTransaction(async (client) => {
          // Strict DAG lock order: workspaces (FOR UPDATE) -> active workspace_members (ORDER BY user_id ASC FOR UPDATE)
          const wsRes = await client.query<{ id: string; type: WorkspaceType }>(
            `SELECT id, type FROM public.workspaces WHERE id = $1 FOR UPDATE`,
            [input.workspaceId],
          );
          const ws = wsRes.rows[0];
          if (ws === undefined) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }

          const membersRes = await client.query<{ user_id: string; role: WorkspaceRole }>(
            `SELECT user_id, role
               FROM public.workspace_members
              WHERE workspace_id = $1
                AND status = 'ACTIVE'
              ORDER BY user_id ASC
                FOR UPDATE`,
            [input.workspaceId],
          );

          const caller = membersRes.rows.find((m) => m.user_id === input.userId);
          if (caller === undefined) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }

          if (ws.type === 'PERSONAL') {
            throw new HttpError(
              422,
              'PERSONAL_WORKSPACE_PROTECTED',
              'Cannot leave a PERSONAL workspace',
            );
          }

          const activeTotalMembers = membersRes.rows.length;
          const activeOwnerCount = membersRes.rows.filter((m) => m.role === 'OWNER').length;

          if (caller.role === 'OWNER' && activeOwnerCount === 1 && activeTotalMembers > 1) {
            throw new HttpError(
              422,
              'LAST_OWNER_PROTECTED',
              'Cannot leave while other active members remain; transfer ownership or remove members first',
            );
          }

          await client.query(
            `UPDATE public.workspace_members
                SET status = 'REVOKED'
              WHERE workspace_id = $1
                AND user_id = $2`,
            [input.workspaceId, input.userId],
          );

          // Sole remaining OWNER exiting Family mode: auto-revoke lingering PENDING invites (BR-602)
          if (caller.role === 'OWNER' && activeOwnerCount === 1 && activeTotalMembers === 1) {
            await client.query(
              `UPDATE public.workspace_invitations
                  SET status = 'REVOKED',
                      revoked_at = now()
                WHERE workspace_id = $1
                  AND status = 'PENDING'`,
              [input.workspaceId],
            );
          }

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'WORKSPACE_MEMBER_REVOKED', $2)`,
            [input.userId, input.ipHash],
          );

          return {
            workspaceId: input.workspaceId,
            userId: input.userId,
            status: 'REVOKED',
          };
        }, resolvePool());
      },
    },

    ledgerMetadata: {
      async upsertMetadata(
        input: UpsertTransactionMetadataInput,
      ): Promise<TransactionMetadataRecord> {
        return withTransaction(async (client) => {
          // Plain SELECT on append-only ledger_transactions (NEVER FOR UPDATE -> 42501 safety)
          const txRes = await client.query<{
            id: string;
            workspace_id: string;
            role: WorkspaceRole;
          }>(
            `SELECT lt.id, lt.workspace_id, wm.role
               FROM public.ledger_transactions lt
               JOIN public.workspace_members wm
                 ON wm.workspace_id = lt.workspace_id
                AND wm.user_id = $2
                AND wm.status = 'ACTIVE'
              WHERE lt.id = $1
                AND (lt.visibility = 'SHARED' OR (lt.visibility = 'PRIVATE' AND lt.owner_user_id = $2))`,
            [input.transactionId, input.userId],
          );

          const tx = txRes.rows[0];
          if (tx === undefined) {
            throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found');
          }
          if (tx.role === 'VIEWER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'VIEWER members cannot update transaction metadata',
            );
          }

          const hasDesc = input.customDescription !== undefined;
          const hasCategory = input.category !== undefined;
          const hasCounterparty = input.counterparty !== undefined;
          const hasDate = input.customDate !== undefined;

          const upsertRes = await client.query<{
            transaction_id: string;
            workspace_id: string;
            custom_description: string | null;
            category: string | null;
            counterparty: string | null;
            custom_date: string | null;
            updated_by_user_id: string;
            updated_at: Date | string;
          }>(
            `INSERT INTO public.transaction_metadata (
               transaction_id, workspace_id, custom_description, category,
               counterparty, custom_date, updated_by_user_id, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6::date, $7, now())
             ON CONFLICT (transaction_id) DO UPDATE
               SET custom_description = CASE
                                          WHEN $8 THEN EXCLUDED.custom_description
                                          ELSE public.transaction_metadata.custom_description
                                        END,
                   category = CASE
                                WHEN $9 THEN EXCLUDED.category
                                ELSE public.transaction_metadata.category
                              END,
                   counterparty = CASE
                                    WHEN $10 THEN EXCLUDED.counterparty
                                    ELSE public.transaction_metadata.counterparty
                                  END,
                   custom_date = CASE
                                   WHEN $11 THEN EXCLUDED.custom_date
                                   ELSE public.transaction_metadata.custom_date
                                 END,
                   updated_by_user_id = EXCLUDED.updated_by_user_id,
                   updated_at = now()
             RETURNING transaction_id, workspace_id, custom_description, category, counterparty,
                       to_char(custom_date, 'YYYY-MM-DD') AS custom_date,
                       updated_by_user_id, updated_at`,
            [
              tx.id,
              tx.workspace_id,
              hasDesc ? input.customDescription : null,
              hasCategory ? input.category : null,
              hasCounterparty ? input.counterparty : null,
              hasDate ? input.customDate : null,
              input.userId,
              hasDesc,
              hasCategory,
              hasCounterparty,
              hasDate,
            ],
          );

          const row = upsertRes.rows[0];
          if (row === undefined) {
            throw new HttpError(
              500,
              'INTERNAL_SERVER_ERROR',
              'Failed to update transaction metadata',
            );
          }

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'LEDGER_METADATA_UPDATED', $2)`,
            [input.userId, input.ipHash],
          );

          return {
            transactionId: row.transaction_id,
            workspaceId: row.workspace_id,
            customDescription: row.custom_description,
            category: row.category,
            counterparty: row.counterparty,
            customDate: row.custom_date,
            updatedByUserId: row.updated_by_user_id,
            updatedAt: toIsoTimestamp(row.updated_at),
          };
        }, resolvePool());
      },
    },

    notes: {
      async listNotesWithFacets(
        input: ListNotesInput,
      ): Promise<FilteredNotesResult<FinancialNoteRecord>> {
        const pool = resolvePool();

        if (input.workspaceId !== undefined) {
          const memberCheck = await pool.query<{ exists: boolean }>(
            `SELECT EXISTS (
               SELECT 1
                 FROM public.workspace_members
                WHERE workspace_id = $1
                  AND user_id = $2
                  AND status = 'ACTIVE'
             ) AS exists`,
            [input.workspaceId, input.userId],
          );
          if (memberCheck.rows[0]?.exists !== true) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }
        }

        const params: unknown[] = [input.userId];
        let wsClause = '';
        if (input.workspaceId !== undefined) {
          params.push(input.workspaceId);
          wsClause = `AND fn.workspace_id = $${params.length}`;
        }

        // Strict BR-606 visibility universe: active notes in active workspaces,
        // private personal notes author-only, family notes respecting share_notes,
        // and linked account/transaction/card visibility enforced without leaking foreign PRIVATE entities.
        const res = await pool.query<RawNoteRow>(
          `SELECT fn.id,
                  fn.workspace_id,
                  fn.author_user_id,
                  u.display_name AS author_display_name,
                  fn.scope,
                  fn.source_type,
                  fn.format,
                  fn.horizon,
                  fn.source_id,
                  fn.account_id,
                  a.name AS account_name,
                  fn.category,
                  to_char(fn.note_date, 'YYYY-MM-DD') AS note_date,
                  fn.title,
                  fn.content,
                  fn.created_at,
                  fn.updated_at
             FROM public.financial_notes fn
             JOIN public.workspace_members wm
               ON wm.workspace_id = fn.workspace_id
              AND wm.user_id = $1
              AND wm.status = 'ACTIVE'
             JOIN public.workspaces w
               ON w.id = fn.workspace_id
             JOIN public.users u
               ON u.id = fn.author_user_id
             LEFT JOIN public.family_workspace_settings fws
               ON fws.workspace_id = fn.workspace_id
             LEFT JOIN public.accounts a
               ON a.id = fn.account_id
              AND a.workspace_id = fn.workspace_id
             LEFT JOIN public.ledger_transactions lt
               ON fn.source_type = 'transaction'
              AND lt.id = fn.source_id
              AND lt.workspace_id = fn.workspace_id
             LEFT JOIN public.credit_cards cc
               ON fn.source_type = 'card'
              AND cc.id = fn.source_id
              AND cc.workspace_id = fn.workspace_id
            WHERE fn.is_active = true
              ${wsClause}
              AND (
                (fn.scope = 'personal' AND fn.author_user_id = $1)
                OR (
                  fn.scope = 'family'
                  AND w.type = 'FAMILY'
                  AND (COALESCE(fws.share_notes, true) = true OR fn.author_user_id = $1)
                )
              )
              AND (
                fn.account_id IS NULL
                OR (a.id IS NOT NULL AND (a.visibility = 'SHARED' OR a.owner_user_id = $1))
              )
              AND (
                fn.source_type <> 'transaction'
                OR (lt.id IS NOT NULL AND (lt.visibility = 'SHARED' OR lt.owner_user_id = $1))
              )
              AND (
                fn.source_type <> 'card'
                OR (cc.id IS NOT NULL AND (cc.visibility = 'SHARED' OR cc.owner_user_id = $1))
              )`,
          params,
        );

        const visibleNotes = res.rows.map(mapNoteRow);
        return filterAndComputeNoteFacets(visibleNotes, input);
      },

      async createNote(input: CreateNoteInput): Promise<FinancialNoteRecord> {
        return withTransaction(async (client) => {
          const ctxRes = await client.query<{
            ws_type: WorkspaceType;
            role: WorkspaceRole;
            members_can_edit_plans: boolean | null;
          }>(
            `SELECT w.type AS ws_type,
                    wm.role,
                    fws.members_can_edit_plans
               FROM public.workspace_members wm
               JOIN public.workspaces w ON w.id = wm.workspace_id
               LEFT JOIN public.family_workspace_settings fws ON fws.workspace_id = w.id
              WHERE wm.workspace_id = $1
                AND wm.user_id = $2
                AND wm.status = 'ACTIVE'`,
            [input.workspaceId, input.authorUserId],
          );

          const ctx = ctxRes.rows[0];
          if (ctx === undefined) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }
          if (ctx.role === 'VIEWER') {
            throw new HttpError(403, 'INSUFFICIENT_ROLE', 'VIEWER members cannot create notes');
          }
          if (input.scope === 'family' && ctx.ws_type !== 'FAMILY') {
            throw new HttpError(
              422,
              'INVALID_NOTE_SCOPE',
              'Family-scoped notes can only be created inside a FAMILY workspace',
            );
          }
          if (
            input.scope === 'family' &&
            input.sourceType === 'plan' &&
            ctx.role === 'PARTNER' &&
            ctx.members_can_edit_plans === false
          ) {
            throw new HttpError(
              403,
              'PLAN_EDITING_RESTRICTED',
              'Editing family plans is restricted to workspace owners by family settings',
            );
          }

          // Validate optional account_id
          if (input.accountId !== null) {
            const acctRes = await client.query<{
              id: string;
              visibility: Visibility;
              owner_user_id: string;
            }>(
              `SELECT id, visibility, owner_user_id
                 FROM public.accounts
                WHERE id = $1
                  AND workspace_id = $2`,
              [input.accountId, input.workspaceId],
            );
            const acct = acctRes.rows[0];
            if (
              acct === undefined ||
              (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.authorUserId)
            ) {
              throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
            }
            if (input.scope === 'family' && acct.visibility === 'PRIVATE') {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'Family-scoped note cannot reference a PRIVATE account',
              );
            }
          }

          // Validate linked transaction or card when source_type requires source_id
          if (input.sourceType === 'transaction') {
            const txRes = await client.query<{
              id: string;
              visibility: Visibility;
              owner_user_id: string;
            }>(
              `SELECT id, visibility, owner_user_id
                 FROM public.ledger_transactions
                WHERE id = $1
                  AND workspace_id = $2`,
              [input.sourceId, input.workspaceId],
            );
            const tx = txRes.rows[0];
            if (
              tx === undefined ||
              (tx.visibility === 'PRIVATE' && tx.owner_user_id !== input.authorUserId)
            ) {
              throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found');
            }
            if (input.scope === 'family' && tx.visibility === 'PRIVATE') {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'Family-scoped note cannot reference a PRIVATE transaction',
              );
            }
          } else if (input.sourceType === 'card') {
            const cardRes = await client.query<{
              id: string;
              visibility: Visibility;
              owner_user_id: string;
            }>(
              `SELECT id, visibility, owner_user_id
                 FROM public.credit_cards
                WHERE id = $1
                  AND workspace_id = $2`,
              [input.sourceId, input.workspaceId],
            );
            const card = cardRes.rows[0];
            if (
              card === undefined ||
              (card.visibility === 'PRIVATE' && card.owner_user_id !== input.authorUserId)
            ) {
              throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
            }
            if (input.scope === 'family' && card.visibility === 'PRIVATE') {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'Family-scoped note cannot reference a PRIVATE credit card',
              );
            }
          }

          const resolvedFormat = resolveDefaultNoteFormat(input.sourceType, input.format);

          const insertRes = await client.query<{ id: string }>(
            `INSERT INTO public.financial_notes (
               workspace_id, author_user_id, scope, source_type, format, horizon,
               source_id, account_id, category, note_date, title, content, is_active
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11, $12, true)
             RETURNING id`,
            [
              input.workspaceId,
              input.authorUserId,
              input.scope,
              input.sourceType,
              resolvedFormat,
              input.horizon,
              input.sourceId,
              input.accountId,
              input.category,
              input.noteDate,
              input.title,
              input.content,
            ],
          );
          const createdId = insertRes.rows[0]?.id;
          if (createdId === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create note');
          }

          await syncNoteReferencesInTx(client, createdId, input.workspaceId, input.content);

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'NOTE_CREATED', $2)`,
            [input.authorUserId, input.ipHash],
          );

          return queryHydratedNoteById(client, createdId);
        }, resolvePool());
      },

      async updateNote(input: UpdateNoteInput): Promise<FinancialNoteRecord> {
        return withTransaction(async (client) => {
          const noteRes = await client.query<{
            id: string;
            workspace_id: string;
            author_user_id: string;
            scope: NoteScope;
            source_type: NoteSourceType;
            role: WorkspaceRole;
            members_can_edit_plans: boolean | null;
            share_notes: boolean | null;
          }>(
            `SELECT fn.id,
                    fn.workspace_id,
                    fn.author_user_id,
                    fn.scope,
                    fn.source_type,
                    wm.role,
                    fws.members_can_edit_plans,
                    fws.share_notes
               FROM public.financial_notes fn
               JOIN public.workspace_members wm
                 ON wm.workspace_id = fn.workspace_id
                AND wm.user_id = $2
                AND wm.status = 'ACTIVE'
               LEFT JOIN public.family_workspace_settings fws
                 ON fws.workspace_id = fn.workspace_id
              WHERE fn.id = $1
                AND fn.is_active = true
                FOR UPDATE OF fn`,
            [input.noteId, input.userId],
          );

          const existing = noteRes.rows[0];
          if (
            existing === undefined ||
            (existing.scope === 'personal' && existing.author_user_id !== input.userId) ||
            (existing.scope === 'family' &&
              existing.share_notes === false &&
              existing.author_user_id !== input.userId)
          ) {
            throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found');
          }

          if (existing.role === 'VIEWER') {
            throw new HttpError(403, 'INSUFFICIENT_ROLE', 'VIEWER members cannot edit notes');
          }

          if (existing.scope === 'family' && existing.source_type === 'plan') {
            if (existing.role === 'PARTNER' && existing.members_can_edit_plans === false) {
              throw new HttpError(
                403,
                'PLAN_EDITING_RESTRICTED',
                'Editing family plans is restricted to workspace owners by family settings',
              );
            }
          } else if (existing.author_user_id !== input.userId && existing.role !== 'OWNER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'Only the note author or workspace OWNER can edit this note',
            );
          }

          if (input.horizon !== undefined) {
            if (existing.source_type !== 'plan' && input.horizon !== null) {
              throw new HttpError(
                422,
                'INVALID_NOTE_HORIZON',
                'horizon can only be set on plan notes',
              );
            }
            if (existing.source_type === 'plan' && input.horizon === null) {
              throw new HttpError(
                422,
                'INVALID_NOTE_HORIZON',
                'plan notes require a valid horizon (1y, 5y, or 10y)',
              );
            }
          }

          const sets: string[] = [];
          const params: unknown[] = [];

          if (input.title !== undefined) {
            params.push(input.title);
            sets.push(`title = $${params.length}`);
          }
          if (input.content !== undefined) {
            params.push(input.content);
            sets.push(`content = $${params.length}`);
          }
          if (input.format !== undefined) {
            params.push(input.format);
            sets.push(`format = $${params.length}`);
          }
          if (input.category !== undefined) {
            params.push(input.category);
            sets.push(`category = $${params.length}`);
          }
          if (input.noteDate !== undefined) {
            params.push(input.noteDate);
            sets.push(`note_date = $${params.length}::date`);
          }
          if (input.horizon !== undefined) {
            params.push(input.horizon);
            sets.push(`horizon = $${params.length}`);
          }

          sets.push('updated_at = now()');
          params.push(existing.id);
          const idIdx = params.length;

          await client.query(
            `UPDATE public.financial_notes
                SET ${sets.join(', ')}
              WHERE id = $${idIdx}`,
            params,
          );

          if (input.content !== undefined) {
            await syncNoteReferencesInTx(client, existing.id, existing.workspace_id, input.content);
          }

          return queryHydratedNoteById(client, existing.id);
        }, resolvePool());
      },

      async deleteNote(
        input: DeleteNoteInput,
      ): Promise<{ readonly id: string; readonly isActive: false }> {
        return withTransaction(async (client) => {
          const noteRes = await client.query<{
            id: string;
            author_user_id: string;
            scope: NoteScope;
            source_type: NoteSourceType;
            role: WorkspaceRole;
            members_can_edit_plans: boolean | null;
            share_notes: boolean | null;
          }>(
            `SELECT fn.id,
                    fn.author_user_id,
                    fn.scope,
                    fn.source_type,
                    wm.role,
                    fws.members_can_edit_plans,
                    fws.share_notes
               FROM public.financial_notes fn
               JOIN public.workspace_members wm
                 ON wm.workspace_id = fn.workspace_id
                AND wm.user_id = $2
                AND wm.status = 'ACTIVE'
               LEFT JOIN public.family_workspace_settings fws
                 ON fws.workspace_id = fn.workspace_id
              WHERE fn.id = $1
                AND fn.is_active = true
                FOR UPDATE OF fn`,
            [input.noteId, input.userId],
          );

          const existing = noteRes.rows[0];
          if (
            existing === undefined ||
            (existing.scope === 'personal' && existing.author_user_id !== input.userId) ||
            (existing.scope === 'family' &&
              existing.share_notes === false &&
              existing.author_user_id !== input.userId)
          ) {
            throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found');
          }

          if (existing.role === 'VIEWER') {
            throw new HttpError(403, 'INSUFFICIENT_ROLE', 'VIEWER members cannot delete notes');
          }

          if (
            existing.scope === 'family' &&
            existing.source_type === 'plan' &&
            existing.role === 'PARTNER' &&
            existing.members_can_edit_plans === false
          ) {
            throw new HttpError(
              403,
              'PLAN_EDITING_RESTRICTED',
              'Deleting family plans is restricted to workspace owners by family settings',
            );
          }

          if (existing.author_user_id !== input.userId && existing.role !== 'OWNER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'Only the note author or workspace OWNER can delete this note',
            );
          }

          await client.query(
            `UPDATE public.financial_notes
                SET is_active = false,
                    updated_at = now()
              WHERE id = $1`,
            [existing.id],
          );

          await client.query(
            `UPDATE public.financial_note_references
                SET is_active = false,
                    updated_at = now()
              WHERE note_id = $1
                AND is_active = true`,
            [existing.id],
          );

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'NOTE_DELETED', $2)`,
            [input.userId, input.ipHash],
          );

          return { id: existing.id, isActive: false };
        }, resolvePool());
      },
    },
  };
}
