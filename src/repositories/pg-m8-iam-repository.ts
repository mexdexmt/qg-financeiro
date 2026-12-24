import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import { IAM_ERROR_CODES } from '../domain/iam-errors';
import { HttpError } from '../http/errors';
import type { SecurityAuditAction } from './m4-types';
import type {
  EmailMfaPurpose,
  IamRepository,
  MfaChallengeMethod,
  MfaMethodType,
  OAuthPkceStateRecord,
  OAuthProvider,
  RotateRefreshSessionResult,
  SessionRevokeReason,
  UserIdentityRecord,
  UserMfaMethodRecord,
  UserPasskeyRecord,
  UserSessionRecord,
  WebAuthnChallengePurpose,
  WebAuthnChallengeRecord,
} from './m8-iam-types';
import type { RegisterUserResult, UserRecord, WorkspaceType } from './types';

// Shared advisory lock key serializing single-user bootstrap registration (QG-SEC-005)
const BOOTSTRAP_REGISTRATION_LOCK_KEY = 714_202_602;

interface PgErrorLike {
  readonly code?: string;
  readonly constraint?: string;
  readonly message?: string;
}

function asPgError(err: unknown): PgErrorLike | null {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return err as PgErrorLike;
  }
  return null;
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoTimestamp(value: Date | string | null): string | null {
  return value === null ? null : toIsoTimestamp(value);
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  const bufA = Buffer.from(normA, 'utf8');
  const bufB = Buffer.from(normB, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

async function insertAuditLog(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  userId: string,
  action: SecurityAuditAction,
  ipHash: string | null,
): Promise<void> {
  await queryable.query(
    `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
     VALUES ($1, $2, $3)`,
    [userId, action, ipHash],
  );
}

interface RawSessionRow {
  readonly id: string;
  readonly user_id: string;
  readonly token_family_id: string;
  readonly device_info: string;
  readonly device_fingerprint_hash: string | null;
  readonly ip_address: string | null;
  readonly step_up_verified_at: Date | string | null;
  readonly last_used_at: Date | string;
  readonly revoked_at: Date | string | null;
  readonly revoke_reason: SessionRevokeReason | null;
  readonly expires_at: Date | string;
  readonly created_at: Date | string;
}

function mapSessionRow(row: RawSessionRow): UserSessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    tokenFamilyId: row.token_family_id,
    deviceInfo: row.device_info,
    deviceFingerprintHash: row.device_fingerprint_hash,
    ipAddress: row.ip_address,
    stepUpVerifiedAt: toNullableIsoTimestamp(row.step_up_verified_at),
    lastUsedAt: toIsoTimestamp(row.last_used_at),
    revokedAt: toNullableIsoTimestamp(row.revoked_at),
    revokeReason: row.revoke_reason,
    expiresAt: toIsoTimestamp(row.expires_at),
    createdAt: toIsoTimestamp(row.created_at),
  };
}

interface RawIdentityRow {
  readonly id: string;
  readonly user_id: string;
  readonly provider: OAuthProvider;
  readonly provider_user_id: string;
  readonly email: string;
  readonly email_verified: boolean;
  readonly created_at: Date | string;
}

function mapIdentityRow(row: RawIdentityRow): UserIdentityRecord {
  return {
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    providerUserId: row.provider_user_id,
    email: row.email,
    emailVerified: row.email_verified === true,
    createdAt: toIsoTimestamp(row.created_at),
  };
}

interface RawMfaMethodRow {
  readonly id: string;
  readonly user_id: string;
  readonly type: MfaMethodType;
  readonly secret_encrypted: string | null;
  readonly enabled: boolean;
  readonly verified_at: Date | string | null;
  readonly last_used_step: string | number | null;
  readonly created_at: Date | string;
}

function mapMfaMethodRow(row: RawMfaMethodRow): UserMfaMethodRecord {
  return {
    id: row.id,
    userId: row.user_id,
    type: row.type,
    secretEncrypted: row.secret_encrypted,
    enabled: row.enabled === true,
    verifiedAt: toNullableIsoTimestamp(row.verified_at),
    lastUsedStep: row.last_used_step !== null ? Number(row.last_used_step) : null,
    createdAt: toIsoTimestamp(row.created_at),
  };
}

interface RawPasskeyRow {
  readonly id: string;
  readonly user_id: string;
  readonly credential_id: string;
  readonly public_key: string;
  readonly public_key_alg: number | string;
  readonly counter: string | number;
  readonly transports: readonly string[] | null;
  readonly device_name: string;
  readonly aaguid: string | null;
  readonly backed_up: boolean;
  readonly created_at: Date | string;
  readonly last_used_at: Date | string | null;
}

function mapPasskeyRow(row: RawPasskeyRow): UserPasskeyRecord {
  return {
    id: row.id,
    userId: row.user_id,
    credentialId: row.credential_id,
    publicKeyPem: row.public_key,
    publicKeyAlg: Number(row.public_key_alg) as -7 | -257,
    counter: Number(row.counter),
    transports: Array.isArray(row.transports) ? [...row.transports] : [],
    deviceName: row.device_name,
    aaguid: row.aaguid,
    backedUp: row.backed_up === true,
    createdAt: toIsoTimestamp(row.created_at),
    lastUsedAt: toNullableIsoTimestamp(row.last_used_at),
  };
}

/**
 * Production PostgreSQL 16 implementation of `IamRepository` (Stage 9.1).
 * Uses ONLY `SELECT`, `INSERT`, and `UPDATE` (zero `DELETE` / `TRUNCATE`) to comply
 * strictly with least-privilege `qg_app` runtime permissions.
 */
export function createPgM8IamRepository(resolvePool: () => Pool): IamRepository {
  return {
    // =========================================================================
    // Audit & User Lookups
    // =========================================================================
    async appendAuditLog(input): Promise<void> {
      await insertAuditLog(resolvePool(), input.userId, input.action, input.ipHash);
    },

    async findUserById(userId: string): Promise<UserRecord | null> {
      const res = await resolvePool().query<{
        id: string;
        email: string;
        password_hash: string | null;
        display_name: string;
        token_version: number;
        created_at: Date | string;
      }>(
        `SELECT id, email, password_hash, display_name, token_version, created_at
           FROM public.users
          WHERE id = $1
          LIMIT 1`,
        [userId],
      );

      const row = res.rows[0];
      if (row === undefined) {
        return null;
      }

      return {
        id: row.id,
        email: row.email,
        passwordHash: row.password_hash,
        displayName: row.display_name,
        tokenVersion: row.token_version,
        createdAt: toIsoTimestamp(row.created_at),
      };
    },

    // =========================================================================
    // Sessions & Refresh Rotation (Stage 9.2)
    // =========================================================================
    async createSession(input) {
      return withTransaction(async (client) => {
        let isNewDevice = false;
        if (input.deviceFingerprintHash !== null) {
          const fpRes = await client.query<{ has_prior: boolean; has_match: boolean }>(
            `SELECT EXISTS (
               SELECT 1
                 FROM public.user_sessions
                WHERE user_id = $1
             ) AS has_prior,
             EXISTS (
               SELECT 1
                 FROM public.user_sessions
                WHERE user_id = $1
                  AND device_fingerprint_hash = $2
             ) AS has_match`,
            [input.userId, input.deviceFingerprintHash],
          );
          const fpRow = fpRes.rows[0];
          isNewDevice = fpRow !== undefined && fpRow.has_prior && !fpRow.has_match;
        }

        const insertRes = await client.query<RawSessionRow>(
          `INSERT INTO public.user_sessions (
             user_id,
             token_family_id,
             refresh_token_hash,
             device_info,
             device_fingerprint_hash,
             ip_address,
             ip_hash,
             step_up_verified_at,
             expires_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)
           RETURNING id, user_id, token_family_id, device_info, device_fingerprint_hash,
                     ip_address, step_up_verified_at, last_used_at, revoked_at,
                     revoke_reason, expires_at, created_at`,
          [
            input.userId,
            input.tokenFamilyId,
            input.refreshTokenHash,
            input.deviceInfo,
            input.deviceFingerprintHash,
            input.ipAddress,
            input.ipHash,
            input.stepUpVerifiedAt,
            input.expiresAt,
          ],
        );

        const row = insertRes.rows[0];
        if (row === undefined) {
          throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create session');
        }

        await insertAuditLog(client, input.userId, 'SESSION_CREATED', input.ipHash);

        return {
          session: mapSessionRow(row),
          isNewDevice,
        };
      }, resolvePool());
    },

    async findActiveSessionById(
      sessionId: string,
      userId: string,
      nowIso = new Date().toISOString(),
    ): Promise<UserSessionRecord | null> {
      const res = await resolvePool().query<RawSessionRow>(
        `SELECT id, user_id, token_family_id, device_info, device_fingerprint_hash,
                ip_address, step_up_verified_at, last_used_at, revoked_at,
                revoke_reason, expires_at, created_at
           FROM public.user_sessions
          WHERE id = $1
            AND user_id = $2
            AND revoked_at IS NULL
            AND expires_at > $3::timestamptz
          LIMIT 1`,
        [sessionId, userId, nowIso],
      );

      const row = res.rows[0];
      return row !== undefined ? mapSessionRow(row) : null;
    },

    async listActiveSessions(
      userId: string,
      nowIso = new Date().toISOString(),
    ): Promise<UserSessionRecord[]> {
      const res = await resolvePool().query<RawSessionRow>(
        `SELECT id, user_id, token_family_id, device_info, device_fingerprint_hash,
                ip_address, step_up_verified_at, last_used_at, revoked_at,
                revoke_reason, expires_at, created_at
           FROM public.user_sessions
          WHERE user_id = $1
            AND revoked_at IS NULL
            AND expires_at > $2::timestamptz
          ORDER BY last_used_at DESC, created_at DESC, id ASC`,
        [userId, nowIso],
      );

      return res.rows.map(mapSessionRow);
    },

    async rotateSessionByRefreshHash(input): Promise<RotateRefreshSessionResult> {
      const nowIso = input.nowIso ?? new Date().toISOString();
      const nowMs = new Date(nowIso).getTime();

      return withTransaction(async (client) => {
        const existingRes = await client.query<RawSessionRow>(
          `SELECT id, user_id, token_family_id, device_info, device_fingerprint_hash,
                  ip_address, step_up_verified_at, last_used_at, revoked_at,
                  revoke_reason, expires_at, created_at
             FROM public.user_sessions
            WHERE refresh_token_hash = $1
              FOR UPDATE`,
          [input.currentRefreshTokenHash],
        );

        const existing = existingRes.rows[0];
        if (existing === undefined) {
          return { status: 'not_found' };
        }

        // Reuse of an already-revoked refresh token: atomically revoke ENTIRE token_family_id
        // and COMMIT both the revocation and TOKEN_REUSE_DETECTED audit log before returning!
        if (existing.revoked_at !== null) {
          await client.query(
            `UPDATE public.user_sessions
                SET revoked_at = $2::timestamptz,
                    revoke_reason = 'TOKEN_REUSE'
              WHERE token_family_id = $1
                AND revoked_at IS NULL`,
            [existing.token_family_id, nowIso],
          );

          await insertAuditLog(client, existing.user_id, 'TOKEN_REUSE_DETECTED', input.ipHash);

          return {
            status: 'reused',
            userId: existing.user_id,
            tokenFamilyId: existing.token_family_id,
          };
        }

        // Expired refresh session
        if (new Date(existing.expires_at).getTime() <= nowMs) {
          await client.query(
            `UPDATE public.user_sessions
                SET revoked_at = $2::timestamptz,
                    revoke_reason = 'EXPIRED'
              WHERE id = $1
                AND revoked_at IS NULL`,
            [existing.id, nowIso],
          );
          return { status: 'expired' };
        }

        const userRes = await client.query<{ id: string; token_version: number }>(
          `SELECT id, token_version
             FROM public.users
            WHERE id = $1`,
          [existing.user_id],
        );

        const userRow = userRes.rows[0];
        if (userRow === undefined) {
          return { status: 'not_found' };
        }

        // Preserve original step_up_verified_at — refresh rotation MUST NEVER extend Step-Up window
        const preservedStepUpAt = toNullableIsoTimestamp(existing.step_up_verified_at);

        const nextRes = await client.query<RawSessionRow>(
          `INSERT INTO public.user_sessions (
             user_id,
             token_family_id,
             refresh_token_hash,
             device_info,
             device_fingerprint_hash,
             ip_address,
             ip_hash,
             step_up_verified_at,
             last_used_at,
             expires_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $10::timestamptz)
           RETURNING id, user_id, token_family_id, device_info, device_fingerprint_hash,
                     ip_address, step_up_verified_at, last_used_at, revoked_at,
                     revoke_reason, expires_at, created_at`,
          [
            existing.user_id,
            existing.token_family_id,
            input.nextRefreshTokenHash,
            input.deviceInfo,
            input.deviceFingerprintHash,
            input.ipAddress,
            input.ipHash,
            preservedStepUpAt,
            nowIso,
            input.nextExpiresAt,
          ],
        );

        const nextRow = nextRes.rows[0];
        if (nextRow === undefined) {
          throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to rotate session');
        }

        await client.query(
          `UPDATE public.user_sessions
              SET revoked_at = $2::timestamptz,
                  revoke_reason = 'ROTATED',
                  replaced_by_session_id = $3,
                  last_used_at = $2::timestamptz
            WHERE id = $1`,
          [existing.id, nowIso, nextRow.id],
        );

        await insertAuditLog(client, existing.user_id, 'SESSION_REFRESHED', input.ipHash);

        return {
          status: 'rotated',
          session: mapSessionRow(nextRow),
          user: {
            id: userRow.id,
            tokenVersion: userRow.token_version,
          },
        };
      }, resolvePool());
    },

    async updateSessionStepUp(input): Promise<boolean> {
      return withTransaction(async (client) => {
        const res = await client.query<{ id: string }>(
          `UPDATE public.user_sessions
              SET step_up_verified_at = $3::timestamptz,
                  last_used_at = GREATEST(last_used_at, $3::timestamptz)
            WHERE id = $1
              AND user_id = $2
              AND revoked_at IS NULL
              AND expires_at > $3::timestamptz
           RETURNING id`,
          [input.sessionId, input.userId, input.verifiedAtIso],
        );

        if (res.rows.length === 0) {
          return false;
        }

        await insertAuditLog(client, input.userId, 'STEP_UP_VERIFIED', input.ipHash);
        return true;
      }, resolvePool());
    },

    async revokeSessionById(input): Promise<boolean> {
      return withTransaction(async (client) => {
        const res = await client.query<{ id: string }>(
          `UPDATE public.user_sessions
              SET revoked_at = now(),
                  revoke_reason = $3
            WHERE id = $1
              AND user_id = $2
              AND revoked_at IS NULL
           RETURNING id`,
          [input.sessionId, input.userId, input.reason],
        );

        if (res.rows.length === 0) {
          return false;
        }

        await insertAuditLog(client, input.userId, 'SESSION_REVOKED', input.ipHash);
        return true;
      }, resolvePool());
    },

    async revokeAllUserSessions(input) {
      return withTransaction(async (client) => {
        const userRes = await client.query<{ id: string; token_version: number }>(
          `SELECT id, token_version
             FROM public.users
            WHERE id = $1
              FOR UPDATE`,
          [input.userId],
        );

        const userRow = userRes.rows[0];
        if (userRow === undefined) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const revokeRes =
          input.exceptSessionId !== undefined && input.exceptSessionId !== null
            ? await client.query<{ id: string }>(
                `UPDATE public.user_sessions
                    SET revoked_at = now(),
                        revoke_reason = $2
                  WHERE user_id = $1
                    AND id <> $3
                    AND revoked_at IS NULL
                 RETURNING id`,
                [input.userId, input.reason, input.exceptSessionId],
              )
            : await client.query<{ id: string }>(
                `UPDATE public.user_sessions
                    SET revoked_at = now(),
                        revoke_reason = $2
                  WHERE user_id = $1
                    AND revoked_at IS NULL
                 RETURNING id`,
                [input.userId, input.reason],
              );

        let nextTokenVersion = userRow.token_version;
        if (input.bumpTokenVersion) {
          const bumpRes = await client.query<{ token_version: number }>(
            `UPDATE public.users
                SET token_version = token_version + 1,
                    updated_at = now()
              WHERE id = $1
             RETURNING token_version`,
            [input.userId],
          );
          nextTokenVersion = bumpRes.rows[0]?.token_version ?? userRow.token_version + 1;
        }

        if (revokeRes.rows.length > 0 || input.bumpTokenVersion) {
          await insertAuditLog(client, input.userId, 'SESSION_REVOKED', input.ipHash);
        }

        return {
          revokedCount: revokeRes.rows.length,
          tokenVersion: nextTokenVersion,
        };
      }, resolvePool());
    },

    // =========================================================================
    // OAuth 2.0 / OIDC & Account Linking (Stage 9.3)
    // =========================================================================
    async createOAuthPkceState(input): Promise<{ readonly id: string }> {
      const res = await resolvePool().query<{ id: string }>(
        `INSERT INTO public.oauth_pkce_states (
           provider,
           state_hash,
           nonce_hash,
           code_verifier_encrypted,
           redirect_uri,
           flow_type,
           initiating_user_id,
           expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
         RETURNING id`,
        [
          input.provider,
          input.stateHash,
          input.nonceHash,
          input.codeVerifierEncrypted,
          input.redirectUri,
          input.flowType,
          input.initiatingUserId,
          input.expiresAt,
        ],
      );

      const row = res.rows[0];
      if (row === undefined) {
        throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to persist OAuth PKCE state');
      }
      return { id: row.id };
    },

    async consumeOAuthPkceState(input): Promise<OAuthPkceStateRecord | null> {
      const nowIso = input.nowIso ?? new Date().toISOString();

      if (input.flowType === 'link' && !input.expectedUserId) {
        return null;
      }

      const res =
        input.flowType === 'link'
          ? await resolvePool().query<{
              id: string;
              provider: OAuthProvider;
              nonce_hash: string;
              code_verifier_encrypted: string;
              redirect_uri: string;
              flow_type: 'login' | 'link';
              initiating_user_id: string | null;
              expires_at: Date | string;
            }>(
              `UPDATE public.oauth_pkce_states
                  SET consumed_at = $4::timestamptz
                WHERE provider = $1
                  AND state_hash = $2
                  AND flow_type = 'link'
                  AND initiating_user_id = $3
                  AND consumed_at IS NULL
                  AND expires_at > $4::timestamptz
               RETURNING id, provider, nonce_hash, code_verifier_encrypted,
                         redirect_uri, flow_type, initiating_user_id, expires_at`,
              [input.provider, input.stateHash, input.expectedUserId, nowIso],
            )
          : await resolvePool().query<{
              id: string;
              provider: OAuthProvider;
              nonce_hash: string;
              code_verifier_encrypted: string;
              redirect_uri: string;
              flow_type: 'login' | 'link';
              initiating_user_id: string | null;
              expires_at: Date | string;
            }>(
              `UPDATE public.oauth_pkce_states
                  SET consumed_at = $3::timestamptz
                WHERE provider = $1
                  AND state_hash = $2
                  AND flow_type = 'login'
                  AND initiating_user_id IS NULL
                  AND consumed_at IS NULL
                  AND expires_at > $3::timestamptz
               RETURNING id, provider, nonce_hash, code_verifier_encrypted,
                         redirect_uri, flow_type, initiating_user_id, expires_at`,
              [input.provider, input.stateHash, nowIso],
            );

      const row = res.rows[0];
      if (row === undefined) {
        return null;
      }

      return {
        id: row.id,
        provider: row.provider,
        nonceHash: row.nonce_hash,
        codeVerifierEncrypted: row.code_verifier_encrypted,
        redirectUri: row.redirect_uri,
        flowType: row.flow_type,
        initiatingUserId: row.initiating_user_id,
        expiresAt: toIsoTimestamp(row.expires_at),
      };
    },

    async findActiveIdentityByProviderSubject(
      provider: OAuthProvider,
      providerUserId: string,
    ): Promise<UserIdentityRecord | null> {
      const res = await resolvePool().query<RawIdentityRow>(
        `SELECT id, user_id, provider, provider_user_id, email, email_verified, created_at
           FROM public.user_identities
          WHERE provider = $1
            AND provider_user_id = $2
            AND revoked_at IS NULL
          LIMIT 1`,
        [provider, providerUserId],
      );

      const row = res.rows[0];
      return row !== undefined ? mapIdentityRow(row) : null;
    },

    async listActiveIdentitiesByUser(userId: string): Promise<UserIdentityRecord[]> {
      const res = await resolvePool().query<RawIdentityRow>(
        `SELECT id, user_id, provider, provider_user_id, email, email_verified, created_at
           FROM public.user_identities
          WHERE user_id = $1
            AND revoked_at IS NULL
          ORDER BY created_at ASC, id ASC`,
        [userId],
      );

      return res.rows.map(mapIdentityRow);
    },

    async registerOAuthUserWithPersonalWorkspace(
      input,
    ): Promise<RegisterUserResult & { readonly identity: UserIdentityRecord }> {
      const normalizedEmail = input.email.trim().toLowerCase();
      try {
        return await withTransaction(async (client) => {
          if (!input.allowPublicRegistration) {
            await client.query('SELECT pg_advisory_xact_lock($1)', [
              BOOTSTRAP_REGISTRATION_LOCK_KEY,
            ]);
            const existsRes = await client.query<{ has_users: boolean }>(
              'SELECT EXISTS (SELECT 1 FROM public.users LIMIT 1) AS has_users',
            );
            if (existsRes.rows[0]?.has_users === true) {
              throw new HttpError(
                403,
                'REGISTRATION_DISABLED',
                'Public registration is disabled on this instance',
              );
            }
          }

          const existingEmailRes = await client.query<{ id: string }>(
            `SELECT id
               FROM public.users
              WHERE lower(email) = lower($1)
              LIMIT 1`,
            [normalizedEmail],
          );
          if (existingEmailRes.rows.length > 0) {
            throw new HttpError(
              409,
              IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED,
              'An account with this email already exists; sign in and link the provider in security settings',
            );
          }

          const userRes = await client.query<{
            id: string;
            email: string;
            display_name: string;
            token_version: number;
            created_at: Date | string;
          }>(
            `INSERT INTO public.users (email, password_hash, display_name)
             VALUES ($1, NULL, $2)
             RETURNING id, email, display_name, token_version, created_at`,
            [normalizedEmail, input.displayName],
          );

          const userRow = userRes.rows[0];
          if (userRow === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create OAuth user');
          }

          const wsRes = await client.query<{
            id: string;
            name: string;
            type: WorkspaceType;
            default_currency: string;
          }>(
            `INSERT INTO public.workspaces (name, type, default_currency, created_by_user_id)
             VALUES ($1, 'PERSONAL', 'BRL', $2)
             RETURNING id, name, type, default_currency`,
            ['Personal HQ', userRow.id],
          );

          const wsRow = wsRes.rows[0];
          if (wsRow === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create default workspace');
          }

          await client.query(
            `INSERT INTO public.workspace_members (workspace_id, user_id, role, status)
             VALUES ($1, $2, 'OWNER', 'ACTIVE')`,
            [wsRow.id, userRow.id],
          );

          const idRes = await client.query<RawIdentityRow>(
            `INSERT INTO public.user_identities (
               user_id, provider, provider_user_id, email, email_verified
             )
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, user_id, provider, provider_user_id, email, email_verified, created_at`,
            [
              userRow.id,
              input.provider,
              input.providerUserId,
              normalizedEmail,
              input.emailVerified,
            ],
          );

          const idRow = idRes.rows[0];
          if (idRow === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to link OAuth identity');
          }

          await insertAuditLog(client, userRow.id, 'OAUTH_LOGIN', input.ipHash);

          return {
            user: {
              id: userRow.id,
              email: userRow.email,
              displayName: userRow.display_name,
              tokenVersion: userRow.token_version,
              createdAt: toIsoTimestamp(userRow.created_at),
            },
            defaultWorkspace: {
              id: wsRow.id,
              name: wsRow.name,
              type: wsRow.type,
              defaultCurrency: wsRow.default_currency.trim(),
              role: 'OWNER',
            },
            identity: mapIdentityRow(idRow),
          };
        }, resolvePool());
      } catch (err) {
        if (err instanceof HttpError) {
          throw err;
        }
        const pgErr = asPgError(err);
        if (pgErr?.code === '23505') {
          if (pgErr.constraint === 'uq_users_email_lower') {
            throw new HttpError(
              409,
              IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED,
              'An account with this email already exists; sign in and link the provider in security settings',
            );
          }
          if (
            pgErr.constraint === 'uq_user_identities_provider_subject_active' ||
            pgErr.constraint === 'uq_user_identities_user_provider_active'
          ) {
            throw new HttpError(
              409,
              IAM_ERROR_CODES.OAUTH_IDENTITY_ALREADY_LINKED,
              'This OAuth identity or provider is already linked',
            );
          }
        }
        throw err;
      }
    },

    async linkOAuthIdentity(input): Promise<UserIdentityRecord> {
      const normalizedEmail = input.email.trim().toLowerCase();
      try {
        return await withTransaction(async (client) => {
          const userRes = await client.query<{ id: string }>(
            `SELECT id
               FROM public.users
              WHERE id = $1
                FOR UPDATE`,
            [input.userId],
          );
          if (userRes.rows.length === 0) {
            throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
          }

          const conflictRes = await client.query<{ id: string }>(
            `SELECT id
               FROM public.user_identities
              WHERE revoked_at IS NULL
                AND (
                  (provider = $1 AND provider_user_id = $2)
                  OR (user_id = $3 AND provider = $1)
                )
              LIMIT 1`,
            [input.provider, input.providerUserId, input.userId],
          );
          if (conflictRes.rows.length > 0) {
            throw new HttpError(
              409,
              IAM_ERROR_CODES.OAUTH_IDENTITY_ALREADY_LINKED,
              'This OAuth identity or provider is already linked',
            );
          }

          const insertRes = await client.query<RawIdentityRow>(
            `INSERT INTO public.user_identities (
               user_id, provider, provider_user_id, email, email_verified
             )
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, user_id, provider, provider_user_id, email, email_verified, created_at`,
            [
              input.userId,
              input.provider,
              input.providerUserId,
              normalizedEmail,
              input.emailVerified,
            ],
          );

          const row = insertRes.rows[0];
          if (row === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to link OAuth identity');
          }

          await insertAuditLog(client, input.userId, 'OAUTH_LINKED', input.ipHash);
          return mapIdentityRow(row);
        }, resolvePool());
      } catch (err) {
        if (err instanceof HttpError) {
          throw err;
        }
        const pgErr = asPgError(err);
        if (
          pgErr?.code === '23505' &&
          (pgErr.constraint === 'uq_user_identities_provider_subject_active' ||
            pgErr.constraint === 'uq_user_identities_user_provider_active')
        ) {
          throw new HttpError(
            409,
            IAM_ERROR_CODES.OAUTH_IDENTITY_ALREADY_LINKED,
            'This OAuth identity or provider is already linked',
          );
        }
        throw err;
      }
    },

    async unlinkOAuthIdentity(input): Promise<{ readonly unlinked: true }> {
      return withTransaction(async (client) => {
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

        const activeIdsRes = await client.query<{ id: string; provider: OAuthProvider }>(
          `SELECT id, provider
             FROM public.user_identities
            WHERE user_id = $1
              AND revoked_at IS NULL
              FOR UPDATE`,
          [input.userId],
        );

        const target = activeIdsRes.rows.find((row) => row.provider === input.provider);
        if (target === undefined) {
          throw new HttpError(
            404,
            IAM_ERROR_CODES.OAUTH_IDENTITY_NOT_FOUND,
            'OAuth identity not found',
          );
        }

        const hasPassword = userRow.password_hash !== null;
        const remainingOtherProviders = activeIdsRes.rows.length - 1;
        if (!hasPassword && remainingOtherProviders < 1) {
          throw new HttpError(
            422,
            IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED,
            'Cannot unlink your last primary authentication method',
          );
        }

        await client.query(
          `UPDATE public.user_identities
              SET revoked_at = now()
            WHERE id = $1
              AND revoked_at IS NULL`,
          [target.id],
        );

        await insertAuditLog(client, input.userId, 'OAUTH_UNLINKED', input.ipHash);
        return { unlinked: true };
      }, resolvePool());
    },

    // =========================================================================
    // MFA: TOTP, Backup Codes & Email Codes (Stage 9.4)
    // =========================================================================
    async getMfaOverview(userId: string) {
      const pool = resolvePool();
      const [methodsRes, backupRes] = await Promise.all([
        pool.query<RawMfaMethodRow>(
          `SELECT id, user_id, type, secret_encrypted, enabled, verified_at, last_used_step, created_at
             FROM public.user_mfa_methods
            WHERE user_id = $1
              AND revoked_at IS NULL`,
          [userId],
        ),
        pool.query<{ remaining: string | number }>(
          `SELECT COUNT(*)::int AS remaining
             FROM public.user_mfa_backup_codes
            WHERE user_id = $1
              AND used_at IS NULL
              AND revoked_at IS NULL`,
          [userId],
        ),
      ]);

      const methods = methodsRes.rows.map(mapMfaMethodRow);
      const totpMethod = methods.find((m) => m.type === 'totp');
      const emailMethod = methods.find((m) => m.type === 'email');
      const totpEnabled = totpMethod?.enabled === true;
      const emailEnabled = emailMethod?.enabled === true;
      const backupCodesRemaining = Number(backupRes.rows[0]?.remaining ?? 0);

      const availableMethods: MfaChallengeMethod[] = [];
      if (totpEnabled) {
        availableMethods.push('totp');
      }
      if (emailEnabled || totpEnabled) {
        availableMethods.push('email');
      }
      if ((totpEnabled || emailEnabled) && backupCodesRemaining >= 1) {
        availableMethods.push('backup_code');
      }

      return {
        totpEnabled,
        emailEnabled,
        backupCodesRemaining,
        totpVerifiedAt: totpEnabled ? (totpMethod?.verifiedAt ?? null) : null,
        availableMethods,
      };
    },

    async getActiveMfaMethod(
      userId: string,
      type: MfaMethodType,
    ): Promise<UserMfaMethodRecord | null> {
      const res = await resolvePool().query<RawMfaMethodRow>(
        `SELECT id, user_id, type, secret_encrypted, enabled, verified_at, last_used_step, created_at
           FROM public.user_mfa_methods
          WHERE user_id = $1
            AND type = $2
            AND revoked_at IS NULL
          LIMIT 1`,
        [userId, type],
      );

      const row = res.rows[0];
      return row !== undefined ? mapMfaMethodRow(row) : null;
    },

    async upsertPendingTotpMethod(input): Promise<UserMfaMethodRecord> {
      return withTransaction(async (client) => {
        const userRes = await client.query<{ id: string }>(
          `SELECT id
             FROM public.users
            WHERE id = $1
              FOR UPDATE`,
          [input.userId],
        );
        if (userRes.rows.length === 0) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const existingRes = await client.query<RawMfaMethodRow>(
          `SELECT id, user_id, type, secret_encrypted, enabled, verified_at, last_used_step, created_at
             FROM public.user_mfa_methods
            WHERE user_id = $1
              AND type = 'totp'
              AND revoked_at IS NULL
              FOR UPDATE`,
          [input.userId],
        );

        const existing = existingRes.rows[0];
        if (existing !== undefined) {
          if (existing.enabled) {
            throw new HttpError(
              409,
              IAM_ERROR_CODES.MFA_ALREADY_ENABLED,
              'TOTP MFA is already enabled',
            );
          }

          const updatedRes = await client.query<RawMfaMethodRow>(
            `UPDATE public.user_mfa_methods
                SET secret_encrypted = $2,
                    verified_at = NULL,
                    last_used_step = NULL,
                    updated_at = now()
              WHERE id = $1
             RETURNING id, user_id, type, secret_encrypted, enabled, verified_at, last_used_step, created_at`,
            [existing.id, input.secretEncrypted],
          );
          const updated = updatedRes.rows[0];
          if (updated === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to update pending TOTP');
          }
          return mapMfaMethodRow(updated);
        }

        const insertRes = await client.query<RawMfaMethodRow>(
          `INSERT INTO public.user_mfa_methods (user_id, type, secret_encrypted, enabled)
           VALUES ($1, 'totp', $2, false)
           RETURNING id, user_id, type, secret_encrypted, enabled, verified_at, last_used_step, created_at`,
          [input.userId, input.secretEncrypted],
        );

        const inserted = insertRes.rows[0];
        if (inserted === undefined) {
          throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create pending TOTP');
        }
        return mapMfaMethodRow(inserted);
      }, resolvePool());
    },

    async activateTotpAndReplaceBackupCodes(input): Promise<void> {
      await withTransaction(async (client) => {
        const existingRes = await client.query<{ id: string; enabled: boolean }>(
          `SELECT id, enabled
             FROM public.user_mfa_methods
            WHERE user_id = $1
              AND type = 'totp'
              AND revoked_at IS NULL
              FOR UPDATE`,
          [input.userId],
        );

        const existing = existingRes.rows[0];
        if (existing === undefined) {
          throw new HttpError(404, IAM_ERROR_CODES.MFA_NOT_ENABLED, 'No pending TOTP setup found');
        }
        if (existing.enabled) {
          throw new HttpError(
            409,
            IAM_ERROR_CODES.MFA_ALREADY_ENABLED,
            'TOTP MFA is already enabled',
          );
        }

        await client.query(
          `UPDATE public.user_mfa_methods
              SET enabled = true,
                  verified_at = now(),
                  last_used_step = $2,
                  updated_at = now()
            WHERE id = $1`,
          [existing.id, input.matchedStep],
        );

        await client.query(
          `UPDATE public.user_mfa_backup_codes
              SET revoked_at = now()
            WHERE user_id = $1
              AND used_at IS NULL
              AND revoked_at IS NULL`,
          [input.userId],
        );

        for (const codeHash of input.backupCodeHashes) {
          await client.query(
            `INSERT INTO public.user_mfa_backup_codes (user_id, code_hash)
             VALUES ($1, $2)`,
            [input.userId, codeHash],
          );
        }

        await insertAuditLog(client, input.userId, 'MFA_TOTP_ENABLED', input.ipHash);
      }, resolvePool());
    },

    async recordTotpStepUsed(input): Promise<boolean> {
      const res = await resolvePool().query<{ id: string }>(
        `UPDATE public.user_mfa_methods
            SET last_used_step = $2,
                updated_at = now()
          WHERE user_id = $1
            AND type = 'totp'
            AND enabled = true
            AND revoked_at IS NULL
            AND (last_used_step IS NULL OR last_used_step < $2)
         RETURNING id`,
        [input.userId, input.matchedStep],
      );
      return res.rows.length === 1;
    },

    async disableMfaMethod(input): Promise<boolean> {
      return withTransaction(async (client) => {
        const res = await client.query<{ id: string }>(
          `UPDATE public.user_mfa_methods
              SET enabled = false,
                  revoked_at = now(),
                  updated_at = now()
            WHERE user_id = $1
              AND type = $2
              AND revoked_at IS NULL
           RETURNING id`,
          [input.userId, input.type],
        );

        if (res.rows.length === 0) {
          return false;
        }

        if (input.type === 'totp') {
          await client.query(
            `UPDATE public.user_mfa_backup_codes
                SET revoked_at = now()
              WHERE user_id = $1
                AND used_at IS NULL
                AND revoked_at IS NULL`,
            [input.userId],
          );
          await insertAuditLog(client, input.userId, 'MFA_TOTP_DISABLED', input.ipHash);
        }

        return true;
      }, resolvePool());
    },

    async replaceBackupCodes(input): Promise<void> {
      await withTransaction(async (client) => {
        const userRes = await client.query<{ id: string }>(
          `SELECT id
             FROM public.users
            WHERE id = $1
              FOR UPDATE`,
          [input.userId],
        );
        if (userRes.rows.length === 0) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        await client.query(
          `UPDATE public.user_mfa_backup_codes
              SET revoked_at = now()
            WHERE user_id = $1
              AND used_at IS NULL
              AND revoked_at IS NULL`,
          [input.userId],
        );

        for (const codeHash of input.backupCodeHashes) {
          await client.query(
            `INSERT INTO public.user_mfa_backup_codes (user_id, code_hash)
             VALUES ($1, $2)`,
            [input.userId, codeHash],
          );
        }
      }, resolvePool());
    },

    async consumeBackupCode(input): Promise<boolean> {
      return withTransaction(async (client) => {
        const res = await client.query<{ id: string }>(
          `UPDATE public.user_mfa_backup_codes
              SET used_at = now()
            WHERE user_id = $1
              AND code_hash = $2
              AND used_at IS NULL
              AND revoked_at IS NULL
           RETURNING id`,
          [input.userId, input.codeHash],
        );

        if (res.rows.length === 0) {
          return false;
        }

        await insertAuditLog(client, input.userId, 'MFA_BACKUP_CODE_USED', input.ipHash);
        return true;
      }, resolvePool());
    },

    async createEmailMfaCode(input): Promise<{ readonly id: string }> {
      return withTransaction(async (client) => {
        // Soft-revoke previous unconsumed active email codes for the same (user, purpose)
        await client.query(
          `UPDATE public.user_mfa_email_codes
              SET revoked_at = now()
            WHERE user_id = $1
              AND purpose = $2
              AND consumed_at IS NULL
              AND revoked_at IS NULL`,
          [input.userId, input.purpose],
        );

        const res = await client.query<{ id: string }>(
          `INSERT INTO public.user_mfa_email_codes (
             user_id, code_hash, purpose, expires_at
           )
           VALUES ($1, $2, $3, $4::timestamptz)
           RETURNING id`,
          [input.userId, input.codeHash, input.purpose, input.expiresAt],
        );

        const row = res.rows[0];
        if (row === undefined) {
          throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create email MFA code');
        }

        await insertAuditLog(client, input.userId, 'MFA_EMAIL_CODE_SENT', input.ipHash);
        return { id: row.id };
      }, resolvePool());
    },

    async verifyAndConsumeEmailMfaCode(input): Promise<'valid' | 'invalid' | 'locked' | 'expired'> {
      const nowIso = input.nowIso ?? new Date().toISOString();
      const nowMs = new Date(nowIso).getTime();

      return withTransaction(async (client) => {
        const res = await client.query<{
          id: string;
          code_hash: string;
          attempt_count: number;
          expires_at: Date | string;
        }>(
          `SELECT id, code_hash, attempt_count, expires_at
             FROM public.user_mfa_email_codes
            WHERE user_id = $1
              AND purpose = $2
              AND consumed_at IS NULL
              AND revoked_at IS NULL
            ORDER BY created_at DESC, id DESC
            LIMIT 1
              FOR UPDATE`,
          [input.userId, input.purpose],
        );

        const row = res.rows[0];
        if (row === undefined) {
          return 'expired';
        }

        if (new Date(row.expires_at).getTime() <= nowMs) {
          await client.query(
            `UPDATE public.user_mfa_email_codes
                SET revoked_at = $2::timestamptz
              WHERE id = $1`,
            [row.id, nowIso],
          );
          return 'expired';
        }

        const attempts = Number(row.attempt_count);
        if (attempts >= input.maxAttempts) {
          await client.query(
            `UPDATE public.user_mfa_email_codes
                SET revoked_at = $2::timestamptz
              WHERE id = $1`,
            [row.id, nowIso],
          );
          return 'locked';
        }

        if (constantTimeHexEqual(row.code_hash, input.codeHash)) {
          await client.query(
            `UPDATE public.user_mfa_email_codes
                SET consumed_at = $2::timestamptz
              WHERE id = $1`,
            [row.id, nowIso],
          );
          return 'valid';
        }

        const nextAttempts = Math.min(10, attempts + 1);
        if (nextAttempts >= input.maxAttempts) {
          await client.query(
            `UPDATE public.user_mfa_email_codes
                SET attempt_count = $2,
                    revoked_at = $3::timestamptz
              WHERE id = $1`,
            [row.id, nextAttempts, nowIso],
          );
          return 'locked';
        }

        await client.query(
          `UPDATE public.user_mfa_email_codes
              SET attempt_count = $2
            WHERE id = $1`,
          [row.id, nextAttempts],
        );
        return 'invalid';
      }, resolvePool());
    },

    async enableEmailMfaMethod(input): Promise<void> {
      await withTransaction(async (client) => {
        const userRes = await client.query<{ id: string }>(
          `SELECT id
             FROM public.users
            WHERE id = $1
              FOR UPDATE`,
          [input.userId],
        );
        if (userRes.rows.length === 0) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }

        const existingRes = await client.query<{ id: string }>(
          `SELECT id
             FROM public.user_mfa_methods
            WHERE user_id = $1
              AND type = 'email'
              AND revoked_at IS NULL
              FOR UPDATE`,
          [input.userId],
        );

        const existing = existingRes.rows[0];
        if (existing !== undefined) {
          await client.query(
            `UPDATE public.user_mfa_methods
                SET enabled = true,
                    verified_at = COALESCE(verified_at, now()),
                    updated_at = now()
              WHERE id = $1`,
            [existing.id],
          );
          return;
        }

        await client.query(
          `INSERT INTO public.user_mfa_methods (
             user_id, type, secret_encrypted, enabled, verified_at
           )
           VALUES ($1, 'email', NULL, true, now())`,
          [input.userId],
        );
      }, resolvePool());
    },

    // =========================================================================
    // WebAuthn Challenges & Passkeys (Stage 9.4)
    // =========================================================================
    async createChallenge(input): Promise<{ readonly id: string }> {
      const res =
        input.id !== undefined
          ? await resolvePool().query<{ id: string }>(
              `INSERT INTO public.webauthn_challenges (
                 id, user_id, challenge_hash, purpose, expires_at
               )
               VALUES ($1, $2, $3, $4, $5::timestamptz)
               RETURNING id`,
              [input.id, input.userId, input.challengeHash, input.purpose, input.expiresAt],
            )
          : await resolvePool().query<{ id: string }>(
              `INSERT INTO public.webauthn_challenges (
                 user_id, challenge_hash, purpose, expires_at
               )
               VALUES ($1, $2, $3, $4::timestamptz)
               RETURNING id`,
              [input.userId, input.challengeHash, input.purpose, input.expiresAt],
            );

      const row = res.rows[0];
      if (row === undefined) {
        throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create challenge');
      }
      return { id: row.id };
    },

    async consumeChallengeById(input): Promise<WebAuthnChallengeRecord | null> {
      const nowIso = input.nowIso ?? new Date().toISOString();

      let sql: string;
      let params: unknown[];

      if (input.expectedUserId === undefined) {
        sql = `UPDATE public.webauthn_challenges
                  SET consumed_at = $3::timestamptz
                WHERE id = $1
                  AND purpose = $2
                  AND consumed_at IS NULL
                  AND expires_at > $3::timestamptz
               RETURNING id, user_id, challenge_hash, purpose, expires_at`;
        params = [input.id, input.purpose, nowIso];
      } else if (input.expectedUserId === null) {
        sql = `UPDATE public.webauthn_challenges
                  SET consumed_at = $3::timestamptz
                WHERE id = $1
                  AND purpose = $2
                  AND user_id IS NULL
                  AND consumed_at IS NULL
                  AND expires_at > $3::timestamptz
               RETURNING id, user_id, challenge_hash, purpose, expires_at`;
        params = [input.id, input.purpose, nowIso];
      } else {
        sql = `UPDATE public.webauthn_challenges
                  SET consumed_at = $3::timestamptz
                WHERE id = $1
                  AND purpose = $2
                  AND user_id = $4
                  AND consumed_at IS NULL
                  AND expires_at > $3::timestamptz
               RETURNING id, user_id, challenge_hash, purpose, expires_at`;
        params = [input.id, input.purpose, nowIso, input.expectedUserId];
      }

      const res = await resolvePool().query<{
        id: string;
        user_id: string | null;
        challenge_hash: string;
        purpose: WebAuthnChallengePurpose;
        expires_at: Date | string;
      }>(sql, params);

      const row = res.rows[0];
      if (row === undefined) {
        return null;
      }

      return {
        id: row.id,
        userId: row.user_id,
        challengeHash: row.challenge_hash,
        purpose: row.purpose,
        expiresAt: toIsoTimestamp(row.expires_at),
      };
    },

    async createPasskey(input): Promise<UserPasskeyRecord> {
      try {
        return await withTransaction(async (client) => {
          const res = await client.query<RawPasskeyRow>(
            `INSERT INTO public.user_passkeys (
               user_id,
               credential_id,
               public_key,
               public_key_alg,
               counter,
               transports,
               device_name,
               aaguid,
               backed_up
             )
             VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9)
             RETURNING id, user_id, credential_id, public_key, public_key_alg,
                       counter, transports, device_name, aaguid, backed_up,
                       created_at, last_used_at`,
            [
              input.userId,
              input.credentialId,
              input.publicKeyPem,
              input.publicKeyAlg,
              input.counter,
              [...input.transports],
              input.deviceName,
              input.aaguid,
              input.backedUp,
            ],
          );

          const row = res.rows[0];
          if (row === undefined) {
            throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to register passkey');
          }

          await insertAuditLog(client, input.userId, 'PASSKEY_REGISTERED', input.ipHash);
          return mapPasskeyRow(row);
        }, resolvePool());
      } catch (err) {
        if (err instanceof HttpError) {
          throw err;
        }
        const pgErr = asPgError(err);
        if (pgErr?.code === '23505' && pgErr.constraint === 'uq_user_passkeys_credential_id_active') {
          throw new HttpError(
            409,
            IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
            'Passkey credential is already registered',
          );
        }
        throw err;
      }
    },

    async listActivePasskeysByUser(userId: string): Promise<UserPasskeyRecord[]> {
      const res = await resolvePool().query<RawPasskeyRow>(
        `SELECT id, user_id, credential_id, public_key, public_key_alg,
                counter, transports, device_name, aaguid, backed_up,
                created_at, last_used_at
           FROM public.user_passkeys
          WHERE user_id = $1
            AND revoked_at IS NULL
          ORDER BY created_at DESC, id ASC`,
        [userId],
      );

      return res.rows.map(mapPasskeyRow);
    },

    async findActivePasskeyByCredentialId(credentialId: string): Promise<UserPasskeyRecord | null> {
      const res = await resolvePool().query<RawPasskeyRow>(
        `SELECT id, user_id, credential_id, public_key, public_key_alg,
                counter, transports, device_name, aaguid, backed_up,
                created_at, last_used_at
           FROM public.user_passkeys
          WHERE credential_id = $1
            AND revoked_at IS NULL
          LIMIT 1`,
        [credentialId],
      );

      const row = res.rows[0];
      return row !== undefined ? mapPasskeyRow(row) : null;
    },

    async updatePasskeyCounter(input): Promise<boolean> {
      if (
        (input.expectedPreviousCounter > 0 || input.nextCounter > 0) &&
        input.nextCounter <= input.expectedPreviousCounter
      ) {
        return false;
      }

      const res = await resolvePool().query<{ id: string }>(
        `UPDATE public.user_passkeys
            SET counter = $3,
                last_used_at = now()
          WHERE id = $1
            AND revoked_at IS NULL
            AND counter = $2
            AND (($2 = 0 AND $3 = 0) OR $3 > $2)
         RETURNING id`,
        [input.passkeyId, input.expectedPreviousCounter, input.nextCounter],
      );

      return res.rows.length === 1;
    },

    async revokePasskeyById(input): Promise<boolean> {
      return withTransaction(async (client) => {
        const res = await client.query<{ id: string }>(
          `UPDATE public.user_passkeys
              SET revoked_at = now()
            WHERE id = $1
              AND user_id = $2
              AND revoked_at IS NULL
           RETURNING id`,
          [input.passkeyId, input.userId],
        );

        if (res.rows.length === 0) {
          return false;
        }

        await insertAuditLog(client, input.userId, 'PASSKEY_REMOVED', input.ipHash);
        return true;
      }, resolvePool());
    },
  };
}
