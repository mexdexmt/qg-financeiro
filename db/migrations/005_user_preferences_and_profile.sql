-- QG Financeiro — Wave 2 Strictly Additive Migration (User Preferences & Security Audit Logs)
-- Depends on: 001_initial_schema.sql .. 004_m3_buckets_and_goals.sql
-- Security hardening:
--   * Zero alterations to existing M0-M3 tables
--   * Append-only `security_audit_logs` protected by hardened `public.fn_prevent_ledger_mutation()`
--   * Least-privilege `qg_app`: SELECT/INSERT/UPDATE on `user_preferences`;
--     SELECT/INSERT ONLY on `security_audit_logs` (zero UPDATE/DELETE/TRUNCATE)

-- ============================================================================
-- 1. USER PREFERENCES (1-TO-1 WITH USERS — LOCALE, PRIVACY MASK, HOME LAYOUT)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_preferences (
  user_id       UUID PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  locale        TEXT NOT NULL DEFAULT 'pt-BR' CHECK (locale IN ('pt-BR', 'en-US')),
  hide_values   BOOLEAN NOT NULL DEFAULT false,
  home_modules  JSONB NOT NULL DEFAULT
    '[{"module_id":"wealth_hero","visible":true,"order":0},{"module_id":"accounts_assets","visible":true,"order":1},{"module_id":"cards_summary","visible":true,"order":2},{"module_id":"long_term_planning","visible":true,"order":3},{"module_id":"yield_simulator","visible":true,"order":4},{"module_id":"recent_activity","visible":true,"order":5}]'::jsonb
    CHECK (jsonb_typeof(home_modules) = 'array' AND jsonb_array_length(home_modules) = 6),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================================
-- 2. SECURITY AUDIT LOGS (APPEND-ONLY — HASHED IP, ZERO SECRETS/PII)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.security_audit_logs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  action      TEXT NOT NULL CHECK (
                action IN ('PROFILE_UPDATED', 'PREFERENCES_UPDATED', 'PASSWORD_CHANGED', 'LOGOUT')
              ),
  ip_hash     CHAR(64) NULL CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_security_audit_logs_user_created
  ON public.security_audit_logs (user_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_security_audit_logs_immutable ON public.security_audit_logs;

CREATE TRIGGER trg_security_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.security_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- ============================================================================
-- 3. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.user_preferences TO qg_app;
    -- Append-only security audit trail: SELECT & INSERT ONLY (zero UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON TABLE public.security_audit_logs TO qg_app;
  END IF;
END
$$;
