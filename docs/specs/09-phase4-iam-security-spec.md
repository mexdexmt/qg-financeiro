# QG Financeiro — Specification 09: Phase 4 (Stage 9) — Enterprise Banking IAM Architecture (Sessions, Refresh Rotation, Step-Up Auth, OAuth/OIDC, 2FA TOTP/Email/Backup & WebAuthn Passkeys)

- **Status:** Canonical (Phase 4 / Stage 9 Kickoff — 100% Strictly Additive Parallel Execution Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Stage 9.1 (`iam-foundation`), Stage 9.2 (`sessions-step-up`), Stage 9.3 (`oauth-oidc`), Stage 9.4 (`mfa-passkeys`), Stage 9.5 (`frontend-iam`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` through `docs/specs/08-phase3c-ux-polish-theme-notes-accounts-spec.md`
  - `db/migrations/001_initial_schema.sql` through `db/migrations/009_phase3c_theme_notes_format_and_account_pockets.sql`
- **Compatibility Guarantee:** Phase 4 is **100% strictly additive** — ZERO breaking changes to any of the 58 existing M0–Phase 3C endpoints, tables, migrations, domain contracts, or 357 existing automated tests.

---

## Non-Negotiable Phase 4 IAM Axioms

1. **Zero-Regression Auth Compatibility:** Existing `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `PATCH /api/v1/auth/password`, and `DELETE /api/v1/families/:workspaceId/leave` MUST preserve exact existing HTTP status codes and response contracts for all users without MFA enabled. Fresh `/register` and `/login` sessions immediately record `step_up_verified_at = now()` (`suat` JWT claim) so immediate sensitive operations within `300s` pass without regression while stale sessions (`> 300s`) deterministically receive `403 STEP_UP_REQUIRED`.
2. **Least-Privilege `qg_app` (Zero `DELETE` Across Entire Database):** Every new IAM table in Migration `010` grants `SELECT, INSERT, UPDATE` ONLY to `qg_app` — ZERO `DELETE` and ZERO `TRUNCATE`. Revocations, unlinks, and single-use challenge consumptions use explicit `revoked_at` / `consumed_at` / `used_at` timestamps. Immutable ledger tables (`ledger_transactions`, `ledger_entries`) and append-only `security_audit_logs` remain untouched (`SELECT, INSERT` ONLY; never locked with `FOR UPDATE`).
3. **Zero-Dependency Core Cryptography (`node:crypto`):** AES-256-GCM authenticated encryption (with HKDF-SHA256 domain-separated subkeys and per-record AAD), peppered HMAC-SHA256 secret hashing, RFC 6238/4226 TOTP, OAuth 2.0 PKCE (`S256`) + OIDC RS256/ES256 JWKS verification, and W3C WebAuthn Level 2 (`ES256` / `RS256`) verification are implemented cleanly on native Node.js 22 `node:crypto` — ZERO new runtime npm packages, ZERO third-party CVE surface.
4. **Fail-Closed Production Secret Policy:** `IAM_ENCRYPTION_KEY` (32 bytes decoded from hex or base64/base64url) is strictly required in `NODE_ENV=production` and validated against weak/placeholder patterns in `src/config/env.ts`; non-production environments fall back deterministically to a safe dev/test-only key rejected in production.
5. **Anti-Account-Takeover & Anti-Replay Enforcement:**
   - Refresh token reuse revokes the **entire** `token_family_id` atomically **before** returning `401 TOKEN_REUSE_DETECTED`.
   - OAuth providers with `email_verified !== true` are rejected (`403 OAUTH_EMAIL_NOT_VERIFIED`); existing local emails are **never** silently auto-linked (`409 ACCOUNT_LINK_REQUIRED`); unlinking the last primary login method is blocked (`422 LAST_AUTH_METHOD_PROTECTED`).
   - TOTP prevents same-step replay via monotonic `last_used_step`; backup codes and email magic codes are single-use; WebAuthn enforces `origin`, `rpId`, single-use `challenge`, and strict `signCount` anti-replay monotonicity.
6. **Brand & i18n Integrity (Zero Legacy Green UI):** All frontend IAM flows honor QG Bank's palette (`#F9FAFC`, `#FFFFFF`, `#111317`, `#FF5500`, soft orange `#FFF0E6` / `--accent-soft`), Light & Dark mode parity, keyboard accessibility (`Esc`, `Tab`), and 100% `pt-BR` / `en-US` dictionary coverage with zero hardcoded UI strings.

---

## 1. Backward Compatibility & Zero-Regression Locks (M1–Phase 3C)

| Existing Endpoint | Existing Contract Preserved | Additive Phase 4 Behavior |
|---|---|---|
| `POST /api/v1/auth/register` | `201` `{ access_token, token_type: 'Bearer', expires_in, user, default_workspace }` | Creates `user_sessions` row (`step_up_verified_at = now()`), includes `sid` + `suat` in JWT, sets `HttpOnly` `qg_refresh_token` cookie, logs `SESSION_CREATED`. |
| `POST /api/v1/auth/login` (No MFA) | `200` `{ access_token, token_type: 'Bearer', expires_in, user }` | Creates `user_sessions` row (`step_up_verified_at = now()`), includes `sid` + `suat` in JWT, sets `HttpOnly` `qg_refresh_token` cookie, checks new device fingerprint (`NEW_DEVICE_LOGIN_ALERT`), logs `SESSION_CREATED`. |
| `POST /api/v1/auth/login` (MFA Enabled) | N/A (new state; zero existing users have MFA enabled) | Returns canonical **`200`** `{ mfa_required: true, error: 'MFA_REQUIRED', mfa_challenge_token, expires_in: 300, available_methods }`. Does NOT create a session or set refresh cookie until MFA succeeds. |
| `POST /api/v1/auth/login` (Passwordless OAuth User) | `401 INVALID_CREDENTIALS` | When `user.passwordHash === null`, runs `verifyDummyPassword(payload.password)` to equalize timing and throws `401 INVALID_CREDENTIALS`. |
| `POST /api/v1/auth/logout` | `200 { logged_out: true }`, bumps `users.token_version`, logs `LOGOUT` | Also soft-revokes current `user_sessions` row (`revoke_reason = 'LOGOUT'`) and clears `qg_refresh_token` cookie (`Max-Age=0`). |
| `PATCH /api/v1/auth/password` | `200 { access_token, token_type: 'Bearer', expires_in }`, bumps `token_version` | Guarded by `requireStepUp(300)`. Passes seamlessly within 300s of `/register` or `/login`; rejects stale sessions with `403 STEP_UP_REQUIRED`. Rotates session & refresh cookie, revoking other active sessions (`revoke_reason = 'PASSWORD_CHANGED'`). |
| `DELETE /api/v1/families/:workspaceId/leave` | `200 { workspace_id, user_id, status: 'REVOKED' }` | Guarded by `requireStepUp(300)`. Passes within 300s of `/register` or `/login`; rejects stale sessions with `403 STEP_UP_REQUIRED`. |
| Legacy/Unit JWTs without `sid` | `verifyAccessToken()` + `requireAuth` succeed | `sid` and `suat` are **optional** claims. When `sid` is omitted, `requireAuth` falls back strictly to `users.token_version` verification (zero breaking change to existing JWT unit tests). |

### Canonical MFA Challenge Response Schema (`POST /api/v1/auth/login` & `POST /api/v1/auth/oauth/:provider/callback`)

When an authenticating user has at least one active enabled MFA method (`totp` or `email`), the endpoint MUST return **HTTP `200 OK`** with the exact JSON envelope:

```json
{
  "mfa_required": true,
  "error": "MFA_REQUIRED",
  "mfa_challenge_token": "v1.<base64url_payload>.<base64url_hmac>",
  "expires_in": 300,
  "available_methods": ["totp", "email", "backup_code"]
}
```

- `available_methods` contains ONLY active methods available to that user in deterministic order: `'totp'` (if TOTP enabled), `'email'` (if email 2FA enabled OR as fallback when TOTP is enabled — configurable; specifically include `'email'` whenever email 2FA is enabled OR whenever TOTP is enabled so users always have the email magic-code fallback specified in Stage 9.4), and `'backup_code'` (if the user has `>= 1` unused, non-revoked backup code).
- `mfa_challenge_token` is signed with the domain-separated `scopedTokenKey` (NOT `JWT_SECRET`) so it can **never** be accepted as a Bearer access token by `requireAuth`, and its `jti` is backed by a single-use row in `public.webauthn_challenges` (`purpose = 'mfa_login_challenge'`).

---

## 2. Stage 9.1 — Foundation Schema, Env, Crypto & Shared Contracts

### 2.1 Database Migration (`db/migrations/010_phase4_iam_foundation.sql`)

Migration `010` MUST be 100% idempotent (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, guarded `DO $$ ... $$` blocks), strictly additive, and leave all M0–Phase 3C tables and ledger triggers intact.

```sql
-- QG Financeiro — Phase 4 (Stage 9.1) Enterprise IAM Foundation Migration
-- Strictly additive & idempotent; zero DELETE privileges on `qg_app` across entire DB.
-- Depends on: 001_initial_schema.sql .. 009_phase3c_theme_notes_format_and_account_pockets.sql

-- ============================================================================
-- 1. USERS: ALLOW NULLABLE password_hash FOR PASSWORDLESS OAUTH-ONLY ACCOUNTS
-- ============================================================================

ALTER TABLE public.users
  ALTER COLUMN password_hash DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_users_password_hash_non_empty'
       AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT chk_users_password_hash_non_empty
      CHECK (password_hash IS NULL OR char_length(password_hash) >= 20);
  END IF;
END
$$;

-- ============================================================================
-- 2. USER IDENTITIES (OAUTH 2.0 / OIDC LINKS — GOOGLE & APPLE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_identities (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  provider          TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
  provider_user_id  TEXT NOT NULL CHECK (char_length(trim(provider_user_id)) BETWEEN 1 AND 255),
  email             TEXT NOT NULL CHECK (
                      email = lower(trim(email)) AND char_length(email) BETWEEN 3 AND 254
                    ),
  email_verified    BOOLEAN NOT NULL DEFAULT false,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at        TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_identities_provider_subject_active
  ON public.user_identities (provider, provider_user_id)
  WHERE revoked_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_identities_user_provider_active
  ON public.user_identities (user_id, provider)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_identities_user_active
  ON public.user_identities (user_id)
  WHERE revoked_at IS NULL;

-- ============================================================================
-- 3. USER MFA METHODS (TOTP AES-256-GCM ENCRYPTED SECRET & EMAIL FALLBACK)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_mfa_methods (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  type              TEXT NOT NULL CHECK (type IN ('totp', 'email')),
  secret_encrypted  TEXT NULL,
  enabled           BOOLEAN NOT NULL DEFAULT false,
  verified_at       TIMESTAMPTZ NULL,
  last_used_step    BIGINT NULL CHECK (last_used_step IS NULL OR last_used_step >= 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at        TIMESTAMPTZ NULL,
  CONSTRAINT chk_user_mfa_methods_totp_secret CHECK (
    (type = 'totp' AND secret_encrypted IS NOT NULL AND char_length(secret_encrypted) >= 20)
    OR (type = 'email' AND secret_encrypted IS NULL)
  ),
  CONSTRAINT chk_user_mfa_methods_enabled_verified CHECK (
    enabled = false OR verified_at IS NOT NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_mfa_methods_user_type_active
  ON public.user_mfa_methods (user_id, type)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_mfa_methods_user_enabled
  ON public.user_mfa_methods (user_id)
  WHERE enabled = true AND revoked_at IS NULL;

-- ============================================================================
-- 4. USER MFA BACKUP CODES (SINGLE-USE PEPPERED HMAC-SHA256 HASHES)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_mfa_backup_codes (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  code_hash   CHAR(64) NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  used_at     TIMESTAMPTZ NULL,
  revoked_at  TIMESTAMPTZ NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_mfa_backup_codes_user_hash_active
  ON public.user_mfa_backup_codes (user_id, code_hash)
  WHERE used_at IS NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_mfa_backup_codes_user_active
  ON public.user_mfa_backup_codes (user_id)
  WHERE used_at IS NULL AND revoked_at IS NULL;

-- ============================================================================
-- 5. USER MFA EMAIL CODES (6-DIGIT 5-MINUTE SINGLE-USE MAGIC CODES)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_mfa_email_codes (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  code_hash      CHAR(64) NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  purpose        TEXT NOT NULL CHECK (purpose IN ('login_mfa', 'step_up', 'enable_email_mfa')),
  attempt_count  SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 10),
  expires_at     TIMESTAMPTZ NOT NULL,
  consumed_at    TIMESTAMPTZ NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_mfa_email_codes_expiry CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_user_mfa_email_codes_user_active
  ON public.user_mfa_email_codes (user_id, purpose, created_at DESC)
  WHERE consumed_at IS NULL;

-- ============================================================================
-- 6. USER PASSKEYS (WEBAUTHN / FIDO2 CREDENTIALS)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_passkeys (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  credential_id   TEXT NOT NULL CHECK (char_length(credential_id) BETWEEN 16 AND 1024),
  public_key      TEXT NOT NULL CHECK (char_length(public_key) BETWEEN 32 AND 4096),
  public_key_alg  SMALLINT NOT NULL CHECK (public_key_alg IN (-7, -257)),
  counter         BIGINT NOT NULL DEFAULT 0 CHECK (counter >= 0 AND counter <= 4294967295),
  transports      TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  device_name     TEXT NOT NULL CHECK (char_length(trim(device_name)) BETWEEN 1 AND 100),
  aaguid          TEXT NULL CHECK (aaguid IS NULL OR char_length(aaguid) <= 64),
  backed_up       BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at    TIMESTAMPTZ NULL,
  revoked_at      TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_passkeys_credential_id_active
  ON public.user_passkeys (credential_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_passkeys_user_active
  ON public.user_passkeys (user_id, created_at DESC)
  WHERE revoked_at IS NULL;

-- ============================================================================
-- 7. USER SESSIONS (REFRESH ROTATION, REUSE DETECTION & STEP-UP TRACKING)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_sessions (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                  UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  token_family_id          UUID NOT NULL,
  refresh_token_hash       CHAR(64) NOT NULL CHECK (refresh_token_hash ~ '^[0-9a-f]{64}$'),
  device_info              TEXT NOT NULL CHECK (char_length(trim(device_info)) BETWEEN 1 AND 200),
  device_fingerprint_hash  CHAR(64) NULL CHECK (
                             device_fingerprint_hash IS NULL
                             OR device_fingerprint_hash ~ '^[0-9a-f]{64}$'
                           ),
  ip_address               TEXT NULL CHECK (ip_address IS NULL OR char_length(ip_address) <= 64),
  ip_hash                  CHAR(64) NULL CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  step_up_verified_at      TIMESTAMPTZ NULL,
  last_used_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  replaced_by_session_id   UUID NULL REFERENCES public.user_sessions (id) ON DELETE SET NULL,
  revoke_reason            TEXT NULL CHECK (
                             revoke_reason IS NULL OR revoke_reason IN (
                               'ROTATED', 'USER_REVOKED', 'LOGOUT', 'LOGOUT_ALL',
                               'TOKEN_REUSE', 'PASSWORD_CHANGED', 'EXPIRED'
                             )
                           ),
  revoked_at               TIMESTAMPTZ NULL,
  expires_at               TIMESTAMPTZ NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_sessions_expiry CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_sessions_refresh_hash
  ON public.user_sessions (refresh_token_hash);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_active
  ON public.user_sessions (user_id, last_used_at DESC)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_sessions_family
  ON public.user_sessions (token_family_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_fingerprint
  ON public.user_sessions (user_id, device_fingerprint_hash)
  WHERE device_fingerprint_hash IS NOT NULL;

-- ============================================================================
-- 8. OAUTH PKCE STATES (SINGLE-USE STATE / NONCE / ENCRYPTED CODE VERIFIER)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.oauth_pkce_states (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider                 TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
  state_hash               CHAR(64) NOT NULL UNIQUE CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  nonce_hash               CHAR(64) NOT NULL CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
  code_verifier_encrypted  TEXT NOT NULL CHECK (char_length(code_verifier_encrypted) >= 20),
  redirect_uri             TEXT NOT NULL CHECK (char_length(redirect_uri) BETWEEN 1 AND 512),
  flow_type                TEXT NOT NULL DEFAULT 'login' CHECK (flow_type IN ('login', 'link')),
  initiating_user_id       UUID NULL REFERENCES public.users (id) ON DELETE CASCADE,
  expires_at               TIMESTAMPTZ NOT NULL,
  consumed_at              TIMESTAMPTZ NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_oauth_pkce_states_expiry CHECK (expires_at > created_at),
  CONSTRAINT chk_oauth_pkce_states_link_user CHECK (
    (flow_type = 'login' AND initiating_user_id IS NULL)
    OR (flow_type = 'link' AND initiating_user_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_oauth_pkce_states_active
  ON public.oauth_pkce_states (provider, expires_at)
  WHERE consumed_at IS NULL;

-- ============================================================================
-- 9. WEBAUTHN & MFA LOGIN CHALLENGES (SINGLE-USE ANTI-REPLAY STORE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.webauthn_challenges (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NULL REFERENCES public.users (id) ON DELETE CASCADE,
  challenge_hash  CHAR(64) NOT NULL UNIQUE CHECK (challenge_hash ~ '^[0-9a-f]{64}$'),
  purpose         TEXT NOT NULL CHECK (
                    purpose IN (
                      'passkey_register',
                      'passkey_login',
                      'passkey_step_up',
                      'mfa_login_challenge'
                    )
                  ),
  expires_at      TIMESTAMPTZ NOT NULL,
  consumed_at     TIMESTAMPTZ NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_webauthn_challenges_expiry CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_user_purpose
  ON public.webauthn_challenges (user_id, purpose, created_at DESC)
  WHERE consumed_at IS NULL;

-- ============================================================================
-- 10. EXTEND SECURITY AUDIT LOGS ACTION CHECK (19 EXISTING + 18 IAM = 37 TOTAL)
-- ============================================================================

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_attribute a
        ON a.attrelid = c.conrelid
       AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'public.security_audit_logs'::regclass
       AND c.contype = 'c'
       AND a.attname = 'action'
       AND c.conname <> 'chk_security_audit_logs_action'
  LOOP
    EXECUTE format('ALTER TABLE public.security_audit_logs DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_security_audit_logs_action'
       AND conrelid = 'public.security_audit_logs'::regclass
  ) THEN
    ALTER TABLE public.security_audit_logs DROP CONSTRAINT chk_security_audit_logs_action;
  END IF;

  ALTER TABLE public.security_audit_logs
    ADD CONSTRAINT chk_security_audit_logs_action
    CHECK (
      action IN (
        -- M4..Phase 3C (19 existing actions)
        'PROFILE_UPDATED',
        'PREFERENCES_UPDATED',
        'PASSWORD_CHANGED',
        'LOGOUT',
        'WORKSPACE_CREATED',
        'WORKSPACE_INVITE_CREATED',
        'WORKSPACE_INVITE_REVOKED',
        'WORKSPACE_INVITE_ACCEPTED',
        'WORKSPACE_MEMBER_UPDATED',
        'WORKSPACE_MEMBER_REVOKED',
        'STATEMENT_IMPORTED',
        'FAMILY_WIZARD_CREATED',
        'LEDGER_METADATA_UPDATED',
        'NOTE_CREATED',
        'NOTE_DELETED',
        'CARD_APPEARANCE_UPDATED',
        'CONTAINMENT_PLAN_UPDATED',
        'CREDIT_EXIT_PLAN_UPDATED',
        'ACCOUNT_UPDATED',
        -- Phase 4 / Stage 9 IAM (18 additive actions)
        'SESSION_CREATED',
        'SESSION_REFRESHED',
        'SESSION_REVOKED',
        'TOKEN_REUSE_DETECTED',
        'NEW_DEVICE_LOGIN_ALERT',
        'STEP_UP_VERIFIED',
        'OAUTH_LINKED',
        'OAUTH_UNLINKED',
        'OAUTH_LOGIN',
        'MFA_TOTP_ENABLED',
        'MFA_TOTP_DISABLED',
        'MFA_CHALLENGE_PASSED',
        'MFA_CHALLENGE_FAILED',
        'MFA_BACKUP_CODE_USED',
        'MFA_EMAIL_CODE_SENT',
        'PASSKEY_REGISTERED',
        'PASSKEY_LOGIN',
        'PASSKEY_REMOVED'
      )
    );
END
$$;

-- ============================================================================
-- 11. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (SELECT/INSERT/UPDATE ONLY)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public.user_identities,
      public.user_mfa_methods,
      public.user_mfa_backup_codes,
      public.user_mfa_email_codes,
      public.user_passkeys,
      public.user_sessions,
      public.oauth_pkce_states,
      public.webauthn_challenges
    TO qg_app;
  END IF;
END
$$;
```

### 2.2 Environment Configuration (`src/config/env.ts` Additive Fields)

Add the following fields to `Env` and `rawEnvSchema`:

```ts
// Additive fields on `Env` in src/config/env.ts
export interface Phase4IamEnv {
  readonly IAM_ENCRYPTION_KEY: string;
  readonly IAM_REFRESH_TTL_SECONDS: number; // default 2_592_000 (30d), range [300, 7_776_000]
  readonly IAM_STEP_UP_MAX_AGE_SECONDS: number; // default 300 (5m), range [30, 1_800]
  readonly IAM_COOKIE_SAMESITE: 'lax' | 'strict'; // default 'lax'
  readonly IAM_COOKIE_DOMAIN: string | undefined;
  readonly WEBAUTHN_RP_ID: string; // default 'localhost' (or hostname of first CORS_ORIGIN)
  readonly WEBAUTHN_RP_NAME: string; // default 'QG Bank'
  readonly WEBAUTHN_ALLOWED_ORIGINS: readonly string[]; // defaults to parsed CORS_ORIGIN list
  readonly OAUTH_GOOGLE_CLIENT_ID: string | undefined;
  readonly OAUTH_GOOGLE_CLIENT_SECRET: string | undefined;
  readonly OAUTH_GOOGLE_REDIRECT_URI: string | undefined;
  readonly OAUTH_APPLE_CLIENT_ID: string | undefined;
  readonly OAUTH_APPLE_TEAM_ID: string | undefined;
  readonly OAUTH_APPLE_KEY_ID: string | undefined;
  readonly OAUTH_APPLE_PRIVATE_KEY: string | undefined;
  readonly OAUTH_APPLE_REDIRECT_URI: string | undefined;
}
```

**Fail-Closed Validation Rules:**
- `parseIamEncryptionKey(raw: string): Buffer | null`: accepts either 64 hex chars (`32` bytes) OR base64/base64url decoding strictly to `32` bytes (`Buffer.length === 32`).
- In `NODE_ENV=production`:
  - `IAM_ENCRYPTION_KEY` MUST be explicitly provided, decode to exactly 32 bytes, NOT contain placeholder markers (`change_me`, `dev_only`, `test_only`, `example`, etc.), NOT equal the dev fallback, and have `>= 12` unique characters.
  - `WEBAUTHN_ALLOWED_ORIGINS` MUST pass the exact same non-wildcard `http(s)` origin check as `CORS_ORIGIN`.
  - If `OAUTH_GOOGLE_CLIENT_ID` is provided, `OAUTH_GOOGLE_CLIENT_SECRET` and `OAUTH_GOOGLE_REDIRECT_URI` MUST also be provided (same fail-closed completeness check for Apple).
- In `NODE_ENV !== 'production'`, `IAM_ENCRYPTION_KEY` falls back to a deterministic 64-hex dev/test-only constant (`DEV_DEFAULT_IAM_ENCRYPTION_KEY`) so all existing tests run without extra setup.

### 2.3 Semantic Error Codes & IAM Rate-Limit Defaults (`src/domain/iam-errors.ts`)

```ts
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
): IamRateLimitSettings;
```

### 2.4 Cryptographic Service Contract (`src/security/crypto.service.ts`)

Pure Node `node:crypto` module using **HKDF-SHA256** (`crypto.hkdfSync`) to derive three strictly isolated 32-byte subkeys from `IAM_ENCRYPTION_KEY`:
- `encKey` (`info = 'aes-256-gcm-encryption'`) — AES-256-GCM symmetric authenticated encryption.
- `pepperKey` (`info = 'hmac-sha256-token-pepper'`) — peppered HMAC-SHA256 for refresh tokens, backup codes, email codes, OAuth state/nonce, and WebAuthn challenges.
- `scopedTokenKey` (`info = 'hmac-sha256-scoped-tokens'`) — signing short-lived `mfa_challenge_token` payloads (strictly isolated from `JWT_SECRET`).

```ts
export type SecretHashDomain =
  | 'refresh_token'
  | 'backup_code'
  | 'email_code'
  | 'oauth_state'
  | 'oauth_nonce'
  | 'webauthn_challenge';

export type ScopedTokenPurpose = 'mfa_challenge';

export interface ScopedChallengeTokenClaims {
  readonly purpose: ScopedTokenPurpose;
  readonly sub: string; // userId (UUID)
  readonly ver: number; // users.token_version snapshot
  readonly jti: string; // challenge UUID stored in webauthn_challenges
  readonly iat: number;
  readonly exp: number;
  readonly methods?: readonly ('totp' | 'email' | 'backup_code')[];
}

export class IamCryptoError extends Error {
  constructor(message: string);
}

export interface IamCryptoService {
  /**
   * Encrypts UTF-8 plaintext with AES-256-GCM (random 12-byte IV, 16-byte tag).
   * Returns `v1:<iv_b64url>:<tag_b64url>:<ciphertext_b64url>`.
   * Optional `aad` (e.g. `totp:${userId}`) prevents cross-user ciphertext transplantation.
   */
  encrypt(plaintext: string, aad?: string): string;

  /**
   * Decrypts `v1:<iv>:<tag>:<ciphertext>` and verifies GCM auth tag + optional `aad`.
   * Throws `IamCryptoError` on any tampering, wrong key, malformed format, or AAD mismatch.
   */
  decrypt(encryptedPayload: string, aad?: string): string;

  /**
   * Computes domain-separated peppered HMAC-SHA256 (64 lowercase hex chars).
   */
  hashSecret(plaintext: string, domain: SecretHashDomain): string;

  /**
   * Constant-time verification (`crypto.timingSafeEqual`) of plaintext against stored 64-hex hash.
   */
  verifyHashedSecret(
    plaintext: string,
    expectedHashHex: string,
    domain: SecretHashDomain,
  ): boolean;

  /**
   * Signs an ephemeral scoped challenge token (`v1.<payload_b64url>.<sig_b64url>`).
   */
  signScopedToken(input: {
    readonly purpose: ScopedTokenPurpose;
    readonly userId: string;
    readonly tokenVersion: number;
    readonly challengeId: string;
    readonly ttlSeconds: number;
    readonly methods?: readonly ('totp' | 'email' | 'backup_code')[];
    readonly nowSeconds?: number;
  }): string;

  /**
   * Verifies signature, format, purpose, and expiration of a scoped challenge token.
   * Throws `IamCryptoError` on failure.
   */
  verifyScopedToken(
    token: string,
    expectedPurpose: ScopedTokenPurpose,
    nowSeconds?: number,
  ): ScopedChallengeTokenClaims;
}

export function parseEncryptionKey(rawKey: string): Buffer;
export function createIamCryptoService(rawKey: string): IamCryptoService;

// Stateless cryptographically secure generators & privacy helpers
export function generateOpaqueToken(byteLength?: number): string; // default 32 bytes -> 43-char b64url
export function generateNumericCode(digits?: number): string; // default 6 digits via crypto.randomInt
export function generateBackupCodes(count?: number): string[]; // default 8 codes, format XXXX-XXXX
export function normalizeBackupCode(raw: string): string; // strips spaces/hyphens, uppercases
export function constantTimeEqualStrings(a: string, b: string): boolean;
export function anonymizeClientIp(rawIp: string | null | undefined): string | null; // IPv4 /24, IPv6 /48
export function formatDeviceInfo(userAgent: string | null | undefined): string; // bounded <= 200 chars
export function computeDeviceFingerprintHash(
  deviceInfo: string,
  approxIp: string | null,
): string;
export function parseCookieHeader(
  cookieHeader: string | undefined,
  cookieName: string,
): string | null;
export function buildRefreshCookieHeader(input: {
  readonly value: string;
  readonly maxAgeSeconds: number;
  readonly secure: boolean;
  readonly sameSite: 'lax' | 'strict';
  readonly domain?: string;
}): string;
export function buildClearRefreshCookieHeader(input: {
  readonly secure: boolean;
  readonly sameSite: 'lax' | 'strict';
  readonly domain?: string;
}): string;
```

### 2.5 IAM Repository Contracts (`src/repositories/m8-iam-types.ts`)

Also widen `src/repositories/types.ts` (`UserRecord.passwordHash: string | null`, `M1Repositories.iam: IamRepository`) and `src/repositories/m4-types.ts` (`UserPasswordRecord.passwordHash: string | null`, plus all 18 new `SecurityAuditAction` union members).

```ts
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

  updateSessionStepUp(input: {
    readonly sessionId: string;
    readonly userId: string;
    readonly verifiedAtIso: string;
    readonly ipHash: string | null;
  }): Promise<boolean>;

  revokeSessionById(input: {
    readonly sessionId: string;
    readonly userId: string;
    readonly reason: SessionRevokeReason;
    readonly ipHash: string | null;
  }): Promise<boolean>;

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

  registerOAuthUserWithPersonalWorkspace(input: {
    readonly provider: OAuthProvider;
    readonly providerUserId: string;
    readonly email: string;
    readonly emailVerified: boolean;
    readonly displayName: string;
    readonly allowPublicRegistration: boolean;
    readonly ipHash: string | null;
  }): Promise<RegisterUserResult & { readonly identity: UserIdentityRecord }>;

  linkOAuthIdentity(input: {
    readonly userId: string;
    readonly provider: OAuthProvider;
    readonly providerUserId: string;
    readonly email: string;
    readonly emailVerified: boolean;
    readonly ipHash: string | null;
  }): Promise<UserIdentityRecord>;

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

  consumeBackupCode(input: {
    readonly userId: string;
    readonly codeHash: string;
    readonly ipHash: string | null;
  }): Promise<boolean>;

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

  revokePasskeyById(input: {
    readonly passkeyId: string;
    readonly userId: string;
    readonly ipHash: string | null;
  }): Promise<boolean>;
}
```

### 2.6 Production Build Exclusion (`tsconfig.build.json` & `.github/workflows/ci.yml`)

Stage 9.1 MUST add `src/repositories/in-memory-m8-iam-repository.ts` to `tsconfig.build.json` `"exclude"` AND assert `test ! -f dist/repositories/in-memory-m8-iam-repository.js` in `.github/workflows/ci.yml` (`QG-SEC-027`).

---

## 3. Stage 9.2 — Sessions, Refresh Token Rotation, Reuse Detection & Step-Up Auth

### 3.1 JWT & Auth Middleware Extensions (`src/security/jwt.ts`, `src/middleware/auth.ts`)

- `AccessTokenClaims` adds optional `readonly sid?: string` (UUID) and `readonly suat?: number` (Unix epoch seconds).
- `SignAccessTokenInput` adds optional `readonly sessionId?: string` and `readonly stepUpVerifiedAt?: number`.
- `verifyAccessToken()` validates `sid` (UUID regex if present) and `suat` (positive safe integer `<= nowSeconds + 60` if present).
- `AuthenticatedUser` (`req.auth`) becomes:
  ```ts
  export interface AuthenticatedUser {
    readonly userId: string;
    readonly tokenVersion: number;
    readonly sessionId: string | null;
    readonly stepUpVerifiedAt: number | null;
  }
  ```
- `createAuthMiddleware()` accepts optional `iamRepo?: IamRepository`:
  - When `claims.sid` is present and `iamRepo` is available, calls `iamRepo.findActiveSessionById(claims.sid, userState.id)`. If `null` (revoked or expired), rejects immediately with `401 UNAUTHORIZED`!
  - Computes `stepUpVerifiedAt`: the latest valid Unix second between `claims.suat` and `session?.stepUpVerifiedAt` (parsed to seconds), or `null` if neither exists.

### 3.2 Step-Up Middleware (`src/middleware/step-up.ts`)

```ts
export function createStepUpMiddleware(maxAgeSeconds?: number): RequestHandler;
```

- Default `maxAgeSeconds = 300` (5 minutes).
- If `!req.auth` → throws `401 UNAUTHORIZED`.
- Computes `nowSeconds = Math.floor(Date.now() / 1_000)`.
- If `req.auth.stepUpVerifiedAt === null` OR `(nowSeconds - req.auth.stepUpVerifiedAt) > maxAgeSeconds`:
  - Throws `new HttpError(403, IAM_ERROR_CODES.STEP_UP_REQUIRED, 'Recent authentication verification is required for this sensitive action')`.
- **Protected Critical Routes (`requireStepUp(300)`):**
  - `PATCH /api/v1/auth/password`
  - `DELETE /api/v1/families/:workspaceId/leave`
  - `DELETE /api/v1/auth/mfa/totp`
  - `DELETE /api/v1/auth/mfa/email`
  - `POST /api/v1/auth/mfa/backup-codes/regenerate`
  - `DELETE /api/v1/auth/passkeys/:id`
  - `POST /api/v1/auth/oauth/:provider/link`
  - `DELETE /api/v1/auth/oauth/:provider/unlink`
  - *(Mandatory for any future `PATCH /api/v1/auth/email` endpoint as well.)*

### 3.3 Session & Step-Up HTTP Endpoints (`src/routes/auth-sessions.ts` & `src/routes/auth.ts`)

| Method & Path | Auth | Rate Limit | Request | Success Response | Error Cases |
|---|---|---|---|---|---|
| `POST /api/v1/auth/refresh` | `HttpOnly` cookie `qg_refresh_token` | `refreshIp` | Empty body `{}` (optional) | `200` `{ access_token, token_type: 'Bearer', expires_in }` + rotated `Set-Cookie` | `401 INVALID_REFRESH_TOKEN` (missing/unknown/expired, clears cookie); **`401 TOKEN_REUSE_DETECTED`** (revoked token replayed → revokes ENTIRE `token_family_id`, logs `TOKEN_REUSE_DETECTED`, clears cookie) |
| `GET /api/v1/auth/sessions` | `requireAuth` | `api` | — | `200` `{ sessions: [{ id, device_info, ip_address, last_used_at, created_at, expires_at, is_current }] }` | `401 UNAUTHORIZED` |
| `DELETE /api/v1/auth/sessions/:id` | `requireAuth` | `api` | Param `:id` (UUID) | `200` `{ revoked: true, session_id }` (clears cookie if `is_current`) | `404 SESSION_NOT_FOUND` (missing or belongs to another user — BOLA safe) |
| `POST /api/v1/auth/logout-all` | `requireAuth` | `api` | `{ except_current?: boolean }` (default `false`) | `200` `{ revoked_count, current_session_kept }` (bumps `token_version` & clears cookie when `except_current === false`) | `401 UNAUTHORIZED` |
| `POST /api/v1/auth/step-up` | `requireAuth` | `stepUpUser` + `stepUpIp` | `{ method: 'password', password }` \| `{ method: 'totp' \| 'backup_code' \| 'email', code }` | `200` `{ step_up_verified: true, step_up_expires_in: 300, access_token, token_type: 'Bearer', expires_in }` | `401 INVALID_CREDENTIALS` / `401 INVALID_MFA_CODE`, `429 RATE_LIMIT_EXCEEDED` |

**Critical Transaction Rule for Token Reuse Detection:**
- `rotateSessionByRefreshHash` MUST **COMMIT** the `token_family_id` revocation and `TOKEN_REUSE_DETECTED` audit log inside `withTransaction` and return `{ status: 'reused', ... }`. The route handler then clears the cookie and responds with `401 TOKEN_REUSE_DETECTED`. Throwing inside `withTransaction` would roll back the security revocation and is strictly forbidden.
- Normal refresh rotation MUST preserve the original session's `step_up_verified_at` (never extending it), so stale sessions expire Step-Up after `300s` even across token refreshes.

**New-Device Login Alert Rule:**
- On `createSession()`, if the user already has `>= 1` prior session row AND zero prior rows match `deviceFingerprintHash`, `isNewDevice = true`.
- The session issuer appends `NEW_DEVICE_LOGIN_ALERT` to `security_audit_logs` and invokes optional `securityAlertHook(event)` inside a non-fatal `try/catch`.

---

## 4. Stage 9.3 — OAuth 2.0 / OIDC (Google & Apple) & Safe Account Linking

### 4.1 Pure OIDC & PKCE Verifier (`src/security/oauth-oidc.ts`)

```ts
import type { OAuthProvider } from '../repositories/m8-iam-types';

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly method: 'S256';
}

export interface VerifiedOidcIdentity {
  readonly provider: OAuthProvider;
  readonly providerUserId: string; // `sub`
  readonly email: string; // lowercased & trimmed
  readonly emailVerified: boolean;
  readonly displayName: string | null;
}

export interface JwkKey {
  readonly kty: 'RSA' | 'EC';
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly n?: string;
  readonly e?: string;
  readonly crv?: string;
  readonly x?: string;
  readonly y?: string;
}

export type JwksResolver = (
  provider: OAuthProvider,
  kid: string | undefined,
) => Promise<readonly JwkKey[]>;

export interface OAuthProviderClient {
  readonly provider: OAuthProvider;
  readonly clientId: string;
  readonly redirectUri: string;
  buildAuthorizationUrl(params: {
    readonly state: string;
    readonly nonce: string;
    readonly codeChallenge: string;
  }): string;
  exchangeCodeForIdToken(params: {
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
  }): Promise<{ readonly idToken: string }>;
  verifyIdToken(params: {
    readonly idToken: string;
    readonly expectedNonce: string;
    readonly nowSeconds?: number;
  }): Promise<VerifiedOidcIdentity>;
}

export function generatePkcePair(): PkcePair;
export function computePkceChallengeS256(codeVerifier: string): string;
export function verifyOidcIdToken(input: {
  readonly provider: OAuthProvider;
  readonly idToken: string;
  readonly expectedAudience: string;
  readonly expectedNonce: string;
  readonly jwks: readonly JwkKey[];
  readonly nowSeconds?: number;
}): VerifiedOidcIdentity;
export function createDefaultOAuthProviders(env: Env): Partial<Record<OAuthProvider, OAuthProviderClient>>;
```

**Strict OIDC Verification Rules:**
- Allowed JWT `alg` values: `'RS256'` and `'ES256'` ONLY (rejects `'none'`, `'HS256'`, etc.).
- Allowed `iss` values:
  - Google: `'https://accounts.google.com'` or `'accounts.google.com'`
  - Apple: `'https://appleid.apple.com'`
- `aud` MUST equal provider's configured `clientId` (supports string or array containing `clientId`).
- `exp` MUST be `> nowSeconds` (60s skew ceiling on `iat`).
- `nonce` MUST constant-time match `expectedNonce`.
- `email_verified`: accepts boolean `true` or Apple string `'true'`; anything else returns `emailVerified: false` and MUST be rejected by routes with `403 OAUTH_EMAIL_NOT_VERIFIED`.

### 4.2 OAuth Endpoints Mounted at `/api/v1/auth/oauth` (`src/routes/auth-oauth.ts`)

| Method & Path | Auth | Rate Limit | Request | Response & Security Rules |
|---|---|---|---|---|
| `GET /api/v1/auth/oauth/:provider/start` | Public (`flow=login`) or `requireAuth` (`flow=link`) | `oauthStartIp` | Query `flow?: 'login' \| 'link'` | `200` `{ provider, authorization_url, state, expires_in: 600 }`. Stores hashed `state`, hashed `nonce`, and AES-256-GCM encrypted PKCE `code_verifier` (AAD `oauth_pkce:${provider}`). |
| `POST /api/v1/auth/oauth/:provider/callback` | Public | `oauthCallbackIp` | `{ code, state, display_name? }` | Atomically consumes `oauth_pkce_states(flow_type='login')`. Rejects unverified email (`403 OAUTH_EMAIL_NOT_VERIFIED`). Existing `(provider, sub)` → logs `OAUTH_LOGIN`, returns `200` MFA challenge if MFA enabled else `200` full session + refresh cookie (`is_new_user: false`). Unknown `(provider, sub)` with existing local `email` → **`409 ACCOUNT_LINK_REQUIRED`** (never auto-links!). Brand-new email → enforces `ALLOW_PUBLIC_REGISTRATION`, creates passwordless user + Personal HQ + identity, returns `201` full session + refresh cookie (`is_new_user: true`). |
| `GET /api/v1/auth/oauth/identities` | `requireAuth` | `api` | — | `200` `{ identities: [{ id, provider, email, email_verified, created_at }], has_password, passkey_count }` |
| `POST /api/v1/auth/oauth/:provider/link` | `requireAuth` + `requireStepUp(300)` | `oauthCallbackIp` | `{ code, state }` | Atomically consumes `oauth_pkce_states(flow_type='link', initiating_user_id=req.auth.userId)`. Rejects unverified email (`403 OAUTH_EMAIL_NOT_VERIFIED`) or identity already linked to another user (`409 OAUTH_IDENTITY_ALREADY_LINKED`). Links provider, logs `OAUTH_LINKED`, returns `201 { identity }`. |
| `DELETE /api/v1/auth/oauth/:provider/unlink` | `requireAuth` + `requireStepUp(300)` | `api` | Param `:provider` | Locks `users` row `FOR UPDATE`. Verifies user retains EITHER `password_hash IS NOT NULL` OR another active OAuth identity (`count >= 1`); otherwise throws **`422 LAST_AUTH_METHOD_PROTECTED`**. Soft-revokes identity (`revoked_at = now()`), logs `OAUTH_UNLINKED`, returns `200 { unlinked: true, provider }`. |

---

## 5. Stage 9.4 — 2FA (TOTP + Backup Codes + Email Fallback) & Passkeys (WebAuthn)

### 5.1 Pure TOTP Module (`src/security/totp.ts`)

```ts
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_DEFAULT_WINDOW_STEPS = 1;
export const TOTP_ISSUER = 'QG Bank';

export function base32Encode(bytes: Buffer): string;
export function base32Decode(encoded: string): Buffer;
export function generateTotpSecret(byteLength?: number): string; // default 20 bytes (160-bit)
export function buildOtpAuthUri(input: {
  readonly secretBase32: string;
  readonly accountEmail: string;
  readonly issuer?: string; // defaults to 'QG Bank'
}): string;
export function computeTotpCode(secretBase32: string, stepCounter: number): string;
export function verifyTotpCode(input: {
  readonly secretBase32: string;
  readonly code: string;
  readonly nowMs?: number;
  readonly windowSteps?: number; // default 1 (±1 step = 90s tolerance)
  readonly lastUsedStep?: number | null; // anti-replay floor
}): { readonly valid: boolean; readonly matchedStep: number | null };
```

### 5.2 Pure WebAuthn / FIDO2 Verifier (`src/security/webauthn.ts`)

Zero-dependency W3C WebAuthn Level 2 verifier built on Node 22 `node:crypto` supporting `ES256` (`-7`, P-256) and `RS256` (`-257`).

```ts
export interface WebAuthnRegistrationCredentialPayload {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string; // base64url
    readonly attestationObject: string; // base64url CBOR
    readonly transports?: readonly string[];
  };
}

export interface WebAuthnAssertionCredentialPayload {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string; // base64url
    readonly authenticatorData: string; // base64url
    readonly signature: string; // base64url
    readonly userHandle?: string | null;
  };
}

export interface VerifiedPasskeyRegistration {
  readonly credentialId: string; // base64url
  readonly publicKeyPem: string; // SPKI PEM
  readonly publicKeyAlg: -7 | -257;
  readonly counter: number;
  readonly aaguid: string | null;
  readonly backedUp: boolean;
  readonly transports: readonly string[];
}

export interface VerifiedPasskeyAssertion {
  readonly credentialId: string;
  readonly newCounter: number;
  readonly userVerified: boolean;
}

export function decodeCbor(buffer: Buffer): unknown;
export function coseKeyToSpkiPem(coseKey: Map<number, unknown>): {
  readonly publicKeyPem: string;
  readonly alg: -7 | -257;
};
export function verifyRegistrationResponse(input: {
  readonly credential: WebAuthnRegistrationCredentialPayload;
  readonly expectedChallenge: string;
  readonly expectedRpId: string;
  readonly allowedOrigins: readonly string[];
}): VerifiedPasskeyRegistration;
export function verifyAuthenticationResponse(input: {
  readonly credential: WebAuthnAssertionCredentialPayload;
  readonly expectedChallenge: string;
  readonly expectedRpId: string;
  readonly allowedOrigins: readonly string[];
  readonly storedPublicKeyPem: string;
  readonly storedPublicKeyAlg: -7 | -257;
  readonly storedCounter: number;
  readonly requireUserVerification?: boolean;
}): VerifiedPasskeyAssertion;
```

**Anti-Replay & Cryptographic Checks:**
- Every check failure throws `HttpError(401, IAM_ERROR_CODES.PASSKEY_VERIFICATION_FAILED, ...)`.
- `rpIdHash` checked via `crypto.timingSafeEqual(rpIdHash, SHA256(expectedRpId))`.
- `origin` must match an exact entry in `allowedOrigins`.
- `challenge` must constant-time match the consumed single-use challenge from `webauthn_challenges`.
- `signCount` anti-replay: whenever `storedCounter > 0 || newCounter > 0`, strictly requires `newCounter > storedCounter`; when both are `0` (synced cloud passkeys per WebAuthn spec), allows `0`.

### 5.3 MFA Endpoints Mounted at `/api/v1/auth/mfa` (`src/routes/auth-mfa.ts`)

| Method & Path | Auth | Rate Limit | Request | Response |
|---|---|---|---|---|
| `GET /api/v1/auth/mfa/status` | `requireAuth` | `api` | — | `200` `{ totp_enabled, email_enabled, backup_codes_remaining, totp_verified_at }` |
| `POST /api/v1/auth/mfa/totp/setup` | `requireAuth` | `api` | `{}` (optional) | `200` `{ secret, otpauth_url, issuer: 'QG Bank' }`. Encrypts secret with AES-256-GCM (AAD `totp:${userId}`). Throws `409 MFA_ALREADY_ENABLED` if already enabled. |
| `POST /api/v1/auth/mfa/totp/verify` | `requireAuth` | `mfaVerifyUser` + `mfaVerifyIp` | `{ code }` (6 digits) | `200` `{ totp_enabled: true, backup_codes: string[] }` (8 single-use codes shown ONCE; stored only as peppered SHA-256 hashes). Logs `MFA_TOTP_ENABLED`. |
| `DELETE /api/v1/auth/mfa/totp` | `requireAuth` + `requireStepUp(300)` | `api` | — | `200` `{ totp_enabled: false }`. Soft-revokes TOTP + unused backup codes; logs `MFA_TOTP_DISABLED`. |
| `POST /api/v1/auth/mfa/backup-codes/regenerate` | `requireAuth` + `requireStepUp(300)` | `api` | `{}` (optional) | `200` `{ backup_codes: string[] }` (8 new codes; soft-revokes old codes). |
| `POST /api/v1/auth/mfa/email/send` | `mfa_challenge_token` OR `requireAuth` | **Strict `5 / 15m` per user**, `10 / 15m` per IP | `{ mfa_challenge_token }` OR `{ purpose?: 'step_up' \| 'enable_email_mfa' }` | `200` `{ sent: true, expires_in: 300 }`. Dispatches 6-digit code via `MfaEmailSender`; logs `MFA_EMAIL_CODE_SENT`. Never leaks code in response. |
| `POST /api/v1/auth/mfa/email/verify` | `mfa_challenge_token` OR `requireAuth` | **Strict `5 / 15m` per user**, `10 / 15m` per IP | `{ mfa_challenge_token, code }` OR `{ code, purpose?: 'step_up' \| 'enable_email_mfa' }` | Login flow: `200` full session + refresh cookie + `{ access_token, token_type, expires_in, user }`. Step-up: `200 { step_up_verified: true, step_up_expires_in: 300, access_token, token_type, expires_in }`. Enable: `200 { email_enabled: true }`. Enforces single use + max 5 failed attempts in DB (`401 INVALID_MFA_CODE`). |
| `DELETE /api/v1/auth/mfa/email` | `requireAuth` + `requireStepUp(300)` | `api` | — | `200` `{ email_enabled: false }`. |
| `POST /api/v1/auth/mfa/challenge` | `mfa_challenge_token` OR `requireAuth` | `mfaVerifyIp` + `mfaVerifyUser` | `{ mfa_challenge_token?, method: 'totp' \| 'backup_code' \| 'email', code }` | Validates factor (marking `used_at` on backup code, `last_used_step` on TOTP, `consumed_at` on email code). Completes login (consumes `mfa_login_challenge`, issues session + refresh cookie) OR completes step-up (updates `suat` & returns fresh access token). |

### 5.4 Passkeys Endpoints Mounted at `/api/v1/auth/passkeys` (`src/routes/auth-passkeys.ts`)

| Method & Path | Auth | Rate Limit | Request | Response |
|---|---|---|---|---|
| `POST /api/v1/auth/passkeys/register/options` | `requireAuth` | `passkeyOptionsIp` | `{}` (optional) | `200` `{ challenge_id, options }` (`rp`, `user`, `challenge`, `pubKeyCredParams: [-7, -257]`, `excludeCredentials`, `timeout: 300000`) |
| `POST /api/v1/auth/passkeys/register/verify` | `requireAuth` | `passkeyVerifyIp` | `{ challenge_id, device_name, credential }` | `201` `{ passkey: { id, device_name, transports, backed_up, created_at, last_used_at } }`. Logs `PASSKEY_REGISTERED`. |
| `POST /api/v1/auth/passkeys/login/options` | Public (`mode='login'`) or `requireAuth` (`mode='step_up'`) | `passkeyOptionsIp` | `{ email?, mode?: 'login' \| 'step_up' }` | `200` `{ challenge_id, options }` (`challenge`, `rpId`, `allowCredentials`, `userVerification: 'preferred'`). Anti-enumeration: unknown email still returns valid challenge with empty `allowCredentials`. |
| `POST /api/v1/auth/passkeys/login/verify` | Public (`mode='login'`) or `requireAuth` (`mode='step_up'`) | `passkeyVerifyIp` | `{ challenge_id, mode?: 'login' \| 'step_up', credential }` | Verifies assertion + increments `counter`. Login mode: logs `PASSKEY_LOGIN`, issues session (`suat = now`), sets refresh cookie, returns `200 { access_token, token_type, expires_in, user }`. Step-up mode: verifies passkey belongs to `req.auth.userId`, logs `STEP_UP_VERIFIED`, returns `200 { step_up_verified: true, step_up_expires_in: 300, access_token, token_type, expires_in }`. |
| `GET /api/v1/auth/passkeys` | `requireAuth` | `api` | — | `200` `{ passkeys: [{ id, device_name, transports, backed_up, created_at, last_used_at }] }` |
| `DELETE /api/v1/auth/passkeys/:id` | `requireAuth` + `requireStepUp(300)` | `api` | Param `:id` (UUID) | `200` `{ removed: true, passkey_id }` (soft-revokes passkey, logs `PASSKEY_REMOVED`; BOLA-safe `404 PASSKEY_NOT_FOUND`). |

---

## 6. Stage 9.5 — Frontend IAM, Security Overlay & Automatic Step-Up Interceptor

### 6.1 API Client (`frontend/src/api/client.ts` & `frontend/src/api/types.ts`)

1. **Cookie Support:** Change `credentials: 'omit'` → `credentials: 'include'` so the browser sends and stores the `HttpOnly` `qg_refresh_token` cookie on `/api/v1/auth/*` endpoints (matching `cors({ credentials: true })` in `src/app.ts`).
2. **Automatic `403 STEP_UP_REQUIRED` Interceptor:**
   - Export `setStepUpHandler(handler: (() => Promise<string | null>) | null): void`.
   - When any authenticated request returns `status === 403 && code === 'STEP_UP_REQUIRED'` (and `retriedStepUp !== true`):
     - Await `stepUpHandler()` (which opens `StepUpModal` globally).
     - If resolved with a fresh `accessToken`, call `setApiAccessToken(accessToken)` and **transparently replay the original request ONCE** (preserving `method`, `path`, `body`, `idempotencyKey`).
     - If user cancels (`null`), throw the original `ApiClientError(403, 'STEP_UP_REQUIRED')`.
3. **Single-Flight Silent Access-Token Refresh (on `401`):**
   - When an authenticated request (excluding `/api/v1/auth/refresh`, `/login`, `/step-up`, `/password`) receives `401 UNAUTHORIZED` (and NOT `TOKEN_REUSE_DETECTED` or `INVALID_CREDENTIALS`), trigger one deduplicated `POST /api/v1/auth/refresh`; on success update `activeAccessToken` and replay once; on failure invoke `unauthorizedHandler()`.
4. **New API Methods:** Add typed wrappers in `api` for `refreshSession`, `stepUp`, `listSessions`, `revokeSession`, `logoutAll`, `startOAuth`, `completeOAuthCallback`, `listOAuthIdentities`, `linkOAuth`, `unlinkOAuth`, `getMfaStatus`, `setupTotp`, `verifyTotpSetup`, `disableTotp`, `regenerateBackupCodes`, `sendEmailMfaCode`, `verifyEmailMfaCode`, `submitMfaChallenge`, `getPasskeyRegisterOptions`, `verifyPasskeyRegister`, `getPasskeyLoginOptions`, `verifyPasskeyLogin`, `listPasskeys`, and `deletePasskey`.

### 6.2 Pure Client-Side QR Code SVG (`frontend/src/lib/qr-svg.ts`)

Zero-dependency TypeScript QR encoder (Byte mode, ECC Level M, Versions 1–10 covering up to ~213 bytes — more than sufficient for `otpauth://totp/QG%20Bank:...`) exporting:

```ts
export interface QrMatrix {
  readonly size: number;
  readonly modules: readonly (readonly boolean[])[];
}

export function encodeQrMatrix(text: string): QrMatrix;
export function renderQrSvgPath(matrix: QrMatrix): {
  readonly viewBoxSize: number;
  readonly pathData: string;
};
```

Rendered in React as a crisp `<svg>` with a mandatory 4-module white quiet zone (`#FFFFFF` background + `#111317` dark modules in both Light and Dark mode so authenticator cameras always scan reliably!).

### 6.3 UI Components & UX Flows

1. **Minimalist Login Screen (`frontend/src/views/AuthView.tsx`):**
   - Keeps `QG` logo (`logo.jpeg`) and email/password form.
   - Adds clean, evenly spaced buttons:
     - **"Continuar com Google"** / **"Continue with Google"**
     - **"Continuar com Apple"** / **"Continue with Apple"**
     - **"Entrar com Passkey / Biometria"** / **"Sign in with Passkey / Biometrics"** (feature-detected via `typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined'`).
   - Handles OAuth callback URL query params (`code` + `state` + `oauth_provider`), immediately stripping sensitive params via `window.history.replaceState` before updating UI.
   - Opens **`MfaChallengeModal.tsx`** whenever login or OAuth callback returns `{ mfa_required: true, mfa_challenge_token, available_methods }`:
     - 6-digit segmented OTP input with auto-focus, auto-advance, backspace, and full 6-digit paste support.
     - Switcher between Authenticator (`totp`), Email Code (`email` with send button + cooldown timer), and Backup Code (`backup_code`).
2. **Global Step-Up Modal (`frontend/src/components/StepUpModal.tsx`):**
   - Registered by `AuthContext` via `setStepUpHandler`.
   - Allows verification via Password, Authenticator/Email/Backup Code, or Passkey (`navigator.credentials.get`), updates session access token, and resolves the paused API call seamlessly.
3. **Security Section Inside `ProfileDrawer.tsx` (`frontend/src/components/SecuritySettingsSection.tsx` & `TotpSetupModal.tsx`):**
   - **Two-Factor Authentication (2FA):** Status badge (soft orange `--accent-soft` when active — ZERO green), guided modal to scan QR SVG (with manual Base32 copy), verify 6-digit code, and copy/download the 8 single-use backup codes with explicit one-time warning; disable button gated by `ConfirmDeleteModal`.
   - **Passkeys & Biometrics:** "Add this device" button (`navigator.credentials.create`), list of registered passkeys (`device_name`, created/last used dates), and Remove button using **`ConfirmDeleteModal`**.
   - **Connected Accounts:** Google & Apple connection status with Connect / Disconnect actions (Disconnect uses `ConfirmDeleteModal` and surfaces `LAST_AUTH_METHOD_PROTECTED` via `formatApiError`).
   - **Active Devices & Sessions:** List of active sessions (`device_info`, approximate `ip_address`, `last_used_at`); current session (`is_current === true`) highlighted in soft orange **`#FFF0E6`** (light) / `var(--accent-soft)` (dark); per-session terminate button + "Sign out of all devices" button (`ConfirmDeleteModal`).
4. **i18n & Accessibility:**
   - All copy AND all 8+ new IAM error codes (`MFA_REQUIRED`, `STEP_UP_REQUIRED`, `INVALID_MFA_CODE`, `TOKEN_REUSE_DETECTED`, `OAUTH_EMAIL_NOT_VERIFIED`, `ACCOUNT_LINK_REQUIRED`, `PASSKEY_VERIFICATION_FAILED`, `LAST_AUTH_METHOD_PROTECTED`) added to `frontend/src/i18n/types.ts`, `frontend/src/i18n/locales/pt-BR.ts`, and `frontend/src/i18n/locales/en-US.ts` (`formatApiError`).
   - Keyboard trap (`Tab` / `Shift+Tab`) and `Esc` dismissal on every new modal.

---

## 7. Strict Parallel File Ownership Matrix & Execution Order

To guarantee **ZERO merge conflicts** when running Stages 9.2, 9.3, and 9.4 in parallel:

```mermaid
flowchart LR
  S91["Stage 9.1: IAM Foundation\n(Schema, Env, Crypto, Repos)"]
  S92["Stage 9.2: Sessions & Step-Up"]
  S93["Stage 9.3: OAuth Google & Apple"]
  S94["Stage 9.4: 2FA TOTP/Email & Passkeys"]
  WIR["Integration Wire-Up (src/app.ts)"]
  S95["Stage 9.5: Frontend IAM & Overlay"]
  QA["QA + AppSec Audit & Gate"]

  S91 --> S92
  S91 --> S93
  S91 --> S94
  S92 --> WIR
  S93 --> WIR
  S94 --> WIR
  WIR --> S95
  WIR --> QA
  S95 --> QA
```

| Track | Strictly Owned Files (NEVER Edit Outside Ownership) | Deliverable Report |
|---|---|---|
| **9.1 (`iam-foundation`)** | `db/migrations/010_phase4_iam_foundation.sql`, `src/config/env.ts`, `src/domain/iam-errors.ts`, `src/security/crypto.service.ts`, `src/repositories/m8-iam-types.ts`, `src/repositories/pg-m8-iam-repository.ts`, `src/repositories/in-memory-m8-iam-repository.ts`, `src/repositories/types.ts` (attach `iam`, nullable `passwordHash`), `src/repositories/m4-types.ts` (widen `SecurityAuditAction`, nullable `passwordHash`), `src/repositories/pg-m1-repository.ts` & `src/repositories/in-memory-m1-repository.ts` (attach `iam`), `src/repositories/pg-m4-repository.ts` & `src/repositories/in-memory-m4-repository.ts` (nullable `passwordHash`), `tsconfig.build.json`, `.github/workflows/ci.yml`, `tests/unit/iam-crypto.test.ts` | `relatorio-9.1.md` |
| **9.2 (`sessions-step-up`)** | `src/middleware/step-up.ts`, `src/routes/auth-sessions.ts`, `src/security/jwt.ts` (optional `sid` & `suat`), `src/middleware/auth.ts` (`sessionId`, `stepUpVerifiedAt`, active session check), `src/routes/auth.ts` (session creation, refresh cookie, MFA challenge handoff, `POST /step-up`, `requireStepUp` on `PATCH /password`), `src/routes/families.ts` (`requireStepUp` on `DELETE /:workspaceId/leave`), `tests/api/m9-sessions-step-up.test.ts` | `relatorio-9.2.md` |
| **9.3 (`oauth-oidc`)** | `src/security/oauth-oidc.ts`, `src/routes/auth-oauth.ts`, `tests/api/m9-oauth-google-apple.test.ts` | `relatorio-9.3.md` |
| **9.4 (`mfa-passkeys`)** | `src/security/totp.ts`, `src/security/webauthn.ts`, `src/routes/auth-mfa.ts`, `src/routes/auth-passkeys.ts`, `tests/api/m9-mfa-totp-passkeys.test.ts` | `relatorio-9.4.md` |
| **Integration Wire-Up** | `src/app.ts` (mount `auth-sessions`, `auth-oauth`, `auth-mfa`, `auth-passkeys`, wire `CreateAppOptions` injectables `oauthProviders`, `securityAlertHook`, `mfaEmailSender`, `iamRateLimits`, pass `requireStepUp` + `issueSession` + `issueMfaChallenge`), `tests/integration/pg-m9-iam.integration.test.ts` | — |
| **9.5 (`frontend-iam`)** | `frontend/src/**` (`api/client.ts`, `api/types.ts`, `context/AuthContext.tsx`, `lib/qr-svg.ts`, `lib/webauthn.ts`, `views/AuthView.tsx`, `components/MfaChallengeModal.tsx`, `components/StepUpModal.tsx`, `components/TotpSetupModal.tsx`, `components/SecuritySettingsSection.tsx`, `components/ProfileDrawer.tsx`, `i18n/types.ts`, `i18n/locales/pt-BR.ts`, `i18n/locales/en-US.ts`, `App.tsx`, `index.css`) | `relatorio-9.5.md` |

### Router Wiring Contract (`src/app.ts` Integration Checklist)

When wiring `CreateAppOptions` in `src/app.ts`:
- Extend `CreateAppOptions` with optional test/production hooks:
  ```ts
  readonly iamRateLimits?: IamRateLimitOverrides;
  readonly oauthProviders?: Partial<Record<OAuthProvider, OAuthProviderClient>>;
  readonly securityAlertHook?: SecurityAlertHook;
  readonly mfaEmailSender?: MfaEmailSender;
  ```
- Construct one shared `cryptoService = createIamCryptoService(env.IAM_ENCRYPTION_KEY)`, one shared `requireStepUp = createStepUpMiddleware(env.IAM_STEP_UP_MAX_AGE_SECONDS)`, and shared `issueSession` / `issueMfaChallenge` helpers exported from `src/routes/auth-sessions.ts`.
- Mount under `/api/v1/auth`:
  1. `createAuthRouter(...)` (existing `/register`, `/login`, `/password`, `/logout`, plus `/step-up`)
  2. `createAuthSessionsRouter(...)` (`/refresh`, `/sessions`, `/sessions/:id`, `/logout-all`)
  3. `/oauth` → `createAuthOAuthRouter(...)`
  4. `/mfa` → `createAuthMfaRouter(...)`
  5. `/passkeys` → `createAuthPasskeysRouter(...)`

---

## 8. Security Invariants & Acceptance Test Matrix (`INV-901` – `INV-916`)

| ID | Stage | Verification Invariant |
|---|---|---|
| **INV-901** | 9.1 | AES-256-GCM round-trip succeeds with matching AAD; tampering IV/tag/ciphertext OR changing AAD throws `IamCryptoError`. |
| **INV-902** | 9.1 | Peppered HMAC-SHA256 hashes differ across domains (`refresh_token` vs `backup_code`); constant-time verification rejects wrong inputs. |
| **INV-903** | 9.1 | `loadEnv({ NODE_ENV: 'production', ... })` fails closed when `IAM_ENCRYPTION_KEY` is missing, malformed, weak, or placeholder. |
| **INV-904** | 9.1 | Migration `010` runs idempotently twice (`npm run db:migrate && npm run db:migrate`) and grants ZERO `DELETE` privileges to `qg_app`. |
| **INV-905** | 9.2 | Normal `POST /auth/refresh` rotates refresh cookie, revokes old session (`ROTATED`), emits fresh access token, and preserves original `suat`. |
| **INV-906** | 9.2 | Replaying an already-rotated refresh token revokes the **entire** `token_family_id`, persists `TOKEN_REUSE_DETECTED` audit log, clears cookie, and returns `401 TOKEN_REUSE_DETECTED` (both old and newly rotated tokens subsequently fail!). |
| **INV-907** | 9.2 | `DELETE /auth/sessions/:id` revokes only own session (other user's session returns `404 SESSION_NOT_FOUND`) and immediately invalidates that session's access token. |
| **INV-908** | 9.2 | Login from unseen device/IP triggers `NEW_DEVICE_LOGIN_ALERT` audit log + `securityAlertHook`; repeated login from same fingerprint does not spam alerts. |
| **INV-909** | 9.2 | Stale session (`suat` older than `300s`) calling `PATCH /auth/password` or `DELETE /families/:id/leave` returns `403 STEP_UP_REQUIRED`; after `POST /auth/step-up`, the exact action succeeds (`200`). |
| **INV-910** | 9.3 | Google & Apple OAuth callback verifies PKCE/state/nonce/JWKS signature, creates new passwordless user on fresh email (`201`), authenticates returning linked user (`200`, respecting MFA challenge), and rejects replayed `state` (`400 INVALID_OAUTH_STATE`). |
| **INV-911** | 9.3 | OAuth callback rejects `email_verified !== true` with `403 OAUTH_EMAIL_NOT_VERIFIED` and rejects unlinked existing local email with `409 ACCOUNT_LINK_REQUIRED` (zero silent account takeover). |
| **INV-912** | 9.3 | `DELETE /auth/oauth/:provider/unlink` blocks unlinking the user's last primary login method with `422 LAST_AUTH_METHOD_PROTECTED`, and succeeds (`200`) once a password or second provider exists. |
| **INV-913** | 9.4 | TOTP setup encrypts secret in DB (never plaintext), verify activates TOTP + returns 8 backup codes ONCE; login returns `200 { mfa_required: true, error: 'MFA_REQUIRED', mfa_challenge_token, available_methods }`; replaying the same TOTP step or a consumed backup code fails with `401 INVALID_MFA_CODE`. |
| **INV-914** | 9.4 | Email magic code expires in 5 min, is single-use, and enforces strict rate limiting (max 5 attempts per window → `429 RATE_LIMIT_EXCEEDED` / locked). |
| **INV-915** | 9.4 | WebAuthn passkey registration & login verify `origin`, `rpId`, single-use `challenge`, ECDSA/RSA signature, and reject non-increasing `signCount` (`401 PASSKEY_VERIFICATION_FAILED`); `DELETE /auth/passkeys/:id` requires Step-Up (`403 STEP_UP_REQUIRED` when stale). |
| **INV-916** | 9.5 | Zero regressions across all 357 existing backend tests + frontend `typecheck` & `build` clean + zero hardcoded UI strings + zero legacy green UI + automatic `403 STEP_UP_REQUIRED` modal replay works end-to-end. |
