-- QG Financeiro — Phase 7A (Stage 12A) Living Financial Notes & Family Collaborative Review Inbox
-- Strictly additive & idempotent; zero DELETE/TRUNCATE privileges on `qg_app`.
-- Depends on: 001_initial_schema.sql .. 013_phase6b_salary_sorter.sql
-- Security hardening:
--   * Zero alterations to immutable double-entry ledger tables
--   * Composite workspace-safe foreign keys on transaction_reviews & transaction_comments
--   * Soft-deactivation ONLY on financial_note_references & transaction_comments (is_active = false)
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE ONLY on all 3 new tables
--   * Append-only `security_audit_logs` extended dynamically from 53 to all 56 canonical actions

-- ============================================================================
-- 1. FINANCIAL NOTE REFERENCES (LIVE METRIC BACKLINKS — SOFT-DEACTIVATION)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.financial_note_references (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  note_id      UUID NOT NULL REFERENCES public.financial_notes (id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  target_type  TEXT NOT NULL
                 CHECK (target_type IN ('account', 'bucket', 'goal', 'card', 'networth')),
  target_id    UUID NULL,
  target_key   TEXT NOT NULL
                 CHECK (char_length(trim(target_key)) BETWEEN 1 AND 64),
  is_active    BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_financial_note_references_target_id CHECK (
    (target_type = 'networth' AND target_id IS NULL AND target_key = 'networth')
    OR (target_type <> 'networth' AND target_id IS NOT NULL)
  ),
  CONSTRAINT uq_financial_note_references_note_target
    UNIQUE (note_id, target_type, target_key)
);

CREATE INDEX IF NOT EXISTS idx_financial_note_references_backlinks
  ON public.financial_note_references (workspace_id, target_type, target_id)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_financial_note_references_note_active
  ON public.financial_note_references (note_id)
  WHERE is_active = true;

-- ============================================================================
-- 2. TRANSACTION REVIEWS (FAMILY REVIEW INBOX OVERLAY — 1-TO-1 WITH LEDGER TX)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.transaction_reviews (
  transaction_id      UUID PRIMARY KEY,
  workspace_id        UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  review_status       TEXT NOT NULL DEFAULT 'NEEDS_REVIEW'
                        CHECK (review_status IN ('NEEDS_REVIEW', 'REVIEWED', 'FLAGGED')),
  assigned_to_user_id UUID NULL REFERENCES public.users (id) ON DELETE SET NULL,
  reviewed_by_user_id UUID NULL REFERENCES public.users (id) ON DELETE SET NULL,
  reviewed_at         TIMESTAMPTZ NULL,
  note_hint           TEXT NULL
                        CHECK (note_hint IS NULL OR char_length(trim(note_hint)) BETWEEN 1 AND 200),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_transaction_reviews_tx_workspace
    FOREIGN KEY (transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transaction_reviews_workspace_status
  ON public.transaction_reviews (workspace_id, review_status, updated_at DESC);

-- ============================================================================
-- 3. TRANSACTION COMMENTS & REACTIONS (COLLABORATIVE THREAD — SOFT-DELETE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.transaction_comments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id UUID NOT NULL,
  workspace_id   UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  author_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  body           TEXT NOT NULL
                   CHECK (char_length(trim(body)) BETWEEN 1 AND 500),
  reaction_tag   TEXT NULL
                   CHECK (
                     reaction_tag IS NULL
                     OR reaction_tag IN (
                       'CONFIRMED',
                       'QUESTION',
                       'SPLIT_50_50',
                       'PERSONAL_EXPENSE',
                       'HOUSEHOLD_EXPENSE'
                     )
                   ),
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_transaction_comments_tx_workspace
    FOREIGN KEY (transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transaction_comments_tx_active
  ON public.transaction_comments (workspace_id, transaction_id, created_at ASC)
  WHERE is_active = true;

-- ============================================================================
-- 4. EXTEND SECURITY AUDIT LOGS ACTION CHECK (53 EXISTING + 3 PHASE 7A = 56)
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
        -- Phase 6B / Stage 11B Contextual Salary Sorter (3 existing actions)
        'PAYDAY_RULE_SAVED',
        'PAYDAY_SORT_APPLIED',
        'PAYDAY_SORT_DISMISSED',
        -- Phase 7A / Stage 12A Living Financial Notes & Family Collaborative Review Inbox (3 additive actions)
        'TRANSACTION_REVIEW_UPDATED',
        'TRANSACTION_COMMENT_CREATED',
        'TRANSACTION_COMMENT_DELETED'
      )
    );
END
$$;

-- ============================================================================
-- 5. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (SELECT/INSERT/UPDATE ONLY)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public.financial_note_references,
      public.transaction_reviews,
      public.transaction_comments
    TO qg_app;
  END IF;
END
$$;
