import crypto from 'node:crypto';
import { HttpError } from '../http/errors';
import {
  cloneDefaultHomeModules,
  getDefaultUserPreferences,
  sortHomeModules,
  type ChangePasswordInput,
  type ChangePasswordResult,
  type HomeModulePreference,
  type LogoutInput,
  type LogoutResult,
  type MeProfileResult,
  type ProfileRepository,
  type SecurityAuditAction,
  type SecurityAuditLogRecord,
  type UpdateDisplayNameInput,
  type UpdatePreferencesInput,
  type UserLocale,
  type UserPasswordRecord,
  type UserPreferencesRecord,
  type UserProfileRecord,
  type UserTheme,
} from './m4-types';
import type { MembershipStatus, WorkspaceRole, WorkspaceSummary, WorkspaceType } from './types';

export interface InMemoryM4MutableUser {
  readonly id: string;
  readonly email: string;
  passwordHash: string | null;
  displayName: string;
  tokenVersion: number;
  readonly createdAt: string;
}

export interface InMemoryM4Workspace {
  readonly id: string;
  readonly name: string;
  readonly type: WorkspaceType;
  readonly defaultCurrency: string;
  readonly createdByUserId: string;
  readonly createdAt: string;
}

export interface InMemoryM4Membership {
  readonly workspaceId: string;
  readonly userId: string;
  role: WorkspaceRole;
  status: MembershipStatus;
  readonly joinedAt: string;
}

export interface InMemoryM4SharedState {
  readonly usersById: Map<string, InMemoryM4MutableUser>;
  readonly workspacesById: Map<string, InMemoryM4Workspace>;
  readonly membershipsByKey: Map<string, InMemoryM4Membership>;
}

interface StoredUserPreferences {
  locale: UserLocale;
  hideValues: boolean;
  homeModules: HomeModulePreference[];
  theme: UserTheme;
  updatedAt: string;
}

export function createInMemoryM4Repositories(state: InMemoryM4SharedState): {
  readonly profile: ProfileRepository;
  readonly getSecurityAuditLogs: (userId?: string) => readonly SecurityAuditLogRecord[];
  readonly appendAuditLog: (
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ) => void;
} {
  const preferencesByUserId = new Map<string, StoredUserPreferences>();
  const auditLogs: SecurityAuditLogRecord[] = [];

  function appendAuditLog(
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ): void {
    auditLogs.push({
      id: crypto.randomUUID(),
      userId,
      action,
      ipHash,
      createdAt: new Date().toISOString(),
    });
  }

  function listActiveWorkspacesSync(userId: string): WorkspaceSummary[] {
    const items: WorkspaceSummary[] = [];
    for (const member of state.membershipsByKey.values()) {
      if (member.userId !== userId || member.status !== 'ACTIVE') {
        continue;
      }
      const ws = state.workspacesById.get(member.workspaceId);
      if (ws === undefined) {
        continue;
      }
      items.push({
        id: ws.id,
        name: ws.name,
        type: ws.type,
        defaultCurrency: ws.defaultCurrency,
        role: member.role,
        joinedAt: member.joinedAt,
      });
    }
    items.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === 'PERSONAL' ? -1 : 1;
      }
      if (a.joinedAt !== b.joinedAt) {
        return a.joinedAt.localeCompare(b.joinedAt);
      }
      return a.id.localeCompare(b.id);
    });
    return items;
  }

  return {
    appendAuditLog,
    getSecurityAuditLogs(userId?: string): readonly SecurityAuditLogRecord[] {
      const filtered =
        userId === undefined ? auditLogs : auditLogs.filter((entry) => entry.userId === userId);
      return filtered.map((entry) => ({ ...entry }));
    },

    profile: {
      async getMe(userId: string): Promise<MeProfileResult> {
        const user = state.usersById.get(userId);
        if (user === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const storedPrefs = preferencesByUserId.get(userId);
        const preferences =
          storedPrefs !== undefined
            ? {
                locale: storedPrefs.locale,
                hideValues: storedPrefs.hideValues,
                homeModules: sortHomeModules(storedPrefs.homeModules),
                theme: storedPrefs.theme,
              }
            : {
                locale: 'pt-BR' as const,
                hideValues: false,
                homeModules: cloneDefaultHomeModules(),
                theme: 'light' as const,
              };

        return {
          user: {
            id: user.id,
            email: user.email,
            displayName: user.displayName,
            createdAt: user.createdAt,
          },
          workspaces: listActiveWorkspacesSync(userId),
          preferences,
        };
      },

      async getUserPasswordHash(userId: string): Promise<UserPasswordRecord | null> {
        const user = state.usersById.get(userId);
        if (user === undefined) {
          return null;
        }
        return {
          id: user.id,
          passwordHash: user.passwordHash,
        };
      },

      async updateDisplayName(input: UpdateDisplayNameInput): Promise<UserProfileRecord> {
        const user = state.usersById.get(input.userId);
        if (user === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        user.displayName = input.displayName;
        appendAuditLog(input.userId, 'PROFILE_UPDATED', input.ipHash);

        return {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          createdAt: user.createdAt,
        };
      },

      async getPreferences(userId: string): Promise<UserPreferencesRecord> {
        const stored = preferencesByUserId.get(userId);
        if (stored === undefined) {
          return getDefaultUserPreferences();
        }
        return {
          locale: stored.locale,
          hideValues: stored.hideValues,
          homeModules: sortHomeModules(stored.homeModules),
          theme: stored.theme,
          updatedAt: stored.updatedAt,
        };
      },

      async upsertPreferences(input: UpdatePreferencesInput): Promise<UserPreferencesRecord> {
        const existing = preferencesByUserId.get(input.userId);
        const now = new Date().toISOString();

        const next: StoredUserPreferences = {
          locale: input.locale ?? existing?.locale ?? 'pt-BR',
          hideValues: input.hideValues ?? existing?.hideValues ?? false,
          homeModules:
            input.homeModules !== undefined
              ? sortHomeModules(input.homeModules)
              : existing !== undefined
                ? sortHomeModules(existing.homeModules)
                : cloneDefaultHomeModules(),
          theme: input.theme ?? existing?.theme ?? 'light',
          updatedAt: now,
        };

        preferencesByUserId.set(input.userId, next);
        appendAuditLog(input.userId, 'PREFERENCES_UPDATED', input.ipHash);

        return {
          locale: next.locale,
          hideValues: next.hideValues,
          homeModules: sortHomeModules(next.homeModules),
          theme: next.theme,
          updatedAt: next.updatedAt,
        };
      },

      async changePasswordAndBumpTokenVersion(
        input: ChangePasswordInput,
      ): Promise<ChangePasswordResult> {
        const user = state.usersById.get(input.userId);
        if (user === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        if (user.passwordHash !== input.expectedCurrentPasswordHash) {
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is invalid');
        }

        user.passwordHash = input.newPasswordHash;
        user.tokenVersion += 1;
        appendAuditLog(input.userId, 'PASSWORD_CHANGED', input.ipHash);

        return {
          userId: user.id,
          tokenVersion: user.tokenVersion,
        };
      },

      async logoutAndBumpTokenVersion(input: LogoutInput): Promise<LogoutResult> {
        const user = state.usersById.get(input.userId);
        if (user === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        user.tokenVersion += 1;
        appendAuditLog(input.userId, 'LOGOUT', input.ipHash);

        return {
          tokenVersion: user.tokenVersion,
        };
      },
    },
  };
}
