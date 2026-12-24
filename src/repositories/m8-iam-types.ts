import type { Request, Response } from 'express';
import type { SecurityAuditAction } from './m4-types';
import type { RegisterUserResult, UserRecord } from './types';

export const REFRESH_COOKIE_NAME = 'qg_refresh_token' as const;
export const OAUTH_PROVIDERS = ['google', 'apple'] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export type MfaMethodType = 'totp' | 'email';
export type MfaChallengeMethod = 'totp' | 'email' | 'backup_code';
export type EmailMfaPurpose = 'login_mfa' | 'step_up' | 'enable_email_mfa';
export type WebAuthnChallengePurpose =
  | 'passkey_register'
  | 'passkey_login'
  | 'passkey_step_up'
  | 'mfa_login_challenge';
export type SessionRevokeReason =
  | 'ROTATED'
  | 'USER_REVOKED'
  | 'LOGOUT'
  | 'LOGOUT_ALL'
  | 'TOKEN_REUSE'
  | 'PASSWORD_CHANGED'
  | 'EXPIRED';

export interface UserSessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly tokenFamilyId: string;
  readonly deviceInfo: string;
  readonly deviceFingerprintHash: string | null;
  readonly ipAddress: string | null; // anonymized /24 or /48
  readonly stepUpVerifiedAt: string | null;
  readonly lastUsedAt: string;
  readonly revokedAt: string | null;
  readonly revokeReason: SessionRevokeReason | null;
  readonly expiresAt: string;
  readonly createdAt: string;
}

export interface UserIdentityRecord {
  readonly id: string;
  readonly userId: string;
  readonly provider: OAuthProvider;
  readonly providerUserId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly createdAt: string;
}

export interface UserMfaMethodRecord {
  readonly id: string;
  readonly userId: string;
  readonly type: MfaMethodType;
  readonly secretEncrypted: string | null;
  readonly enabled: boolean;
  readonly verifiedAt: string | null;
  readonly lastUsedStep: number | null;
  readonly createdAt: string;
}

export interface UserPasskeyRecord {
  readonly id: string;
  readonly userId: string;
  readonly credentialId: string;
  readonly publicKeyPem: string;
  readonly publicKeyAlg: -7 | -257;
  readonly counter: number;
  readonly transports: readonly string[];
  readonly deviceName: string;
  readonly aaguid: string | null;
  readonly backedUp: boolean;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

export interface OAuthPkceStateRecord {
  readonly id: string;
  readonly provider: OAuthProvider;
  readonly nonceHash: string;
  readonly codeVerifierEncrypted: string;
  readonly redirectUri: string;
  readonly flowType: 'login' | 'link';
  readonly initiatingUserId: string | null;
  readonly expiresAt: string;
}

export interface WebAuthnChallengeRecord {
  readonly id: string;
  readonly userId: string | null;
  readonly challengeHash: string;
  readonly purpose: WebAuthnChallengePurpose;
  readonly expiresAt: string;
}

export type RotateRefreshSessionResult =
  | {
      readonly status: 'rotated';
      readonly session: UserSessionRecord;
      readonly user: { readonly id: string; readonly tokenVersion: number };
    }
  | { readonly status: 'reused'; readonly userId: string; readonly tokenFamilyId: string }
  | { readonly status: 'expired' }
  | { readonly status: 'not_found' };

export interface NewDeviceLoginAlertEvent {
  readonly userId: string;
  readonly email: string;
  readonly deviceInfo: string;
  readonly approxIp: string | null;
  readonly occurredAt: string;
}

export type SecurityAlertHook = (event: NewDeviceLoginAlertEvent) => void | Promise<void>;

export interface MfaEmailDispatchEvent {
  readonly userId: string;
  readonly email: string;
  readonly code: string;
  readonly purpose: EmailMfaPurpose;
  readonly expiresInSeconds: number;
}

export type MfaEmailSender = (event: MfaEmailDispatchEvent) => void | Promise<void>;

export interface IssuedAuthSession {
  readonly accessToken: string;
  readonly expiresIn: number;
  readonly session: UserSessionRecord;
  readonly isNewDevice: boolean;
}

/**
 * Shared session-issuance callback wired into auth, OAuth, MFA, and Passkeys routers
 * so Stages 9.2, 9.3, and 9.4 remain decoupled with zero file conflicts.
 */
export type IssueAuthSessionFn = (
  req: Request,
  res: Response,
  input: {
    readonly userId: string;
    readonly email: string;
    readonly tokenVersion: number;
    readonly stepUpVerifiedAtSeconds?: number;
  },
) => Promise<IssuedAuthSession>;

export interface MfaChallengeIssuedResult {
  readonly mfa_required: true;
  readonly error: 'MFA_REQUIRED';
  readonly mfa_challenge_token: string;
  readonly expires_in: number;
  readonly available_methods: readonly MfaChallengeMethod[];
}

export type IssueMfaChallengeFn = (input: {
  readonly userId: string;
  readonly tokenVersion: number;
  readonly availableMethods: readonly MfaChallengeMethod[];
}) => Promise<MfaChallengeIssuedResult>;

export interface IamRepository {
  // --- Audit & User Lookups ---
  appendAuditLog(input: {
    readonly userId: string;
    readonly action: SecurityAuditAction;
    readonly ipHash: string | null;
  }): Promise<void>;
  findUserById(userId: string): Promise<UserRecord | null>;

  // --- Sessions & Refresh Rotation (Stage 9.2) ---
  /** Creates a new session row, detects unseen device fingerprint, and logs `SESSION_CREATED`. */
  createSession(input: {
    readonly userId: string;
    readonly tokenFamilyId: string;
    readonly refreshTokenHash: string;
    readonly deviceInfo: string;
    readonly deviceFingerprintHash: string | null;
    readonly ipAddress: string | null;
    readonly ipHash: string | null;
    readonly stepUpVerifiedAt: string | null;
    readonly expiresAt: string;
  }): Promise<{ readonly session: UserSessionRecord; readonly isNewDevice: boolean }>;

  findActiveSessionById(
    sessionId: string,
    userId: string,
    nowIso?: string,
  ): Promise<UserSessionRecord | null>;

  listActiveSessions(userId: string, nowIso?: string): Promise<UserSessionRecord[]>;

  /**
   * Atomically rotates a refresh session or commits full `token_family_id` revocation
   * (`TOKEN_REUSE_DETECTED`) when an already-revoked refresh token is replayed.
   * Logs `SESSION_REFRESHED` on normal rotation and `TOKEN_REUSE_DETECTED` on reuse.
   */
  rotateSessionByRefreshHash(input: {
    readonly currentRefreshTokenHash: string;
    readonly nextRefreshTokenHash: string;
    readonly deviceInfo: string;
    readonly deviceFingerprintHash: string | null;
    readonly ipAddress: string | null;
    readonly ipHash: string | null;
    readonly nextExpiresAt: string;
    readonly nowIso?: string;
  }): Promise<RotateRefreshSessionResult>;

  /** Updates `step_up_verified_at` on an active session and logs `STEP_UP_VERIFIED`. */
  updateSessionStepUp(input: {
    readonly sessionId: string;
    readonly userId: string;
    readonly verifiedAtIso: string;
    readonly ipHash: string | null;
  }): Promise<boolean>;

  /** Soft-revokes a single user-owned active session and logs `SESSION_REVOKED`. */
  revokeSessionById(input: {
    readonly sessionId: string;
    readonly userId: string;
    readonly reason: SessionRevokeReason;
    readonly ipHash: string | null;
  }): Promise<boolean>;

  /** Soft-revokes all user sessions (optionally keeping one), optionally bumps `token_version`, and logs `SESSION_REVOKED`. */
  revokeAllUserSessions(input: {
    readonly userId: string;
    readonly exceptSessionId?: string | null;
    readonly reason: SessionRevokeReason;
    readonly bumpTokenVersion: boolean;
    readonly ipHash: string | null;
  }): Promise<{ readonly revokedCount: number; readonly tokenVersion: number }>;

  // --- OAuth 2.0 / OIDC & Account Linking (Stage 9.3) ---
  createOAuthPkceState(input: {
    readonly provider: OAuthProvider;
    readonly stateHash: string;
    readonly nonceHash: string;
    readonly codeVerifierEncrypted: string;
    readonly redirectUri: string;
    readonly flowType: 'login' | 'link';
    readonly initiatingUserId: string | null;
    readonly expiresAt: string;
  }): Promise<{ readonly id: string }>;

  consumeOAuthPkceState(input: {
    readonly provider: OAuthProvider;
    readonly stateHash: string;
    readonly flowType: 'login' | 'link';
    readonly expectedUserId?: string | null;
    readonly nowIso?: string;
  }): Promise<OAuthPkceStateRecord | null>;

  findActiveIdentityByProviderSubject(
    provider: OAuthProvider,
    providerUserId: string,
  ): Promise<UserIdentityRecord | null>;

  listActiveIdentitiesByUser(userId: string): Promise<UserIdentityRecord[]>;

  /** Creates passwordless OAuth user + Personal HQ + identity, logging `OAUTH_LOGIN`. */
  registerOAuthUserWithPersonalWorkspace(input: {
    readonly provider: OAuthProvider;
    readonly providerUserId: string;
    readonly email: string;
    readonly emailVerified: boolean;
    readonly displayName: string;
    readonly allowPublicRegistration: boolean;
    readonly ipHash: string | null;
  }): Promise<RegisterUserResult & { readonly identity: UserIdentityRecord }>;

  /** Links OAuth identity to authenticated user, logging `OAUTH_LINKED`. */
  linkOAuthIdentity(input: {
    readonly userId: string;
    readonly provider: OAuthProvider;
    readonly providerUserId: string;
    readonly email: string;
    readonly emailVerified: boolean;
    readonly ipHash: string | null;
  }): Promise<UserIdentityRecord>;

  /** Soft-revokes OAuth identity while protecting the user's last primary login method, logging `OAUTH_UNLINKED`. */
  unlinkOAuthIdentity(input: {
    readonly userId: string;
    readonly provider: OAuthProvider;
    readonly ipHash: string | null;
  }): Promise<{ readonly unlinked: true }>;

  // --- MFA: TOTP, Backup Codes & Email Codes (Stage 9.4) ---
  getMfaOverview(userId: string): Promise<{
    readonly totpEnabled: boolean;
    readonly emailEnabled: boolean;
    readonly backupCodesRemaining: number;
    readonly totpVerifiedAt: string | null;
    readonly availableMethods: readonly MfaChallengeMethod[];
  }>;

  getActiveMfaMethod(userId: string, type: MfaMethodType): Promise<UserMfaMethodRecord | null>;

  upsertPendingTotpMethod(input: {
    readonly userId: string;
    readonly secretEncrypted: string;
  }): Promise<UserMfaMethodRecord>;

  /** Activates pending TOTP, replaces backup codes, and logs `MFA_TOTP_ENABLED`. */
  activateTotpAndReplaceBackupCodes(input: {
    readonly userId: string;
    readonly matchedStep: number;
    readonly backupCodeHashes: readonly string[];
    readonly ipHash: string | null;
  }): Promise<void>;

  recordTotpStepUsed(input: {
    readonly userId: string;
    readonly matchedStep: number;
  }): Promise<boolean>;

  /** Soft-revokes MFA method (and unused backup codes + `MFA_TOTP_DISABLED` audit log when `type === 'totp'`). */
  disableMfaMethod(input: {
    readonly userId: string;
    readonly type: MfaMethodType;
    readonly ipHash: string | null;
  }): Promise<boolean>;

  replaceBackupCodes(input: {
    readonly userId: string;
    readonly backupCodeHashes: readonly string[];
    readonly ipHash: string | null;
  }): Promise<void>;

  /** Atomically consumes an unused backup code and logs `MFA_BACKUP_CODE_USED`. */
  consumeBackupCode(input: {
    readonly userId: string;
    readonly codeHash: string;
    readonly ipHash: string | null;
  }): Promise<boolean>;

  /** Soft-revokes older active email codes for `(userId, purpose)`, inserts new code, and logs `MFA_EMAIL_CODE_SENT`. */
  createEmailMfaCode(input: {
    readonly userId: string;
    readonly codeHash: string;
    readonly purpose: EmailMfaPurpose;
    readonly expiresAt: string;
    readonly ipHash: string | null;
  }): Promise<{ readonly id: string }>;

  verifyAndConsumeEmailMfaCode(input: {
    readonly userId: string;
    readonly purpose: EmailMfaPurpose;
    readonly codeHash: string;
    readonly maxAttempts: number;
    readonly nowIso?: string;
  }): Promise<'valid' | 'invalid' | 'locked' | 'expired'>;

  enableEmailMfaMethod(input: {
    readonly userId: string;
    readonly ipHash: string | null;
  }): Promise<void>;

  // --- WebAuthn Challenges & Passkeys (Stage 9.4) ---
  createChallenge(input: {
    readonly id?: string;
    readonly userId: string | null;
    readonly challengeHash: string;
    readonly purpose: WebAuthnChallengePurpose;
    readonly expiresAt: string;
  }): Promise<{ readonly id: string }>;

  consumeChallengeById(input: {
    readonly id: string;
    readonly purpose: WebAuthnChallengePurpose;
    readonly expectedUserId?: string | null;
    readonly nowIso?: string;
  }): Promise<WebAuthnChallengeRecord | null>;

  /** Registers WebAuthn passkey and logs `PASSKEY_REGISTERED`. */
  createPasskey(input: {
    readonly userId: string;
    readonly credentialId: string;
    readonly publicKeyPem: string;
    readonly publicKeyAlg: -7 | -257;
    readonly counter: number;
    readonly transports: readonly string[];
    readonly deviceName: string;
    readonly aaguid: string | null;
    readonly backedUp: boolean;
    readonly ipHash: string | null;
  }): Promise<UserPasskeyRecord>;

  listActivePasskeysByUser(userId: string): Promise<UserPasskeyRecord[]>;

  findActivePasskeyByCredentialId(credentialId: string): Promise<UserPasskeyRecord | null>;

  updatePasskeyCounter(input: {
    readonly passkeyId: string;
    readonly expectedPreviousCounter: number;
    readonly nextCounter: number;
  }): Promise<boolean>;

  /** Soft-revokes a user-owned passkey and logs `PASSKEY_REMOVED`. */
  revokePasskeyById(input: {
    readonly passkeyId: string;
    readonly userId: string;
    readonly ipHash: string | null;
  }): Promise<boolean>;
}
