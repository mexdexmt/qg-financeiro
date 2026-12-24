-- QG Financeiro — Phase 5 (Stage 10) Open Finance Brasil Migration
-- Strictly additive & idempotent; zero DELETE/TRUNCATE privileges on `qg_app`.
-- Depends on: 001_initial_schema.sql .. 010_phase4_iam_foundation.sql
-- Security hardening:
--   * Zero alterations to immutable double-entry ledger tables
--   * Composite workspace-safe foreign keys on all Open Finance mappings
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE ONLY on all 4 new tables
--   * Append-only `security_audit_logs` extended dynamically to all 44 canonical actions

-- ============================================================================
-- 1. FINANCIAL NOTES: IDEMPOTENT COMPOSITE UNIQUE KEY FOR TENANT-SAFE FKs
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'uq_financial_notes_id_workspace'
       AND conrelid = 'public.financial_notes'::regclass
  ) THEN
    ALTER TABLE public.financial_notes
      ADD CONSTRAINT uq_financial_notes_id_workspace UNIQUE (id, workspace_id);
  END IF;
END
$$;

-- ============================================================================
-- 2. OPEN FINANCE CONNECTIONS (REGULATED AGGREGATOR CONSENTS)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.open_finance_connections (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id          UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility             TEXT NOT NULL DEFAULT 'PRIVATE'
                           CHECK (visibility IN ('PRIVATE', 'SHARED')),
  provider               TEXT NOT NULL
                           CHECK (provider IN ('pluggy', 'belvo', 'sandbox')),
  institution_code       TEXT NOT NULL
                           CHECK (char_length(trim(institution_code)) BETWEEN 1 AND 64),
  institution_name       TEXT NOT NULL
                           CHECK (char_length(trim(institution_name)) BETWEEN 1 AND 120),
  external_item_id       TEXT NULL
                           CHECK (external_item_id IS NULL OR char_length(trim(external_item_id)) BETWEEN 1 AND 160),
  external_consent_id    TEXT NULL
                           CHECK (external_consent_id IS NULL OR char_length(trim(external_consent_id)) BETWEEN 1 AND 160),
  consent_scopes         TEXT[] NOT NULL
                           DEFAULT ARRAY['ACCOUNTS_READ','TRANSACTIONS_READ','CREDIT_CARDS_READ','INVESTMENTS_READ']::TEXT[],
  status                 TEXT NOT NULL
                           CHECK (status IN (
                             'PENDING_CONSENT',
                             'CONNECTED',
                             'SYNCING',
                             'REQUIRES_REAUTH',
                             'EXPIRING_SOON',
                             'EXPIRED',
                             'ERROR',
                             'REVOKED'
                           )),
  credentials_encrypted  TEXT NULL
                           CHECK (credentials_encrypted IS NULL OR char_length(credentials_encrypted) >= 20),
  consent_granted_at     TIMESTAMPTZ NULL,
  consent_expires_at     TIMESTAMPTZ NULL,
  last_synced_at         TIMESTAMPTZ NULL,
  last_sync_error        TEXT NULL
                           CHECK (last_sync_error IS NULL OR char_length(last_sync_error) <= 200),
  revoked_at             TIMESTAMPTZ NULL,
  revoke_reason          TEXT NULL
                           CHECK (revoke_reason IS NULL OR revoke_reason IN (
                             'USER_REVOKED',
                             'PROVIDER_REVOKED',
                             'CONSENT_EXPIRED',
                             'SECURITY_REVOKED'
                           )),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_open_finance_connections_id_workspace UNIQUE (id, workspace_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_open_finance_connections_provider_item_active
  ON public.open_finance_connections (provider, external_item_id)
  WHERE external_item_id IS NOT NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_open_finance_connections_workspace_status
  ON public.open_finance_connections (workspace_id, status, created_at DESC);

-- ============================================================================
-- 3. OPEN FINANCE LINKED ACCOUNTS & CAIXINHA / RESERVE MAPPINGS
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.open_finance_linked_accounts (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id           UUID NOT NULL,
  workspace_id            UUID NOT NULL,
  external_account_id     TEXT NOT NULL
                            CHECK (char_length(trim(external_account_id)) BETWEEN 1 AND 160),
  external_type           TEXT NOT NULL
                            CHECK (external_type IN ('CHECKING', 'SAVINGS', 'CREDIT_CARD', 'RESERVE_BOX', 'INVESTMENT')),
  external_subtype        TEXT NOT NULL
                            CHECK (char_length(trim(external_subtype)) BETWEEN 1 AND 64),
  product_name            TEXT NOT NULL
                            CHECK (char_length(trim(product_name)) BETWEEN 1 AND 140),
  mask                    TEXT NULL
                            CHECK (mask IS NULL OR char_length(trim(mask)) BETWEEN 1 AND 16),
  currency                CHAR(3) NOT NULL DEFAULT 'BRL'
                            CHECK (currency ~ '^[A-Z]{3}$'),
  external_balance_cents  BIGINT NOT NULL DEFAULT 0,
  credit_limit_cents      BIGINT NULL
                            CHECK (credit_limit_cents IS NULL OR credit_limit_cents >= 0),
  statement_due_date      DATE NULL,
  yield_rate_bps          INTEGER NULL
                            CHECK (yield_rate_bps IS NULL OR yield_rate_bps BETWEEN 0 AND 100000),
  liquidity_type          TEXT NOT NULL DEFAULT 'NONE'
                            CHECK (liquidity_type IN ('DAILY', 'MATURITY', 'NONE')),
  qg_account_id           UUID NULL,
  qg_card_id              UUID NULL,
  mapped_bucket_id        UUID NULL,
  mapped_plan_note_id     UUID NULL,
  mapped_plan_horizon     TEXT NULL
                            CHECK (mapped_plan_horizon IS NULL OR mapped_plan_horizon IN ('1y', '5y', '10y')),
  auto_sync_enabled       BOOLEAN NOT NULL DEFAULT true,
  last_balance_synced_at  TIMESTAMPTZ NULL,
  revoked_at              TIMESTAMPTZ NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_of_linked_accounts_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT fk_of_linked_accounts_conn
    FOREIGN KEY (connection_id, workspace_id)
    REFERENCES public.open_finance_connections (id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT fk_of_linked_accounts_qg_account
    FOREIGN KEY (qg_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE SET NULL (qg_account_id),
  CONSTRAINT fk_of_linked_accounts_qg_card
    FOREIGN KEY (qg_card_id, workspace_id)
    REFERENCES public.credit_cards (id, workspace_id)
    ON DELETE SET NULL (qg_card_id),
  CONSTRAINT fk_of_linked_accounts_bucket
    FOREIGN KEY (mapped_bucket_id, workspace_id)
    REFERENCES public.allocation_buckets (id, workspace_id)
    ON DELETE SET NULL (mapped_bucket_id),
  CONSTRAINT fk_of_linked_accounts_plan_note
    FOREIGN KEY (mapped_plan_note_id, workspace_id)
    REFERENCES public.financial_notes (id, workspace_id)
    ON DELETE SET NULL (mapped_plan_note_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_of_linked_accounts_conn_ext_active
  ON public.open_finance_linked_accounts (connection_id, external_account_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_of_linked_accounts_workspace_conn
  ON public.open_finance_linked_accounts (workspace_id, connection_id, external_type);

-- ============================================================================
-- 4. OPEN FINANCE SYNC & WEBHOOK EVENTS (IDEMPOTENT DELIVERY LOG)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.open_finance_sync_events (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id              UUID NOT NULL,
  workspace_id               UUID NOT NULL,
  provider                   TEXT NOT NULL
                               CHECK (provider IN ('pluggy', 'belvo', 'sandbox')),
  external_event_id          TEXT NOT NULL
                               CHECK (char_length(trim(external_event_id)) BETWEEN 1 AND 160),
  event_type                 TEXT NOT NULL
                               CHECK (event_type IN (
                                 'ITEM_CREATED',
                                 'ITEM_UPDATED',
                                 'TRANSACTIONS_CREATED',
                                 'BALANCE_UPDATED',
                                 'INVOICE_CLOSED',
                                 'CONSENT_EXPIRING',
                                 'CONSENT_REVOKED',
                                 'MANUAL_SYNC'
                               )),
  payload_hash               CHAR(64) NOT NULL
                               CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  status                     TEXT NOT NULL
                               CHECK (status IN ('RECEIVED', 'PROCESSED', 'IGNORED_DUPLICATE', 'FAILED')),
  transactions_ingested      INTEGER NOT NULL DEFAULT 0 CHECK (transactions_ingested >= 0),
  transactions_deduplicated  INTEGER NOT NULL DEFAULT 0 CHECK (transactions_deduplicated >= 0),
  accounts_updated           INTEGER NOT NULL DEFAULT 0 CHECK (accounts_updated >= 0),
  reserves_updated           INTEGER NOT NULL DEFAULT 0 CHECK (reserves_updated >= 0),
  error_code                 TEXT NULL
                               CHECK (error_code IS NULL OR char_length(error_code) <= 64),
  received_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at               TIMESTAMPTZ NULL,
  CONSTRAINT fk_of_sync_events_conn
    FOREIGN KEY (connection_id, workspace_id)
    REFERENCES public.open_finance_connections (id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT uq_of_sync_events_provider_event UNIQUE (provider, external_event_id)
);

CREATE INDEX IF NOT EXISTS idx_of_sync_events_workspace_received
  ON public.open_finance_sync_events (workspace_id, received_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_of_sync_events_conn_received
  ON public.open_finance_sync_events (connection_id, received_at DESC);

-- ============================================================================
-- 5. OPEN FINANCE EXTERNAL TRANSACTIONS (DEDUPLICATION & LEDGER LINKAGE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.open_finance_external_transactions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL,
  linked_account_id      UUID NOT NULL,
  external_tx_id         TEXT NOT NULL
                           CHECK (char_length(trim(external_tx_id)) BETWEEN 1 AND 160),
  fingerprint_hash       CHAR(64) NOT NULL
                           CHECK (fingerprint_hash ~ '^[0-9a-f]{64}$'),
  ledger_transaction_id  UUID NULL,
  posted_date            DATE NOT NULL
                           CHECK (posted_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  amount_cents           BIGINT NOT NULL CHECK (amount_cents <> 0),
  currency               CHAR(3) NOT NULL DEFAULT 'BRL'
                           CHECK (currency ~ '^[A-Z]{3}$'),
  description_sanitized  TEXT NOT NULL
                           CHECK (char_length(trim(description_sanitized)) BETWEEN 1 AND 255),
  counterparty           TEXT NULL
                           CHECK (counterparty IS NULL OR char_length(trim(counterparty)) BETWEEN 1 AND 120),
  category               TEXT NULL
                           CHECK (category IS NULL OR char_length(trim(category)) BETWEEN 1 AND 64),
  raw_status             TEXT NOT NULL DEFAULT 'POSTED'
                           CHECK (raw_status IN ('POSTED', 'PENDING')),
  ingested_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_of_ext_tx_linked_account
    FOREIGN KEY (linked_account_id, workspace_id)
    REFERENCES public.open_finance_linked_accounts (id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT fk_of_ext_tx_ledger_tx
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE SET NULL (ledger_transaction_id),
  CONSTRAINT uq_of_ext_tx_account_ext_id UNIQUE (linked_account_id, external_tx_id),
  CONSTRAINT uq_of_ext_tx_account_fingerprint UNIQUE (linked_account_id, fingerprint_hash)
);

CREATE INDEX IF NOT EXISTS idx_of_ext_tx_workspace_date
  ON public.open_finance_external_transactions (workspace_id, posted_date DESC);

-- ============================================================================
-- 6. EXTEND SECURITY AUDIT LOGS ACTION CHECK (37 EXISTING + 7 OPEN FINANCE = 44)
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
        -- Phase 4 / Stage 9 IAM (18 existing actions)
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
        'PASSKEY_REMOVED',
        -- Phase 5 / Stage 10 Open Finance Brasil (7 additive actions)
        'OPEN_FINANCE_CONSENT_STARTED',
        'OPEN_FINANCE_CONNECTED',
        'OPEN_FINANCE_SYNCED',
        'OPEN_FINANCE_MAPPING_UPDATED',
        'OPEN_FINANCE_CONSENT_REVOKED',
        'OPEN_FINANCE_WEBHOOK_PROCESSED',
        'OPEN_FINANCE_WEBHOOK_REJECTED'
      )
    );
END
$$;

-- ============================================================================
-- 7. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (SELECT/INSERT/UPDATE ONLY)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public.open_finance_connections,
      public.open_finance_linked_accounts,
      public.open_finance_sync_events,
      public.open_finance_external_transactions
    TO qg_app;
  END IF;
END
$$;
