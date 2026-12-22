-- QG Financeiro — Least-Privilege Runtime PostgreSQL Role Initialization
-- Executed automatically by postgres:16-alpine on first database initialization.
--
-- Separation of duties (QG-SEC-003):
--   * POSTGRES_USER (e.g., qg_migrator): schema owner used exclusively by `npm run db:migrate`.
--   * qg_app: non-superuser runtime API role (NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS).
--     Table-level privileges (SELECT/INSERT only on immutable ledger tables; SELECT/INSERT/UPDATE
--     on mutable operational tables) are granted in db/migrations/001_initial_schema.sql.

\set ON_ERROR_STOP on
\set app_password 'change_me_local_app_only'
\getenv app_password QG_APP_PASSWORD

SELECT set_config('qg.app_password', :'app_password', false);

DO $$
DECLARE
  v_password TEXT := current_setting('qg.app_password', true);
  v_dbname   TEXT := current_database();
BEGIN
  IF v_password IS NULL OR length(trim(v_password)) = 0 THEN
    RAISE EXCEPTION 'QG_APP_PASSWORD must not be empty';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qg_app') THEN
    EXECUTE format(
      'CREATE ROLE qg_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
      v_password
    );
  ELSE
    EXECUTE format(
      'ALTER ROLE qg_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
      v_password
    );
  END IF;

  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', v_dbname);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO qg_app', v_dbname);

  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  GRANT USAGE ON SCHEMA public TO qg_app;

  ALTER ROLE qg_app SET search_path = public;
END
$$;
