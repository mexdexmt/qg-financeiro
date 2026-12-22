-- QG Financeiro — Stage M2 Delta Migration (Credit Cards, Statement Payments & Cash-Flow Forecast)
-- Depends on: 001_initial_schema.sql, 002_m1_security_hardening.sql
-- Security hardening:
--   * All trigger functions pin `SET search_path = pg_catalog, public` and qualify `public.*` (QG-SEC-017)
--   * Least-privilege `qg_app`: SELECT/INSERT only on append-only `statement_payments`;
--     SELECT/INSERT/UPDATE only on soft-deletable `recurring_cashflows` (QG-SEC-003)

-- ============================================================================
-- 1. CARD STATEMENTS: ADD 'PARTIAL' STATUS & paid_cents <= total_cents GUARD
-- ============================================================================

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  -- Safely drop PostgreSQL's inline status CHECK from 001_initial_schema.sql
  -- using pg_attribute lookup (avoids dependence on pg_get_constraintdef formatting).
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_attribute a
        ON a.attrelid = c.conrelid
       AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'public.card_statements'::regclass
       AND c.contype = 'c'
       AND a.attname = 'status'
       AND c.conname <> 'chk_card_statements_status'
  LOOP
    EXECUTE format('ALTER TABLE public.card_statements DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_card_statements_status'
       AND conrelid = 'public.card_statements'::regclass
  ) THEN
    ALTER TABLE public.card_statements
      ADD CONSTRAINT chk_card_statements_status
      CHECK (status IN ('OPEN', 'CLOSED', 'PARTIAL', 'PAID', 'OVERDUE'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_card_statements_paid_lte_total'
       AND conrelid = 'public.card_statements'::regclass
  ) THEN
    ALTER TABLE public.card_statements
      ADD CONSTRAINT chk_card_statements_paid_lte_total
      CHECK (paid_cents >= 0 AND paid_cents <= total_cents);
  END IF;
END
$$;

-- ============================================================================
-- 2. INSTALLMENT PLANS: ADD request_hash, expense_account_id & ledger_transaction_id
-- ============================================================================

ALTER TABLE public.installment_plans
  ADD COLUMN IF NOT EXISTS request_hash CHAR(64) NOT NULL DEFAULT repeat('0', 64),
  ADD COLUMN IF NOT EXISTS expense_account_id UUID NULL,
  ADD COLUMN IF NOT EXISTS ledger_transaction_id UUID NULL;

ALTER TABLE public.installment_plans
  ALTER COLUMN request_hash DROP DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_installment_plans_request_hash'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT chk_installment_plans_request_hash
      CHECK (request_hash ~ '^[0-9a-f]{64}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'fk_installment_plans_expense_account_workspace'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT fk_installment_plans_expense_account_workspace
      FOREIGN KEY (expense_account_id, workspace_id)
      REFERENCES public.accounts (id, workspace_id)
      ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'uq_installment_plans_ledger_transaction'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT uq_installment_plans_ledger_transaction
      UNIQUE (ledger_transaction_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'fk_installment_plans_tx_workspace'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT fk_installment_plans_tx_workspace
      FOREIGN KEY (ledger_transaction_id, workspace_id)
      REFERENCES public.ledger_transactions (id, workspace_id)
      ON DELETE RESTRICT;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_installment_plans_card_status
  ON public.installment_plans (credit_card_id, status, purchase_date DESC, created_at DESC);

-- ============================================================================
-- 3. STATEMENT PAYMENTS (APPEND-ONLY + USER-SCOPED IDEMPOTENCY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.statement_payments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  owner_user_id          UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  credit_card_id         UUID NOT NULL,
  card_statement_id      UUID NOT NULL,
  source_account_id      UUID NOT NULL,
  ledger_transaction_id  UUID NOT NULL,
  idempotency_key        TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash           CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  amount_cents           BIGINT NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 10000000000000),
  effective_date         DATE NOT NULL CHECK (effective_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_statement_payments_ledger_tx UNIQUE (ledger_transaction_id),
  CONSTRAINT uq_statement_payments_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_statement_payments_card_workspace
    FOREIGN KEY (credit_card_id, workspace_id)
    REFERENCES public.credit_cards (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_statement_payments_statement_workspace
    FOREIGN KEY (card_statement_id, workspace_id)
    REFERENCES public.card_statements (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_statement_payments_source_account_workspace
    FOREIGN KEY (source_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_statement_payments_tx_workspace
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_statement_payments_statement
  ON public.statement_payments (card_statement_id, created_at DESC);

-- Append-only immutability trigger on statement_payments (reuses hardened fn_prevent_ledger_mutation)
DROP TRIGGER IF EXISTS trg_statement_payments_immutable ON public.statement_payments;

CREATE TRIGGER trg_statement_payments_immutable
  BEFORE UPDATE OR DELETE ON public.statement_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- Validate source_account is active ASSET matching card currency, and statement belongs to credit_card_id
CREATE OR REPLACE FUNCTION public.fn_validate_statement_payment_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_stmt RECORD;
  v_card RECORD;
  v_acct RECORD;
BEGIN
  SELECT credit_card_id
    INTO v_stmt
    FROM public.card_statements
   WHERE id = NEW.card_statement_id
     AND workspace_id = NEW.workspace_id;

  IF NOT FOUND OR v_stmt.credit_card_id <> NEW.credit_card_id THEN
    RAISE EXCEPTION 'card_statement % does not belong to credit_card %',
      NEW.card_statement_id, NEW.credit_card_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT currency
    INTO v_card
    FROM public.credit_cards
   WHERE id = NEW.credit_card_id
     AND workspace_id = NEW.workspace_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'credit_card % not found in workspace %',
      NEW.credit_card_id, NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT type, currency, is_archived
    INTO v_acct
    FROM public.accounts
   WHERE id = NEW.source_account_id
     AND workspace_id = NEW.workspace_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'source account % not found in workspace %',
      NEW.source_account_id, NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_acct.type <> 'ASSET' THEN
    RAISE EXCEPTION 'statement payment source account % must be of type ASSET (found %)',
      NEW.source_account_id, v_acct.type
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_acct.currency <> v_card.currency THEN
    RAISE EXCEPTION 'statement payment source account currency (%) must match card currency (%)',
      v_acct.currency, v_card.currency
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_acct.is_archived THEN
    RAISE EXCEPTION 'cannot pay statement from archived account %', NEW.source_account_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_statement_payments_validate ON public.statement_payments;

CREATE TRIGGER trg_statement_payments_validate
  BEFORE INSERT ON public.statement_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_statement_payment_insert();

-- ============================================================================
-- 4. RECURRING CASH-FLOWS (PERSISTED FORECAST BASELINE — SOFT DELETE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.recurring_cashflows (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  owner_user_id  UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  visibility     TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  name           TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  direction      TEXT NOT NULL CHECK (direction IN ('INCOME', 'EXPENSE')),
  amount_cents   BIGINT NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 10000000000000),
  currency       CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  day_of_month   SMALLINT NOT NULL CHECK (day_of_month BETWEEN 1 AND 28),
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_recurring_cashflows_workspace_active
  ON public.recurring_cashflows (workspace_id, visibility, owner_user_id, currency)
  WHERE is_active = true;

-- ============================================================================
-- 5. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    -- Append-only statement payments: SELECT & INSERT ONLY (zero UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON TABLE public.statement_payments TO qg_app;
    -- Soft-deletable recurring cash-flows: SELECT, INSERT, UPDATE ONLY (zero DELETE/TRUNCATE)
    GRANT SELECT, INSERT, UPDATE ON TABLE public.recurring_cashflows TO qg_app;
  END IF;
END
$$;
