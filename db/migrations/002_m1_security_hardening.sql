-- QG Financeiro — M1 Security & Trigger Hardening Migration
-- Addresses AppSec Retest (SEC-02) carry-forward findings:
--   * QG-SEC-017: Pin `SET search_path = pg_catalog, public` and qualify `public.*` on all 6 trigger functions
--   * QG-SEC-018: Force `NEW.created_xid := pg_current_xact_id()` and enforce exact reversal visibility parity
--   * QG-SEC-020: Bound `installment_plans.purchase_date` to 1970..2100 and guard `accounts` visibility/owner drift

-- ============================================================================
-- 1. IMMUTABILITY TRIGGER FUNCTION (QG-SEC-017)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_prevent_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; post a reversal transaction instead', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END;
$$;

-- ============================================================================
-- 2. TRANSACTION INSERT VALIDATION: FORCED created_xid & EXACT REVERSAL VISIBILITY PARITY
--    (QG-SEC-017, QG-SEC-018)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_ledger_transaction_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_target RECORD;
BEGIN
  -- Always enforce server-assigned transaction ID; callers cannot spoof created_xid (QG-SEC-018)
  NEW.created_xid := pg_current_xact_id();

  IF NEW.reversal_of_transaction_id IS NOT NULL THEN
    SELECT id, reversal_of_transaction_id, currency, visibility, owner_user_id
      INTO v_target
      FROM public.ledger_transactions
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

    -- Exact visibility parity: blocks PRIVATE reversal of SHARED tx AND SHARED reversal of PRIVATE tx
    IF NEW.visibility <> v_target.visibility THEN
      RAISE EXCEPTION 'reversal visibility (%) must match target transaction visibility (%)',
        NEW.visibility, v_target.visibility
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_target.visibility = 'PRIVATE' AND NEW.owner_user_id <> v_target.owner_user_id THEN
      RAISE EXCEPTION 'reversal of PRIVATE transaction % must be owned by the same user',
        NEW.reversal_of_transaction_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================================
-- 3. LEDGER ENTRY INSERT VALIDATION (QG-SEC-017)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_ledger_entry_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tx   RECORD;
  v_acct RECORD;
BEGIN
  SELECT workspace_id, owner_user_id, visibility, currency, created_xid
    INTO v_tx
    FROM public.ledger_transactions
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
    FROM public.accounts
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
$$;

-- ============================================================================
-- 4. DEFERRED ZERO-SUM BALANCE CHECK FUNCTION (QG-SEC-017)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_assert_ledger_transaction_balanced()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count INTEGER;
  v_sum   BIGINT;
BEGIN
  SELECT COUNT(*), COALESCE(SUM(amount_cents), 0)
    INTO v_count, v_sum
    FROM public.ledger_entries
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
$$;

-- ============================================================================
-- 5. CREDIT CARD ACCOUNT VALIDATION & ACCOUNT VISIBILITY/OWNER GUARD (QG-SEC-017, QG-SEC-020)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_credit_card_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_acct RECORD;
BEGIN
  SELECT type, visibility, owner_user_id, is_archived
    INTO v_acct
    FROM public.accounts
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
$$;

CREATE OR REPLACE FUNCTION public.fn_guard_account_type_for_credit_cards()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.type = 'LIABILITY' AND NEW.type <> 'LIABILITY' THEN
    IF EXISTS (SELECT 1 FROM public.credit_cards WHERE liability_account_id = OLD.id) THEN
      RAISE EXCEPTION 'cannot change account % type from LIABILITY while linked to a credit card', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.visibility <> OLD.visibility OR NEW.owner_user_id <> OLD.owner_user_id THEN
    IF EXISTS (
      SELECT 1
        FROM public.credit_cards cc
       WHERE cc.liability_account_id = OLD.id
         AND NEW.visibility = 'PRIVATE'
         AND (cc.visibility <> 'PRIVATE' OR cc.owner_user_id <> NEW.owner_user_id)
    ) THEN
      RAISE EXCEPTION 'cannot change account % visibility/owner in conflict with linked credit card', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;

    IF EXISTS (SELECT 1 FROM public.ledger_entries WHERE account_id = OLD.id) THEN
      RAISE EXCEPTION 'cannot mutate visibility or owner_user_id on account % once ledger entries exist', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_accounts_guard_credit_card_type ON public.accounts;

CREATE TRIGGER trg_accounts_guard_credit_card_type
  BEFORE UPDATE OF type, visibility, owner_user_id ON public.accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_account_type_for_credit_cards();

-- ============================================================================
-- 6. INSTALLMENT PLANS PURCHASE DATE RANGE BOUND (QG-SEC-020)
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'chk_installment_plans_purchase_date'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT chk_installment_plans_purchase_date
      CHECK (purchase_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31');
  END IF;
END
$$;
