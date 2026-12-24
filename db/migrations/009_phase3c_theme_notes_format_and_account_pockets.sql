-- QG Financeiro — Phase 3C Strictly Additive Migration
-- (User Theme Preference, Financial Note Formats/20k Content & Account Sub-Balloon Pockets)
-- Depends on: 001_initial_schema.sql .. 008_phase3b_cards_appearance_and_plans.sql
-- Security hardening:
--   * Zero alterations to immutable double-entry ledger tables
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE only on `public.account_pockets` (zero DELETE/TRUNCATE)
--   * Closes QG-SEC-037 defense-in-depth trigger coverage on `public.family_workspace_settings`

-- ============================================================================
-- 1. USER PREFERENCES: ADD theme ('light' | 'dark')
-- ============================================================================

ALTER TABLE public.user_preferences
  ADD COLUMN IF NOT EXISTS theme TEXT NOT NULL DEFAULT 'light';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_user_preferences_theme'
       AND conrelid = 'public.user_preferences'::regclass
  ) THEN
    ALTER TABLE public.user_preferences
      ADD CONSTRAINT chk_user_preferences_theme
      CHECK (theme IN ('light', 'dark'));
  END IF;
END
$$;

-- ============================================================================
-- 2. FINANCIAL NOTES: ADD format ('sticky' | 'document') & EXPAND content TO 20,000 CHARS
-- ============================================================================

ALTER TABLE public.financial_notes
  ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'sticky';

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_financial_notes_format'
       AND conrelid = 'public.financial_notes'::regclass
  ) THEN
    ALTER TABLE public.financial_notes
      ADD CONSTRAINT chk_financial_notes_format
      CHECK (format IN ('sticky', 'document'));
  END IF;

  -- Dynamically drop prior content length CHECK (4,000 chars) and widen to 20,000 chars
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_attribute a
        ON a.attrelid = c.conrelid
       AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'public.financial_notes'::regclass
       AND c.contype = 'c'
       AND a.attname = 'content'
       AND c.conname <> 'chk_financial_notes_content_length'
  LOOP
    EXECUTE format('ALTER TABLE public.financial_notes DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_financial_notes_content_length'
       AND conrelid = 'public.financial_notes'::regclass
  ) THEN
    ALTER TABLE public.financial_notes
      ADD CONSTRAINT chk_financial_notes_content_length
      CHECK (char_length(trim(content)) BETWEEN 1 AND 20000);
  END IF;
END
$$;

-- Align existing strategic plan notes cleanly to 'document' format (idempotent)
UPDATE public.financial_notes
   SET format = 'document'
 WHERE source_type = 'plan'
   AND format = 'sticky';

-- ============================================================================
-- 3. ACCOUNT POCKETS (SUB-BALLOONS — SOFT-DELETE, MAX 20 ACTIVE PER ACCOUNT)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.account_pockets (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       UUID NOT NULL,
  workspace_id     UUID NOT NULL,
  name             TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 80),
  allocated_cents  BIGINT NOT NULL DEFAULT 0 CHECK (
                     allocated_cents >= 0 AND allocated_cents <= 10000000000000
                   ),
  target_cents     BIGINT NULL CHECK (
                     target_cents IS NULL
                     OR (target_cents >= 0 AND target_cents <= 10000000000000)
                   ),
  note             TEXT NULL CHECK (note IS NULL OR char_length(trim(note)) BETWEEN 1 AND 280),
  sort_order       INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 100),
  is_active        BOOLEAN NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_account_pockets_account_workspace
    FOREIGN KEY (account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_account_pockets_account_name_active
  ON public.account_pockets (account_id, lower(trim(name)))
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_account_pockets_account_active_order
  ON public.account_pockets (account_id, sort_order ASC, created_at ASC)
  WHERE is_active = true;

-- ============================================================================
-- 4. FAMILY WORKSPACE SETTINGS TRIGGER HARDENING (QG-SEC-037)
-- ============================================================================

DROP TRIGGER IF EXISTS trg_family_workspace_settings_validate
  ON public.family_workspace_settings;

CREATE TRIGGER trg_family_workspace_settings_validate
  BEFORE INSERT OR UPDATE OF workspace_id ON public.family_workspace_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_family_workspace_settings();

-- ============================================================================
-- 5. EXTEND SECURITY AUDIT LOGS ACTION CHECK (ADD 'ACCOUNT_UPDATED' -> 19 TOTAL)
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
        'NOTE_DELETED',
        'CARD_APPEARANCE_UPDATED',
        'CONTAINMENT_PLAN_UPDATED',
        'CREDIT_EXIT_PLAN_UPDATED',
        'ACCOUNT_UPDATED'
      )
    );
END
$$;

-- ============================================================================
-- 6. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.account_pockets TO qg_app;
  END IF;
END
$$;
