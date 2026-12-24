-- QG Financeiro — Phase 2 Strictly Additive Migration (Family Invites & Hardened Statement Imports)
-- Depends on: 001_initial_schema.sql .. 005_user_preferences_and_profile.sql
-- Security hardening:
--   * All trigger functions pin `SET search_path = pg_catalog, public` and qualify `public.*` (QG-SEC-017)
--   * Append-only `statement_import_batches` & `imported_statement_rows`: SELECT/INSERT ONLY for `qg_app`
--     + immutability triggers reusing `public.fn_prevent_ledger_mutation()` (NEVER lock with FOR UPDATE)
--   * `workspace_invitations`: stores ONLY SHA-256 `token_hash CHAR(64)`, SELECT/INSERT/UPDATE for `qg_app`

-- ============================================================================
-- 1. WORKSPACE INVITATIONS (FAMILY WORKSPACES ONLY — HASHED CSPRNG TOKENS)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.workspace_invitations (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  invited_by_user_id   UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  invitee_email        TEXT NOT NULL CHECK (
                         invitee_email = lower(trim(invitee_email))
                         AND char_length(invitee_email) BETWEEN 3 AND 254
                       ),
  role                 TEXT NOT NULL CHECK (role IN ('PARTNER', 'VIEWER')),
  token_hash           CHAR(64) NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  status               TEXT NOT NULL DEFAULT 'PENDING' CHECK (
                         status IN ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED')
                       ),
  expires_at           TIMESTAMPTZ NOT NULL,
  accepted_by_user_id  UUID NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  accepted_at          TIMESTAMPTZ NULL,
  revoked_at           TIMESTAMPTZ NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_workspace_invitations_token_hash UNIQUE (token_hash)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_invitations_pending_email
  ON public.workspace_invitations (workspace_id, lower(invitee_email))
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_workspace_invitations_workspace_created
  ON public.workspace_invitations (workspace_id, created_at DESC);

-- Enforce that invitations can ONLY be created for FAMILY workspaces (QG-SEC-017 search_path pinned)
CREATE OR REPLACE FUNCTION public.fn_validate_workspace_invitation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ws_type TEXT;
BEGIN
  SELECT type
    INTO v_ws_type
    FROM public.workspaces
   WHERE id = NEW.workspace_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace % not found', NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_ws_type <> 'FAMILY' THEN
    RAISE EXCEPTION 'invitations are only allowed for FAMILY workspaces (workspace % is %)',
      NEW.workspace_id, v_ws_type
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_workspace_invitations_validate ON public.workspace_invitations;

CREATE TRIGGER trg_workspace_invitations_validate
  BEFORE INSERT ON public.workspace_invitations
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_workspace_invitation();

-- ============================================================================
-- 2. STATEMENT IMPORT BATCHES & ROWS (APPEND-ONLY + DEDUPLICATION)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.statement_import_batches (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id              UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  owner_user_id             UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  target_account_id         UUID NOT NULL,
  idempotency_key           TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash              CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  format                    TEXT NOT NULL CHECK (format IN ('CSV', 'OFX')),
  filename                  TEXT NOT NULL CHECK (char_length(trim(filename)) BETWEEN 1 AND 120),
  visibility                TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  imported_count            INTEGER NOT NULL DEFAULT 0 CHECK (imported_count BETWEEN 0 AND 500),
  skipped_duplicates_count  INTEGER NOT NULL DEFAULT 0 CHECK (skipped_duplicates_count BETWEEN 0 AND 500),
  total_inflow_cents        BIGINT NOT NULL DEFAULT 0 CHECK (total_inflow_cents >= 0),
  total_outflow_cents       BIGINT NOT NULL DEFAULT 0 CHECK (total_outflow_cents >= 0),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_statement_import_batches_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_statement_import_batches_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_statement_import_batches_account_workspace
    FOREIGN KEY (target_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_statement_import_batches_workspace_created
  ON public.statement_import_batches (workspace_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_statement_import_batches_immutable ON public.statement_import_batches;

CREATE TRIGGER trg_statement_import_batches_immutable
  BEFORE UPDATE OR DELETE ON public.statement_import_batches
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

CREATE TABLE IF NOT EXISTS public.imported_statement_rows (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  batch_id               UUID NOT NULL,
  target_account_id      UUID NOT NULL,
  ledger_transaction_id  UUID NOT NULL,
  external_fingerprint   CHAR(64) NOT NULL CHECK (external_fingerprint ~ '^[0-9a-f]{64}$'),
  effective_date         DATE NOT NULL CHECK (effective_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  amount_cents           BIGINT NOT NULL CHECK (amount_cents <> 0 AND abs(amount_cents) <= 10000000000000),
  description            TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 200),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_imported_statement_rows_ledger_tx UNIQUE (ledger_transaction_id),
  CONSTRAINT uq_imported_statement_rows_dedup UNIQUE (workspace_id, target_account_id, external_fingerprint),
  CONSTRAINT fk_imported_statement_rows_batch_workspace
    FOREIGN KEY (batch_id, workspace_id)
    REFERENCES public.statement_import_batches (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_imported_statement_rows_account_workspace
    FOREIGN KEY (target_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_imported_statement_rows_tx_workspace
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_imported_statement_rows_batch
  ON public.imported_statement_rows (batch_id, created_at ASC);

DROP TRIGGER IF EXISTS trg_imported_statement_rows_immutable ON public.imported_statement_rows;

CREATE TRIGGER trg_imported_statement_rows_immutable
  BEFORE UPDATE OR DELETE ON public.imported_statement_rows
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- ============================================================================
-- 3. EXTEND SECURITY AUDIT LOGS ACTION ENUM (DYNAMIC CONSTRAINT REPLACEMENT)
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
        'STATEMENT_IMPORTED'
      )
    );
END
$$;

-- ============================================================================
-- 4. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.workspace_invitations TO qg_app;
    -- Append-only import ledger records: SELECT & INSERT ONLY (zero UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON TABLE
      public.statement_import_batches,
      public.imported_statement_rows
    TO qg_app;
  END IF;
END
$$;
