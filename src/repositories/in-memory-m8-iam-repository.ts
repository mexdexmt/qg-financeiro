import crypto from 'node:crypto';
import { IAM_ERROR_CODES } from '../domain/iam-errors';
import { HttpError } from '../http/errors';
import type {
  InMemoryM4Membership,
  InMemoryM4MutableUser,
  InMemoryM4Workspace,
} from './in-memory-m4-repository';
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
import type { RegisterUserResult, UserRecord } from './types';

export interface InMemoryM8IamSharedState {
  readonly usersById: Map<string, InMemoryM4MutableUser>;
  readonly userIdsByLowerEmail: Map<string, string>;
  readonly workspacesById: Map<string, InMemoryM4Workspace>;
  readonly membershipsByKey: Map<string, InMemoryM4Membership>;
  readonly appendAuditLog: (
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ) => void;
}

interface StoredSession {
  readonly id: string;
  readonly userId: string;
  readonly tokenFamilyId: string;
  readonly refreshTokenHash: string;
  readonly deviceInfo: string;
  readonly deviceFingerprintHash: string | null;
  readonly ipAddress: string | null;
  readonly ipHash: string | null;
  stepUpVerifiedAt: string | null;
  lastUsedAt: string;
  replacedBySessionId: string | null;
  revokeReason: SessionRevokeReason | null;
  revokedAt: string | null;
  readonly expiresAt: string;
  readonly createdAt: string;
}

interface StoredIdentity {
  readonly id: string;
  readonly userId: string;
  readonly provider: OAuthProvider;
  readonly providerUserId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly createdAt: string;
  revokedAt: string | null;
}

interface StoredMfaMethod {
  readonly id: string;
  readonly userId: string;
  readonly type: MfaMethodType;
  secretEncrypted: string | null;
  enabled: boolean;
  verifiedAt: string | null;
  lastUsedStep: number | null;
  readonly createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

interface StoredBackupCode {
  readonly id: string;
  readonly userId: string;
  readonly codeHash: string;
  usedAt: string | null;
  revokedAt: string | null;
  readonly createdAt: string;
}

interface StoredEmailCode {
  readonly id: string;
  readonly seq: number;
  readonly userId: string;
  readonly codeHash: string;
  readonly purpose: EmailMfaPurpose;
  attemptCount: number;
  readonly expiresAt: string;
  consumedAt: string | null;
  revokedAt: string | null;
  readonly createdAt: string;
}

interface StoredPasskey {
  readonly id: string;
  readonly userId: string;
  readonly credentialId: string;
  readonly publicKeyPem: string;
  readonly publicKeyAlg: -7 | -257;
  counter: number;
  readonly transports: readonly string[];
  readonly deviceName: string;
  readonly aaguid: string | null;
  readonly backedUp: boolean;
  readonly createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface StoredOAuthPkceState {
  readonly id: string;
  readonly provider: OAuthProvider;
  readonly stateHash: string;
  readonly nonceHash: string;
  readonly codeVerifierEncrypted: string;
  readonly redirectUri: string;
  readonly flowType: 'login' | 'link';
  readonly initiatingUserId: string | null;
  readonly expiresAt: string;
  consumedAt: string | null;
  readonly createdAt: string;
}

interface StoredChallenge {
  readonly id: string;
  readonly userId: string | null;
  readonly challengeHash: string;
  readonly purpose: WebAuthnChallengePurpose;
  readonly expiresAt: string;
  consumedAt: string | null;
  readonly createdAt: string;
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

function toSessionRecord(s: StoredSession): UserSessionRecord {
  return {
    id: s.id,
    userId: s.userId,
    tokenFamilyId: s.tokenFamilyId,
    deviceInfo: s.deviceInfo,
    deviceFingerprintHash: s.deviceFingerprintHash,
    ipAddress: s.ipAddress,
    stepUpVerifiedAt: s.stepUpVerifiedAt,
    lastUsedAt: s.lastUsedAt,
    revokedAt: s.revokedAt,
    revokeReason: s.revokeReason,
    expiresAt: s.expiresAt,
    createdAt: s.createdAt,
  };
}

function toIdentityRecord(row: StoredIdentity): UserIdentityRecord {
  return {
    id: row.id,
    userId: row.userId,
    provider: row.provider,
    providerUserId: row.providerUserId,
    email: row.email,
    emailVerified: row.emailVerified,
    createdAt: row.createdAt,
  };
}

function toMfaMethodRecord(row: StoredMfaMethod): UserMfaMethodRecord {
  return {
    id: row.id,
    userId: row.userId,
    type: row.type,
    secretEncrypted: row.secretEncrypted,
    enabled: row.enabled,
    verifiedAt: row.verifiedAt,
    lastUsedStep: row.lastUsedStep,
    createdAt: row.createdAt,
  };
}

function toPasskeyRecord(row: StoredPasskey): UserPasskeyRecord {
  return {
    id: row.id,
    userId: row.userId,
    credentialId: row.credentialId,
    publicKeyPem: row.publicKeyPem,
    publicKeyAlg: row.publicKeyAlg,
    counter: row.counter,
    transports: [...row.transports],
    deviceName: row.deviceName,
    aaguid: row.aaguid,
    backedUp: row.backedUp,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

/**
 * In-memory implementation of `IamRepository` mirroring every PostgreSQL constraint,
 * atomic token-family revocation, soft-revocation rule, and anti-replay invariant
 * for fast deterministic automated test suites (excluded from production `dist/`).
 */
export function createInMemoryM8IamRepository(state: InMemoryM8IamSharedState): IamRepository {
  const sessionsById = new Map<string, StoredSession>();
  const sessionIdByRefreshHash = new Map<string, string>();
  const identitiesById = new Map<string, StoredIdentity>();
  const mfaMethodsById = new Map<string, StoredMfaMethod>();
  const backupCodesById = new Map<string, StoredBackupCode>();
  const emailCodesById = new Map<string, StoredEmailCode>();
  const passkeysById = new Map<string, StoredPasskey>();
  const oauthPkceStatesById = new Map<string, StoredOAuthPkceState>();
  const oauthPkceStateIdByHash = new Map<string, string>();
  const challengesById = new Map<string, StoredChallenge>();
  let emailCodeSeq = 0;

  return {
    // =========================================================================
    // Audit & User Lookups
    // =========================================================================
    async appendAuditLog(input): Promise<void> {
      state.appendAuditLog(input.userId, input.action, input.ipHash);
    },

    async findUserById(userId: string): Promise<UserRecord | null> {
      const user = state.usersById.get(userId);
      return user !== undefined ? { ...user } : null;
    },

    // =========================================================================
    // Sessions & Refresh Rotation (Stage 9.2)
    // =========================================================================
    async createSession(input) {
      if (sessionIdByRefreshHash.has(input.refreshTokenHash)) {
        throw new HttpError(409, IAM_ERROR_CODES.INVALID_REFRESH_TOKEN, 'Duplicate refresh token');
      }

      let isNewDevice = false;
      if (input.deviceFingerprintHash !== null) {
        let hasPrior = false;
        let hasMatch = false;
        for (const existing of sessionsById.values()) {
          if (existing.userId !== input.userId) {
            continue;
          }
          hasPrior = true;
          if (existing.deviceFingerprintHash === input.deviceFingerprintHash) {
            hasMatch = true;
            break;
          }
        }
        isNewDevice = hasPrior && !hasMatch;
      }

      const now = new Date().toISOString();
      const stored: StoredSession = {
        id: crypto.randomUUID(),
        userId: input.userId,
        tokenFamilyId: input.tokenFamilyId,
        refreshTokenHash: input.refreshTokenHash,
        deviceInfo: input.deviceInfo,
        deviceFingerprintHash: input.deviceFingerprintHash,
        ipAddress: input.ipAddress,
        ipHash: input.ipHash,
        stepUpVerifiedAt: input.stepUpVerifiedAt,
        lastUsedAt: now,
        replacedBySessionId: null,
        revokeReason: null,
        revokedAt: null,
        expiresAt: input.expiresAt,
        createdAt: now,
      };

      sessionsById.set(stored.id, stored);
      sessionIdByRefreshHash.set(stored.refreshTokenHash, stored.id);
      state.appendAuditLog(input.userId, 'SESSION_CREATED', input.ipHash);

      return {
        session: toSessionRecord(stored),
        isNewDevice,
      };
    },

    async findActiveSessionById(
      sessionId: string,
      userId: string,
      nowIso = new Date().toISOString(),
    ): Promise<UserSessionRecord | null> {
      const stored = sessionsById.get(sessionId);
      if (stored === undefined || stored.userId !== userId || stored.revokedAt !== null) {
        return null;
      }
      if (new Date(stored.expiresAt).getTime() <= new Date(nowIso).getTime()) {
        return null;
      }
      return toSessionRecord(stored);
    },

    async listActiveSessions(
      userId: string,
      nowIso = new Date().toISOString(),
    ): Promise<UserSessionRecord[]> {
      const nowMs = new Date(nowIso).getTime();
      const active: UserSessionRecord[] = [];
      for (const s of sessionsById.values()) {
        if (s.userId !== userId || s.revokedAt !== null) {
          continue;
        }
        if (new Date(s.expiresAt).getTime() <= nowMs) {
          continue;
        }
        active.push(toSessionRecord(s));
      }
      active.sort((a, b) => {
        if (a.lastUsedAt !== b.lastUsedAt) {
          return b.lastUsedAt.localeCompare(a.lastUsedAt);
        }
        if (a.createdAt !== b.createdAt) {
          return b.createdAt.localeCompare(a.createdAt);
        }
        return a.id.localeCompare(b.id);
      });
      return active;
    },

    async rotateSessionByRefreshHash(input): Promise<RotateRefreshSessionResult> {
      const nowIso = input.nowIso ?? new Date().toISOString();
      const nowMs = new Date(nowIso).getTime();
      const sessionId = sessionIdByRefreshHash.get(input.currentRefreshTokenHash);
      if (sessionId === undefined) {
        return { status: 'not_found' };
      }

      const existing = sessionsById.get(sessionId);
      if (existing === undefined) {
        return { status: 'not_found' };
      }

      // Reuse detection: revoke ENTIRE token_family_id & log TOKEN_REUSE_DETECTED
      if (existing.revokedAt !== null) {
        for (const s of sessionsById.values()) {
          if (s.tokenFamilyId === existing.tokenFamilyId && s.revokedAt === null) {
            s.revokedAt = nowIso;
            s.revokeReason = 'TOKEN_REUSE';
          }
        }
        state.appendAuditLog(existing.userId, 'TOKEN_REUSE_DETECTED', input.ipHash);
        return {
          status: 'reused',
          userId: existing.userId,
          tokenFamilyId: existing.tokenFamilyId,
        };
      }

      if (new Date(existing.expiresAt).getTime() <= nowMs) {
        existing.revokedAt = nowIso;
        existing.revokeReason = 'EXPIRED';
        return { status: 'expired' };
      }

      const user = state.usersById.get(existing.userId);
      if (user === undefined) {
        return { status: 'not_found' };
      }

      const nextSession: StoredSession = {
        id: crypto.randomUUID(),
        userId: existing.userId,
        tokenFamilyId: existing.tokenFamilyId,
        refreshTokenHash: input.nextRefreshTokenHash,
        deviceInfo: input.deviceInfo,
        deviceFingerprintHash: input.deviceFingerprintHash,
        ipAddress: input.ipAddress,
        ipHash: input.ipHash,
        // Preserve original step_up_verified_at (never extend Step-Up window on refresh)
        stepUpVerifiedAt: existing.stepUpVerifiedAt,
        lastUsedAt: nowIso,
        replacedBySessionId: null,
        revokeReason: null,
        revokedAt: null,
        expiresAt: input.nextExpiresAt,
        createdAt: nowIso,
      };

      existing.revokedAt = nowIso;
      existing.revokeReason = 'ROTATED';
      existing.replacedBySessionId = nextSession.id;
      existing.lastUsedAt = nowIso;

      sessionsById.set(nextSession.id, nextSession);
      sessionIdByRefreshHash.set(nextSession.refreshTokenHash, nextSession.id);
      state.appendAuditLog(existing.userId, 'SESSION_REFRESHED', input.ipHash);

      return {
        status: 'rotated',
        session: toSessionRecord(nextSession),
        user: {
          id: user.id,
          tokenVersion: user.tokenVersion,
        },
      };
    },

    async updateSessionStepUp(input): Promise<boolean> {
      const s = sessionsById.get(input.sessionId);
      if (s === undefined || s.userId !== input.userId || s.revokedAt !== null) {
        return false;
      }
      const verifiedMs = new Date(input.verifiedAtIso).getTime();
      if (new Date(s.expiresAt).getTime() <= verifiedMs) {
        return false;
      }

      s.stepUpVerifiedAt = input.verifiedAtIso;
      if (verifiedMs > new Date(s.lastUsedAt).getTime()) {
        s.lastUsedAt = input.verifiedAtIso;
      }
      state.appendAuditLog(input.userId, 'STEP_UP_VERIFIED', input.ipHash);
      return true;
    },

    async revokeSessionById(input): Promise<boolean> {
      const s = sessionsById.get(input.sessionId);
      if (s === undefined || s.userId !== input.userId || s.revokedAt !== null) {
        return false;
      }
      s.revokedAt = new Date().toISOString();
      s.revokeReason = input.reason;
      state.appendAuditLog(input.userId, 'SESSION_REVOKED', input.ipHash);
      return true;
    },

    async revokeAllUserSessions(input) {
      const user = state.usersById.get(input.userId);
      if (user === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const now = new Date().toISOString();
      let revokedCount = 0;
      for (const s of sessionsById.values()) {
        if (s.userId !== input.userId || s.revokedAt !== null) {
          continue;
        }
        if (input.exceptSessionId !== undefined && input.exceptSessionId !== null && s.id === input.exceptSessionId) {
          continue;
        }
        s.revokedAt = now;
        s.revokeReason = input.reason;
        revokedCount += 1;
      }

      if (input.bumpTokenVersion) {
        user.tokenVersion += 1;
      }

      if (revokedCount > 0 || input.bumpTokenVersion) {
        state.appendAuditLog(input.userId, 'SESSION_REVOKED', input.ipHash);
      }

      return {
        revokedCount,
        tokenVersion: user.tokenVersion,
      };
    },

    // =========================================================================
    // OAuth 2.0 / OIDC & Account Linking (Stage 9.3)
    // =========================================================================
    async createOAuthPkceState(input): Promise<{ readonly id: string }> {
      if (oauthPkceStateIdByHash.has(input.stateHash)) {
        throw new HttpError(409, IAM_ERROR_CODES.INVALID_OAUTH_STATE, 'Duplicate OAuth state');
      }
      const stored: StoredOAuthPkceState = {
        id: crypto.randomUUID(),
        provider: input.provider,
        stateHash: input.stateHash,
        nonceHash: input.nonceHash,
        codeVerifierEncrypted: input.codeVerifierEncrypted,
        redirectUri: input.redirectUri,
        flowType: input.flowType,
        initiatingUserId: input.initiatingUserId,
        expiresAt: input.expiresAt,
        consumedAt: null,
        createdAt: new Date().toISOString(),
      };
      oauthPkceStatesById.set(stored.id, stored);
      oauthPkceStateIdByHash.set(stored.stateHash, stored.id);
      return { id: stored.id };
    },

    async consumeOAuthPkceState(input): Promise<OAuthPkceStateRecord | null> {
      const nowIso = input.nowIso ?? new Date().toISOString();
      const id = oauthPkceStateIdByHash.get(input.stateHash);
      if (id === undefined) {
        return null;
      }
      const row = oauthPkceStatesById.get(id);
      if (
        row === undefined ||
        row.provider !== input.provider ||
        row.flowType !== input.flowType ||
        row.consumedAt !== null ||
        new Date(row.expiresAt).getTime() <= new Date(nowIso).getTime()
      ) {
        return null;
      }

      if (input.flowType === 'link') {
        if (!input.expectedUserId || row.initiatingUserId !== input.expectedUserId) {
          return null;
        }
      } else if (row.initiatingUserId !== null) {
        return null;
      }

      row.consumedAt = nowIso;
      return {
        id: row.id,
        provider: row.provider,
        nonceHash: row.nonceHash,
        codeVerifierEncrypted: row.codeVerifierEncrypted,
        redirectUri: row.redirectUri,
        flowType: row.flowType,
        initiatingUserId: row.initiatingUserId,
        expiresAt: row.expiresAt,
      };
    },

    async findActiveIdentityByProviderSubject(
      provider: OAuthProvider,
      providerUserId: string,
    ): Promise<UserIdentityRecord | null> {
      for (const row of identitiesById.values()) {
        if (
          row.revokedAt === null &&
          row.provider === provider &&
          row.providerUserId === providerUserId
        ) {
          return toIdentityRecord(row);
        }
      }
      return null;
    },

    async listActiveIdentitiesByUser(userId: string): Promise<UserIdentityRecord[]> {
      const items: UserIdentityRecord[] = [];
      for (const row of identitiesById.values()) {
        if (row.userId === userId && row.revokedAt === null) {
          items.push(toIdentityRecord(row));
        }
      }
      items.sort((a, b) => {
        if (a.createdAt !== b.createdAt) {
          return a.createdAt.localeCompare(b.createdAt);
        }
        return a.id.localeCompare(b.id);
      });
      return items;
    },

    async registerOAuthUserWithPersonalWorkspace(
      input,
    ): Promise<RegisterUserResult & { readonly identity: UserIdentityRecord }> {
      if (!input.allowPublicRegistration && state.usersById.size > 0) {
        throw new HttpError(
          403,
          'REGISTRATION_DISABLED',
          'Public registration is disabled on this instance',
        );
      }

      const lowerEmail = input.email.trim().toLowerCase();
      if (state.userIdsByLowerEmail.has(lowerEmail)) {
        throw new HttpError(
          409,
          IAM_ERROR_CODES.ACCOUNT_LINK_REQUIRED,
          'An account with this email already exists; sign in and link the provider in security settings',
        );
      }

      for (const existingId of identitiesById.values()) {
        if (
          existingId.revokedAt === null &&
          existingId.provider === input.provider &&
          existingId.providerUserId === input.providerUserId
        ) {
          throw new HttpError(
            409,
            IAM_ERROR_CODES.OAUTH_IDENTITY_ALREADY_LINKED,
            'This OAuth identity or provider is already linked',
          );
        }
      }

      const now = new Date().toISOString();
      const userId = crypto.randomUUID();
      const workspaceId = crypto.randomUUID();

      const user: InMemoryM4MutableUser = {
        id: userId,
        email: lowerEmail,
        passwordHash: null,
        displayName: input.displayName,
        tokenVersion: 1,
        createdAt: now,
      };
      state.usersById.set(userId, user);
      state.userIdsByLowerEmail.set(lowerEmail, userId);

      state.workspacesById.set(workspaceId, {
        id: workspaceId,
        name: 'Personal HQ',
        type: 'PERSONAL',
        defaultCurrency: 'BRL',
        createdByUserId: userId,
        createdAt: now,
      });

      state.membershipsByKey.set(`${workspaceId}:${userId}`, {
        workspaceId,
        userId,
        role: 'OWNER',
        status: 'ACTIVE',
        joinedAt: now,
      });

      const identity: StoredIdentity = {
        id: crypto.randomUUID(),
        userId,
        provider: input.provider,
        providerUserId: input.providerUserId,
        email: lowerEmail,
        emailVerified: input.emailVerified,
        createdAt: now,
        revokedAt: null,
      };
      identitiesById.set(identity.id, identity);
      state.appendAuditLog(userId, 'OAUTH_LOGIN', input.ipHash);

      return {
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          tokenVersion: user.tokenVersion,
          createdAt: user.createdAt,
        },
        defaultWorkspace: {
          id: workspaceId,
          name: 'Personal HQ',
          type: 'PERSONAL',
          defaultCurrency: 'BRL',
          role: 'OWNER',
        },
        identity: toIdentityRecord(identity),
      };
    },

    async linkOAuthIdentity(input): Promise<UserIdentityRecord> {
      const user = state.usersById.get(input.userId);
      if (user === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      for (const existing of identitiesById.values()) {
        if (existing.revokedAt !== null) {
          continue;
        }
        if (
          (existing.provider === input.provider &&
            existing.providerUserId === input.providerUserId) ||
          (existing.userId === input.userId && existing.provider === input.provider)
        ) {
          throw new HttpError(
            409,
            IAM_ERROR_CODES.OAUTH_IDENTITY_ALREADY_LINKED,
            'This OAuth identity or provider is already linked',
          );
        }
      }

      const stored: StoredIdentity = {
        id: crypto.randomUUID(),
        userId: input.userId,
        provider: input.provider,
        providerUserId: input.providerUserId,
        email: input.email.trim().toLowerCase(),
        emailVerified: input.emailVerified,
        createdAt: new Date().toISOString(),
        revokedAt: null,
      };
      identitiesById.set(stored.id, stored);
      state.appendAuditLog(input.userId, 'OAUTH_LINKED', input.ipHash);
      return toIdentityRecord(stored);
    },

    async unlinkOAuthIdentity(input): Promise<{ readonly unlinked: true }> {
      const user = state.usersById.get(input.userId);
      if (user === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const activeIdentities: StoredIdentity[] = [];
      for (const row of identitiesById.values()) {
        if (row.userId === input.userId && row.revokedAt === null) {
          activeIdentities.push(row);
        }
      }

      const target = activeIdentities.find((row) => row.provider === input.provider);
      if (target === undefined) {
        throw new HttpError(
          404,
          IAM_ERROR_CODES.OAUTH_IDENTITY_NOT_FOUND,
          'OAuth identity not found',
        );
      }

      const hasPassword = user.passwordHash !== null;
      const remainingOtherProviders = activeIdentities.length - 1;
      if (!hasPassword && remainingOtherProviders < 1) {
        throw new HttpError(
          422,
          IAM_ERROR_CODES.LAST_AUTH_METHOD_PROTECTED,
          'Cannot unlink your last primary authentication method',
        );
      }

      target.revokedAt = new Date().toISOString();
      state.appendAuditLog(input.userId, 'OAUTH_UNLINKED', input.ipHash);
      return { unlinked: true };
    },

    // =========================================================================
    // MFA: TOTP, Backup Codes & Email Codes (Stage 9.4)
    // =========================================================================
    async getMfaOverview(userId: string) {
      let totpMethod: StoredMfaMethod | undefined;
      let emailMethod: StoredMfaMethod | undefined;
      for (const m of mfaMethodsById.values()) {
        if (m.userId !== userId || m.revokedAt !== null) {
          continue;
        }
        if (m.type === 'totp') {
          totpMethod = m;
        } else if (m.type === 'email') {
          emailMethod = m;
        }
      }

      let backupCodesRemaining = 0;
      for (const code of backupCodesById.values()) {
        if (code.userId === userId && code.usedAt === null && code.revokedAt === null) {
          backupCodesRemaining += 1;
        }
      }

      const totpEnabled = totpMethod?.enabled === true;
      const emailEnabled = emailMethod?.enabled === true;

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
      for (const m of mfaMethodsById.values()) {
        if (m.userId === userId && m.type === type && m.revokedAt === null) {
          return toMfaMethodRecord(m);
        }
      }
      return null;
    },

    async upsertPendingTotpMethod(input): Promise<UserMfaMethodRecord> {
      if (!state.usersById.has(input.userId)) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const now = new Date().toISOString();
      for (const existing of mfaMethodsById.values()) {
        if (existing.userId === input.userId && existing.type === 'totp' && existing.revokedAt === null) {
          if (existing.enabled) {
            throw new HttpError(
              409,
              IAM_ERROR_CODES.MFA_ALREADY_ENABLED,
              'TOTP MFA is already enabled',
            );
          }
          existing.secretEncrypted = input.secretEncrypted;
          existing.verifiedAt = null;
          existing.lastUsedStep = null;
          existing.updatedAt = now;
          return toMfaMethodRecord(existing);
        }
      }

      const created: StoredMfaMethod = {
        id: crypto.randomUUID(),
        userId: input.userId,
        type: 'totp',
        secretEncrypted: input.secretEncrypted,
        enabled: false,
        verifiedAt: null,
        lastUsedStep: null,
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
      };
      mfaMethodsById.set(created.id, created);
      return toMfaMethodRecord(created);
    },

    async activateTotpAndReplaceBackupCodes(input): Promise<void> {
      let target: StoredMfaMethod | undefined;
      for (const m of mfaMethodsById.values()) {
        if (m.userId === input.userId && m.type === 'totp' && m.revokedAt === null) {
          target = m;
          break;
        }
      }

      if (target === undefined) {
        throw new HttpError(404, IAM_ERROR_CODES.MFA_NOT_ENABLED, 'No pending TOTP setup found');
      }
      if (target.enabled) {
        throw new HttpError(
          409,
          IAM_ERROR_CODES.MFA_ALREADY_ENABLED,
          'TOTP MFA is already enabled',
        );
      }

      const now = new Date().toISOString();
      target.enabled = true;
      target.verifiedAt = now;
      target.lastUsedStep = input.matchedStep;
      target.updatedAt = now;

      for (const code of backupCodesById.values()) {
        if (code.userId === input.userId && code.usedAt === null && code.revokedAt === null) {
          code.revokedAt = now;
        }
      }

      for (const codeHash of input.backupCodeHashes) {
        const stored: StoredBackupCode = {
          id: crypto.randomUUID(),
          userId: input.userId,
          codeHash,
          usedAt: null,
          revokedAt: null,
          createdAt: now,
        };
        backupCodesById.set(stored.id, stored);
      }

      state.appendAuditLog(input.userId, 'MFA_TOTP_ENABLED', input.ipHash);
    },

    async recordTotpStepUsed(input): Promise<boolean> {
      for (const m of mfaMethodsById.values()) {
        if (
          m.userId === input.userId &&
          m.type === 'totp' &&
          m.enabled &&
          m.revokedAt === null
        ) {
          if (m.lastUsedStep !== null && m.lastUsedStep >= input.matchedStep) {
            return false;
          }
          m.lastUsedStep = input.matchedStep;
          m.updatedAt = new Date().toISOString();
          return true;
        }
      }
      return false;
    },

    async disableMfaMethod(input): Promise<boolean> {
      const now = new Date().toISOString();
      let found: StoredMfaMethod | undefined;
      for (const m of mfaMethodsById.values()) {
        if (m.userId === input.userId && m.type === input.type && m.revokedAt === null) {
          found = m;
          break;
        }
      }
      if (found === undefined) {
        return false;
      }

      found.enabled = false;
      found.revokedAt = now;
      found.updatedAt = now;

      if (input.type === 'totp') {
        for (const code of backupCodesById.values()) {
          if (code.userId === input.userId && code.usedAt === null && code.revokedAt === null) {
            code.revokedAt = now;
          }
        }
        state.appendAuditLog(input.userId, 'MFA_TOTP_DISABLED', input.ipHash);
      }

      return true;
    },

    async replaceBackupCodes(input): Promise<void> {
      if (!state.usersById.has(input.userId)) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const now = new Date().toISOString();
      for (const code of backupCodesById.values()) {
        if (code.userId === input.userId && code.usedAt === null && code.revokedAt === null) {
          code.revokedAt = now;
        }
      }

      for (const codeHash of input.backupCodeHashes) {
        const stored: StoredBackupCode = {
          id: crypto.randomUUID(),
          userId: input.userId,
          codeHash,
          usedAt: null,
          revokedAt: null,
          createdAt: now,
        };
        backupCodesById.set(stored.id, stored);
      }
    },

    async consumeBackupCode(input): Promise<boolean> {
      for (const code of backupCodesById.values()) {
        if (
          code.userId === input.userId &&
          code.usedAt === null &&
          code.revokedAt === null &&
          constantTimeHexEqual(code.codeHash, input.codeHash)
        ) {
          code.usedAt = new Date().toISOString();
          state.appendAuditLog(input.userId, 'MFA_BACKUP_CODE_USED', input.ipHash);
          return true;
        }
      }
      return false;
    },

    async createEmailMfaCode(input): Promise<{ readonly id: string }> {
      const now = new Date().toISOString();
      for (const existing of emailCodesById.values()) {
        if (
          existing.userId === input.userId &&
          existing.purpose === input.purpose &&
          existing.consumedAt === null &&
          existing.revokedAt === null
        ) {
          existing.revokedAt = now;
        }
      }

      emailCodeSeq += 1;
      const stored: StoredEmailCode = {
        id: crypto.randomUUID(),
        seq: emailCodeSeq,
        userId: input.userId,
        codeHash: input.codeHash,
        purpose: input.purpose,
        attemptCount: 0,
        expiresAt: input.expiresAt,
        consumedAt: null,
        revokedAt: null,
        createdAt: now,
      };
      emailCodesById.set(stored.id, stored);
      state.appendAuditLog(input.userId, 'MFA_EMAIL_CODE_SENT', input.ipHash);
      return { id: stored.id };
    },

    async verifyAndConsumeEmailMfaCode(input): Promise<'valid' | 'invalid' | 'locked' | 'expired'> {
      const nowIso = input.nowIso ?? new Date().toISOString();
      const nowMs = new Date(nowIso).getTime();

      let latest: StoredEmailCode | undefined;
      for (const code of emailCodesById.values()) {
        if (
          code.userId !== input.userId ||
          code.purpose !== input.purpose ||
          code.consumedAt !== null ||
          code.revokedAt !== null
        ) {
          continue;
        }
        if (latest === undefined || code.seq > latest.seq) {
          latest = code;
        }
      }

      if (latest === undefined) {
        return 'expired';
      }

      if (new Date(latest.expiresAt).getTime() <= nowMs) {
        latest.revokedAt = nowIso;
        return 'expired';
      }

      if (latest.attemptCount >= input.maxAttempts) {
        latest.revokedAt = nowIso;
        return 'locked';
      }

      if (constantTimeHexEqual(latest.codeHash, input.codeHash)) {
        latest.consumedAt = nowIso;
        return 'valid';
      }

      latest.attemptCount = Math.min(10, latest.attemptCount + 1);
      if (latest.attemptCount >= input.maxAttempts) {
        latest.revokedAt = nowIso;
        return 'locked';
      }
      return 'invalid';
    },

    async enableEmailMfaMethod(input): Promise<void> {
      if (!state.usersById.has(input.userId)) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const now = new Date().toISOString();
      for (const existing of mfaMethodsById.values()) {
        if (existing.userId === input.userId && existing.type === 'email' && existing.revokedAt === null) {
          existing.enabled = true;
          existing.verifiedAt = existing.verifiedAt ?? now;
          existing.updatedAt = now;
          return;
        }
      }

      const created: StoredMfaMethod = {
        id: crypto.randomUUID(),
        userId: input.userId,
        type: 'email',
        secretEncrypted: null,
        enabled: true,
        verifiedAt: now,
        lastUsedStep: null,
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
      };
      mfaMethodsById.set(created.id, created);
    },

    // =========================================================================
    // WebAuthn Challenges & Passkeys (Stage 9.4)
    // =========================================================================
    async createChallenge(input): Promise<{ readonly id: string }> {
      const id = input.id ?? crypto.randomUUID();
      const stored: StoredChallenge = {
        id,
        userId: input.userId,
        challengeHash: input.challengeHash,
        purpose: input.purpose,
        expiresAt: input.expiresAt,
        consumedAt: null,
        createdAt: new Date().toISOString(),
      };
      challengesById.set(id, stored);
      return { id };
    },

    async consumeChallengeById(input): Promise<WebAuthnChallengeRecord | null> {
      const nowIso = input.nowIso ?? new Date().toISOString();
      const row = challengesById.get(input.id);
      if (
        row === undefined ||
        row.purpose !== input.purpose ||
        row.consumedAt !== null ||
        new Date(row.expiresAt).getTime() <= new Date(nowIso).getTime()
      ) {
        return null;
      }

      if (input.expectedUserId === null && row.userId !== null) {
        return null;
      }
      if (typeof input.expectedUserId === 'string' && row.userId !== input.expectedUserId) {
        return null;
      }

      row.consumedAt = nowIso;
      return {
        id: row.id,
        userId: row.userId,
        challengeHash: row.challengeHash,
        purpose: row.purpose,
        expiresAt: row.expiresAt,
      };
    },

    async createPasskey(input): Promise<UserPasskeyRecord> {
      for (const existing of passkeysById.values()) {
        if (existing.revokedAt === null && existing.credentialId === input.credentialId) {
          throw new HttpError(
            409,
            IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
            'Passkey credential is already registered',
          );
        }
      }

      const stored: StoredPasskey = {
        id: crypto.randomUUID(),
        userId: input.userId,
        credentialId: input.credentialId,
        publicKeyPem: input.publicKeyPem,
        publicKeyAlg: input.publicKeyAlg,
        counter: input.counter,
        transports: [...input.transports],
        deviceName: input.deviceName,
        aaguid: input.aaguid,
        backedUp: input.backedUp,
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        revokedAt: null,
      };
      passkeysById.set(stored.id, stored);
      state.appendAuditLog(input.userId, 'PASSKEY_REGISTERED', input.ipHash);
      return toPasskeyRecord(stored);
    },

    async listActivePasskeysByUser(userId: string): Promise<UserPasskeyRecord[]> {
      const items: UserPasskeyRecord[] = [];
      for (const p of passkeysById.values()) {
        if (p.userId === userId && p.revokedAt === null) {
          items.push(toPasskeyRecord(p));
        }
      }
      items.sort((a, b) => {
        if (a.createdAt !== b.createdAt) {
          return b.createdAt.localeCompare(a.createdAt);
        }
        return a.id.localeCompare(b.id);
      });
      return items;
    },

    async findActivePasskeyByCredentialId(credentialId: string): Promise<UserPasskeyRecord | null> {
      for (const p of passkeysById.values()) {
        if (p.revokedAt === null && p.credentialId === credentialId) {
          return toPasskeyRecord(p);
        }
      }
      return null;
    },

    async updatePasskeyCounter(input): Promise<boolean> {
      const p = passkeysById.get(input.passkeyId);
      if (p === undefined || p.revokedAt !== null) {
        return false;
      }
      if (p.counter !== input.expectedPreviousCounter) {
        return false;
      }
      if (
        (input.expectedPreviousCounter > 0 || input.nextCounter > 0) &&
        input.nextCounter <= input.expectedPreviousCounter
      ) {
        return false;
      }

      p.counter = input.nextCounter;
      p.lastUsedAt = new Date().toISOString();
      return true;
    },

    async revokePasskeyById(input): Promise<boolean> {
      const p = passkeysById.get(input.passkeyId);
      if (p === undefined || p.userId !== input.userId || p.revokedAt !== null) {
        return false;
      }
      p.revokedAt = new Date().toISOString();
      state.appendAuditLog(input.userId, 'PASSKEY_REMOVED', input.ipHash);
      return true;
    },
  };
}
