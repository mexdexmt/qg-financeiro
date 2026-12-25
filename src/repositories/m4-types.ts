import crypto from 'node:crypto';
import { USER_THEMES, type UserTheme } from '../domain/account-pockets';
import type { WorkspaceSummary } from './types';

export { USER_THEMES, type UserTheme };

export const USER_LOCALES = ['pt-BR', 'en-US'] as const;
export type UserLocale = (typeof USER_LOCALES)[number];

export const HOME_MODULE_IDS = [
  'wealth_hero',
  'accounts_assets',
  'cards_summary',
  'long_term_planning',
  'yield_simulator',
  'recent_activity',
] as const;
export type HomeModuleId = (typeof HOME_MODULE_IDS)[number];

export interface HomeModulePreference {
  readonly moduleId: HomeModuleId;
  readonly visible: boolean;
  readonly order: number;
}

export const DEFAULT_HOME_MODULES: readonly HomeModulePreference[] = [
  { moduleId: 'wealth_hero', visible: true, order: 0 },
  { moduleId: 'accounts_assets', visible: true, order: 1 },
  { moduleId: 'cards_summary', visible: true, order: 2 },
  { moduleId: 'long_term_planning', visible: true, order: 3 },
  { moduleId: 'yield_simulator', visible: true, order: 4 },
  { moduleId: 'recent_activity', visible: true, order: 5 },
] as const;

export type SecurityAuditAction =
  | 'PROFILE_UPDATED'
  | 'PREFERENCES_UPDATED'
  | 'PASSWORD_CHANGED'
  | 'LOGOUT'
  | 'WORKSPACE_CREATED'
  | 'WORKSPACE_INVITE_CREATED'
  | 'WORKSPACE_INVITE_REVOKED'
  | 'WORKSPACE_INVITE_ACCEPTED'
  | 'WORKSPACE_MEMBER_UPDATED'
  | 'WORKSPACE_MEMBER_REVOKED'
  | 'STATEMENT_IMPORTED'
  | 'FAMILY_WIZARD_CREATED'
  | 'LEDGER_METADATA_UPDATED'
  | 'NOTE_CREATED'
  | 'NOTE_DELETED'
  | 'CARD_APPEARANCE_UPDATED'
  | 'CONTAINMENT_PLAN_UPDATED'
  | 'CREDIT_EXIT_PLAN_UPDATED'
  | 'ACCOUNT_UPDATED'
  | 'SESSION_CREATED'
  | 'SESSION_REFRESHED'
  | 'SESSION_REVOKED'
  | 'TOKEN_REUSE_DETECTED'
  | 'NEW_DEVICE_LOGIN_ALERT'
  | 'STEP_UP_VERIFIED'
  | 'OAUTH_LINKED'
  | 'OAUTH_UNLINKED'
  | 'OAUTH_LOGIN'
  | 'MFA_TOTP_ENABLED'
  | 'MFA_TOTP_DISABLED'
  | 'MFA_CHALLENGE_PASSED'
  | 'MFA_CHALLENGE_FAILED'
  | 'MFA_BACKUP_CODE_USED'
  | 'MFA_EMAIL_CODE_SENT'
  | 'PASSKEY_REGISTERED'
  | 'PASSKEY_LOGIN'
  | 'PASSKEY_REMOVED'
  | 'OPEN_FINANCE_CONSENT_STARTED'
  | 'OPEN_FINANCE_CONNECTED'
  | 'OPEN_FINANCE_SYNCED'
  | 'OPEN_FINANCE_MAPPING_UPDATED'
  | 'OPEN_FINANCE_CONSENT_REVOKED'
  | 'OPEN_FINANCE_WEBHOOK_PROCESSED'
  | 'OPEN_FINANCE_WEBHOOK_REJECTED'
  | 'RECONCILIATION_UPDATED'
  | 'TRANSACTION_RULE_CREATED'
  | 'TRANSACTION_RULE_UPDATED'
  | 'TRANSACTION_RULE_DELETED'
  | 'SUBSCRIPTION_UPDATED'
  | 'CATEGORY_BUDGET_UPDATED'
  | 'PAYDAY_RULE_SAVED'
  | 'PAYDAY_SORT_APPLIED'
  | 'PAYDAY_SORT_DISMISSED'
  | 'TRANSACTION_REVIEW_UPDATED'
  | 'TRANSACTION_COMMENT_CREATED'
  | 'TRANSACTION_COMMENT_DELETED';

export interface SecurityAuditLogRecord {
  readonly id: string;
  readonly userId: string;
  readonly action: SecurityAuditAction;
  readonly ipHash: string | null;
  readonly createdAt: string;
}

export interface UserProfileRecord {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly createdAt: string;
}

export interface UserPasswordRecord {
  readonly id: string;
  readonly passwordHash: string | null;
}

export interface UserPreferencesRecord {
  readonly locale: UserLocale;
  readonly hideValues: boolean;
  readonly homeModules: readonly HomeModulePreference[];
  readonly theme: UserTheme;
  readonly updatedAt: string | null;
}

export interface MeProfileResult {
  readonly user: UserProfileRecord;
  readonly workspaces: readonly WorkspaceSummary[];
  readonly preferences: {
    readonly locale: UserLocale;
    readonly hideValues: boolean;
    readonly homeModules: readonly HomeModulePreference[];
    readonly theme: UserTheme;
  };
}

export interface UpdateDisplayNameInput {
  readonly userId: string;
  readonly displayName: string;
  readonly ipHash: string | null;
}

export interface UpdatePreferencesInput {
  readonly userId: string;
  readonly locale?: UserLocale;
  readonly hideValues?: boolean;
  readonly homeModules?: readonly HomeModulePreference[];
  readonly theme?: UserTheme;
  readonly ipHash: string | null;
}

export interface ChangePasswordInput {
  readonly userId: string;
  readonly expectedCurrentPasswordHash: string;
  readonly newPasswordHash: string;
  readonly ipHash: string | null;
}

export interface ChangePasswordResult {
  readonly userId: string;
  readonly tokenVersion: number;
}

export interface LogoutInput {
  readonly userId: string;
  readonly ipHash: string | null;
}

export interface LogoutResult {
  readonly tokenVersion: number;
}

export interface ProfileRepository {
  getMe(userId: string): Promise<MeProfileResult>;
  getUserPasswordHash(userId: string): Promise<UserPasswordRecord | null>;
  updateDisplayName(input: UpdateDisplayNameInput): Promise<UserProfileRecord>;
  getPreferences(userId: string): Promise<UserPreferencesRecord>;
  upsertPreferences(input: UpdatePreferencesInput): Promise<UserPreferencesRecord>;
  changePasswordAndBumpTokenVersion(input: ChangePasswordInput): Promise<ChangePasswordResult>;
  logoutAndBumpTokenVersion(input: LogoutInput): Promise<LogoutResult>;
}

export function cloneDefaultHomeModules(): HomeModulePreference[] {
  return DEFAULT_HOME_MODULES.map((item) => ({
    moduleId: item.moduleId,
    visible: item.visible,
    order: item.order,
  }));
}

export function getDefaultUserPreferences(): UserPreferencesRecord {
  return {
    locale: 'pt-BR',
    hideValues: false,
    homeModules: cloneDefaultHomeModules(),
    theme: 'light',
    updatedAt: null,
  };
}

export function sortHomeModules(
  modules: readonly HomeModulePreference[],
): HomeModulePreference[] {
  return [...modules]
    .sort((a, b) => a.order - b.order)
    .map((item) => ({
      moduleId: item.moduleId,
      visible: item.visible,
      order: item.order,
    }));
}

export interface SerializedHomeModuleJson {
  readonly module_id: HomeModuleId;
  readonly visible: boolean;
  readonly order: number;
}

export function serializeHomeModulesJson(
  modules: readonly HomeModulePreference[],
): SerializedHomeModuleJson[] {
  return sortHomeModules(modules).map((item) => ({
    module_id: item.moduleId,
    visible: item.visible,
    order: item.order,
  }));
}

const VALID_MODULE_ID_SET = new Set<string>(HOME_MODULE_IDS);

export function hydrateHomeModulesJson(raw: unknown): HomeModulePreference[] {
  if (!Array.isArray(raw) || raw.length !== HOME_MODULE_IDS.length) {
    return cloneDefaultHomeModules();
  }

  const parsed: HomeModulePreference[] = [];
  const seenIds = new Set<string>();
  const seenOrders = new Set<number>();

  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') {
      return cloneDefaultHomeModules();
    }
    const obj = entry as Record<string, unknown>;
    const moduleId = obj['module_id'];
    const visible = obj['visible'];
    const order = obj['order'];

    if (
      typeof moduleId !== 'string' ||
      !VALID_MODULE_ID_SET.has(moduleId) ||
      seenIds.has(moduleId) ||
      typeof visible !== 'boolean' ||
      typeof order !== 'number' ||
      !Number.isInteger(order) ||
      order < 0 ||
      order > HOME_MODULE_IDS.length - 1 ||
      seenOrders.has(order)
    ) {
      return cloneDefaultHomeModules();
    }

    seenIds.add(moduleId);
    seenOrders.add(order);
    parsed.push({
      moduleId: moduleId as HomeModuleId,
      visible,
      order,
    });
  }

  return sortHomeModules(parsed);
}

/**
 * Computes one-way SHA-256 hash (64 lowercase hex chars) of client IP for `security_audit_logs` (BR-404).
 * Returns `null` when client IP is unavailable; never stores raw IP addresses.
 */
export function hashClientIp(rawIp: string | null | undefined): string | null {
  if (rawIp === null || rawIp === undefined) {
    return null;
  }
  const normalized = rawIp.trim();
  if (normalized.length === 0 || normalized === 'unknown') {
    return null;
  }
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}
