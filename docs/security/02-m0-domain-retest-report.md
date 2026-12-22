# QG Financeiro — Stage M0 + Domain Core Security Retest & Sign-Off Report

- **Document ID:** `SEC-02`
- **Auditor:** Agent 5 (`appsec-auditor` — Autonomous Adversarial Gatekeeper, read-only on `src/`, `db/`, Docker, CI, and `tests/`)
- **Retest Baseline:** Round 1 Audit (`docs/security/01-m0-m1-threat-model-and-infra-audit.md` — `QG-SEC-001` through `QG-SEC-016`)
- **Verified Build & Test Signals (Read-Only):**
  - `npm audit --json`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low across 434 packages)
  - `npm run typecheck`: **PASS** (`0` TypeScript errors)
  - `npm test`: **PASS** (`3/3` suites, `117/117` tests green — smoke + financial math & billing-cycle invariants)
  - `dist/` artifact inspection: **0** `.js.map` files emitted

---

## 1. Stage Gate Verdict

> [!TIP]
> ### **STAGE GATE VERDICT: `PASS`**
> **Stage M0 + Domain Core + Initial PostgreSQL Schema is CLEARED for Human Stage Sign-Off to advance into Milestone 1 (Auth, Workspaces & Double-Entry Ledger API).**

- **Blocking Findings for M0 Exit:** **0** (all M0-applicable `HIGH` and core runtime `MEDIUM` findings from Round 1 are verified `CLOSED`).
- **Mandatory Carry-Forward Gate for M1 Exit:** Before M1 can pass security sign-off, `backend-engineer` must implement the M1-scoped controls (`QG-SEC-005`, `QG-SEC-007`, `QG-SEC-008`) and close the 2 new `MEDIUM` defense-in-depth schema items (`QG-SEC-017`, `QG-SEC-018`) via a forward SQL migration (`002_*.sql`).

---

## 2. Finding-by-Finding Retest Matrix (`QG-SEC-001` through `QG-SEC-016`)

| ID | Round 1 Severity | Retest Status | Verified Evidence on Disk |
| :--- | :--- | :--- | :--- |
| **`QG-SEC-001`** | HIGH | **`CLOSED`** | `package.json:24` upgraded `zod` to `^4.6.7`; `npm audit` reports **0 vulnerabilities**; `.github/workflows/ci.yml:24` enforces `npm audit --audit-level=high` and runs full `npm test`. |
| **`QG-SEC-002`** | HIGH | **`CLOSED`** | `src/config/env.ts:174-213` fails closed in `NODE_ENV=production` when `DATABASE_URL` or `JWT_SECRET` is missing, weak (`< 32` chars/bytes or `< 8` unique chars), or contains placeholder markers; `CORS_ORIGIN` rejects `*` and invalid URLs. *(Minor non-blocking polish tracked under `QG-SEC-019` for `DATABASE_MIGRATION_URL`.)* |
| **`QG-SEC-003`** | HIGH | **`CLOSED`** | Full role separation implemented: `docker-compose.yml:7-10` separates `qg_migrator` from `qg_app` (both fail-closed via `:?` on `postgres`); `docker/postgres/init-roles.sql:23-42` provisions `qg_app` as `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, revokes `ALL ON DATABASE` and `CREATE ON SCHEMA public` from `PUBLIC`; `db/migrations/001_initial_schema.sql:530-567` grants `SELECT, INSERT` only on `ledger_transactions` / `ledger_entries`, `SELECT, INSERT, UPDATE` on operational tables, and revokes `ALL` on `schema_migrations`; `.env.example:14-16` wires runtime `DATABASE_URL` to `qg_app`. |
| **`QG-SEC-004`** | HIGH | **`CLOSED`** *(M1 Route Query Verified in M1)* | Spec 01 (`BR-112`, `INV-07`, §3.2, §4.3.7) and `db/migrations/001_initial_schema.sql:99,414` enforce `UNIQUE (workspace_id, owner_user_id, idempotency_key)` on both `ledger_transactions` and `installment_plans`, closing cross-member `FAMILY` collisions and `PRIVATE` replay at the schema layer. M1 `POST /api/v1/transactions` must filter replay queries by `owner_user_id`. |
| **`QG-SEC-005`** | HIGH | **`DEFERRED_TO_M1`** | Spec 01 §4.1 now mandates layered rate limiting (`429 TOO_MANY_REQUESTS`), while `/api/v1/auth/*` endpoints are not yet built in M0. **M1 Gate Note:** Spec 01 §4.3.3 still specifies `409 EMAIL_ALREADY_REGISTERED` and has not yet defined a self-hosted registration gate (`ALLOW_PUBLIC_REGISTRATION` / invite token); both must be resolved before M1 ships. |
| **`QG-SEC-006`** | HIGH | **`CLOSED`** | `db/migrations/001_initial_schema.sql` enforces all flagged DB invariants: composite `(id, workspace_id, currency)` FKs (`:68,:97,:123-130`), entry visibility/owner/archived + `created_xid` sealing trigger (`fn_validate_ledger_entry_insert`, `:206-256`), deferred `2..50` entry count & zero-sum trigger on `ledger_transactions` (`:262-291`), reversal-of-reversal rejection (`:174-179`), and `LIABILITY` credit-card account validation + type-mutation guard (`:314-365`). *(See `QG-SEC-018` for a new `SHARED`-reversal visibility edge case.)* |
| **`QG-SEC-007`** | HIGH | **`DEFERRED_TO_M1`** | Spec 01 §5.1 now mandates deterministic `ORDER BY id` row locking (`FOR SHARE`/`FOR UPDATE`) and `25P02`-safe `ON CONFLICT DO NOTHING` / post-rollback idempotency handling; `src/db/pool.ts:83-109` provides a leak-safe `withTransaction()` with `destroyOnRelease`. Actual route locking and parallel concurrency tests execute in M1. |
| **`QG-SEC-008`** | MEDIUM | **`DEFERRED_TO_M1`** | Spec 01 `BR-102` and `BR-105` now require `argon2id` (or `scrypt N>=65536, maxmem>=128 MiB`), explicit JWT `algorithms: ['HS256']` allowlisting, and live `users.token_version` checks; `db/migrations/001_initial_schema.sql:19` already provisioned `users.token_version INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1)`. Enforcement lands with M1 auth routes. |
| **`QG-SEC-009`** | MEDIUM | **`PARTIAL`** *(Non-Blocking for M0)* | Quadratic trigger DoS is **CLOSED**: `trg_ledger_transactions_balanced` runs once per transaction ($O(N)$) enforcing `2..50` entries (`001_initial_schema.sql:274,288`), and `effective_date` is bounded to `1970-01-01..2100-12-31` (`:89`). Spec §4.3.7 defines per-entry `|amount_cents| <= 10^13` for M1 Zod. Remaining non-blocking item: `src/domain/money.ts:76` (`splitInstallments`) has no upper bound on `installmentCount` (DB `installment_plans` caps `1..120`, and M2 API must cap before calling `splitInstallments`). |
| **`QG-SEC-010`** | MEDIUM | **`CLOSED`** | `src/server.ts:8-48` explicitly binds `app.listen(env.PORT, env.HOST)` with `HOST` defaulting to `127.0.0.1` (`src/config/env.ts:118-127`), logs the true bound host, configures `keepAliveTimeout` (`65s`), `headersTimeout` (`66s`), `requestTimeout` (`30s`), and enforces a 10s graceful-shutdown exit deadline. |
| **`QG-SEC-011`** | MEDIUM | **`CLOSED`** | `package.json:28` pins `@types/express` to `^4.17.21` matching `express@^4.21.2`; `src/routes/health.ts:22-56` handles async DB checks inside `try/catch`. M1 async route handlers must use a shared Express-4-safe `asyncHandler` wrapper. |
| **`QG-SEC-012`** | MEDIUM | **`CLOSED`** | `src/app.ts:43-94` configures `trust proxy` via `TRUST_PROXY_HOPS` (`0..5`, default `0`), restricts CORS `methods`/`allowedHeaders`/`exposedHeaders`, enforces `Cache-Control: no-store` and `Pragma: no-cache` on `/api/v1`, maps malformed JSON (`400`) and oversized bodies (`413`), and suppresses raw `err.message` outside `NODE_ENV=development`. |
| **`QG-SEC-013`** | MEDIUM | **`CLOSED`** | `src/db/pool.ts:20-77` attaches sanitized `pool.on('error')`, configures `statement_timeout`, `query_timeout`, `application_name`, and strict `ssl: { rejectUnauthorized: true }`, and implements bounded `checkDatabaseHealth(2000)`. `src/routes/health.ts:22-56` exposes `GET /health/ready` (`200`/`503`, `Cache-Control: no-store`, zero error leaks, verified by Jest). |
| **`QG-SEC-014`** | MEDIUM | **`PARTIAL`** *(Non-Blocking)* | `.dockerignore` added; `tsconfig.build.json:6` sets `sourceMap: false` (`dist/` verified clean); `docker-compose.yml:8-29` enforces `:?` passwords on `postgres`, `no-new-privileges:true`, `cap_drop: [ALL]` + minimal caps, `pids_limit: 256`, `mem_limit: 512m`; `Dockerfile:22-27` adds `--ignore-scripts`, keeps runtime files root-owned/read-only under `USER node`. Remaining pre-prod polish: pin `node:22-alpine` and `postgres:16-alpine` to immutable `@sha256` digests. |
| **`QG-SEC-015`** | LOW | **`PARTIAL`** *(Non-Blocking)* | `package.json:40` bounded `engines.node` to `>=22.0.0 <25.0.0`; `.nvmrc` is still absent and `.github/workflows/ci.yml:16-18` still references `actions/checkout@v4` and `actions/setup-node@v4` by tag instead of commit SHA. |
| **`QG-SEC-016`** | LOW | **`PARTIAL`** *(Remainder `DEFERRED_TO_M1`)* | `.gitignore:21-33` now blocks `*.bak`, `*.enc`, `*.key`, `*.pem`, `*.sqlite*`, `*.db`, `*.ofx`, `*.qfx`, `*.age`, `*.gpg`, and `backups/`. Structured PII-redacted logging/security audit trail and encrypted `pg_dump` backup runbook remain scheduled for M1/pre-production. |

---

## 3. New Findings Check (Inspection of Newly Added Files)

### File-by-File Security Inspection Summary

- **`src/domain/money.ts`:** Clean BigInt intermediate arithmetic, safe-integer validation, zero external dependencies, non-mutating bucket sort. No new vulnerabilities introduced (existing `splitInstallments` upper bound tracked in `QG-SEC-009`).
- **`src/domain/billing-cycle.ts`:** Pure integer Gregorian calendar arithmetic with linear-time regex (`/^\d{4}-\d{2}-\d{2}$/` — zero ReDoS, zero `Date` timezone drift). Only a low-severity year-9999 rollover edge case noted in `QG-SEC-020`.
- **`src/db/migrate.ts`:** Safe static directory enumeration (`entry.isFile() && entry.name.endsWith('.sql')` rejects symlinks), `pg_advisory_lock` serialization, SHA-256 checksum drift detection, parameterized `schema_migrations` inserts, and per-file `BEGIN/COMMIT/ROLLBACK`. No SQL injection or path traversal found; minor production placeholder-credential validation gap noted in `QG-SEC-019`.
- **`db/migrations/001_initial_schema.sql` & `docker/postgres/init-roles.sql`:** Strong overall role separation and ledger integrity design; **4 new non-blocking findings (`2 Medium`, `2 Low`)** identified below for hardening prior to M1 completion.

### New Findings Identified in Retest

#### `QG-SEC-017` [MEDIUM — Non-Blocking for M0, Fix in M1] — Trigger Functions Omit Explicit `SET search_path = pg_catalog, public`
- **Location:** `db/migrations/001_initial_schema.sql:138, 158, 206, 262, 314, 352`
- **CWE / OWASP:** `CWE-426` (Untrusted Search Path) / OWASP A05:2021
- **Risk Analysis:** None of the 6 PL/pgSQL trigger functions set an explicit `SET search_path = pg_catalog, public` or schema-qualify referenced tables (`public.accounts`, `public.ledger_transactions`, etc.). Today, `qg_app` cannot exploit `pg_temp` table shadowing because `init-roles.sql:36-37` revokes `ALL ON DATABASE` (including `TEMP`) from `PUBLIC` and only grants `CONNECT`. However, any session executing under a role with `TEMP` privileges (or if `TEMP` is later granted) could shadow lookup tables in `pg_temp` during trigger execution.
- **Directional Mitigation Hint:** Add `SET search_path = pg_catalog, public` to all trigger functions (and schema-qualify internal table lookups) in migration `002`.

#### `QG-SEC-018` [MEDIUM — Non-Blocking for M0, Fix Before M1 Ledger Routes] — `PRIVATE` Reversal of a `SHARED` Transaction & Caller-Supplied `created_xid`
- **Location:** `db/migrations/001_initial_schema.sql:94, 158-196`
- **CWE / OWASP:** `CWE-840` (Business Logic Errors) / `CWE-639` (BOLA / Visibility Integrity)
- **Risk Analysis:**
  1. `fn_validate_ledger_transaction_insert()` (`:187-192`) blocks reversing a `PRIVATE` transaction as `SHARED`, but permits reversing a **`SHARED`** transaction with `NEW.visibility = 'PRIVATE'`. In a `FAMILY` workspace, one member could invisibly reverse a shared transaction, altering shared account balances while hiding the reversal and permanently consuming the target's unique reversal slot.
  2. `ledger_transactions.created_xid` relies only on `DEFAULT pg_current_xact_id()`; `fn_validate_ledger_transaction_insert()` does not overwrite `NEW.created_xid := pg_current_xact_id()` to guarantee callers with `INSERT` privilege can never supply an explicit `created_xid`.
- **Directional Mitigation Hint:** In `fn_validate_ledger_transaction_insert()`, enforce `NEW.created_xid := pg_current_xact_id()` unconditionally and require `NEW.visibility = v_target.visibility` (plus `NEW.owner_user_id = v_target.owner_user_id` when `v_target.visibility = 'PRIVATE'`).

#### `QG-SEC-019` [LOW — Non-Blocking] — Standalone `init-roles.sql` Fallback Password & `migrate.ts` Production Placeholder Check
- **Location:** `docker/postgres/init-roles.sql:12-14`, `src/db/migrate.ts:36-53`, `src/config/env.ts:174-194`
- **CWE / OWASP:** `CWE-798` / `CWE-1188`
- **Risk Analysis:**
  1. `docker/postgres/init-roles.sql:12` initializes `\set app_password 'change_me_local_app_only'` before `\getenv`. While `docker-compose.yml` fails closed via `:?` on `postgres`, running `init-roles.sql` outside Compose without `QG_APP_PASSWORD` silently provisions `qg_app` with a publicly committed password.
  2. `src/db/migrate.ts` reads `DATABASE_MIGRATION_URL` directly without applying `src/config/env.ts`'s `PLACEHOLDER_DB_MARKERS` rejection in `production`.
- **Directional Mitigation Hint:** Remove the hardcoded default on line 12 of `init-roles.sql` so an unset `QG_APP_PASSWORD` triggers the `RAISE EXCEPTION` guard, and apply production placeholder-credential validation to `DATABASE_MIGRATION_URL` in `env.ts` / `migrate.ts`.

#### `QG-SEC-020` [LOW — Non-Blocking, M2 Readiness] — `accounts` Visibility Mutation vs. `credit_cards` & `installment_plans.purchase_date` Range
- **Location:** `db/migrations/001_initial_schema.sql:351-365, 406`, `src/domain/billing-cycle.ts:183-199`, `docs/specs/01-foundation-and-ledger-spec.md` §3.2
- **CWE / OWASP:** `CWE-840`
- **Risk Analysis:**
  1. `trg_accounts_guard_credit_card_type` blocks changing `accounts.type`, but allows updating `accounts.visibility` (`SHARED` -> `PRIVATE`) or `owner_user_id` while linked to a `SHARED` credit card.
  2. `installment_plans.purchase_date` lacks a `1970-01-01..2100-12-31` `CHECK` constraint; feeding year `9999` with `>= 12` installments into `generateInstallmentSchedule` rolls into 5-digit years (`10000-...`) producing malformed 7-char `statementMonth` (`'10000-0'`).
  3. Minor doc drift: `001_initial_schema.sql:516,520` rightly fixed `savings_goals` FKs to column-scoped `ON DELETE SET NULL (column)`, while Spec 01 §3.2 still shows unscoped `ON DELETE SET NULL`.
- **Directional Mitigation Hint:** Extend the account update guard to preserve `credit_cards` visibility/ownership invariants, add a date range `CHECK` on `installment_plans.purchase_date`, and sync Spec 01 §3.2's `savings_goals` FK syntax.

---

## 4. Structured JSON Verdict Block (Coordinator & Human Reviewer Handoff)

```json
{
  "audit_id": "QG-APPSEC-M0-RETEST-002",
  "stage": "M0_FOUNDATION_AND_DOMAIN_CORE",
  "verdict": "PASS",
  "blocking_findings": [],
  "verification_signals": {
    "npm_audit_vulnerabilities": {
      "critical": 0,
      "high": 0,
      "moderate": 0,
      "low": 0
    },
    "typecheck": "PASS",
    "jest_suites_passed": 3,
    "jest_tests_passed": 117,
    "prod_source_maps_present": false
  },
  "round1_retest_matrix": [
    { "id": "QG-SEC-001", "severity": "HIGH", "status": "CLOSED" },
    { "id": "QG-SEC-002", "severity": "HIGH", "status": "CLOSED" },
    { "id": "QG-SEC-003", "severity": "HIGH", "status": "CLOSED" },
    { "id": "QG-SEC-004", "severity": "HIGH", "status": "CLOSED" },
    { "id": "QG-SEC-005", "severity": "HIGH", "status": "DEFERRED_TO_M1" },
    { "id": "QG-SEC-006", "severity": "HIGH", "status": "CLOSED" },
    { "id": "QG-SEC-007", "severity": "HIGH", "status": "DEFERRED_TO_M1" },
    { "id": "QG-SEC-008", "severity": "MEDIUM", "status": "DEFERRED_TO_M1" },
    { "id": "QG-SEC-009", "severity": "MEDIUM", "status": "PARTIAL" },
    { "id": "QG-SEC-010", "severity": "MEDIUM", "status": "CLOSED" },
    { "id": "QG-SEC-011", "severity": "MEDIUM", "status": "CLOSED" },
    { "id": "QG-SEC-012", "severity": "MEDIUM", "status": "CLOSED" },
    { "id": "QG-SEC-013", "severity": "MEDIUM", "status": "CLOSED" },
    { "id": "QG-SEC-014", "severity": "MEDIUM", "status": "PARTIAL" },
    { "id": "QG-SEC-015", "severity": "LOW", "status": "PARTIAL" },
    { "id": "QG-SEC-016", "severity": "LOW", "status": "PARTIAL" }
  ],
  "new_findings": [
    {
      "id": "QG-SEC-017",
      "severity": "MEDIUM",
      "cwe": "CWE-426",
      "blocking_stage": false,
      "required_by": "M1_GATE",
      "location": "db/migrations/001_initial_schema.sql:138,158,206,262,314,352",
      "summary": "PL/pgSQL trigger functions omit explicit SET search_path = pg_catalog, public (mitigated for qg_app today by revoked DB TEMP privilege, but required for defense-in-depth)."
    },
    {
      "id": "QG-SEC-018",
      "severity": "MEDIUM",
      "cwe": "CWE-840",
      "blocking_stage": false,
      "required_by": "M1_GATE",
      "location": "db/migrations/001_initial_schema.sql:94,158-196",
      "summary": "fn_validate_ledger_transaction_insert allows a PRIVATE reversal of a SHARED transaction and does not forcibly assign NEW.created_xid := pg_current_xact_id()."
    },
    {
      "id": "QG-SEC-019",
      "severity": "LOW",
      "cwe": "CWE-798",
      "blocking_stage": false,
      "required_by": "PRE_PROD",
      "location": "docker/postgres/init-roles.sql:12-14, src/db/migrate.ts:36-53",
      "summary": "init-roles.sql defines a hardcoded fallback app_password if invoked outside Compose without QG_APP_PASSWORD; migrate.ts skips production placeholder-credential checks on DATABASE_MIGRATION_URL."
    },
    {
      "id": "QG-SEC-020",
      "severity": "LOW",
      "cwe": "CWE-840",
      "blocking_stage": false,
      "required_by": "M2_GATE",
      "location": "db/migrations/001_initial_schema.sql:351-365,406, src/domain/billing-cycle.ts:183-199",
      "summary": "accounts update trigger does not guard visibility/owner drift on linked credit cards; installment_plans.purchase_date lacks a 1970..2100 CHECK bound."
    }
  ],
  "mandatory_m1_gate_carry_forward": [
    "QG-SEC-005",
    "QG-SEC-007",
    "QG-SEC-008",
    "QG-SEC-017",
    "QG-SEC-018"
  ]
}
```

---

## 5. Human Security Sign-Off Summary (60-Second Review)

- **Gate Decision (`PASS`):** Zero blocking vulnerabilities remain for Stage M0 + Domain Core. `npm audit` is clean (`0` advisories after upgrading `zod` to `^4.6.7`), `typecheck` and all `117` Jest invariant/smoke tests pass, and CI now gates on `npm audit --audit-level=high`.
- **Database & Financial Integrity Hardened:** The runtime API is now strictly separated from the schema migrator (`qg_app` is `NOSUPERUSER NOBYPASSRLS`, has `SELECT/INSERT`-only grants on append-only ledger tables, and zero access to `schema_migrations`). PostgreSQL now enforces single-currency composite FKs, `created_xid` transaction sealing, $O(N)$ `2..50`-entry zero-sum balance checks, user-scoped idempotency for `FAMILY` privacy, and reversal-chain prevention.
- **Runtime & Container Posture Hardened:** Production boot fails closed on missing/weak `DATABASE_URL` and `JWT_SECRET`; the server defaults strictly to loopback `127.0.0.1` with slow-loris timeouts; PostgreSQL connections remain loopback-only with `no-new-privileges`, `cap_drop: [ALL]`, memory/PID caps, `statement_timeout`, sanitized `pool.on('error')`, and a leak-free `GET /health/ready`; `.dockerignore` and `sourceMap: false` keep secrets and maps out of production images.
- **What Moves Directly Into the M1 Security Gate:** Auth rate limiting + self-hosted registration gating/anti-enumeration (`QG-SEC-005`), row-locked TOCTOU + `25P02`-safe idempotency recovery (`QG-SEC-007`), `argon2id` + pinned JWT `algorithms` + `token_version` revocation (`QG-SEC-008`), plus a quick migration `002` hardening trigger `SET search_path` (`QG-SEC-017`) and blocking `PRIVATE` reversals of `SHARED` transactions (`QG-SEC-018`).
