-- QG Financeiro — Phase 3B Strictly Additive Migration
-- (Card Skins & Monthly Ceilings, Containment Plans & Credit Exit Plans)
-- Depends on: 001_initial_schema.sql .. 007_phase3a_family_notes_ledger_meta.sql
-- Security hardening:
--   * Note: public.credit_cards.last_four CHAR(4) CHECK (last_four IS NULL OR last_four ~ '^[0-9]{4}$')
--     already exists from 001_initial_schema.sql
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE only (zero DELETE/TRUNCATE)

-- ============================================================================
-- 1. EXTEND CREDIT CARDS ADDITIVELY (skin & monthly_ceiling_cents)
-- ============================================================================

ALTER TABLE public.credit_cards
  ADD COLUMN IF NOT EXISTS skin TEXT NOT NULL DEFAULT 'black',
  ADD COLUMN IF NOT EXISTS monthly_ceiling_cents BIGINT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_credit_cards_skin'
       AND conrelid = 'public.credit_cards'::regclass
  ) THEN
    ALTER TABLE public.credit_cards
      ADD CONSTRAINT chk_credit_cards_skin
      CHECK (skin IN ('black', 'platinum', 'green', 'blue', 'qg_orange', 'graphite', 'burgundy'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_credit_cards_monthly_ceiling_cents'
       AND conrelid = 'public.credit_cards'::regclass
  ) THEN
    ALTER TABLE public.credit_cards
      ADD CONSTRAINT chk_credit_cards_monthly_ceiling_cents
      CHECK (
        monthly_ceiling_cents IS NULL
        OR (monthly_ceiling_cents > 0 AND monthly_ceiling_cents <= 10000000000000)
      );
  END IF;
END
$$;

-- ============================================================================
-- 2. CREDIT CONTAINMENT PLANS (GLOBAL MONTHLY CEILING PER SCOPE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.credit_containment_plans (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id                  UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id                 UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility                    TEXT NOT NULL DEFAULT 'SHARED' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  global_monthly_ceiling_cents  BIGINT NOT NULL CHECK (
                                  global_monthly_ceiling_cents > 0
                                  AND global_monthly_ceiling_cents <= 10000000000000
                                ),
  currency                      CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Single household plan per (workspace, currency) for SHARED; per-user plan for PRIVATE
CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_containment_plans_shared
  ON public.credit_containment_plans (workspace_id, currency)
  WHERE visibility = 'SHARED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_containment_plans_private
  ON public.credit_containment_plans (workspace_id, owner_user_id, currency)
  WHERE visibility = 'PRIVATE';

-- ============================================================================
-- 3. CREDIT EXIT PLANS (MONTHLY CAP + TARGET MONTHS GLIDEPATH)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.credit_exit_plans (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id             UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id            UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility               TEXT NOT NULL DEFAULT 'SHARED' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  monthly_credit_cap_cents BIGINT NOT NULL CHECK (
                             monthly_credit_cap_cents >= 0
                             AND monthly_credit_cap_cents <= 10000000000000
                           ),
  target_months            INTEGER NOT NULL CHECK (target_months BETWEEN 1 AND 60),
  start_month              CHAR(7) NOT NULL CHECK (start_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  currency                 CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_exit_plans_shared
  ON public.credit_exit_plans (workspace_id, currency)
  WHERE visibility = 'SHARED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_exit_plans_private
  ON public.credit_exit_plans (workspace_id, owner_user_id, currency)
  WHERE visibility = 'PRIVATE';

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
        'NOTE_DELETED',
        'CARD_APPEARANCE_UPDATED',
        'CONTAINMENT_PLAN_UPDATED',
        'CREDIT_EXIT_PLAN_UPDATED'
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
      public.credit_containment_plans,
      public.credit_exit_plans
    TO qg_app;
  END IF;
END
$$;
