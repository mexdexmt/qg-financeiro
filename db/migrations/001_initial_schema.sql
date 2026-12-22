-- QG Financeiro — Initial PostgreSQL 16 Schema (M1 + M2-Ready Foundation)
-- Canonical reference: docs/specs/01-foundation-and-ledger-spec.md (§3)
-- Security hardening: docs/security/01-m0-m1-threat-model-and-infra-audit.md
--   * QG-SEC-003: Least-privilege runtime role `qg_app` (SELECT/INSERT only on ledger)
--   * QG-SEC-004: User-scoped idempotency `(workspace_id, owner_user_id, idempotency_key)`
--   * QG-SEC-006: Composite `(id, workspace_id, currency)` FKs, visibility/owner/archived guards,
--                 transaction sealing via `created_xid`, reversal-chain guard, LIABILITY card guard
--   * QG-SEC-009: Non-quadratic O(N) deferred balance check on `ledger_transactions` (2..50 entries)

-- ============================================================================
-- 1. USERS & WORKSPACES (M1 — Day-1 Family Extensible)
-- ============================================================================

CREATE TABLE users (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email          TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  display_name   TEXT NOT NULL CHECK (char_length(trim(display_name)) BETWEEN 1 AND 100),
  token_version  INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_email_normalized_chk CHECK (
    email = lower(trim(email)) AND char_length(email) BETWEEN 3 AND 254
  )
);

CREATE UNIQUE INDEX uq_users_email_lower ON users (lower(email));

CREATE TABLE workspaces (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  type                TEXT NOT NULL CHECK (type IN ('PERSONAL', 'FAMILY')),
  default_currency    CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (default_currency ~ '^[A-Z]{3}$'),
  created_by_user_id  UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id  UUID NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('OWNER', 'PARTNER', 'VIEWER')),
  status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INVITED', 'REVOKED')),
  joined_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE INDEX idx_workspace_members_user_active
  ON workspace_members (user_id, workspace_id)
  WHERE status = 'ACTIVE';

-- ============================================================================
-- 2. ACCOUNTS & IMMUTABLE DOUBLE-ENTRY LEDGER (M1)
-- ============================================================================

CREATE TABLE accounts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id  UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  name           TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  type           TEXT NOT NULL CHECK (type IN ('ASSET', 'LIABILITY', 'INCOME', 'EXPENSE', 'EQUITY')),
  subtype        TEXT NOT NULL DEFAULT 'OTHER' CHECK (
                   subtype IN (
                     'CHECKING', 'SAVINGS', 'CASH', 'INVESTMENT',
                     'CREDIT_CARD', 'LOAN',
                     'SALARY', 'OPERATING_EXPENSE', 'OPENING_BALANCE', 'OTHER'
                   )
                 ),
  currency       CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  visibility     TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  is_archived    BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Composite unique keys enable cross-workspace AND single-currency FK enforcement in child tables
  CONSTRAINT uq_accounts_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_accounts_id_workspace_currency UNIQUE (id, workspace_id, currency)
);

CREATE UNIQUE INDEX uq_accounts_workspace_owner_name_active
  ON accounts (workspace_id, owner_user_id, lower(trim(name)))
  WHERE is_archived = false AND visibility = 'PRIVATE';

CREATE UNIQUE INDEX uq_accounts_workspace_shared_name_active
  ON accounts (workspace_id, lower(trim(name)))
  WHERE is_archived = false AND visibility = 'SHARED';

CREATE INDEX idx_accounts_workspace_visibility
  ON accounts (workspace_id, visibility, owner_user_id);

CREATE TABLE ledger_transactions (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id                UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id               UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  idempotency_key             TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash                CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  currency                    CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  effective_date              DATE NOT NULL CHECK (effective_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  description                 TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 255),
  visibility                  TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  reversal_of_transaction_id  UUID NULL,
  -- Seals committed transactions so late entries cannot be appended in a later DB transaction
  created_xid                 XID8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_ledger_transactions_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_ledger_transactions_id_workspace_currency UNIQUE (id, workspace_id, currency),
  -- User-scoped idempotency prevents FAMILY members colliding on or replaying another member's PRIVATE tx (QG-SEC-004)
  CONSTRAINT uq_ledger_transactions_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_ledger_transactions_reversal
    FOREIGN KEY (reversal_of_transaction_id, workspace_id)
    REFERENCES ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_ledger_transactions_not_self_reversal
    CHECK (reversal_of_transaction_id IS NULL OR reversal_of_transaction_id <> id)
);

-- A transaction can be reversed at most once
CREATE UNIQUE INDEX uq_ledger_transactions_single_reversal
  ON ledger_transactions (reversal_of_transaction_id)
  WHERE reversal_of_transaction_id IS NOT NULL;

CREATE INDEX idx_ledger_transactions_workspace_date
  ON ledger_transactions (workspace_id, effective_date DESC, created_at DESC);

CREATE TABLE ledger_entries (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  transaction_id  UUID NOT NULL,
  account_id      UUID NOT NULL,
  currency        CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_cents    BIGINT NOT NULL CHECK (amount_cents <> 0),
  memo            TEXT NULL CHECK (memo IS NULL OR char_length(memo) <= 255),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Defense-in-depth (QG-SEC-006): impossible to mix workspace_ids OR currencies within a transaction
  CONSTRAINT fk_ledger_entries_tx_workspace_currency
    FOREIGN KEY (transaction_id, workspace_id, currency)
    REFERENCES ledger_transactions (id, workspace_id, currency)
    ON DELETE RESTRICT,
  CONSTRAINT fk_ledger_entries_account_workspace_currency
    FOREIGN KEY (account_id, workspace_id, currency)
    REFERENCES accounts (id, workspace_id, currency)
    ON DELETE RESTRICT
);

CREATE INDEX idx_ledger_entries_account_tx ON ledger_entries (account_id, transaction_id);
CREATE INDEX idx_ledger_entries_tx ON ledger_entries (transaction_id);

-- Immutability guards: ledger_transactions and ledger_entries are strictly append-only
CREATE OR REPLACE FUNCTION fn_prevent_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; post a reversal transaction instead', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_transactions_immutable
  BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW
  EXECUTE FUNCTION fn_prevent_ledger_mutation();

CREATE TRIGGER trg_ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION fn_prevent_ledger_mutation();

-- Guard reversal integrity at INSERT time (QG-SEC-006):
-- blocks reversal-of-reversal chains, currency mismatches, and cross-user PRIVATE reversals
CREATE OR REPLACE FUNCTION fn_validate_ledger_transaction_insert()
RETURNS TRIGGER AS $$
DECLARE
  v_target RECORD;
BEGIN
  IF NEW.reversal_of_transaction_id IS NOT NULL THEN
    SELECT id, reversal_of_transaction_id, currency, visibility, owner_user_id
      INTO v_target
      FROM ledger_transactions
     WHERE id = NEW.reversal_of_transaction_id
       AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'reversal target transaction % not found in workspace %',
        NEW.reversal_of_transaction_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF v_target.reversal_of_transaction_id IS NOT NULL THEN
      RAISE EXCEPTION 'cannot reverse transaction % because it is already a reversal',
        NEW.reversal_of_transaction_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_target.currency <> NEW.currency THEN
      RAISE EXCEPTION 'reversal currency (%) must match target transaction currency (%)',
        NEW.currency, v_target.currency
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_target.visibility = 'PRIVATE'
       AND (NEW.visibility <> 'PRIVATE' OR NEW.owner_user_id <> v_target.owner_user_id) THEN
      RAISE EXCEPTION 'reversal of PRIVATE transaction % must be PRIVATE and owned by the same user',
        NEW.reversal_of_transaction_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_transactions_validate
  BEFORE INSERT ON ledger_transactions
  FOR EACH ROW
  EXECUTE FUNCTION fn_validate_ledger_transaction_insert();

-- Guard entry visibility, owner isolation, non-archived accounts, and transaction sealing (QG-SEC-006)
CREATE OR REPLACE FUNCTION fn_validate_ledger_entry_insert()
RETURNS TRIGGER AS $$
DECLARE
  v_tx   RECORD;
  v_acct RECORD;
BEGIN
  SELECT workspace_id, owner_user_id, visibility, currency, created_xid
    INTO v_tx
    FROM ledger_transactions
   WHERE id = NEW.transaction_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger transaction % not found', NEW.transaction_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- Prevent appending stray entries to an already-committed ledger transaction
  IF v_tx.created_xid <> pg_current_xact_id() THEN
    RAISE EXCEPTION 'cannot append entries to an already-committed ledger transaction %', NEW.transaction_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT workspace_id, owner_user_id, visibility, currency, is_archived
    INTO v_acct
    FROM accounts
   WHERE id = NEW.account_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'account % not found', NEW.account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_acct.is_archived THEN
    RAISE EXCEPTION 'cannot post ledger entry to archived account %', NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_tx.visibility = 'SHARED' AND v_acct.visibility = 'PRIVATE' THEN
    RAISE EXCEPTION 'SHARED transaction % cannot reference PRIVATE account %',
      NEW.transaction_id, NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_acct.visibility = 'PRIVATE' AND v_acct.owner_user_id <> v_tx.owner_user_id THEN
    RAISE EXCEPTION 'cannot post entry to another user''s PRIVATE account %', NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_entries_validate
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION fn_validate_ledger_entry_insert();

-- Non-quadratic O(N) deferred double-entry check (QG-SEC-006 & QG-SEC-009):
-- Placed on ledger_transactions (1 row per transaction) so it runs ONCE per transaction at COMMIT,
-- preventing BOTH O(N^2) per-entry scans AND 0-entry orphan transactions.
-- Paired with created_xid sealing above, committed transactions remain permanently balanced.
CREATE OR REPLACE FUNCTION fn_assert_ledger_transaction_balanced()
RETURNS TRIGGER AS $$
DECLARE
  v_count INTEGER;
  v_sum   BIGINT;
BEGIN
  SELECT COUNT(*), COALESCE(SUM(amount_cents), 0)
    INTO v_count, v_sum
    FROM ledger_entries
   WHERE transaction_id = NEW.id;

  IF v_count < 2 OR v_count > 50 THEN
    RAISE EXCEPTION 'ledger transaction % must have between 2 and 50 entries (found %)',
      NEW.id, v_count
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced (sum = % cents)',
      NEW.id, v_sum
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_ledger_transactions_balanced
  AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION fn_assert_ledger_transaction_balanced();

-- ============================================================================
-- 3. CREDIT CARDS, STATEMENTS & INSTALLMENTS (M2-Ready Schema)
-- ============================================================================

CREATE TABLE credit_cards (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id         UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  liability_account_id  UUID NOT NULL,
  name                  TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  last_four             CHAR(4) NULL CHECK (last_four IS NULL OR last_four ~ '^[0-9]{4}$'),
  currency              CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  credit_limit_cents    BIGINT NOT NULL CHECK (credit_limit_cents > 0),
  closing_day           SMALLINT NOT NULL CHECK (closing_day BETWEEN 1 AND 31),
  due_day               SMALLINT NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  visibility            TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  is_archived           BOOLEAN NOT NULL DEFAULT false,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_credit_cards_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_credit_cards_liability_account UNIQUE (liability_account_id),
  CONSTRAINT fk_credit_cards_account_workspace_currency
    FOREIGN KEY (liability_account_id, workspace_id, currency)
    REFERENCES accounts (id, workspace_id, currency)
    ON DELETE RESTRICT
);

-- Enforce that credit_cards.liability_account_id ALWAYS references a LIABILITY account (QG-SEC-006)
-- and respects PRIVATE account ownership/visibility boundaries
CREATE OR REPLACE FUNCTION fn_validate_credit_card_account()
RETURNS TRIGGER AS $$
DECLARE
  v_acct RECORD;
BEGIN
  SELECT type, visibility, owner_user_id, is_archived
    INTO v_acct
    FROM accounts
   WHERE id = NEW.liability_account_id
     AND workspace_id = NEW.workspace_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'liability account % not found in workspace %',
      NEW.liability_account_id, NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_acct.type <> 'LIABILITY' THEN
    RAISE EXCEPTION 'credit_cards.liability_account_id % must reference a LIABILITY account (found %)',
      NEW.liability_account_id, v_acct.type
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_acct.visibility = 'PRIVATE'
     AND (NEW.visibility <> 'PRIVATE' OR NEW.owner_user_id <> v_acct.owner_user_id) THEN
    RAISE EXCEPTION 'credit card backed by PRIVATE liability account % must be PRIVATE and owned by the same user',
      NEW.liability_account_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_cards_validate_account
  BEFORE INSERT OR UPDATE OF liability_account_id, workspace_id, currency, visibility, owner_user_id
  ON credit_cards
  FOR EACH ROW
  EXECUTE FUNCTION fn_validate_credit_card_account();

-- Prevent mutating accounts.type away from LIABILITY while referenced by credit_cards
CREATE OR REPLACE FUNCTION fn_guard_account_type_for_credit_cards()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.type = 'LIABILITY' AND NEW.type <> 'LIABILITY' THEN
    IF EXISTS (SELECT 1 FROM credit_cards WHERE liability_account_id = OLD.id) THEN
      RAISE EXCEPTION 'cannot change account % type from LIABILITY while linked to a credit card', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_accounts_guard_credit_card_type
  BEFORE UPDATE OF type ON accounts
  FOR EACH ROW
  EXECUTE FUNCTION fn_guard_account_type_for_credit_cards();

CREATE TABLE card_statements (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  credit_card_id     UUID NOT NULL,
  statement_month    CHAR(7) NOT NULL CHECK (statement_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  period_start_date  DATE NOT NULL,
  closing_date       DATE NOT NULL,
  due_date           DATE NOT NULL,
  status             TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'PAID', 'OVERDUE')),
  total_cents        BIGINT NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  paid_cents         BIGINT NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_card_statements_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_card_statements_card_month UNIQUE (credit_card_id, statement_month),
  CONSTRAINT chk_card_statements_dates CHECK (period_start_date < closing_date AND due_date >= closing_date),
  CONSTRAINT fk_card_statements_card_workspace
    FOREIGN KEY (credit_card_id, workspace_id)
    REFERENCES credit_cards (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_card_statements_workspace_due ON card_statements (workspace_id, due_date, status);

CREATE TABLE installment_plans (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id       UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  credit_card_id      UUID NOT NULL,
  idempotency_key     TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  description         TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 255),
  purchase_date       DATE NOT NULL,
  total_cents         BIGINT NOT NULL CHECK (total_cents > 0),
  installment_count   SMALLINT NOT NULL CHECK (installment_count BETWEEN 1 AND 120),
  remainder_strategy  TEXT NOT NULL DEFAULT 'FIRST' CHECK (remainder_strategy IN ('FIRST', 'LAST')),
  visibility          TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  status              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_installment_plans_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_installment_plans_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_installment_plans_card_workspace
    FOREIGN KEY (credit_card_id, workspace_id)
    REFERENCES credit_cards (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE TABLE installment_items (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  installment_plan_id    UUID NOT NULL,
  card_statement_id      UUID NULL,
  ledger_transaction_id  UUID NULL,
  installment_number     SMALLINT NOT NULL CHECK (installment_number >= 1),
  amount_cents           BIGINT NOT NULL CHECK (amount_cents >= 0),
  statement_month        CHAR(7) NOT NULL CHECK (statement_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  closing_date           DATE NOT NULL,
  due_date               DATE NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'BILLED', 'PAID', 'CANCELLED')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_installment_items_plan_number UNIQUE (installment_plan_id, installment_number),
  CONSTRAINT chk_installment_items_dates CHECK (due_date >= closing_date),
  CONSTRAINT fk_installment_items_plan_workspace
    FOREIGN KEY (installment_plan_id, workspace_id)
    REFERENCES installment_plans (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_installment_items_statement_workspace
    FOREIGN KEY (card_statement_id, workspace_id)
    REFERENCES card_statements (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_installment_items_tx_workspace
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_installment_items_forecast
  ON installment_items (workspace_id, statement_month, status);

-- ============================================================================
-- 4. ALLOCATION BUCKETS (BASIS POINTS) & SAVINGS GOALS (M2-Ready Schema)
-- ============================================================================

CREATE TABLE allocation_buckets (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id  UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  name           TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  category       TEXT NOT NULL CHECK (
                   category IN ('EMERGENCY_RESERVE', 'FIXED_INCOME', 'VARIABLE_INCOME', 'ESSENTIALS', 'GOALS', 'CUSTOM')
                 ),
  target_bps     INTEGER NOT NULL CHECK (target_bps BETWEEN 0 AND 10000),
  visibility     TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  is_active      BOOLEAN NOT NULL DEFAULT true,
  display_order  SMALLINT NOT NULL DEFAULT 0 CHECK (display_order >= 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_allocation_buckets_id_workspace UNIQUE (id, workspace_id)
);

CREATE INDEX idx_allocation_buckets_scope_active
  ON allocation_buckets (workspace_id, visibility, owner_user_id, display_order)
  WHERE is_active = true;

CREATE TABLE savings_goals (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id         UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  allocation_bucket_id  UUID NULL,
  linked_account_id     UUID NULL,
  name                  TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 120),
  currency              CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  target_cents          BIGINT NOT NULL CHECK (target_cents > 0),
  target_date           DATE NULL,
  visibility            TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  status                TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ACHIEVED', 'PAUSED', 'ARCHIVED')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- PostgreSQL 15+ column-scoped ON DELETE SET NULL preserves NOT NULL workspace_id
  CONSTRAINT fk_savings_goals_bucket_workspace
    FOREIGN KEY (allocation_bucket_id, workspace_id)
    REFERENCES allocation_buckets (id, workspace_id)
    ON DELETE SET NULL (allocation_bucket_id),
  CONSTRAINT fk_savings_goals_account_workspace
    FOREIGN KEY (linked_account_id, workspace_id)
    REFERENCES accounts (id, workspace_id)
    ON DELETE SET NULL (linked_account_id)
);

CREATE INDEX idx_savings_goals_workspace_status
  ON savings_goals (workspace_id, visibility, status);

-- ============================================================================
-- 5. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qg_app') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM qg_app;
    REVOKE CREATE ON SCHEMA public FROM qg_app;
    GRANT USAGE ON SCHEMA public TO qg_app;

    -- Append-only immutable double-entry ledger: SELECT & INSERT ONLY (zero UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON TABLE
      ledger_transactions,
      ledger_entries
    TO qg_app;

    -- Mutable operational tables: SELECT, INSERT, UPDATE ONLY (zero TRUNCATE/DROP/ALTER)
    GRANT SELECT, INSERT, UPDATE ON TABLE
      users,
      workspaces,
      workspace_members,
      accounts,
      credit_cards,
      card_statements,
      installment_plans,
      installment_items,
      allocation_buckets,
      savings_goals
    TO qg_app;

    -- Keep migration ledger table strictly outside runtime role privileges
    IF to_regclass('public.schema_migrations') IS NOT NULL THEN
      REVOKE ALL ON TABLE schema_migrations FROM qg_app;
    END IF;
  END IF;
END
$$;
