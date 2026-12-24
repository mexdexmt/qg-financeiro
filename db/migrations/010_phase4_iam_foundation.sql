-- QG Financeiro — Phase 4 (Stage 9.1) Enterprise IAM Foundation Migration
-- Strictly additive & idempotent; zero DELETE privileges on `qg_app` across entire DB.
-- Depends on: 001_initial_schema.sql .. 009_phase3c_theme_notes_format_and_account_pockets.sql
-- Security hardening:
--   * Zero alterations to immutable double-entry ledger tables
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE ONLY on all 8 IAM tables (zero DELETE/TRUNCATE)
--   * Soft-revocation (`revoked_at`) & single-use consumption (`consumed_at` / `used_at`) timestamps
--   * Append-only `security_audit_logs` extended dynamically to all 37 canonical audit actions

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
  revoked_at     TIMESTAMPTZ NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_mfa_email_codes_expiry CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_user_mfa_email_codes_user_active
  ON public.user_mfa_email_codes (user_id, purpose, created_at DESC)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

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
  metadata_json   JSONB NULL,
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
