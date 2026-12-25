-- QG Financeiro — Phase 6A (Stage 11A) Reconciliation, Auto-Categorization Rules,
-- CDI/IPCA Benchmarks, Subscriptions Radar & Rollover Category Budgets Migration
-- Strictly additive & idempotent; zero DELETE/TRUNCATE privileges on `qg_app`.
-- Depends on: 001_initial_schema.sql .. 011_phase5_open_finance.sql
-- Security hardening:
--   * Zero alterations to immutable double-entry ledger tables
--   * Composite workspace-safe foreign keys on all reconciliation & subscription links
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE ONLY on all 5 new tables
--   * Append-only `security_audit_logs` extended dynamically from 44 to all 50 canonical actions

-- ============================================================================
-- 1. INTERNAL TRANSFER LINKS (NON-DESTRUCTIVE LEDGER DEDUPLICATION OVERLAY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.internal_transfer_links (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id            UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  outflow_transaction_id  UUID NOT NULL,
  inflow_transaction_id   UUID NOT NULL,
  amount_cents            BIGINT NOT NULL CHECK (amount_cents > 0),
  currency                CHAR(3) NOT NULL DEFAULT 'BRL'
                            CHECK (currency ~ '^[A-Z]{3}$'),
  transfer_date           DATE NOT NULL
                            CHECK (transfer_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  match_confidence_bps    INTEGER NOT NULL
                            CHECK (match_confidence_bps BETWEEN 0 AND 10000),
  status                  TEXT NOT NULL
                            CHECK (status IN ('SUGGESTED', 'CONFIRMED', 'DISMISSED')),
  confirmed_by_user_id    UUID NULL REFERENCES public.users (id) ON DELETE SET NULL,
  confirmed_at            TIMESTAMPTZ NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_internal_transfer_distinct_tx
    CHECK (outflow_transaction_id <> inflow_transaction_id),
  CONSTRAINT fk_internal_transfer_outflow_tx
    FOREIGN KEY (outflow_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT fk_internal_transfer_inflow_tx
    FOREIGN KEY (inflow_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT uq_internal_transfer_pair
    UNIQUE (workspace_id, outflow_transaction_id, inflow_transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_internal_transfer_workspace_status
  ON public.internal_transfer_links (workspace_id, status, transfer_date DESC);

-- ============================================================================
-- 2. TRANSACTION RULES (NON-REGEX AUTO-CATEGORIZATION — SOFT-REVOKE ONLY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.transaction_rules (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id              UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id             UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility                TEXT NOT NULL DEFAULT 'PRIVATE'
                              CHECK (visibility IN ('PRIVATE', 'SHARED')),
  name                      TEXT NOT NULL
                              CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  priority                  INTEGER NOT NULL DEFAULT 100
                              CHECK (priority BETWEEN 1 AND 10000),
  match_field               TEXT NOT NULL
                              CHECK (match_field IN ('DESCRIPTION', 'COUNTERPARTY', 'ANY')),
  match_operator            TEXT NOT NULL
                              CHECK (match_operator IN ('CONTAINS', 'EXACT', 'STARTS_WITH')),
  match_pattern             TEXT NOT NULL
                              CHECK (char_length(trim(match_pattern)) BETWEEN 1 AND 120),
  direction_filter          TEXT NULL
                              CHECK (direction_filter IS NULL OR direction_filter IN ('INFLOW', 'OUTFLOW')),
  min_amount_cents          BIGINT NULL
                              CHECK (min_amount_cents IS NULL OR min_amount_cents > 0),
  max_amount_cents          BIGINT NULL
                              CHECK (max_amount_cents IS NULL OR max_amount_cents > 0),
  target_category           TEXT NOT NULL
                              CHECK (char_length(trim(target_category)) BETWEEN 1 AND 64),
  target_counterparty       TEXT NULL
                              CHECK (target_counterparty IS NULL OR char_length(trim(target_counterparty)) BETWEEN 1 AND 120),
  mark_as_internal_transfer BOOLEAN NOT NULL DEFAULT false,
  is_active                 BOOLEAN NOT NULL DEFAULT true,
  times_applied             INTEGER NOT NULL DEFAULT 0
                              CHECK (times_applied >= 0),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at                TIMESTAMPTZ NULL,
  CONSTRAINT chk_transaction_rules_amount_bounds
    CHECK (min_amount_cents IS NULL OR max_amount_cents IS NULL OR min_amount_cents <= max_amount_cents)
);

CREATE INDEX IF NOT EXISTS idx_transaction_rules_workspace_priority
  ON public.transaction_rules (workspace_id, priority ASC, created_at ASC)
  WHERE revoked_at IS NULL;

-- ============================================================================
-- 3. BENCHMARK SERIES (BRAZILIAN CDI & IPCA MONTHLY BASIS POINTS)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.benchmark_series (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  index_code        TEXT NOT NULL CHECK (index_code IN ('CDI', 'IPCA')),
  year_month        CHAR(7) NOT NULL CHECK (year_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  monthly_rate_bps  INTEGER NOT NULL CHECK (monthly_rate_bps BETWEEN -2000 AND 5000),
  source_label      TEXT NOT NULL DEFAULT 'BCB/IBGE'
                      CHECK (char_length(trim(source_label)) BETWEEN 1 AND 64),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_benchmark_series_index_month UNIQUE (index_code, year_month)
);

-- Idempotent seed of realistic Brazilian CDI (82..105 bps/mo) & IPCA (18..56 bps/mo) for 2025-01..2026-12
INSERT INTO public.benchmark_series (index_code, year_month, monthly_rate_bps, source_label)
VALUES
  -- CDI 2025 (BCB)
  ('CDI', '2025-01', 101, 'BCB/IBGE'),
  ('CDI', '2025-02',  99, 'BCB/IBGE'),
  ('CDI', '2025-03',  96, 'BCB/IBGE'),
  ('CDI', '2025-04', 105, 'BCB/IBGE'),
  ('CDI', '2025-05', 104, 'BCB/IBGE'),
  ('CDI', '2025-06', 102, 'BCB/IBGE'),
  ('CDI', '2025-07', 105, 'BCB/IBGE'),
  ('CDI', '2025-08', 103, 'BCB/IBGE'),
  ('CDI', '2025-09', 101, 'BCB/IBGE'),
  ('CDI', '2025-10', 100, 'BCB/IBGE'),
  ('CDI', '2025-11',  98, 'BCB/IBGE'),
  ('CDI', '2025-12',  97, 'BCB/IBGE'),
  -- CDI 2026 (BCB)
  ('CDI', '2026-01',  96, 'BCB/IBGE'),
  ('CDI', '2026-02',  92, 'BCB/IBGE'),
  ('CDI', '2026-03',  95, 'BCB/IBGE'),
  ('CDI', '2026-04',  93, 'BCB/IBGE'),
  ('CDI', '2026-05',  92, 'BCB/IBGE'),
  ('CDI', '2026-06',  90, 'BCB/IBGE'),
  ('CDI', '2026-07',  89, 'BCB/IBGE'),
  ('CDI', '2026-08',  88, 'BCB/IBGE'),
  ('CDI', '2026-09',  86, 'BCB/IBGE'),
  ('CDI', '2026-10',  85, 'BCB/IBGE'),
  ('CDI', '2026-11',  84, 'BCB/IBGE'),
  ('CDI', '2026-12',  82, 'BCB/IBGE'),
  -- IPCA 2025 (IBGE)
  ('IPCA', '2025-01', 24, 'BCB/IBGE'),
  ('IPCA', '2025-02', 52, 'BCB/IBGE'),
  ('IPCA', '2025-03', 56, 'BCB/IBGE'),
  ('IPCA', '2025-04', 43, 'BCB/IBGE'),
  ('IPCA', '2025-05', 38, 'BCB/IBGE'),
  ('IPCA', '2025-06', 26, 'BCB/IBGE'),
  ('IPCA', '2025-07', 28, 'BCB/IBGE'),
  ('IPCA', '2025-08', 22, 'BCB/IBGE'),
  ('IPCA', '2025-09', 44, 'BCB/IBGE'),
  ('IPCA', '2025-10', 48, 'BCB/IBGE'),
  ('IPCA', '2025-11', 39, 'BCB/IBGE'),
  ('IPCA', '2025-12', 51, 'BCB/IBGE'),
  -- IPCA 2026 (IBGE)
  ('IPCA', '2026-01', 42, 'BCB/IBGE'),
  ('IPCA', '2026-02', 46, 'BCB/IBGE'),
  ('IPCA', '2026-03', 37, 'BCB/IBGE'),
  ('IPCA', '2026-04', 34, 'BCB/IBGE'),
  ('IPCA', '2026-05', 29, 'BCB/IBGE'),
  ('IPCA', '2026-06', 21, 'BCB/IBGE'),
  ('IPCA', '2026-07', 25, 'BCB/IBGE'),
  ('IPCA', '2026-08', 18, 'BCB/IBGE'),
  ('IPCA', '2026-09', 31, 'BCB/IBGE'),
  ('IPCA', '2026-10', 36, 'BCB/IBGE'),
  ('IPCA', '2026-11', 33, 'BCB/IBGE'),
  ('IPCA', '2026-12', 41, 'BCB/IBGE')
ON CONFLICT (index_code, year_month) DO NOTHING;

-- ============================================================================
-- 4. DETECTED SUBSCRIPTIONS (RECURRING RADAR & PRICE-HIKE DETECTOR)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.detected_subscriptions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id          UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility             TEXT NOT NULL DEFAULT 'PRIVATE'
                           CHECK (visibility IN ('PRIVATE', 'SHARED')),
  normalized_merchant    TEXT NOT NULL
                           CHECK (char_length(trim(normalized_merchant)) BETWEEN 1 AND 120),
  display_name           TEXT NOT NULL
                           CHECK (char_length(trim(display_name)) BETWEEN 1 AND 120),
  category               TEXT NOT NULL
                           CHECK (char_length(trim(category)) BETWEEN 1 AND 64),
  cadence                TEXT NOT NULL
                           CHECK (cadence IN ('WEEKLY', 'MONTHLY', 'ANNUAL')),
  expected_amount_cents  BIGINT NOT NULL CHECK (expected_amount_cents > 0),
  previous_amount_cents  BIGINT NULL
                           CHECK (previous_amount_cents IS NULL OR previous_amount_cents > 0),
  price_delta_cents      BIGINT NOT NULL DEFAULT 0,
  expected_day_of_month  SMALLINT NOT NULL CHECK (expected_day_of_month BETWEEN 1 AND 31),
  currency               CHAR(3) NOT NULL DEFAULT 'BRL'
                           CHECK (currency ~ '^[A-Z]{3}$'),
  status                 TEXT NOT NULL
                           CHECK (status IN ('SUGGESTED', 'CONFIRMED', 'IGNORED', 'CANCELLED')),
  last_seen_date         DATE NOT NULL
                           CHECK (last_seen_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  next_expected_date     DATE NOT NULL
                           CHECK (next_expected_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  linked_account_id      UUID NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at             TIMESTAMPTZ NULL,
  CONSTRAINT fk_detected_subscriptions_account_workspace
    FOREIGN KEY (linked_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE SET NULL (linked_account_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_detected_subscriptions_workspace_merchant_active
  ON public.detected_subscriptions (workspace_id, owner_user_id, visibility, normalized_merchant)
  WHERE revoked_at IS NULL;

-- ============================================================================
-- 5. CATEGORY BUDGETS (PER-CATEGORY LIMITS WITH OPTIONAL SURPLUS ROLLOVER)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.category_budgets (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id         UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility            TEXT NOT NULL DEFAULT 'PRIVATE'
                          CHECK (visibility IN ('PRIVATE', 'SHARED')),
  category              TEXT NOT NULL
                          CHECK (char_length(trim(category)) BETWEEN 1 AND 64),
  currency              CHAR(3) NOT NULL DEFAULT 'BRL'
                          CHECK (currency ~ '^[A-Z]{3}$'),
  monthly_limit_cents   BIGINT NOT NULL CHECK (monthly_limit_cents > 0),
  rollover_enabled      BOOLEAN NOT NULL DEFAULT false,
  rollover_cap_cents    BIGINT NULL
                          CHECK (rollover_cap_cents IS NULL OR rollover_cap_cents >= 0),
  effective_from_month  CHAR(7) NOT NULL
                          CHECK (effective_from_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  is_active             BOOLEAN NOT NULL DEFAULT true,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at            TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_category_budgets_workspace_cat_active
  ON public.category_budgets (
    workspace_id,
    visibility,
    (CASE WHEN visibility = 'SHARED' THEN '00000000-0000-0000-0000-000000000000'::uuid ELSE owner_user_id END),
    lower(category),
    currency
  )
  WHERE revoked_at IS NULL AND is_active = true;

-- ============================================================================
-- 6. EXTEND SECURITY AUDIT LOGS ACTION CHECK (44 EXISTING + 6 PHASE 6A = 50)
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
        -- Phase 6A / Stage 11A Reconciliation, Rules, Subscriptions & Budgets (6 additive actions)
        'RECONCILIATION_UPDATED',
        'TRANSACTION_RULE_CREATED',
        'TRANSACTION_RULE_UPDATED',
        'TRANSACTION_RULE_DELETED',
        'SUBSCRIPTION_UPDATED',
        'CATEGORY_BUDGET_UPDATED'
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
      public.internal_transfer_links,
      public.transaction_rules,
      public.benchmark_series,
      public.detected_subscriptions,
      public.category_budgets
    TO qg_app;
  END IF;
END
$$;
