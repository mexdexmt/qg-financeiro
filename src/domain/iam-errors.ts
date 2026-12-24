import type { RateLimitRule } from '../middleware/rate-limit';

export const IAM_ERROR_CODES = {
  // Canonical Stage 9 semantic error codes (i18n-mapped on frontend)
  MFA_REQUIRED: 'MFA_REQUIRED',
  STEP_UP_REQUIRED: 'STEP_UP_REQUIRED',
  INVALID_MFA_CODE: 'INVALID_MFA_CODE',
  TOKEN_REUSE_DETECTED: 'TOKEN_REUSE_DETECTED',
  OAUTH_EMAIL_NOT_VERIFIED: 'OAUTH_EMAIL_NOT_VERIFIED',
  ACCOUNT_LINK_REQUIRED: 'ACCOUNT_LINK_REQUIRED',
  PASSKEY_VERIFICATION_FAILED: 'PASSKEY_VERIFICATION_FAILED',
  LAST_AUTH_METHOD_PROTECTED: 'LAST_AUTH_METHOD_PROTECTED',
  // Supporting IAM domain error codes
  INVALID_REFRESH_TOKEN: 'INVALID_REFRESH_TOKEN',
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  INVALID_OAUTH_STATE: 'INVALID_OAUTH_STATE',
  OAUTH_PROVIDER_NOT_SUPPORTED: 'OAUTH_PROVIDER_NOT_SUPPORTED',
  OAUTH_PROVIDER_UNAVAILABLE: 'OAUTH_PROVIDER_UNAVAILABLE',
  OAUTH_IDENTITY_ALREADY_LINKED: 'OAUTH_IDENTITY_ALREADY_LINKED',
  OAUTH_IDENTITY_NOT_FOUND: 'OAUTH_IDENTITY_NOT_FOUND',
  MFA_ALREADY_ENABLED: 'MFA_ALREADY_ENABLED',
  MFA_NOT_ENABLED: 'MFA_NOT_ENABLED',
  MFA_CHALLENGE_EXPIRED: 'MFA_CHALLENGE_EXPIRED',
  PASSKEY_NOT_FOUND: 'PASSKEY_NOT_FOUND',
  PASSKEY_CHALLENGE_EXPIRED: 'PASSKEY_CHALLENGE_EXPIRED',
} as const;

export type IamErrorCode = (typeof IAM_ERROR_CODES)[keyof typeof IAM_ERROR_CODES];

export const IAM_REFRESH_TTL_SECONDS_DEFAULT = 2_592_000; // 30 days
export const IAM_REFRESH_TTL_SECONDS_MIN = 300; // 5 minutes
export const IAM_REFRESH_TTL_SECONDS_MAX = 7_776_000; // 90 days

export const IAM_STEP_UP_MAX_AGE_SECONDS_DEFAULT = 300; // 5 minutes
export const IAM_STEP_UP_MAX_AGE_SECONDS_MIN = 30;
export const IAM_STEP_UP_MAX_AGE_SECONDS_MAX = 1_800; // 30 minutes

export const IAM_MFA_CHALLENGE_TTL_SECONDS = 300; // 5 minutes
export const IAM_EMAIL_MFA_CODE_TTL_SECONDS = 300; // 5 minutes
export const IAM_EMAIL_MFA_MAX_ATTEMPTS = 5;
export const IAM_OAUTH_STATE_TTL_SECONDS = 600; // 10 minutes
export const IAM_WEBAUTHN_CHALLENGE_TTL_SECONDS = 300; // 5 minutes
export const IAM_BACKUP_CODES_COUNT = 8;

export interface IamRateLimitSettings {
  readonly refreshIp: RateLimitRule;
  readonly stepUpUser: RateLimitRule;
  readonly stepUpIp: RateLimitRule;
  readonly oauthStartIp: RateLimitRule;
  readonly oauthCallbackIp: RateLimitRule;
  readonly mfaVerifyUser: RateLimitRule;
  readonly mfaVerifyIp: RateLimitRule;
  readonly mfaEmailSendUser: RateLimitRule;
  readonly mfaEmailSendIp: RateLimitRule;
  readonly mfaEmailVerifyUser: RateLimitRule;
  readonly mfaEmailVerifyIp: RateLimitRule;
  readonly passkeyOptionsIp: RateLimitRule;
  readonly passkeyVerifyIp: RateLimitRule;
}

export type IamRateLimitOverrides = {
  readonly [K in keyof IamRateLimitSettings]?: Partial<RateLimitRule>;
};

export const DEFAULT_IAM_RATE_LIMITS: IamRateLimitSettings = {
  refreshIp: { maxRequests: 30, windowMs: 15 * 60 * 1_000 },
  stepUpUser: { maxRequests: 10, windowMs: 15 * 60 * 1_000 },
  stepUpIp: { maxRequests: 20, windowMs: 15 * 60 * 1_000 },
  oauthStartIp: { maxRequests: 30, windowMs: 15 * 60 * 1_000 },
  oauthCallbackIp: { maxRequests: 20, windowMs: 15 * 60 * 1_000 },
  mfaVerifyUser: { maxRequests: 10, windowMs: 15 * 60 * 1_000 },
  mfaVerifyIp: { maxRequests: 15, windowMs: 15 * 60 * 1_000 },
  mfaEmailSendUser: { maxRequests: 5, windowMs: 15 * 60 * 1_000 },
  mfaEmailSendIp: { maxRequests: 10, windowMs: 15 * 60 * 1_000 },
  mfaEmailVerifyUser: { maxRequests: 5, windowMs: 15 * 60 * 1_000 },
  mfaEmailVerifyIp: { maxRequests: 10, windowMs: 15 * 60 * 1_000 },
  passkeyOptionsIp: { maxRequests: 30, windowMs: 15 * 60 * 1_000 },
  passkeyVerifyIp: { maxRequests: 20, windowMs: 15 * 60 * 1_000 },
};

export function resolveIamRateLimitSettings(
  overrides?: IamRateLimitOverrides,
): IamRateLimitSettings {
  return {
    refreshIp: { ...DEFAULT_IAM_RATE_LIMITS.refreshIp, ...overrides?.refreshIp },
    stepUpUser: { ...DEFAULT_IAM_RATE_LIMITS.stepUpUser, ...overrides?.stepUpUser },
    stepUpIp: { ...DEFAULT_IAM_RATE_LIMITS.stepUpIp, ...overrides?.stepUpIp },
    oauthStartIp: { ...DEFAULT_IAM_RATE_LIMITS.oauthStartIp, ...overrides?.oauthStartIp },
    oauthCallbackIp: { ...DEFAULT_IAM_RATE_LIMITS.oauthCallbackIp, ...overrides?.oauthCallbackIp },
    mfaVerifyUser: { ...DEFAULT_IAM_RATE_LIMITS.mfaVerifyUser, ...overrides?.mfaVerifyUser },
    mfaVerifyIp: { ...DEFAULT_IAM_RATE_LIMITS.mfaVerifyIp, ...overrides?.mfaVerifyIp },
    mfaEmailSendUser: {
      ...DEFAULT_IAM_RATE_LIMITS.mfaEmailSendUser,
      ...overrides?.mfaEmailSendUser,
    },
    mfaEmailSendIp: { ...DEFAULT_IAM_RATE_LIMITS.mfaEmailSendIp, ...overrides?.mfaEmailSendIp },
    mfaEmailVerifyUser: {
      ...DEFAULT_IAM_RATE_LIMITS.mfaEmailVerifyUser,
      ...overrides?.mfaEmailVerifyUser,
    },
    mfaEmailVerifyIp: {
      ...DEFAULT_IAM_RATE_LIMITS.mfaEmailVerifyIp,
      ...overrides?.mfaEmailVerifyIp,
    },
    passkeyOptionsIp: {
      ...DEFAULT_IAM_RATE_LIMITS.passkeyOptionsIp,
      ...overrides?.passkeyOptionsIp,
    },
    passkeyVerifyIp: { ...DEFAULT_IAM_RATE_LIMITS.passkeyVerifyIp, ...overrides?.passkeyVerifyIp },
  };
}
