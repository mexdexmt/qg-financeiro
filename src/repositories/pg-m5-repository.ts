import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import {
  computeRowFingerprint,
  parseCsvStatement,
  parseOfxStatement,
  sanitizeImportDescription,
  StatementImportError,
  type ParsedStatementRow,
  type StatementImportFormat,
} from '../domain/statement-import';
import { HttpError } from '../http/errors';
import {
  deriveInternalImportLedgerKey,
  generateInviteToken,
  hashInviteToken,
  sanitizeImportFilename,
  type AcceptWorkspaceInviteInput,
  type CommitStatementInput,
  type CommitStatementResult,
  type CreateFamilyWorkspaceInput,
  type CreateWorkspaceInviteInput,
  type CreateWorkspaceInviteResult,
  type FamilyRepository,
  type ImportRepository,
  type InviteRole,
  type InviteStatus,
  type ListImportBatchesInput,
  type PreviewStatementInput,
  type PreviewStatementResult,
  type PreviewStatementRowItem,
  type RemoveWorkspaceMemberInput,
  type RevokeWorkspaceInviteInput,
  type StatementImportBatchRecord,
  type UpdateWorkspaceMemberRoleInput,
  type WorkspaceInviteRecord,
  type WorkspaceMemberDetail,
} from './m5-types';
import {
  computeTransactionRequestHash,
  parseSafeBigIntCents,
  type AccountType,
  type Visibility,
  type WorkspaceRole,
  type WorkspaceSummary,
  type WorkspaceType,
} from './types';

interface PgError {
  readonly code?: string;
  readonly constraint?: string;
  readonly message?: string;
}

function asPgError(err: unknown): PgError | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }
  return err as PgError;
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoNullableTimestamp(value: Date | string | null): string | null {
  if (value === null) {
    return null;
  }
  return toIsoTimestamp(value);
}

function mapStatementImportError(err: StatementImportError): HttpError {
  if (err.code === 'PAYLOAD_TOO_LARGE') {
    return new HttpError(413, 'PAYLOAD_TOO_LARGE', err.message);
  }
  return new HttpError(422, err.code, err.message);
}

interface RawInviteRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly invitee_email: string;
  readonly role: InviteRole;
  readonly status: InviteStatus;
  readonly invited_by_user_id: string;
  readonly expires_at: Date | string;
  readonly created_at: Date | string;
  readonly accepted_at: Date | string | null;
  readonly revoked_at: Date | string | null;
}

function mapInviteRow(row: RawInviteRow): WorkspaceInviteRecord {
  const expiresAtIso = toIsoTimestamp(row.expires_at);
  const effectiveStatus: InviteStatus =
    row.status === 'PENDING' && Date.parse(expiresAtIso) <= Date.now() ? 'EXPIRED' : row.status;

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    inviteeEmail: row.invitee_email,
    role: row.role,
    status: effectiveStatus,
    invitedByUserId: row.invited_by_user_id,
    expiresAt: expiresAtIso,
    createdAt: toIsoTimestamp(row.created_at),
    acceptedAt: toIsoNullableTimestamp(row.accepted_at),
    revokedAt: toIsoNullableTimestamp(row.revoked_at),
  };
}

interface RawBatchRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly target_account_id: string;
  readonly request_hash?: string;
  readonly format: StatementImportFormat;
  readonly filename: string;
  readonly visibility: Visibility;
  readonly imported_count: number;
  readonly skipped_duplicates_count: number;
  readonly total_inflow_cents: string | number;
  readonly total_outflow_cents: string | number;
  readonly created_at: Date | string;
}

function mapBatchRow(row: RawBatchRow): StatementImportBatchRecord {
  return {
    batchId: row.id,
    workspaceId: row.workspace_id,
    targetAccountId: row.target_account_id,
    format: row.format,
    filename: row.filename,
    visibility: row.visibility,
    importedCount: Number(row.imported_count),
    skippedDuplicatesCount: Number(row.skipped_duplicates_count),
    totalInflowCents: parseSafeBigIntCents(row.total_inflow_cents, 'total_inflow_cents'),
    totalOutflowCents: parseSafeBigIntCents(row.total_outflow_cents, 'total_outflow_cents'),
    createdAt: toIsoTimestamp(row.created_at),
  };
}

async function queryActiveMembershipRole(
  client: Pool | PoolClient,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceRole | null> {
  const res = await client.query<{ role: WorkspaceRole }>(
    `SELECT role
       FROM public.workspace_members
      WHERE workspace_id = $1
        AND user_id = $2
        AND status = 'ACTIVE'`,
    [workspaceId, userId],
  );
  return res.rows[0]?.role ?? null;
}

async function findExistingImportBatch(
  client: PoolClient,
  workspaceId: string,
  ownerUserId: string,
  idempotencyKey: string,
  requestHash: string,
): Promise<StatementImportBatchRecord | null> {
  const res = await client.query<RawBatchRow & { readonly request_hash: string }>(
    `SELECT id, workspace_id, target_account_id, request_hash, format, filename,
            visibility, imported_count, skipped_duplicates_count,
            total_inflow_cents, total_outflow_cents, created_at
       FROM public.statement_import_batches
      WHERE workspace_id = $1
        AND owner_user_id = $2
        AND idempotency_key = $3`,
    [workspaceId, ownerUserId, idempotencyKey],
  );

  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  if (row.request_hash !== requestHash) {
    throw new HttpError(
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
      'Idempotency-Key was already used with a different import payload',
    );
  }
  return mapBatchRow(row);
}

export function createPgM5Repositories(resolvePool: () => Pool): {
  readonly family: FamilyRepository;
  readonly imports: ImportRepository;
} {
  return {
    family: {
      async createFamilyWorkspace(input: CreateFamilyWorkspaceInput): Promise<WorkspaceSummary> {
        return withTransaction(async (client) => {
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

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'WORKSPACE_CREATED', $2)`,
            [input.ownerUserId, input.ipHash],
          );

          return {
            id: ws.id,
            name: ws.name,
            type: ws.type,
            defaultCurrency: ws.default_currency.trim(),
            role: 'OWNER',
            joinedAt: toIsoTimestamp(memRes.rows[0]?.joined_at ?? new Date()),
          };
        }, resolvePool());
      },

      async createInvite(input: CreateWorkspaceInviteInput): Promise<CreateWorkspaceInviteResult> {
        const normalizedEmail = input.inviteeEmail.trim().toLowerCase();
        const rawToken = generateInviteToken();
        const tokenHash = hashInviteToken(rawToken);
        const expiresAt = new Date(Date.now() + input.expiresInHours * 3_600_000).toISOString();

        try {
          return await withTransaction(async (client) => {
            // Lock workspace row first (global DAG order: workspaces -> invitations -> members)
            const wsRes = await client.query<{ id: string; type: WorkspaceType }>(
              `SELECT id, type
                 FROM public.workspaces
                WHERE id = $1
                  FOR UPDATE`,
              [input.workspaceId],
            );
            const ws = wsRes.rows[0];
            if (ws === undefined) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }

            const role = await queryActiveMembershipRole(
              client,
              input.workspaceId,
              input.invitedByUserId,
            );
            if (role === null) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }
            if (role !== 'OWNER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'Only workspace OWNER members can create invitations',
              );
            }
            if (ws.type !== 'FAMILY') {
              throw new HttpError(
                422,
                'PERSONAL_WORKSPACE_NO_INVITES',
                'Invitations are only allowed for FAMILY workspaces',
              );
            }

            // Transition any expired pending invites for this email so fresh invites can be created
            await client.query(
              `UPDATE public.workspace_invitations
                  SET status = 'EXPIRED'
                WHERE workspace_id = $1
                  AND lower(invitee_email) = $2
                  AND status = 'PENDING'
                  AND expires_at <= now()`,
              [input.workspaceId, normalizedEmail],
            );

            // Check if an active member already has this email
            const existingMemberRes = await client.query<{ exists: boolean }>(
              `SELECT EXISTS (
                 SELECT 1
                   FROM public.workspace_members wm
                   JOIN public.users u ON u.id = wm.user_id
                  WHERE wm.workspace_id = $1
                    AND wm.status = 'ACTIVE'
                    AND lower(u.email) = $2
               ) AS exists`,
              [input.workspaceId, normalizedEmail],
            );
            if (existingMemberRes.rows[0]?.exists === true) {
              throw new HttpError(
                409,
                'MEMBER_ALREADY_EXISTS',
                'User with this email is already an active workspace member',
              );
            }

            // Check if an unexpired pending invite already exists
            const pendingRes = await client.query<{ exists: boolean }>(
              `SELECT EXISTS (
                 SELECT 1
                   FROM public.workspace_invitations
                  WHERE workspace_id = $1
                    AND lower(invitee_email) = $2
                    AND status = 'PENDING'
               ) AS exists`,
              [input.workspaceId, normalizedEmail],
            );
            if (pendingRes.rows[0]?.exists === true) {
              throw new HttpError(
                409,
                'INVITE_ALREADY_PENDING',
                'An active pending invitation already exists for this email',
              );
            }

            const insertRes = await client.query<RawInviteRow>(
              `INSERT INTO public.workspace_invitations (
                 workspace_id, invited_by_user_id, invitee_email, role,
                 token_hash, status, expires_at
               )
               VALUES ($1, $2, $3, $4, $5, 'PENDING', $6::timestamptz)
               RETURNING id, workspace_id, invitee_email, role, status,
                         invited_by_user_id, expires_at, created_at, accepted_at, revoked_at`,
              [
                input.workspaceId,
                input.invitedByUserId,
                normalizedEmail,
                input.role,
                tokenHash,
                expiresAt,
              ],
            );

            const inserted = insertRes.rows[0];
            if (inserted === undefined) {
              throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create invitation');
            }

            await client.query(
              `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
               VALUES ($1, 'WORKSPACE_INVITE_CREATED', $2)`,
              [input.invitedByUserId, input.ipHash],
            );

            return {
              invite: mapInviteRow(inserted),
              inviteToken: rawToken,
            };
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (
            pgErr?.code === '23505' &&
            pgErr.constraint === 'uq_workspace_invitations_pending_email'
          ) {
            throw new HttpError(
              409,
              'INVITE_ALREADY_PENDING',
              'An active pending invitation already exists for this email',
            );
          }
          if (pgErr?.code === '23514' && pgErr.message?.includes('FAMILY')) {
            throw new HttpError(
              422,
              'PERSONAL_WORKSPACE_NO_INVITES',
              'Invitations are only allowed for FAMILY workspaces',
            );
          }
          throw err;
        }
      },

      async listInvites(input: {
        readonly workspaceId: string;
        readonly userId: string;
      }): Promise<WorkspaceInviteRecord[]> {
        const pool = resolvePool();
        const role = await queryActiveMembershipRole(pool, input.workspaceId, input.userId);
        if (role === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (role !== 'OWNER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'Only workspace OWNER members can list invitations',
          );
        }

        const res = await pool.query<RawInviteRow>(
          `SELECT id, workspace_id, invitee_email, role, status,
                  invited_by_user_id, expires_at, created_at, accepted_at, revoked_at
             FROM public.workspace_invitations
            WHERE workspace_id = $1
            ORDER BY created_at DESC, id DESC`,
          [input.workspaceId],
        );

        return res.rows.map(mapInviteRow);
      },

      async revokeInvite(
        input: RevokeWorkspaceInviteInput,
      ): Promise<{ readonly id: string; readonly status: 'REVOKED' }> {
        return withTransaction(async (client) => {
          const wsRes = await client.query<{ id: string }>(
            `SELECT id FROM public.workspaces WHERE id = $1 FOR UPDATE`,
            [input.workspaceId],
          );
          if (wsRes.rows[0] === undefined) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }

          const role = await queryActiveMembershipRole(client, input.workspaceId, input.userId);
          if (role === null) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }
          if (role !== 'OWNER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'Only workspace OWNER members can revoke invitations',
            );
          }

          const invRes = await client.query<{
            id: string;
            status: InviteStatus;
            expires_at: Date | string;
          }>(
            `SELECT id, status, expires_at
               FROM public.workspace_invitations
              WHERE id = $1
                AND workspace_id = $2
                FOR UPDATE`,
            [input.inviteId, input.workspaceId],
          );

          const inv = invRes.rows[0];
          if (inv === undefined) {
            throw new HttpError(404, 'INVITE_NOT_FOUND', 'Invitation not found');
          }

          const isExpired =
            inv.status === 'EXPIRED' ||
            (inv.status === 'PENDING' && Date.parse(toIsoTimestamp(inv.expires_at)) <= Date.now());
          if (inv.status !== 'PENDING' || isExpired) {
            throw new HttpError(
              409,
              'INVITE_NOT_PENDING',
              'Only active pending invitations can be revoked',
            );
          }

          await client.query(
            `UPDATE public.workspace_invitations
                SET status = 'REVOKED',
                    revoked_at = now()
              WHERE id = $1`,
            [inv.id],
          );

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'WORKSPACE_INVITE_REVOKED', $2)`,
            [input.userId, input.ipHash],
          );

          return { id: inv.id, status: 'REVOKED' };
        }, resolvePool());
      },

      async acceptInvite(input: AcceptWorkspaceInviteInput): Promise<WorkspaceSummary> {
        const tokenHash = hashInviteToken(input.token);
        const pool = resolvePool();

        // Plain lookup first to discover workspace_id for global DAG lock order (workspaces -> invitations -> members)
        const preRes = await pool.query<{
          workspace_id: string;
          status: InviteStatus;
        }>(
          `SELECT workspace_id, status
             FROM public.workspace_invitations
            WHERE token_hash = $1`,
          [tokenHash],
        );
        const pre = preRes.rows[0];
        if (pre === undefined || pre.status === 'REVOKED' || pre.status === 'ACCEPTED') {
          throw new HttpError(404, 'INVITE_NOT_FOUND', 'Invitation not found');
        }

        const outcome = await withTransaction<
          { readonly kind: 'expired' } | { readonly kind: 'accepted'; readonly workspace: WorkspaceSummary }
        >(async (client) => {
          const wsRes = await client.query<{
            id: string;
            name: string;
            type: WorkspaceType;
            default_currency: string;
          }>(
            `SELECT id, name, type, default_currency
               FROM public.workspaces
              WHERE id = $1
                FOR UPDATE`,
            [pre.workspace_id],
          );
          const ws = wsRes.rows[0];
          if (ws === undefined) {
            throw new HttpError(404, 'INVITE_NOT_FOUND', 'Invitation not found');
          }

          const invRes = await client.query<{
            id: string;
            invitee_email: string;
            role: InviteRole;
            status: InviteStatus;
            expires_at: Date | string;
          }>(
            `SELECT id, invitee_email, role, status, expires_at
               FROM public.workspace_invitations
              WHERE token_hash = $1
                FOR UPDATE`,
            [tokenHash],
          );
          const inv = invRes.rows[0];
          if (inv === undefined || inv.status === 'REVOKED' || inv.status === 'ACCEPTED') {
            throw new HttpError(404, 'INVITE_NOT_FOUND', 'Invitation not found');
          }

          const expired =
            inv.status === 'EXPIRED' || Date.parse(toIsoTimestamp(inv.expires_at)) <= Date.now();
          if (expired) {
            if (inv.status === 'PENDING') {
              await client.query(
                `UPDATE public.workspace_invitations
                    SET status = 'EXPIRED'
                  WHERE id = $1`,
                [inv.id],
              );
            }
            // Return cleanly so the EXPIRED transition commits before throwing 410
            return { kind: 'expired' };
          }

          const userRes = await client.query<{ email: string }>(
            `SELECT email FROM public.users WHERE id = $1`,
            [input.userId],
          );
          const authUser = userRes.rows[0];
          if (authUser === undefined) {
            throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
          }

          if (inv.invitee_email.trim().toLowerCase() !== authUser.email.trim().toLowerCase()) {
            throw new HttpError(
              403,
              'INVITE_EMAIL_MISMATCH',
              'Authenticated account email does not match this invitation',
            );
          }

          const memRes = await client.query<{ joined_at: Date | string }>(
            `INSERT INTO public.workspace_members (workspace_id, user_id, role, status, joined_at)
             VALUES ($1, $2, $3, 'ACTIVE', now())
             ON CONFLICT (workspace_id, user_id) DO UPDATE
               SET role = EXCLUDED.role,
                   status = 'ACTIVE',
                   joined_at = now()
             RETURNING joined_at`,
            [ws.id, input.userId, inv.role],
          );

          await client.query(
            `UPDATE public.workspace_invitations
                SET status = 'ACCEPTED',
                    accepted_by_user_id = $1,
                    accepted_at = now()
              WHERE id = $2`,
            [input.userId, inv.id],
          );

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'WORKSPACE_INVITE_ACCEPTED', $2)`,
            [input.userId, input.ipHash],
          );

          return {
            kind: 'accepted',
            workspace: {
              id: ws.id,
              name: ws.name,
              type: ws.type,
              defaultCurrency: ws.default_currency.trim(),
              role: inv.role,
              joinedAt: toIsoTimestamp(memRes.rows[0]?.joined_at ?? new Date()),
            },
          };
        }, pool);

        if (outcome.kind === 'expired') {
          throw new HttpError(410, 'INVITE_EXPIRED', 'Invitation has expired');
        }

        return outcome.workspace;
      },

      async listMembers(input: {
        readonly workspaceId: string;
        readonly userId: string;
      }): Promise<WorkspaceMemberDetail[]> {
        const pool = resolvePool();
        const role = await queryActiveMembershipRole(pool, input.workspaceId, input.userId);
        if (role === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const res = await pool.query<{
          user_id: string;
          display_name: string;
          email: string;
          role: WorkspaceRole;
          joined_at: Date | string;
        }>(
          `SELECT wm.user_id, u.display_name, u.email, wm.role, wm.joined_at
             FROM public.workspace_members wm
             JOIN public.users u ON u.id = wm.user_id
            WHERE wm.workspace_id = $1
              AND wm.status = 'ACTIVE'
            ORDER BY CASE wm.role
                       WHEN 'OWNER' THEN 0
                       WHEN 'PARTNER' THEN 1
                       ELSE 2
                     END,
                     wm.joined_at ASC,
                     wm.user_id ASC`,
          [input.workspaceId],
        );

        return res.rows.map((row) => ({
          userId: row.user_id,
          displayName: row.display_name,
          email: row.email,
          role: row.role,
          joinedAt: toIsoTimestamp(row.joined_at),
        }));
      },

      async updateMemberRole(
        input: UpdateWorkspaceMemberRoleInput,
      ): Promise<WorkspaceMemberDetail> {
        return withTransaction(async (client) => {
          // Strict DAG lock order: workspaces (FOR UPDATE) -> active workspace_members (ORDER BY user_id ASC FOR UPDATE)
          const wsRes = await client.query<{ id: string; type: WorkspaceType }>(
            `SELECT id, type FROM public.workspaces WHERE id = $1 FOR UPDATE`,
            [input.workspaceId],
          );
          if (wsRes.rows[0] === undefined) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }

          const membersRes = await client.query<{
            user_id: string;
            role: WorkspaceRole;
            joined_at: Date | string;
          }>(
            `SELECT user_id, role, joined_at
               FROM public.workspace_members
              WHERE workspace_id = $1
                AND status = 'ACTIVE'
              ORDER BY user_id ASC
                FOR UPDATE`,
            [input.workspaceId],
          );

          const actor = membersRes.rows.find((m) => m.user_id === input.actorUserId);
          if (actor === undefined) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }
          if (actor.role !== 'OWNER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'Only workspace OWNER members can update member roles',
            );
          }

          const target = membersRes.rows.find((m) => m.user_id === input.targetUserId);
          if (target === undefined) {
            throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Workspace member not found');
          }

          if (target.role === 'OWNER' && input.role !== 'OWNER') {
            const activeOwnerCount = membersRes.rows.filter((m) => m.role === 'OWNER').length;
            if (activeOwnerCount <= 1) {
              throw new HttpError(
                422,
                'LAST_OWNER_PROTECTED',
                'Cannot demote the last active OWNER of a workspace',
              );
            }
          }

          await client.query(
            `UPDATE public.workspace_members
                SET role = $1
              WHERE workspace_id = $2
                AND user_id = $3`,
            [input.role, input.workspaceId, input.targetUserId],
          );

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'WORKSPACE_MEMBER_UPDATED', $2)`,
            [input.actorUserId, input.ipHash],
          );

          const userRes = await client.query<{ display_name: string; email: string }>(
            `SELECT display_name, email FROM public.users WHERE id = $1`,
            [input.targetUserId],
          );
          const userRow = userRes.rows[0];
          if (userRow === undefined) {
            throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Workspace member not found');
          }

          return {
            userId: target.user_id,
            displayName: userRow.display_name,
            email: userRow.email,
            role: input.role,
            joinedAt: toIsoTimestamp(target.joined_at),
          };
        }, resolvePool());
      },

      async removeMember(
        input: RemoveWorkspaceMemberInput,
      ): Promise<{ readonly userId: string; readonly status: 'REVOKED' }> {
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

          const membersRes = await client.query<{
            user_id: string;
            role: WorkspaceRole;
          }>(
            `SELECT user_id, role
               FROM public.workspace_members
              WHERE workspace_id = $1
                AND status = 'ACTIVE'
              ORDER BY user_id ASC
                FOR UPDATE`,
            [input.workspaceId],
          );

          const actor = membersRes.rows.find((m) => m.user_id === input.actorUserId);
          if (actor === undefined) {
            throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
          }

          const isSelfLeave = input.actorUserId === input.targetUserId;
          if (actor.role !== 'OWNER' && !isSelfLeave) {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'Only workspace OWNER members can remove other members',
            );
          }

          if (ws.type === 'PERSONAL') {
            throw new HttpError(
              422,
              'PERSONAL_WORKSPACE_PROTECTED',
              'Cannot remove members from a PERSONAL workspace',
            );
          }

          const target = membersRes.rows.find((m) => m.user_id === input.targetUserId);
          if (target === undefined) {
            throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Workspace member not found');
          }

          if (target.role === 'OWNER') {
            const activeOwnerCount = membersRes.rows.filter((m) => m.role === 'OWNER').length;
            if (activeOwnerCount <= 1) {
              throw new HttpError(
                422,
                'LAST_OWNER_PROTECTED',
                'Cannot remove the last active OWNER of a workspace',
              );
            }
          }

          await client.query(
            `UPDATE public.workspace_members
                SET status = 'REVOKED'
              WHERE workspace_id = $1
                AND user_id = $2`,
            [input.workspaceId, input.targetUserId],
          );

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'WORKSPACE_MEMBER_REVOKED', $2)`,
            [input.actorUserId, input.ipHash],
          );

          return {
            userId: input.targetUserId,
            status: 'REVOKED',
          };
        }, resolvePool());
      },
    },

    imports: {
      async previewStatement(input: PreviewStatementInput): Promise<PreviewStatementResult> {
        const pool = resolvePool();

        const role = await queryActiveMembershipRole(pool, input.workspaceId, input.userId);
        if (role === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot import bank statements',
          );
        }

        const acctRes = await pool.query<{
          id: string;
          owner_user_id: string;
          type: AccountType;
          visibility: Visibility;
          is_archived: boolean;
        }>(
          `SELECT id, owner_user_id, type, visibility, is_archived
             FROM public.accounts
            WHERE id = $1
              AND workspace_id = $2`,
          [input.targetAccountId, input.workspaceId],
        );

        const acct = acctRes.rows[0];
        if (
          acct === undefined ||
          (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.userId)
        ) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Target account not found');
        }
        if (acct.is_archived) {
          throw new HttpError(
            422,
            'ARCHIVED_ACCOUNT',
            'Cannot import bank statement into an archived account',
          );
        }
        if (acct.type !== 'ASSET') {
          throw new HttpError(
            422,
            'INVALID_ACCOUNT_TYPE',
            'target_account_id must reference an ASSET account',
          );
        }

        let parsedRows: ParsedStatementRow[];
        try {
          parsedRows =
            input.format === 'CSV'
              ? parseCsvStatement(input.content)
              : parseOfxStatement(input.content);
        } catch (err) {
          if (err instanceof StatementImportError) {
            throw mapStatementImportError(err);
          }
          throw err;
        }

        const occurrenceCounts = new Map<string, number>();
        const fingerprinted = parsedRows.map((row) => {
          const normalizedDesc = row.description.trim().toLowerCase().replace(/\s+/g, ' ');
          const occKey = `${row.effectiveDate}|${row.amountCents}|${normalizedDesc}`;
          const occIdx = occurrenceCounts.get(occKey) ?? 0;
          occurrenceCounts.set(occKey, occIdx + 1);
          const externalFingerprint = computeRowFingerprint(input.targetAccountId, row, occIdx);
          return { row, externalFingerprint };
        });

        const uniqueFingerprints = [...new Set(fingerprinted.map((f) => f.externalFingerprint))];
        const existingRes = await pool.query<{ external_fingerprint: string }>(
          `SELECT external_fingerprint
             FROM public.imported_statement_rows
            WHERE workspace_id = $1
              AND target_account_id = $2
              AND external_fingerprint = ANY($3::char(64)[])`,
          [input.workspaceId, input.targetAccountId, uniqueFingerprints],
        );
        const existingSet = new Set(existingRes.rows.map((r) => r.external_fingerprint));
        const seenInFile = new Set<string>();

        let duplicateRows = 0;
        let totalInflowBig = 0n;
        let totalOutflowBig = 0n;
        const rows: PreviewStatementRowItem[] = [];

        for (const item of fingerprinted) {
          const isDuplicate =
            existingSet.has(item.externalFingerprint) || seenInFile.has(item.externalFingerprint);
          seenInFile.add(item.externalFingerprint);

          if (isDuplicate) {
            duplicateRows += 1;
          }

          if (item.row.amountCents > 0) {
            totalInflowBig += BigInt(item.row.amountCents);
          } else {
            totalOutflowBig += BigInt(-item.row.amountCents);
          }

          rows.push({
            externalFingerprint: item.externalFingerprint,
            effectiveDate: item.row.effectiveDate,
            amountCents: item.row.amountCents,
            description: item.row.description,
            isDuplicate,
            fitid: item.row.fitid,
          });
        }

        return {
          format: input.format,
          targetAccountId: input.targetAccountId,
          totalRows: rows.length,
          duplicateRows,
          readyRows: rows.length - duplicateRows,
          totalInflowCents: parseSafeBigIntCents(totalInflowBig, 'total_inflow_cents'),
          totalOutflowCents: parseSafeBigIntCents(totalOutflowBig, 'total_outflow_cents'),
          rows,
        };
      },

      async commitStatement(input: CommitStatementInput): Promise<CommitStatementResult> {
        const safeFilename = sanitizeImportFilename(input.filename, input.format);

        try {
          return await withTransaction(async (client) => {
            // 1. Live membership & RBAC check
            const role = await queryActiveMembershipRole(
              client,
              input.workspaceId,
              input.ownerUserId,
            );
            if (role === null) {
              throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
            }
            if (role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot commit bank statement imports',
              );
            }

            // 2. Fast-path user-scoped idempotency lookup
            const fastReplay = await findExistingImportBatch(
              client,
              input.workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (fastReplay !== null) {
              return { batch: fastReplay, replayed: true };
            }

            // 3. Global lock Level 1: accounts ORDER BY id ASC FOR UPDATE (ZERO locks on append-only tables!)
            const lockAccountIds = [
              ...new Set([
                input.targetAccountId,
                input.defaultIncomeAccountId,
                input.defaultExpenseAccountId,
              ]),
            ].sort();

            const acctsRes = await client.query<{
              id: string;
              owner_user_id: string;
              type: AccountType;
              currency: string;
              visibility: Visibility;
              is_archived: boolean;
            }>(
              `SELECT id, owner_user_id, type, currency, visibility, is_archived
                 FROM public.accounts
                WHERE workspace_id = $1
                  AND id = ANY($2::uuid[])
                ORDER BY id ASC
                  FOR UPDATE`,
              [input.workspaceId, lockAccountIds],
            );

            // 4. Transaction-scoped advisory lock per (workspace, target_account) to serialize dedup & idempotency
            await client.query(
              `SELECT pg_advisory_xact_lock(
                 hashtextextended('qg_import:' || $1::text || ':' || $2::text, 0::bigint)
               )`,
              [input.workspaceId, input.targetAccountId],
            );

            // 5. Post-lock idempotency re-check (QG-SEC-024 pattern — handles N-way concurrent duplicate races cleanly)
            const postLockReplay = await findExistingImportBatch(
              client,
              input.workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (postLockReplay !== null) {
              return { batch: postLockReplay, replayed: true };
            }

            const accountMap = new Map(acctsRes.rows.map((r) => [r.id, r]));

            const resolveVisibleAccount = (accountId: string, label: string) => {
              const acct = accountMap.get(accountId);
              if (
                acct === undefined ||
                (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.ownerUserId)
              ) {
                throw new HttpError(404, 'ACCOUNT_NOT_FOUND', `${label} account not found`);
              }
              if (acct.is_archived) {
                throw new HttpError(
                  422,
                  'ARCHIVED_ACCOUNT',
                  `Cannot import using archived ${label.toLowerCase()} account`,
                );
              }
              return acct;
            };

            const targetAcct = resolveVisibleAccount(input.targetAccountId, 'Target');
            const incomeAcct = resolveVisibleAccount(input.defaultIncomeAccountId, 'Default income');
            const expenseAcct = resolveVisibleAccount(
              input.defaultExpenseAccountId,
              'Default expense',
            );

            if (targetAcct.type !== 'ASSET') {
              throw new HttpError(
                422,
                'INVALID_ACCOUNT_TYPE',
                'target_account_id must reference an ASSET account',
              );
            }
            if (incomeAcct.type !== 'INCOME') {
              throw new HttpError(
                422,
                'INVALID_ACCOUNT_TYPE',
                'default_income_account_id must reference an INCOME account',
              );
            }
            if (expenseAcct.type !== 'EXPENSE') {
              throw new HttpError(
                422,
                'INVALID_ACCOUNT_TYPE',
                'default_expense_account_id must reference an EXPENSE account',
              );
            }

            const currency = targetAcct.currency.trim();
            if (
              incomeAcct.currency.trim() !== currency ||
              expenseAcct.currency.trim() !== currency
            ) {
              throw new HttpError(
                422,
                'CURRENCY_MISMATCH',
                'Target, income, and expense accounts must share the exact same currency',
              );
            }

            if (
              input.visibility === 'SHARED' &&
              (targetAcct.visibility === 'PRIVATE' ||
                incomeAcct.visibility === 'PRIVATE' ||
                expenseAcct.visibility === 'PRIVATE')
            ) {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'SHARED import batch cannot post to PRIVATE accounts',
              );
            }

            // 6. Check existing fingerprints in imported_statement_rows (read-only SELECT; no FOR UPDATE!)
            const submittedFingerprints = [
              ...new Set(input.rows.map((r) => r.externalFingerprint)),
            ];
            const existingFpRes = await client.query<{ external_fingerprint: string }>(
              `SELECT external_fingerprint
                 FROM public.imported_statement_rows
                WHERE workspace_id = $1
                  AND target_account_id = $2
                  AND external_fingerprint = ANY($3::char(64)[])`,
              [input.workspaceId, input.targetAccountId, submittedFingerprints],
            );
            const existingFpSet = new Set(
              existingFpRes.rows.map((row) => row.external_fingerprint),
            );
            const seenBatchFps = new Set<string>();

            const rowsToImport: Array<{
              readonly externalFingerprint: string;
              readonly effectiveDate: string;
              readonly amountCents: number;
              readonly description: string;
            }> = [];
            let skippedDuplicatesCount = 0;
            let totalInflowBig = 0n;
            let totalOutflowBig = 0n;

            for (const row of input.rows) {
              if (
                existingFpSet.has(row.externalFingerprint) ||
                seenBatchFps.has(row.externalFingerprint)
              ) {
                skippedDuplicatesCount += 1;
                continue;
              }
              seenBatchFps.add(row.externalFingerprint);

              // Re-sanitize description defense-in-depth even when caller bypasses /preview (BR-507)
              const cleanDesc = sanitizeImportDescription(row.description) || 'Statement entry';
              rowsToImport.push({
                externalFingerprint: row.externalFingerprint,
                effectiveDate: row.effectiveDate,
                amountCents: row.amountCents,
                description: cleanDesc,
              });

              if (row.amountCents > 0) {
                totalInflowBig += BigInt(row.amountCents);
              } else {
                totalOutflowBig += BigInt(-row.amountCents);
              }
            }

            const totalInflowCents = parseSafeBigIntCents(totalInflowBig, 'total_inflow_cents');
            const totalOutflowCents = parseSafeBigIntCents(totalOutflowBig, 'total_outflow_cents');

            // 7. Insert append-only statement_import_batches (25P02-safe ON CONFLICT DO NOTHING)
            const batchInsertRes = await client.query<RawBatchRow>(
              `INSERT INTO public.statement_import_batches (
                 workspace_id, owner_user_id, target_account_id,
                 idempotency_key, request_hash, format, filename, visibility,
                 imported_count, skipped_duplicates_count,
                 total_inflow_cents, total_outflow_cents
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
               ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING
               RETURNING id, workspace_id, target_account_id, format, filename, visibility,
                         imported_count, skipped_duplicates_count,
                         total_inflow_cents, total_outflow_cents, created_at`,
              [
                input.workspaceId,
                input.ownerUserId,
                input.targetAccountId,
                input.idempotencyKey,
                input.requestHash,
                input.format,
                safeFilename,
                input.visibility,
                rowsToImport.length,
                skippedDuplicatesCount,
                totalInflowCents,
                totalOutflowCents,
              ],
            );

            const insertedBatch = batchInsertRes.rows[0];
            if (insertedBatch === undefined) {
              const winner = await findExistingImportBatch(
                client,
                input.workspaceId,
                input.ownerUserId,
                input.idempotencyKey,
                input.requestHash,
              );
              if (winner === null) {
                throw new HttpError(
                  409,
                  'IDEMPOTENCY_KEY_CONFLICT',
                  'Concurrent idempotency conflict detected',
                );
              }
              return { batch: winner, replayed: true };
            }

            // 8. Post ONE balanced 2-leg double-entry ledger transaction + imported_statement_rows per non-duplicate row
            for (const row of rowsToImport) {
              const entries =
                row.amountCents > 0
                  ? [
                      {
                        accountId: targetAcct.id,
                        amountCents: row.amountCents,
                        memo: row.description,
                      },
                      {
                        accountId: incomeAcct.id,
                        amountCents: -row.amountCents,
                        memo: row.description,
                      },
                    ]
                  : [
                      {
                        accountId: expenseAcct.id,
                        amountCents: -row.amountCents,
                        memo: row.description,
                      },
                      {
                        accountId: targetAcct.id,
                        amountCents: row.amountCents,
                        memo: row.description,
                      },
                    ];

              const internalLedgerKey = deriveInternalImportLedgerKey(
                insertedBatch.id,
                row.externalFingerprint,
              );
              const ledgerRequestHash = computeTransactionRequestHash({
                workspaceId: input.workspaceId,
                effectiveDate: row.effectiveDate,
                description: row.description,
                visibility: input.visibility,
                reversalOfTransactionId: null,
                entries,
              });

              const txRes = await client.query<{ id: string }>(
                `INSERT INTO public.ledger_transactions (
                   workspace_id, owner_user_id, idempotency_key, request_hash,
                   currency, effective_date, description, visibility, reversal_of_transaction_id
                 )
                 VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, NULL)
                 RETURNING id`,
                [
                  input.workspaceId,
                  input.ownerUserId,
                  internalLedgerKey,
                  ledgerRequestHash,
                  currency,
                  row.effectiveDate,
                  row.description,
                  input.visibility,
                ],
              );

              const ledgerTxId = txRes.rows[0]?.id;
              if (ledgerTxId === undefined) {
                throw new HttpError(
                  500,
                  'INTERNAL_SERVER_ERROR',
                  'Failed to create ledger transaction for imported statement row',
                );
              }

              for (const entry of entries) {
                await client.query(
                  `INSERT INTO public.ledger_entries (
                     workspace_id, transaction_id, account_id, currency, amount_cents, memo
                   )
                   VALUES ($1, $2, $3, $4, $5, $6)`,
                  [
                    input.workspaceId,
                    ledgerTxId,
                    entry.accountId,
                    currency,
                    entry.amountCents,
                    entry.memo,
                  ],
                );
              }

              await client.query(
                `INSERT INTO public.imported_statement_rows (
                   workspace_id, batch_id, target_account_id, ledger_transaction_id,
                   external_fingerprint, effective_date, amount_cents, description
                 )
                 VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8)
                 ON CONFLICT (workspace_id, target_account_id, external_fingerprint) DO NOTHING`,
                [
                  input.workspaceId,
                  insertedBatch.id,
                  input.targetAccountId,
                  ledgerTxId,
                  row.externalFingerprint,
                  row.effectiveDate,
                  row.amountCents,
                  row.description,
                ],
              );
            }

            // 9. Append STATEMENT_IMPORTED audit log entry
            await client.query(
              `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
               VALUES ($1, 'STATEMENT_IMPORTED', $2)`,
              [input.ownerUserId, input.ipHash],
            );

            return {
              batch: mapBatchRow(insertedBatch),
              replayed: false,
            };
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (
            pgErr?.code === '23505' &&
            (pgErr.constraint === 'uq_statement_import_batches_idempotency' ||
              pgErr.constraint === 'uq_ledger_transactions_idempotency')
          ) {
            throw new HttpError(
              409,
              'IDEMPOTENCY_KEY_CONFLICT',
              'Idempotency-Key was already used with another import batch',
            );
          }
          throw err;
        }
      },

      async listBatches(input: ListImportBatchesInput): Promise<StatementImportBatchRecord[]> {
        const pool = resolvePool();
        const role = await queryActiveMembershipRole(pool, input.workspaceId, input.userId);
        if (role === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const res = await pool.query<RawBatchRow>(
          `SELECT id, workspace_id, target_account_id, format, filename, visibility,
                  imported_count, skipped_duplicates_count,
                  total_inflow_cents, total_outflow_cents, created_at
             FROM public.statement_import_batches
            WHERE workspace_id = $1
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))
            ORDER BY created_at DESC, id DESC
            LIMIT $3`,
          [input.workspaceId, input.userId, input.limit],
        );

        return res.rows.map(mapBatchRow);
      },
    },
  };
}
