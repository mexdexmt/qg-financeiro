import {
  MAX_NOTE_CONTENT_LENGTH,
  NOTE_FORMATS,
  type NoteFormat,
} from '../domain/account-pockets';
import type {
  FacetableNote,
  FilteredNotesResult,
  NoteHorizon,
  NoteScope,
  NotesFilterInput,
  NoteSourceType,
} from '../domain/notes-facets';
import { sanitizeImportDescription } from '../domain/statement-import';
import type { CreateWorkspaceInviteResult, InviteRole } from './m5-types';
import type { WorkspaceSummary } from './types';

export { MAX_NOTE_CONTENT_LENGTH, NOTE_FORMATS, type NoteFormat };

export interface FamilyWorkspaceSettingsRecord {
  readonly shareAccounts: boolean;
  readonly shareGoals: boolean;
  readonly shareNotes: boolean;
  readonly shareCards: boolean;
  readonly membersCanEditPlans: boolean;
  readonly updatedAt: string;
}

export interface FamilyWizardInviteInput {
  readonly email: string;
  readonly role: InviteRole;
  readonly expiresInHours: number;
}

export interface FamilyWizardCustomBucketInput {
  readonly name: string;
  readonly targetBps: number;
}

export interface FamilyWizardInitialGoalInput {
  readonly name: string;
  readonly targetCents: number;
  readonly targetDate: string | null;
  readonly monthlyContributionCents: number;
}

export interface FamilyWizardInitialPlanNoteInput {
  readonly horizon: NoteHorizon;
  readonly title: string;
  readonly content: string;
  readonly category: string | null;
}

export type FamilyWizardBucketPreset = '50_20_22_8' | 'custom' | 'none';

export interface CreateFamilyWizardInput {
  readonly ownerUserId: string;
  readonly name: string;
  readonly defaultCurrency: string;
  readonly settings: {
    readonly shareAccounts: boolean;
    readonly shareGoals: boolean;
    readonly shareNotes: boolean;
    readonly shareCards: boolean;
    readonly membersCanEditPlans: boolean;
  };
  readonly initialInvites: readonly FamilyWizardInviteInput[];
  readonly initialSetup: {
    readonly createSharedAccounts: boolean;
    readonly bucketPreset: FamilyWizardBucketPreset;
    readonly customBuckets: readonly FamilyWizardCustomBucketInput[];
    readonly initialGoal: FamilyWizardInitialGoalInput | null;
    readonly initialPlanNote: FamilyWizardInitialPlanNoteInput | null;
  };
  readonly ipHash: string | null;
}

export interface CreateFamilyWizardResult {
  readonly workspace: WorkspaceSummary;
  readonly settings: FamilyWorkspaceSettingsRecord;
  readonly invites: readonly CreateWorkspaceInviteResult[];
  readonly starterSummary: {
    readonly accountsCreated: number;
    readonly bucketsCreated: number;
    readonly goalsCreated: number;
    readonly planNotesCreated: number;
  };
}

export interface LeaveFamilyInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly ipHash: string | null;
}

export interface LeaveFamilyResult {
  readonly workspaceId: string;
  readonly userId: string;
  readonly status: 'REVOKED';
}

export interface FamilyWizardRepository {
  createFamilyWizard(input: CreateFamilyWizardInput): Promise<CreateFamilyWizardResult>;
  leaveFamily(input: LeaveFamilyInput): Promise<LeaveFamilyResult>;
}

export interface TransactionMetadataRecord {
  readonly transactionId: string;
  readonly workspaceId: string;
  readonly customDescription: string | null;
  readonly category: string | null;
  readonly counterparty: string | null;
  readonly customDate: string | null;
  readonly updatedByUserId: string;
  readonly updatedAt: string;
}

export interface UpsertTransactionMetadataInput {
  readonly transactionId: string;
  readonly userId: string;
  readonly customDescription?: string | null;
  readonly category?: string | null;
  readonly counterparty?: string | null;
  readonly customDate?: string | null;
  readonly ipHash: string | null;
}

export interface LedgerMetadataRepository {
  upsertMetadata(input: UpsertTransactionMetadataInput): Promise<TransactionMetadataRecord>;
}

export interface FinancialNoteRecord extends FacetableNote {
  readonly authorUserId: string;
  readonly authorDisplayName: string;
  readonly format: NoteFormat;
  readonly updatedAt: string;
}

export interface ListNotesInput extends NotesFilterInput {
  readonly userId: string;
  readonly workspaceId?: string;
}

export interface CreateNoteInput {
  readonly workspaceId: string;
  readonly authorUserId: string;
  readonly scope: NoteScope;
  readonly sourceType: NoteSourceType;
  readonly format?: NoteFormat;
  readonly horizon: NoteHorizon | null;
  readonly sourceId: string | null;
  readonly accountId: string | null;
  readonly category: string | null;
  readonly noteDate: string;
  readonly title: string;
  readonly content: string;
  readonly ipHash: string | null;
}

export interface UpdateNoteInput {
  readonly noteId: string;
  readonly userId: string;
  readonly title?: string;
  readonly content?: string;
  readonly format?: NoteFormat;
  readonly category?: string | null;
  readonly noteDate?: string;
  readonly horizon?: NoteHorizon | null;
}

export interface DeleteNoteInput {
  readonly noteId: string;
  readonly userId: string;
  readonly ipHash: string | null;
}

export interface NotesRepository {
  listNotesWithFacets(input: ListNotesInput): Promise<FilteredNotesResult<FinancialNoteRecord>>;
  createNote(input: CreateNoteInput): Promise<FinancialNoteRecord>;
  updateNote(input: UpdateNoteInput): Promise<FinancialNoteRecord>;
  deleteNote(input: DeleteNoteInput): Promise<{ readonly id: string; readonly isActive: false }>;
}

export interface Phase3aRepositories {
  readonly families: FamilyWizardRepository;
  readonly ledgerMetadata: LedgerMetadataRepository;
  readonly notes: NotesRepository;
}

// ============================================================================
// Shared Sanitization Helpers (BR-604 / BR-804 / CWE-1236 / QG-SEC-037)
// ============================================================================

// Strips ASCII C0 controls (except \t 0x09 and \n 0x0A), DEL (0x7F), C1 controls (\u0080-\u009F),
// and Unicode invisible/bidi format characters (\p{Cf}).
const NOTE_FORBIDDEN_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F\p{Cf}]+/gu;

export function resolveDefaultNoteFormat(
  sourceType: NoteSourceType,
  explicitFormat?: NoteFormat,
): NoteFormat {
  if (explicitFormat !== undefined) {
    return explicitFormat;
  }
  return sourceType === 'plan' ? 'document' : 'sticky';
}

/**
 * Sanitizes single-line metadata strings (`description`, `category`, `counterparty`,
 * `account.name`, `pocket.name`, `pocket.note`) via the fixed-point CWE-1236 sanitizer
 * and enforces the field's maximum length.
 */
export function sanitizeMetadataString(raw: string, maxLength: number): string {
  return sanitizeImportDescription(raw, maxLength).slice(0, maxLength).trim();
}

/**
 * Sanitizes multi-line note text: normalizes `\r\n`/`\r` to `\n`, preserves intentional `\n`,
 * `\t`, Markdown headings (`#`), bullet lists (`- `), and checklists (`- [ ] `/`[x]`),
 * while stripping C0/C1 control chars, DEL (0x7F), and Unicode format/bidi characters (`\p{Cf}`).
 */
export function sanitizeNoteContent(raw: string, maxLength: number): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(NOTE_FORBIDDEN_CONTROL_RE, '')
    .trim()
    .slice(0, maxLength)
    .trim();
}

export function currentUtcIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}
