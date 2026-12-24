import type { Pool } from 'pg';
import { withTransaction } from '../db/pool';
import { HttpError } from '../http/errors';
import {
  cloneDefaultHomeModules,
  getDefaultUserPreferences,
  hydrateHomeModulesJson,
  serializeHomeModulesJson,
  type ChangePasswordInput,
  type ChangePasswordResult,
  type LogoutInput,
  type LogoutResult,
  type MeProfileResult,
  type ProfileRepository,
  type UpdateDisplayNameInput,
  type UpdatePreferencesInput,
  type UserLocale,
  type UserPasswordRecord,
  type UserPreferencesRecord,
  type UserProfileRecord,
  type UserTheme,
} from './m4-types';
import type { WorkspaceRole, WorkspaceSummary, WorkspaceType } from './types';

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeLocale(raw: string | null | undefined): UserLocale {
  return raw === 'en-US' ? 'en-US' : 'pt-BR';
}

function normalizeTheme(raw: string | null | undefined): UserTheme {
  return raw === 'dark' ? 'dark' : 'light';
}

export function createPgM4Repositories(resolvePool: () => Pool): {
  readonly profile: ProfileRepository;
} {
  return {
    profile: {
      async getMe(userId: string): Promise<MeProfileResult> {
        const pool = resolvePool();

        const userPrefRes = await pool.query<{
          id: string;
          email: string;
          display_name: string;
          created_at: Date | string;
          pref_locale: string | null;
          pref_hide_values: boolean | null;
          pref_home_modules: unknown;
          pref_theme: string | null;
        }>(
          `SELECT u.id,
                  u.email,
                  u.display_name,
                  u.created_at,
                  up.locale AS pref_locale,
                  up.hide_values AS pref_hide_values,
                  up.home_modules AS pref_home_modules,
                  up.theme AS pref_theme
             FROM public.users u
             LEFT JOIN public.user_preferences up
               ON up.user_id = u.id
            WHERE u.id = $1`,
          [userId],
        );

        const row = userPrefRes.rows[0];
        if (row === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const wsRes = await pool.query<{
          id: string;
          name: string;
          type: WorkspaceType;
          default_currency: string;
          role: WorkspaceRole;
          joined_at: Date | string;
        }>(
          `SELECT w.id, w.name, w.type, w.default_currency, wm.role, wm.joined_at
             FROM public.workspace_members wm
             JOIN public.workspaces w ON w.id = wm.workspace_id
            WHERE wm.user_id = $1
              AND wm.status = 'ACTIVE'
            ORDER BY CASE WHEN w.type = 'PERSONAL' THEN 0 ELSE 1 END,
                     wm.joined_at ASC,
                     w.id ASC`,
          [userId],
        );

        const workspaces: WorkspaceSummary[] = wsRes.rows.map((ws) => ({
          id: ws.id,
          name: ws.name,
          type: ws.type,
          defaultCurrency: ws.default_currency.trim(),
          role: ws.role,
          joinedAt: toIsoTimestamp(ws.joined_at),
        }));

        const hasPrefs = row.pref_locale !== null;
        const preferences = hasPrefs
          ? {
              locale: normalizeLocale(row.pref_locale),
              hideValues: row.pref_hide_values === true,
              homeModules: hydrateHomeModulesJson(row.pref_home_modules),
              theme: normalizeTheme(row.pref_theme),
            }
          : {
              locale: 'pt-BR' as const,
              hideValues: false,
              homeModules: cloneDefaultHomeModules(),
              theme: 'light' as const,
            };

        return {
          user: {
            id: row.id,
            email: row.email,
            displayName: row.display_name,
            createdAt: toIsoTimestamp(row.created_at),
          },
          workspaces,
          preferences,
        };
      },

      async getUserPasswordHash(userId: string): Promise<UserPasswordRecord | null> {
        const res = await resolvePool().query<{ id: string; password_hash: string | null }>(
          `SELECT id, password_hash
             FROM public.users
            WHERE id = $1`,
          [userId],
        );
        const row = res.rows[0];
        if (row === undefined) {
          return null;
        }
        return {
          id: row.id,
          passwordHash: row.password_hash,
        };
      },

      async updateDisplayName(input: UpdateDisplayNameInput): Promise<UserProfileRecord> {
        return withTransaction(async (client) => {
          const updateRes = await client.query<{
            id: string;
            email: string;
            display_name: string;
            created_at: Date | string;
          }>(
            `UPDATE public.users
                SET display_name = $1,
                    updated_at = now()
              WHERE id = $2
             RETURNING id, email, display_name, created_at`,
            [input.displayName, input.userId],
          );

          const updated = updateRes.rows[0];
          if (updated === undefined) {
            throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
          }

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'PROFILE_UPDATED', $2)`,
            [input.userId, input.ipHash],
          );

          return {
            id: updated.id,
            email: updated.email,
            displayName: updated.display_name,
            createdAt: toIsoTimestamp(updated.created_at),
          };
        }, resolvePool());
      },

      async getPreferences(userId: string): Promise<UserPreferencesRecord> {
        const res = await resolvePool().query<{
          locale: string;
          hide_values: boolean;
          home_modules: unknown;
          theme: string;
          updated_at: Date | string;
        }>(
          `SELECT locale, hide_values, home_modules, theme, updated_at
             FROM public.user_preferences
            WHERE user_id = $1`,
          [userId],
        );

        const row = res.rows[0];
        if (row === undefined) {
          return getDefaultUserPreferences();
        }

        return {
          locale: normalizeLocale(row.locale),
          hideValues: row.hide_values === true,
          homeModules: hydrateHomeModulesJson(row.home_modules),
          theme: normalizeTheme(row.theme),
          updatedAt: toIsoTimestamp(row.updated_at),
        };
      },

      async upsertPreferences(input: UpdatePreferencesInput): Promise<UserPreferencesRecord> {
        const hasLocale = input.locale !== undefined;
        const hasHideValues = input.hideValues !== undefined;
        const hasHomeModules = input.homeModules !== undefined;
        const hasTheme = input.theme !== undefined;

        const insertLocale: UserLocale = input.locale ?? 'pt-BR';
        const insertHideValues = input.hideValues ?? false;
        const insertHomeModulesJson = JSON.stringify(
          serializeHomeModulesJson(input.homeModules ?? cloneDefaultHomeModules()),
        );
        const insertTheme: UserTheme = input.theme ?? 'light';

        return withTransaction(async (client) => {
          const upsertRes = await client.query<{
            locale: string;
            hide_values: boolean;
            home_modules: unknown;
            theme: string;
            updated_at: Date | string;
          }>(
            `INSERT INTO public.user_preferences (
               user_id, locale, hide_values, home_modules, theme, updated_at
             )
             VALUES ($1, $2, $3, $4::jsonb, $5, now())
             ON CONFLICT (user_id) DO UPDATE
               SET locale = CASE
                              WHEN $6 THEN EXCLUDED.locale
                              ELSE public.user_preferences.locale
                            END,
                   hide_values = CASE
                                   WHEN $7 THEN EXCLUDED.hide_values
                                   ELSE public.user_preferences.hide_values
                                 END,
                   home_modules = CASE
                                    WHEN $8 THEN EXCLUDED.home_modules
                                    ELSE public.user_preferences.home_modules
                                  END,
                   theme = CASE
                             WHEN $9 THEN EXCLUDED.theme
                             ELSE public.user_preferences.theme
                           END,
                   updated_at = now()
             RETURNING locale, hide_values, home_modules, theme, updated_at`,
            [
              input.userId,
              insertLocale,
              insertHideValues,
              insertHomeModulesJson,
              insertTheme,
              hasLocale,
              hasHideValues,
              hasHomeModules,
              hasTheme,
            ],
          );

          const row = upsertRes.rows[0];
          if (row === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to persist user preferences');
          }

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'PREFERENCES_UPDATED', $2)`,
            [input.userId, input.ipHash],
          );

          return {
            locale: normalizeLocale(row.locale),
            hideValues: row.hide_values === true,
            homeModules: hydrateHomeModulesJson(row.home_modules),
            theme: normalizeTheme(row.theme),
            updatedAt: toIsoTimestamp(row.updated_at),
          };
        }, resolvePool());
      },

      async changePasswordAndBumpTokenVersion(
        input: ChangePasswordInput,
      ): Promise<ChangePasswordResult> {
        return withTransaction(async (client) => {
          // Lock mutable users row before CAS check & rotation (never lock append-only audit table)
          const userRes = await client.query<{ id: string; password_hash: string | null }>(
            `SELECT id, password_hash
               FROM public.users
              WHERE id = $1
                FOR UPDATE`,
            [input.userId],
          );

          const userRow = userRes.rows[0];
          if (userRow === undefined) {
            throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
          }
          if (
            userRow.password_hash === null ||
            userRow.password_hash !== input.expectedCurrentPasswordHash
          ) {
            throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is invalid');
          }

          const updateRes = await client.query<{ id: string; token_version: number }>(
            `UPDATE public.users
                SET password_hash = $1,
                    token_version = token_version + 1,
                    updated_at = now()
              WHERE id = $2
             RETURNING id, token_version`,
            [input.newPasswordHash, input.userId],
          );

          const updated = updateRes.rows[0];
          if (updated === undefined) {
            throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
          }

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'PASSWORD_CHANGED', $2)`,
            [input.userId, input.ipHash],
          );

          return {
            userId: updated.id,
            tokenVersion: updated.token_version,
          };
        }, resolvePool());
      },

      async logoutAndBumpTokenVersion(input: LogoutInput): Promise<LogoutResult> {
        return withTransaction(async (client) => {
          const updateRes = await client.query<{ token_version: number }>(
            `UPDATE public.users
                SET token_version = token_version + 1,
                    updated_at = now()
              WHERE id = $1
             RETURNING token_version`,
            [input.userId],
          );

          const updated = updateRes.rows[0];
          if (updated === undefined) {
            throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
          }

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'LOGOUT', $2)`,
            [input.userId, input.ipHash],
          );

          return {
            tokenVersion: updated.token_version,
          };
        }, resolvePool());
      },
    },
  };
}
