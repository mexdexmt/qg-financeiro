import crypto from 'node:crypto';
import {
  sanitizeImportDescription,
  type StatementImportFormat,
} from '../domain/statement-import';
import type { Visibility, WorkspaceRole, WorkspaceSummary } from './types';

export type InviteRole = 'PARTNER' | 'VIEWER';
export type InviteStatus = 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';

export interface WorkspaceInviteRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly inviteeEmail: string;
  readonly role: InviteRole;
  readonly status: InviteStatus;
  readonly invitedByUserId: string;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly acceptedAt: string | null;
  readonly revokedAt: string | null;
}

export interface CreateFamilyWorkspaceInput {
  readonly ownerUserId: string;
  readonly name: string;
  readonly defaultCurrency: string;
  readonly ipHash: string | null;
}

export interface CreateWorkspaceInviteInput {
  readonly workspaceId: string;
  readonly invitedByUserId: string;
  readonly inviteeEmail: string;
  readonly role: InviteRole;
  readonly expiresInHours: number;
  readonly ipHash: string | null;
}

export interface CreateWorkspaceInviteResult {
  readonly invite: WorkspaceInviteRecord;
  readonly inviteToken: string;
}

export interface RevokeWorkspaceInviteInput {
  readonly workspaceId: string;
  readonly inviteId: string;
  readonly userId: string;
  readonly ipHash: string | null;
}

export interface AcceptWorkspaceInviteInput {
  readonly token: string;
  readonly userId: string;
  readonly ipHash: string | null;
}

export interface WorkspaceMemberDetail {
  readonly userId: string;
  readonly displayName: string;
  readonly email: string;
  readonly role: WorkspaceRole;
  readonly joinedAt: string;
}

export interface UpdateWorkspaceMemberRoleInput {
  readonly workspaceId: string;
  readonly actorUserId: string;
  readonly targetUserId: string;
  readonly role: WorkspaceRole;
  readonly ipHash: string | null;
}

export interface RemoveWorkspaceMemberInput {
  readonly workspaceId: string;
  readonly actorUserId: string;
  readonly targetUserId: string;
  readonly ipHash: string | null;
}

export interface FamilyRepository {
  createFamilyWorkspace(input: CreateFamilyWorkspaceInput): Promise<WorkspaceSummary>;
  createInvite(input: CreateWorkspaceInviteInput): Promise<CreateWorkspaceInviteResult>;
  listInvites(input: {
    readonly workspaceId: string;
    readonly userId: string;
  }): Promise<WorkspaceInviteRecord[]>;
  revokeInvite(input: RevokeWorkspaceInviteInput): Promise<{
    readonly id: string;
    readonly status: 'REVOKED';
  }>;
  acceptInvite(input: AcceptWorkspaceInviteInput): Promise<WorkspaceSummary>;
  listMembers(input: {
    readonly workspaceId: string;
    readonly userId: string;
  }): Promise<WorkspaceMemberDetail[]>;
  updateMemberRole(input: UpdateWorkspaceMemberRoleInput): Promise<WorkspaceMemberDetail>;
  removeMember(input: RemoveWorkspaceMemberInput): Promise<{
    readonly userId: string;
    readonly status: 'REVOKED';
  }>;
}

export interface PreviewStatementInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly targetAccountId: string;
  readonly format: StatementImportFormat;
  readonly content: string;
}

export interface PreviewStatementRowItem {
  readonly externalFingerprint: string;
  readonly effectiveDate: string;
  readonly amountCents: number;
  readonly description: string;
  readonly isDuplicate: boolean;
  readonly fitid: string | null;
}

export interface PreviewStatementResult {
  readonly format: StatementImportFormat;
  readonly targetAccountId: string;
  readonly totalRows: number;
  readonly duplicateRows: number;
  readonly readyRows: number;
  readonly totalInflowCents: number;
  readonly totalOutflowCents: number;
  readonly rows: readonly PreviewStatementRowItem[];
}

export interface CommitStatementRowInput {
  readonly externalFingerprint: string;
  readonly effectiveDate: string;
  readonly amountCents: number;
  readonly description: string;
}

export interface CommitStatementInput {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly targetAccountId: string;
  readonly defaultIncomeAccountId: string;
  readonly defaultExpenseAccountId: string;
  readonly visibility: Visibility;
  readonly format: StatementImportFormat;
  readonly filename: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly rows: readonly CommitStatementRowInput[];
  readonly ipHash: string | null;
}

export interface StatementImportBatchRecord {
  readonly batchId: string;
  readonly workspaceId: string;
  readonly targetAccountId: string;
  readonly format: StatementImportFormat;
  readonly filename: string;
  readonly visibility: Visibility;
  readonly importedCount: number;
  readonly skippedDuplicatesCount: number;
  readonly totalInflowCents: number;
  readonly totalOutflowCents: number;
  readonly createdAt: string;
}

export interface CommitStatementResult {
  readonly batch: StatementImportBatchRecord;
  readonly replayed: boolean;
}

export interface ListImportBatchesInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly limit: number;
}

export interface ImportRepository {
  previewStatement(input: PreviewStatementInput): Promise<PreviewStatementResult>;
  commitStatement(input: CommitStatementInput): Promise<CommitStatementResult>;
  listBatches(input: ListImportBatchesInput): Promise<StatementImportBatchRecord[]>;
}

// ============================================================================
// Deterministic Security & Idempotency Helpers (Phase 2)
// ============================================================================

export function generateInviteToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashInviteToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

const MAX_IMPORT_FILENAME_LENGTH = 120;

/**
 * Strips path separators (`/`, `\`), parent-dir traversal (`..`), Unicode invisible/control chars,
 * and leading dots + CWE-1236 formula triggers (`=`, `+`, `-`, `@`, `.`, whitespace) in a
 * fixed-point loop so stripping dots can never expose a leading formula trigger (`QG-SEC-033`).
 */
export function sanitizeImportFilename(raw: string, format: StatementImportFormat): string {
  const segments = raw.split(/[/\\]/);
  let name = (segments[segments.length - 1] ?? '').replace(/\.{2,}/g, '.');

  let prev = '';
  while (name !== prev) {
    prev = name;
    name = sanitizeImportDescription(name).replace(/^\.+/, '').trim();
  }

  const capped = name.slice(0, MAX_IMPORT_FILENAME_LENGTH).trim();
  if (capped.length > 0) {
    return capped;
  }
  return format === 'OFX' ? 'statement.ofx' : 'statement.csv';
}

export function computeImportCommitRequestHash(payload: {
  readonly workspaceId: string;
  readonly targetAccountId: string;
  readonly defaultIncomeAccountId: string;
  readonly defaultExpenseAccountId: string;
  readonly visibility: Visibility;
  readonly format: StatementImportFormat;
  readonly filename: string;
  readonly rows: readonly CommitStatementRowInput[];
}): string {
  const canonical = JSON.stringify({
    workspace_id: payload.workspaceId,
    target_account_id: payload.targetAccountId,
    default_income_account_id: payload.defaultIncomeAccountId,
    default_expense_account_id: payload.defaultExpenseAccountId,
    visibility: payload.visibility,
    format: payload.format,
    filename: payload.filename,
    rows: payload.rows.map((row) => ({
      external_fingerprint: row.externalFingerprint,
      effective_date: row.effectiveDate,
      amount_cents: row.amountCents,
      description: row.description,
    })),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Whitespace-disjoint internal ledger idempotency key for imported statement rows (`QG-SEC-029`).
 * Because HTTP `Idempotency-Key` rejects whitespace, no client key can collide with `internal im:*`.
 */
export function deriveInternalImportLedgerKey(
  batchId: string,
  externalFingerprint: string,
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${batchId}:${externalFingerprint}`, 'utf8')
    .digest('hex');
  return `internal im:${digest}`;
}
