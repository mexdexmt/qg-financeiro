-- QG Financeiro — Stage M3 Delta Migration (Allocation Buckets, Split Executions & Savings Goals)
-- Depends on: 001_initial_schema.sql, 002_m1_security_hardening.sql, 003_m2_cards_forecast.sql
-- Security hardening:
--   * All trigger functions pin `SET search_path = pg_catalog, public` and qualify `public.*` (QG-SEC-017)
--   * Least-privilege `qg_app`: SELECT/INSERT only on append-only `bucket_split_executions` (QG-SEC-003)

-- ============================================================================
-- 1. ALLOCATION BUCKETS: sort_order, currency, linked_account_id & ASSET GUARD
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'allocation_buckets'
       AND column_name = 'display_order'
  ) AND NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'allocation_buckets'
       AND column_name = 'sort_order'
  ) THEN
    ALTER TABLE public.allocation_buckets RENAME COLUMN display_order TO sort_order;
  END IF;
END
$$;

ALTER TABLE public.allocation_buckets
  ALTER COLUMN category SET DEFAULT 'CUSTOM';

ALTER TABLE public.allocation_buckets
  ADD COLUMN IF NOT EXISTS currency CHAR(3) NOT NULL DEFAULT 'BRL',
  ADD COLUMN IF NOT EXISTS linked_account_id UUID NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_allocation_buckets_currency'
       AND conrelid = 'public.allocation_buckets'::regclass
  ) THEN
    ALTER TABLE public.allocation_buckets
      ADD CONSTRAINT chk_allocation_buckets_currency
      CHECK (currency ~ '^[A-Z]{3}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'fk_allocation_buckets_account_workspace'
       AND conrelid = 'public.allocation_buckets'::regclass
  ) THEN
    ALTER TABLE public.allocation_buckets
      ADD CONSTRAINT fk_allocation_buckets_account_workspace
      FOREIGN KEY (linked_account_id, workspace_id)
      REFERENCES public.accounts (id, workspace_id)
      ON DELETE SET NULL (linked_account_id);
  END IF;
END
$$;

-- Enforce unique active bucket names & unique non-null linked_account_id per scope
CREATE UNIQUE INDEX IF NOT EXISTS uq_allocation_buckets_private_name_active
  ON public.allocation_buckets (workspace_id, owner_user_id, currency, lower(trim(name)))
  WHERE is_active = true AND visibility = 'PRIVATE';

CREATE UNIQUE INDEX IF NOT EXISTS uq_allocation_buckets_shared_name_active
  ON public.allocation_buckets (workspace_id, currency, lower(trim(name)))
  WHERE is_active = true AND visibility = 'SHARED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_allocation_buckets_private_account_active
  ON public.allocation_buckets (workspace_id, owner_user_id, currency, linked_account_id)
  WHERE is_active = true AND visibility = 'PRIVATE' AND linked_account_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_allocation_buckets_shared_account_active
  ON public.allocation_buckets (workspace_id, currency, linked_account_id)
  WHERE is_active = true AND visibility = 'SHARED' AND linked_account_id IS NOT NULL;

-- Validate linked_account_id is an active ASSET matching currency & visibility/owner rules (QG-SEC-017)
CREATE OR REPLACE FUNCTION public.fn_validate_allocation_bucket_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_acct RECORD;
BEGIN
  IF NEW.linked_account_id IS NOT NULL AND NEW.is_active THEN
    SELECT type, currency, visibility, owner_user_id, is_archived
      INTO v_acct
      FROM public.accounts
     WHERE id = NEW.linked_account_id
       AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'linked account % not found in workspace %',
        NEW.linked_account_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF v_acct.type <> 'ASSET' THEN
      RAISE EXCEPTION 'allocation bucket linked_account_id % must reference an ASSET account (found %)',
        NEW.linked_account_id, v_acct.type
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_acct.currency <> NEW.currency THEN
      RAISE EXCEPTION 'allocation bucket currency (%) must match linked account currency (%)',
        NEW.currency, v_acct.currency
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_acct.is_archived THEN
      RAISE EXCEPTION 'cannot link allocation bucket to archived account %', NEW.linked_account_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.visibility = 'SHARED' AND v_acct.visibility = 'PRIVATE' THEN
      RAISE EXCEPTION 'SHARED allocation bucket cannot link to PRIVATE account %', NEW.linked_account_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_acct.visibility = 'PRIVATE' AND v_acct.owner_user_id <> NEW.owner_user_id THEN
      RAISE EXCEPTION 'cannot link allocation bucket to another user''s PRIVATE account %', NEW.linked_account_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_allocation_buckets_validate_account ON public.allocation_buckets;

CREATE TRIGGER trg_allocation_buckets_validate_account
  BEFORE INSERT OR UPDATE OF linked_account_id, workspace_id, currency, visibility, owner_user_id, is_active
  ON public.allocation_buckets
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_allocation_bucket_account();

-- ============================================================================
-- 2. BUCKET SPLIT EXECUTIONS (APPEND-ONLY + USER-SCOPED IDEMPOTENCY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.bucket_split_executions (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id              UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  owner_user_id             UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  source_account_id         UUID NOT NULL,
  ledger_transaction_id     UUID NOT NULL,
  idempotency_key           TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash              CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  currency                  CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  visibility                TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  total_cents               BIGINT NOT NULL CHECK (total_cents > 0 AND total_cents <= 10000000000000),
  net_transferred_cents     BIGINT NOT NULL CHECK (net_transferred_cents > 0 AND net_transferred_cents <= total_cents),
  retained_in_source_cents  BIGINT NOT NULL DEFAULT 0 CHECK (retained_in_source_cents >= 0 AND retained_in_source_cents < total_cents),
  effective_date            DATE NOT NULL CHECK (effective_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  description               TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 255),
  allocations_json          JSONB NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_bucket_split_sum CHECK (net_transferred_cents + retained_in_source_cents = total_cents),
  CONSTRAINT uq_bucket_split_executions_ledger_tx UNIQUE (ledger_transaction_id),
  CONSTRAINT uq_bucket_split_executions_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_bucket_split_source_account_workspace
    FOREIGN KEY (source_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_bucket_split_tx_workspace
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_bucket_split_executions_workspace_date
  ON public.bucket_split_executions (workspace_id, effective_date DESC, created_at DESC);

DROP TRIGGER IF EXISTS trg_bucket_split_executions_immutable ON public.bucket_split_executions;

CREATE TRIGGER trg_bucket_split_executions_immutable
  BEFORE UPDATE OR DELETE ON public.bucket_split_executions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- ============================================================================
-- 3. SAVINGS GOALS: manual_current_cents, monthly_contribution_cents, is_active & GUARDS
-- ============================================================================

ALTER TABLE public.savings_goals
  ADD COLUMN IF NOT EXISTS manual_current_cents BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS monthly_contribution_cents BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_savings_goals_target_cents_max'
       AND conrelid = 'public.savings_goals'::regclass
  ) THEN
    ALTER TABLE public.savings_goals
      ADD CONSTRAINT chk_savings_goals_target_cents_max
      CHECK (target_cents <= 10000000000000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_savings_goals_manual_current_cents'
       AND conrelid = 'public.savings_goals'::regclass
  ) THEN
    ALTER TABLE public.savings_goals
      ADD CONSTRAINT chk_savings_goals_manual_current_cents
      CHECK (manual_current_cents >= 0 AND manual_current_cents <= 10000000000000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_savings_goals_monthly_contribution_cents'
       AND conrelid = 'public.savings_goals'::regclass
  ) THEN
    ALTER TABLE public.savings_goals
      ADD CONSTRAINT chk_savings_goals_monthly_contribution_cents
      CHECK (monthly_contribution_cents >= 0 AND monthly_contribution_cents <= 10000000000000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_savings_goals_target_date_range'
       AND conrelid = 'public.savings_goals'::regclass
  ) THEN
    ALTER TABLE public.savings_goals
      ADD CONSTRAINT chk_savings_goals_target_date_range
      CHECK (target_date IS NULL OR target_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31');
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_savings_goals_workspace_active
  ON public.savings_goals (workspace_id, visibility, owner_user_id, target_date)
  WHERE is_active = true;

-- Validate linked_account_id (active ASSET + currency + visibility) & allocation_bucket_id (visibility)
CREATE OR REPLACE FUNCTION public.fn_validate_savings_goal_links()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_acct   RECORD;
  v_bucket RECORD;
BEGIN
  IF NEW.is_active THEN
    IF NEW.linked_account_id IS NOT NULL THEN
      SELECT type, currency, visibility, owner_user_id, is_archived
        INTO v_acct
        FROM public.accounts
       WHERE id = NEW.linked_account_id
         AND workspace_id = NEW.workspace_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'linked account % not found in workspace %',
          NEW.linked_account_id, NEW.workspace_id
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      IF v_acct.type <> 'ASSET' THEN
        RAISE EXCEPTION 'savings goal linked_account_id % must reference an ASSET account (found %)',
          NEW.linked_account_id, v_acct.type
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_acct.currency <> NEW.currency THEN
        RAISE EXCEPTION 'savings goal currency (%) must match linked account currency (%)',
          NEW.currency, v_acct.currency
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_acct.is_archived THEN
        RAISE EXCEPTION 'cannot link savings goal to archived account %', NEW.linked_account_id
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.visibility = 'SHARED' AND v_acct.visibility = 'PRIVATE' THEN
        RAISE EXCEPTION 'SHARED savings goal cannot link to PRIVATE account %', NEW.linked_account_id
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_acct.visibility = 'PRIVATE' AND v_acct.owner_user_id <> NEW.owner_user_id THEN
        RAISE EXCEPTION 'cannot link savings goal to another user''s PRIVATE account %', NEW.linked_account_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF NEW.allocation_bucket_id IS NOT NULL THEN
      SELECT currency, visibility, owner_user_id, is_active
        INTO v_bucket
        FROM public.allocation_buckets
       WHERE id = NEW.allocation_bucket_id
         AND workspace_id = NEW.workspace_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'allocation bucket % not found in workspace %',
          NEW.allocation_bucket_id, NEW.workspace_id
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      IF v_bucket.currency <> NEW.currency THEN
        RAISE EXCEPTION 'savings goal currency (%) must match allocation bucket currency (%)',
          NEW.currency, v_bucket.currency
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.visibility = 'SHARED' AND v_bucket.visibility = 'PRIVATE' THEN
        RAISE EXCEPTION 'SHARED savings goal cannot link to PRIVATE allocation bucket %', NEW.allocation_bucket_id
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_bucket.visibility = 'PRIVATE' AND v_bucket.owner_user_id <> NEW.owner_user_id THEN
        RAISE EXCEPTION 'cannot link savings goal to another user''s PRIVATE allocation bucket %', NEW.allocation_bucket_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_savings_goals_validate_links ON public.savings_goals;

CREATE TRIGGER trg_savings_goals_validate_links
  BEFORE INSERT OR UPDATE OF linked_account_id, allocation_bucket_id, workspace_id, currency, visibility, owner_user_id, is_active
  ON public.savings_goals
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_savings_goal_links();

-- ============================================================================
-- 4. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    -- Append-only split executions: SELECT & INSERT ONLY (zero UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON TABLE public.bucket_split_executions TO qg_app;
    -- Ensure allocation_buckets & savings_goals retain SELECT, INSERT, UPDATE only
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public.allocation_buckets,
      public.savings_goals
    TO qg_app;
  END IF;
END
$$;
