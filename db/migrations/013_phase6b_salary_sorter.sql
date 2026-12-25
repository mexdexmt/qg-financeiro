-- QG Financeiro — Phase 6B (Stage 11B) Contextual Salary Sorter,
-- Interactive Cash-Flow Sankey & Card Statement Payment Wheel Migration
-- Strictly additive & idempotent; zero DELETE/TRUNCATE privileges on `qg_app`.
-- Depends on: 001_initial_schema.sql .. 012_phase6a_reconciliation_rules_benchmarks.sql
-- Security hardening:
--   * Zero alterations to immutable double-entry ledger tables
--   * Composite workspace-safe foreign keys on all payday rule & suggestion links
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE ONLY on both new tables
--   * Append-only `security_audit_logs` extended dynamically from 50 to all 53 canonical actions

-- ============================================================================
-- 1. PAYDAY RULES (SALARY SORTER CONFIGURATION — SOFT-REVOKE ONLY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.payday_rules (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id     UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility        TEXT NOT NULL DEFAULT 'PRIVATE'
                      CHECK (visibility IN ('PRIVATE', 'SHARED')),
  name              TEXT NOT NULL
                      CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  match_pattern     TEXT NULL
                      CHECK (match_pattern IS NULL OR char_length(trim(match_pattern)) BETWEEN 1 AND 120),
  min_amount_cents  BIGINT NOT NULL DEFAULT 100000
                      CHECK (min_amount_cents >= 1),
  source_account_id UUID NULL,
  prioritize_drift  BOOLEAN NOT NULL DEFAULT false,
  is_active         BOOLEAN NOT NULL DEFAULT true,
  revoked_at        TIMESTAMPTZ NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_payday_rules_source_account_workspace
    FOREIGN KEY (source_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE SET NULL (source_account_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_payday_rules_workspace_owner_vis_active
  ON public.payday_rules (workspace_id, owner_user_id, visibility)
  WHERE revoked_at IS NULL AND is_active = true;

-- ============================================================================
-- 2. PAYDAY SORT SUGGESTIONS (NON-DESTRUCTIVE SALARY SORT LIFECYCLE OVERLAY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.payday_sort_suggestions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id        UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility           TEXT NOT NULL DEFAULT 'PRIVATE'
                         CHECK (visibility IN ('PRIVATE', 'SHARED')),
  transaction_id       UUID NOT NULL,
  source_account_id    UUID NOT NULL,
  amount_cents         BIGINT NOT NULL CHECK (amount_cents > 0),
  currency             CHAR(3) NOT NULL DEFAULT 'BRL'
                         CHECK (currency ~ '^[A-Z]{3}$'),
  payday_date          DATE NOT NULL
                         CHECK (payday_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  description          TEXT NOT NULL
                         CHECK (char_length(trim(description)) BETWEEN 1 AND 255),
  status               TEXT NOT NULL
                         CHECK (status IN ('PENDING', 'APPLIED', 'DISMISSED')),
  applied_execution_id UUID NULL,
  applied_at           TIMESTAMPTZ NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_payday_sort_suggestions_tx_workspace
    FOREIGN KEY (transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT fk_payday_sort_suggestions_account_workspace
    FOREIGN KEY (source_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT uq_payday_sort_suggestions_workspace_tx
    UNIQUE (workspace_id, transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_payday_sort_workspace_status
  ON public.payday_sort_suggestions (workspace_id, status, payday_date DESC);

-- ============================================================================
-- 3. EXTEND SECURITY AUDIT LOGS ACTION CHECK (50 EXISTING + 3 PHASE 6B = 53)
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
        -- Phase 5 / Stage 10 Open Finance Brasil (7 existing actions)
        'OPEN_FINANCE_CONSENT_STARTED',
        'OPEN_FINANCE_CONNECTED',
        'OPEN_FINANCE_SYNCED',
        'OPEN_FINANCE_MAPPING_UPDATED',
        'OPEN_FINANCE_CONSENT_REVOKED',
        'OPEN_FINANCE_WEBHOOK_PROCESSED',
        'OPEN_FINANCE_WEBHOOK_REJECTED',
        -- Phase 6A / Stage 11A Reconciliation, Rules, Subscriptions & Budgets (6 existing actions)
        'RECONCILIATION_UPDATED',
        'TRANSACTION_RULE_CREATED',
        'TRANSACTION_RULE_UPDATED',
        'TRANSACTION_RULE_DELETED',
        'SUBSCRIPTION_UPDATED',
        'CATEGORY_BUDGET_UPDATED',
        -- Phase 6B / Stage 11B Contextual Salary Sorter (3 additive actions)
        'PAYDAY_RULE_SAVED',
        'PAYDAY_SORT_APPLIED',
        'PAYDAY_SORT_DISMISSED'
      )
    );
END
$$;

-- ============================================================================
-- 4. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (SELECT/INSERT/UPDATE ONLY)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public.payday_rules,
      public.payday_sort_suggestions
    TO qg_app;
  END IF;
END
$$;
