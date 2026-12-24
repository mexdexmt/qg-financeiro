-- QG Financeiro — Phase 3A Strictly Additive Migration
-- (Family Onboarding Settings, Ledger Metadata Sidecar & Unified Notes/Plans)
-- Depends on: 001_initial_schema.sql .. 006_phase2_family_and_imports.sql
-- Security hardening:
--   * Zero modifications to immutable ledger_transactions / ledger_entries
--   * All trigger functions pin `SET search_path = pg_catalog, public` and qualify `public.*` (QG-SEC-017)
--   * Least-privilege `qg_app`: SELECT/INSERT/UPDATE only (zero DELETE/TRUNCATE)

-- ============================================================================
-- 1. FAMILY WORKSPACE SETTINGS (1-TO-1 WITH FAMILY WORKSPACES)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.family_workspace_settings (
  workspace_id            UUID PRIMARY KEY REFERENCES public.workspaces (id) ON DELETE CASCADE,
  share_accounts          BOOLEAN NOT NULL DEFAULT true,
  share_goals             BOOLEAN NOT NULL DEFAULT true,
  share_notes             BOOLEAN NOT NULL DEFAULT true,
  share_cards             BOOLEAN NOT NULL DEFAULT true,
  members_can_edit_plans  BOOLEAN NOT NULL DEFAULT true,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.fn_validate_family_workspace_settings()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ws_type TEXT;
BEGIN
  SELECT type INTO v_ws_type FROM public.workspaces WHERE id = NEW.workspace_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace % not found', NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF v_ws_type <> 'FAMILY' THEN
    RAISE EXCEPTION 'family_workspace_settings requires a FAMILY workspace (found %)', v_ws_type
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_family_workspace_settings_validate ON public.family_workspace_settings;

CREATE TRIGGER trg_family_workspace_settings_validate
  BEFORE INSERT ON public.family_workspace_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_family_workspace_settings();

-- ============================================================================
-- 2. TRANSACTION METADATA SIDECAR (PRESERVES 100% LEDGER IMMUTABILITY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.transaction_metadata (
  transaction_id      UUID PRIMARY KEY,
  workspace_id        UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  custom_description  TEXT NULL CHECK (
                        custom_description IS NULL
                        OR char_length(trim(custom_description)) BETWEEN 1 AND 200
                      ),
  category            TEXT NULL CHECK (
                        category IS NULL
                        OR char_length(trim(category)) BETWEEN 1 AND 64
                      ),
  counterparty        TEXT NULL CHECK (
                        counterparty IS NULL
                        OR char_length(trim(counterparty)) BETWEEN 1 AND 120
                      ),
  custom_date         DATE NULL CHECK (
                        custom_date IS NULL
                        OR custom_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'
                      ),
  updated_by_user_id  UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_transaction_metadata_tx_workspace
    FOREIGN KEY (transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transaction_metadata_workspace_category
  ON public.transaction_metadata (workspace_id, category)
  WHERE category IS NOT NULL;

-- ============================================================================
-- 3. UNIFIED FINANCIAL NOTES & 1/5/10-YEAR PLANS (SOFT-DELETE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.financial_notes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  author_user_id  UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  scope           TEXT NOT NULL CHECK (scope IN ('personal', 'family')),
  source_type     TEXT NOT NULL CHECK (source_type IN ('free', 'plan', 'transaction', 'card')),
  horizon         TEXT NULL CHECK (horizon IS NULL OR horizon IN ('1y', '5y', '10y')),
  source_id       UUID NULL,
  account_id      UUID NULL,
  category        TEXT NULL CHECK (category IS NULL OR char_length(trim(category)) BETWEEN 1 AND 64),
  note_date       DATE NOT NULL CHECK (note_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  title           TEXT NOT NULL CHECK (char_length(trim(title)) BETWEEN 1 AND 140),
  content         TEXT NOT NULL CHECK (char_length(trim(content)) BETWEEN 1 AND 4000),
  is_active       BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_financial_notes_plan_horizon CHECK (
    (source_type = 'plan' AND horizon IS NOT NULL)
    OR (source_type <> 'plan' AND horizon IS NULL)
  ),
  CONSTRAINT chk_financial_notes_source_id CHECK (
    (source_type IN ('transaction', 'card') AND source_id IS NOT NULL)
    OR (source_type IN ('free', 'plan') AND source_id IS NULL)
  ),
  CONSTRAINT fk_financial_notes_account_workspace
    FOREIGN KEY (account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE SET NULL (account_id)
);

CREATE INDEX IF NOT EXISTS idx_financial_notes_workspace_scope_date
  ON public.financial_notes (workspace_id, is_active, scope, note_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_financial_notes_source
  ON public.financial_notes (source_type, source_id)
  WHERE is_active = true AND source_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_financial_notes_author_personal
  ON public.financial_notes (author_user_id, note_date DESC)
  WHERE is_active = true AND scope = 'personal';

CREATE OR REPLACE FUNCTION public.fn_validate_financial_note()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ws_type TEXT;
  v_tx      RECORD;
  v_card    RECORD;
  v_acct    RECORD;
BEGIN
  SELECT type INTO v_ws_type FROM public.workspaces WHERE id = NEW.workspace_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace % not found', NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NEW.scope = 'family' AND v_ws_type <> 'FAMILY' THEN
    RAISE EXCEPTION 'family-scoped note requires a FAMILY workspace (found %)', v_ws_type
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.is_active AND NEW.account_id IS NOT NULL THEN
    SELECT visibility, owner_user_id
      INTO v_acct
      FROM public.accounts
     WHERE id = NEW.account_id AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'account % not found in workspace %', NEW.account_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NEW.scope = 'family' AND v_acct.visibility = 'PRIVATE' THEN
      RAISE EXCEPTION 'family-scoped note cannot reference PRIVATE account %', NEW.account_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_acct.visibility = 'PRIVATE' AND v_acct.owner_user_id <> NEW.author_user_id THEN
      RAISE EXCEPTION 'cannot link note to another user''s PRIVATE account %', NEW.account_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.is_active AND NEW.source_type = 'transaction' THEN
    SELECT visibility, owner_user_id
      INTO v_tx
      FROM public.ledger_transactions
     WHERE id = NEW.source_id AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'transaction % not found in workspace %', NEW.source_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NEW.scope = 'family' AND v_tx.visibility = 'PRIVATE' THEN
      RAISE EXCEPTION 'family-scoped note cannot reference PRIVATE transaction %', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_tx.visibility = 'PRIVATE' AND v_tx.owner_user_id <> NEW.author_user_id THEN
      RAISE EXCEPTION 'cannot link note to another user''s PRIVATE transaction %', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.is_active AND NEW.source_type = 'card' THEN
    SELECT visibility, owner_user_id
      INTO v_card
      FROM public.credit_cards
     WHERE id = NEW.source_id AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'credit card % not found in workspace %', NEW.source_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NEW.scope = 'family' AND v_card.visibility = 'PRIVATE' THEN
      RAISE EXCEPTION 'family-scoped note cannot reference PRIVATE credit card %', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_card.visibility = 'PRIVATE' AND v_card.owner_user_id <> NEW.author_user_id THEN
      RAISE EXCEPTION 'cannot link note to another user''s PRIVATE credit card %', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_financial_notes_validate ON public.financial_notes;

CREATE TRIGGER trg_financial_notes_validate
  BEFORE INSERT OR UPDATE OF workspace_id, author_user_id, scope, source_type, source_id, account_id, is_active
  ON public.financial_notes
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_financial_note();

-- ============================================================================
-- 4. EXTEND SECURITY AUDIT LOGS ACTION CHECK (DYNAMIC CONSTRAINT REPLACEMENT)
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
        'STATEMENT_IMPORTED',
        'FAMILY_WIZARD_CREATED',
        'LEDGER_METADATA_UPDATED',
        'NOTE_CREATED',
        'NOTE_DELETED'
      )
    );
END
$$;

-- ============================================================================
-- 5. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public.family_workspace_settings,
      public.transaction_metadata,
      public.financial_notes
    TO qg_app;
  END IF;
END
$$;
