# QG Financeiro — Stage M3 & MVP v1 Final Security & Contract Parity Audit

- **Document ID:** `SEC-05` (Final MVP v1 Adversarial Gatekeeper Sign-Off)
- **Auditor:** Agent 5 (`appsec-auditor` — strictly read-only on `src/`, `db/`, `frontend/`, `tests/`, and infra)
- **Audit Scope:**
  - Stage M3 Migration & Pure Domain: `docs/specs/03-allocation-buckets-and-goals-spec.md`, `db/migrations/004_m3_buckets_and_goals.sql`, `src/domain/buckets-and-goals.ts`
  - Stage M3 Repositories, Routes & Production Hardening: `src/repositories/m3-types.ts`, `src/repositories/pg-m3-repository.ts`, `src/repositories/in-memory-m3-repository.ts`, `src/routes/buckets.ts`, `src/routes/goals.ts`, `src/app.ts`, `src/logging/logger.ts`, `src/server.ts`, `src/db/pool.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `.nvmrc`, `docs/guides/02-self-hosting-and-backup-runbook.md`, `dist/`
  - Banking Web UI Tab 5, Overview Allocation Card & Full 25-Endpoint Parity: `frontend/src/api/types.ts`, `frontend/src/api/client.ts`, `frontend/src/lib/money.ts`, `frontend/src/lib/errors.ts`, `frontend/src/components/{Badge,TabNav,MoneyInput}.tsx`, `frontend/src/views/BucketsGoalsView.tsx`, `frontend/src/views/buckets/{EditBucketsModal,SplitIncomeModal,GoalModal}.tsx`, `frontend/src/views/OverviewView.tsx`, `frontend/src/App.tsx`, `frontend/dist/`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Backend `npm run typecheck`: **PASS** (`0` errors)
  - Frontend `npm --prefix frontend run typecheck`: **PASS** (`0` errors)
  - Backend `npm test`: **PASS** (`12/12` active suites, `251/251` tests passed, `0` failed; `pg-m1`, `pg-m2`, and `pg-m3` PostgreSQL 16 integration suites skip cleanly without local Postgres and execute live as `qg_app` in CI's `postgres-integration` job)
  - Production Artifact Verification: `dist/demo-server.js` and `dist/repositories/in-memory-m{1,2,3}-repository.js` **ABSENT** (`BACKEND_DIST_CLEAN_OK`); `frontend/dist/` contains **0** demo credential strings or demo UI controls (`FRONTEND_DIST_CLEAN_OK`); **0** XSS/DOM sinks (`ZERO_XSS_SINKS`).

---

## 1. Stage M3 & MVP v1 Final Gate Verdict

> [!TIP]
> ### **STAGE M3 & MVP v1 GATE VERDICT: `PASS`**
> **QG Financeiro MVP v1 (M0 Foundation + M1 Auth/Workspaces/Double-Entry Ledger + M2 Credit Cards/Installments/Forecast + M3 Allocation Buckets/Savings Goals/Production Hardening + 5-Tab Banking Web UI) is CLEARED for Final Human Security Sign-Off, GitHub push, and private self-hosted deployment.**

- **Blocking Findings Remaining:** **0**
- **New M3 Defects Found:** **0** blocking, **0** non-blocking code defects (1 minor non-blocking documentation note on the test restore username in `02-self-hosting-and-backup-runbook.md:82`).
- **Carry-Forward Closures in Stage M3:**
  - **`QG-SEC-016` → `CLOSED`** (Recursive secret/token-redacting structured JSON logger `src/logging/logger.ts` wired into `app.ts`, `server.ts`, `db/pool.ts`, plus encrypted `pg_dump | age` backup & restore runbook `docs/guides/02-self-hosting-and-backup-runbook.md`).
  - **`QG-SEC-015` → `PARTIAL` (`.nvmrc` Closed)** (`.nvmrc` pinned to `22`; GitHub Actions SHA pinning remains an optional post-MVP supply-chain enhancement alongside `QG-SEC-014` `@sha256` Docker base-image digest pinning).

---

## 2. Stage M3 Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **PG16 Least-Privilege & Zero `42501` Row-Lock Traps** | **PASS** | Full codebase grep confirms **ZERO** `FOR UPDATE` / `FOR SHARE` on append-only `ledger_transactions`, `ledger_entries`, `statement_payments`, or `bucket_split_executions`. All M3 row locks target strictly mutable tables (`accounts`, `allocation_buckets`, `savings_goals` via `FOR UPDATE OF sg`). `004_m3_buckets_and_goals.sql:346-355` grants `SELECT, INSERT` only on `bucket_split_executions` and `SELECT, INSERT, UPDATE` only on `allocation_buckets` and `savings_goals` to `qg_app` (zero `DELETE`/`TRUNCATE`; `PUT /buckets` and `DELETE /goals/:id` use soft-deactivation `is_active = false`). |
| **Hardened PL/pgSQL Triggers (`QG-SEC-017`)** | **PASS** | Both new trigger functions in `004_m3_buckets_and_goals.sql` — `public.fn_validate_allocation_bucket_account()` (`:81-139`) and `public.fn_validate_savings_goal_links()` (`:243-345`) — pin `SET search_path = pg_catalog, public` and schema-qualify all `public.*` tables (`public.accounts`, `public.allocation_buckets`). `trg_bucket_split_executions_immutable` (`:184-187`) reuses hardened `public.fn_prevent_ledger_mutation()`. |
| **Concurrency, Self-Folding & `25P02`-Safe Idempotency** | **PASS** | Global DAG lock order across M1 + M2 + M3: `accounts (ORDER BY id ASC FOR UPDATE)` → `{ credit_cards -> card_statements | allocation_buckets (ORDER BY id ASC FOR UPDATE) -> pg_advisory_xact_lock('qg_buckets_scope:...') | savings_goals (FOR UPDATE) }`. `applyBucketSplit` executes post-lock replay check (`pg-m3-repository.ts:922-932`), folds self-linked source buckets (`retainedInSourceCents`, blocking `netTransferredCents <= 0` with `422 NO_EXTERNAL_TRANSFER_REQUIRED` so zero self-debits or zero-cent entries occur), derives whitespace-disjoint internal key `` `internal bs:${sha256}` `` (`m3-types.ts:264-274`, `QG-SEC-029`), and uses `ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING` (`pg-m3-repository.ts:1168-1202`) + explicit `23505` → `409` mapping (`:1214-1223`). |
| **M3 BOLA/IDOR, RBAC & Financial Integrity** | **PASS** | All 5 M3 write endpoints (`PUT /buckets`, `POST /buckets/apply-split`, `POST /goals`, `PATCH /goals/:goalId`, `DELETE /goals/:goalId`) verify live `workspace_members.role` and reject `VIEWER` with `403 INSUFFICIENT_ROLE`. Foreign `PRIVATE` accounts, buckets, and goals return stealth `404` and are excluded from reads/links. `SHARED` buckets/goals linking to `PRIVATE` accounts/buckets fail with `422 VISIBILITY_MISMATCH` in both repository and DB triggers. `PUT /buckets` enforces `1..20` buckets, `SUM(target_bps) === 10_000` (`422 INVALID_BASIS_POINTS_SUM`), unique names (`422`), unique non-null `ASSET` accounts (`422`), and `.strict()` Zod schemas across every route (`buckets.ts`, `goals.ts`). Both `/api/v1/buckets` and `/api/v1/goals` sit behind `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter` + `Cache-Control: no-store` (`src/app.ts:144-159`). |
| **Structured Redacted Logging & Backup Runbook (`QG-SEC-016`)** | **PASS** | `src/logging/logger.ts:1-120` recursively redacts normalized sensitive keys (`password`, `passphrase`, `authorization`, `token`, `jwt`, `secret`, `cookie`, `apikey`, `connectionstring`, `databaseurl`, `pgpassword`), scrubs `Bearer ...` and `postgres(ql)://user:pass@` substrings in both messages and nested strings, enforces `MAX_REDACT_DEPTH = 8` and `WeakSet` circular-reference guards (`'[CIRCULAR]'`), safely stringifies `BigInt`, and strips `Error.stack` (emitting only `{ name, message }`). `app.ts:210-220` masks unhandled error messages outside `development`; `db/pool.ts:34-39` logs only sanitized PG error codes. `docs/guides/02-self-hosting-and-backup-runbook.md` documents `chmod 600 .env`, loopback binding, streaming `pg_dump -Fc --no-owner | age -r ...`, `sha256sum`, monthly `age -d | pg_restore` drills, and `token_version` / `JWT_SECRET` incident rotation. |
| **Demo Boundary, Production Builds & CI Hygiene** | **PASS** | `src/demo-server.ts` enforces fail-closed `NODE_ENV=production` and strict loopback (`127.0.0.1` / `::1`) bind (`resolveDemoBindHost`). `tsconfig.build.json` excludes `demo-server.ts` and `in-memory-m{1,2,3}-repository.ts`; `.github/workflows/ci.yml:28-33` verifies their absence in `dist/` and runs `verify`, `frontend-verify`, and live PG16 `postgres-integration`. `.nvmrc` pins Node `22`. Verified on disk: `dist/` has zero demo/in-memory files and `frontend/dist/` has zero demo credentials or demo UI buttons. |
| **Frontend Security, Zero-Float BPS & Privacy Mask** | **PASS** | Zero XSS/DOM sinks across `frontend/src/` and `frontend/index.html`; `0` npm audit vulns (backend + frontend); `parsePercentInputToBps` & `formatBpsPercent` (`frontend/src/lib/money.ts:163-226`) use strict integer/string arithmetic with zero float multiplication; `BucketsGoalsView`, `OverviewView` Allocation Health Card, `SplitIncomeModal`, and `GoalModal` (including `maskPersistedMonetaryInputs` in Edit mode omitting masked fields from `PATCH`) honor Privacy Mask completely across every monetary figure. |

---

## 3. Cumulative MVP v1 Security Ledger (`QG-SEC-001` through `QG-SEC-030`)

| Group / IDs | Scope | Final MVP v1 Status | Notes |
| :--- | :--- | :--- | :--- |
| **`QG-SEC-001`..`008`** | M0/M1 Threat Model, Least-Privilege `qg_app`, User-Scoped Idempotency, Bootstrap Registration Gate, DB Invariants, Locking, Scrypt/JWT | **`CLOSED`** | Verified across `001`–`004` migrations, `src/security/*`, `src/repositories/pg-m{1,2,3}-repository.ts`. |
| **`QG-SEC-009`** | Unbounded Entries & Installments DoS (`2..50` entries, `1..120` installments, `1..20` buckets, `10^13` cent caps) | **`CLOSED`** | Closed across Domain (`money.ts`, `buckets-and-goals.ts`), API Zod, and PG `CHECK` constraints. |
| **`QG-SEC-010`..`013`** | HTTP Socket Timeouts, Strict `CORS_ORIGIN`, `TRUST_PROXY_HOPS`, Pool Idle Error Handler | **`CLOSED`** | Verified in `server.ts`, `config/env.ts`, `db/pool.ts`. |
| **`QG-SEC-016`** | Structured PII/Secret-Redacted Logging & Encrypted Backup Runbook | **`CLOSED`** | Closed in M3 via `src/logging/logger.ts` and `docs/guides/02-self-hosting-and-backup-runbook.md`. *(Tiny non-blocking doc note: line 82's `pg_restore -U qg_test` should match `docker-compose.yml`'s default `qg_test_migrator` when running against `postgres_test`.)* |
| **`QG-SEC-017`..`026`** | Trigger `search_path`, Sealed `created_xid`, Reversal Parity, Rate-Limit Hardening, Pre-Auth Throttle, Unified JWT TTL, Post-Lock Replay, Scrypt Cap, Canonical HS256 | **`CLOSED`** | Verified across `002`–`004` migrations and M1 security regression suite. |
| **`QG-SEC-027`..`030`** | Demo Loopback + Prod Build Exclusion, Frontend Prod Bundle Demo Strip, Whitespace-Disjoint Internal Keys, `register()` 401 Guard & Input Privacy Mask | **`CLOSED`** | Extended seamlessly into M3 (`in-memory-m3-repository.ts` excluded & CI-checked, `internal bs:<sha256>` key, `GoalModal` masked edits). |
| **`QG-SEC-014`, `QG-SEC-015`** | Pre-Prod Supply-Chain Polish (`@sha256` Docker image digests; 40-char SHA-pinned GitHub Actions; `.nvmrc` already closed) | **`DEFERRED_POST_MVP`** | Non-blocking supply-chain hardening polish for production release tagging; `.nvmrc` (`22`) is closed. |

---

## 4. Machine-Readable Final MVP v1 Verdict Block

```json
{
  "audit_id": "QG-APPSEC-M3-MVP-FINAL-001",
  "stage": "M3_BUCKETS_GOALS_AND_MVP_V1_FINAL",
  "verdict": "PASS",
  "blocking_findings": [],
  "non_blocking_notes": [
    {
      "id": "QG-DOC-001",
      "severity": "INFO",
      "owner": "backend-engineer",
      "location": "docs/guides/02-self-hosting-and-backup-runbook.md:82",
      "issue": "Restore drill command uses `-U qg_test` while docker-compose.yml defaults postgres_test user to `qg_test_migrator`.",
      "remediation_spec": "Align restore drill example to `-U \"${TEST_POSTGRES_USER:-qg_test_migrator}\"` during next docs edit."
    }
  ],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "backend_typecheck": "PASS",
    "frontend_typecheck": "PASS",
    "jest_suites_passed": 12,
    "jest_suites_skipped": 3,
    "jest_tests_passed": 251,
    "jest_tests_failed": 0,
    "pg_integration_suites": [
      "tests/integration/pg-m1.integration.test.ts",
      "tests/integration/pg-m2.integration.test.ts",
      "tests/integration/pg-m3.integration.test.ts"
    ],
    "append_only_for_update_violations": 0,
    "frontend_xss_sinks": 0,
    "backend_dist_demo_and_in_memory_excluded": true,
    "frontend_dist_demo_credentials_absent": true,
    "api_contract_parity": "25/25 PASS (17 M0-M2 + 8 M3)"
  },
  "m3_closures": [
    {
      "id": "QG-SEC-016",
      "status": "CLOSED",
      "verified_at": "src/logging/logger.ts:1-120; src/app.ts:210-220; src/server.ts; src/db/pool.ts:34-39; docs/guides/02-self-hosting-and-backup-runbook.md"
    },
    {
      "id": "QG-SEC-015",
      "status": "PARTIAL",
      "note": ".nvmrc (22) closed; GitHub Actions commit-SHA pinning deferred to post-MVP release polish"
    }
  ],
  "deferred_post_mvp_polish": [
    "QG-SEC-014 (Pin Dockerfile & docker-compose.yml base images by @sha256 digest before public release)",
    "QG-SEC-015 (Pin GitHub Actions to 40-char commit SHAs in .github/workflows/ci.yml)",
    "Post-MVP Optional: HttpOnly refresh-cookie session flow replacing tab-scoped sessionStorage"
  ]
}
```

---

## 5. Full MVP v1 Frontend ↔ Backend API Contract Parity Table (25/25 Endpoints)

### 5.1 Stage M3 Endpoints (8 New — Verified Line-by-Line)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/`) | Headers / Query / Request & Response `snake_case` Parity | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 18 | `GET /api/v1/buckets` | `api.listBuckets()` | `buckets.ts:171` | Query `workspace_id, currency?, visibility?` `.strict()`; Res `200` `{ workspace_id, currency, visibility, buckets[15 fields], summary{4 fields} }`. | **MATCH** |
| 19 | `PUT /api/v1/buckets` | `api.replaceBuckets()` | `buckets.ts:191` | Req `{ workspace_id, visibility?, currency?, buckets[{ id?, name, category?, target_bps, linked_account_id?, sort_order? }] }` `.strict()`; Res `200` `ListBucketsResponse`. | **MATCH** |
| 20 | `POST /api/v1/buckets/preview-split` | `api.previewBucketSplit()` | `buckets.ts:218` | Req `{ workspace_id, total_cents, currency?, visibility? }` `.strict()`; Res `200` `{ workspace_id, currency, visibility, total_cents, allocations[6 fields] }`. | **MATCH** |
| 21 | `POST /api/v1/buckets/apply-split` | `api.applyBucketSplit()` | `buckets.ts:253` | Header `Idempotency-Key`; Req `{ workspace_id, source_account_id, total_cents, effective_date, description?, currency?, visibility? }` `.strict()`; Res `201`/`200` + `Idempotency-Replayed: true`, all 14 top-level + 7 allocation fields exact. | **MATCH** |
| 22 | `GET /api/v1/goals` | `api.listGoals()` | `goals.ts:116` | Query `workspace_id, currency?, include_inactive?` `.strict()`; Res `200` `{ workspace_id, current_month, goals[23 fields], summary{5 fields}, count }`. | **MATCH** |
| 23 | `POST /api/v1/goals` | `api.createGoal()` | `goals.ts:148` | Req `{ workspace_id, name, currency?, target_cents, target_date?, monthly_contribution_cents?, manual_current_cents?, allocation_bucket_id?, linked_account_id?, visibility? }` `.strict()`; Res `201` `SavingsGoalItem`. | **MATCH** |
| 24 | `PATCH /api/v1/goals/:goalId` | `api.updateGoal()` | `goals.ts:176` | Param `goalId` (`encodeURIComponent`); Req `>=1` field `.strict()` (`status` `'ACTIVE' \| 'PAUSED'`; masked monetary fields cleanly omitted when Privacy Mask active); Res `200` `SavingsGoalItem`. | **MATCH** |
| 25 | `DELETE /api/v1/goals/:goalId` | `api.deleteGoal()` | `goals.ts:206` | Param `goalId` (`encodeURIComponent`); Res `200` `{ id, is_active: false }` (soft-delete compatible with `qg_app`). | **MATCH** |

### 5.2 Stages M0–M2 Baseline Endpoints (17 Carried Forward — Verified Intact)

- **1–9 (M0/M1):** `GET /health`, `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, `GET /api/v1/workspaces/me`, `GET /api/v1/accounts`, `POST /api/v1/accounts`, `GET /api/v1/accounts/:accountId/balance`, `GET /api/v1/transactions`, `POST /api/v1/transactions` → **9/9 MATCH**
- **10–17 (M2):** `GET /api/v1/cards`, `POST /api/v1/cards`, `POST /api/v1/cards/:cardId/purchases`, `GET /api/v1/cards/:cardId/statements`, `POST /api/v1/cards/:cardId/statements/:statementId/pay`, `GET /api/v1/cards/:cardId/installments`, `GET /api/v1/forecast/cashflow`, `GET`/`POST`/`DELETE /api/v1/forecast/recurring(/:id)` → **8/8 MATCH**

**Total MVP v1 API Contract Parity:** **25/25 endpoints verified with ZERO runtime contract mismatches.**

---

## 6. Human MVP v1 Security Sign-Off Summary (<60s Review)

- **Final MVP v1 Verdict (`PASS`):** Zero blocking findings across the entire full-stack FinTech codebase. All `251/251` active Jest tests pass, both backend and frontend TypeScript typechecks pass, and both `npm audit --audit-level=low` runs report **0 vulnerabilities**.
- **Database & Financial Integrity Solid End-to-End:** Across all 4 PostgreSQL 16 migrations (`001`–`004`), `qg_app` remains strictly least-privilege with zero `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`), every PL/pgSQL trigger pins `SET search_path = pg_catalog, public`, global DAG locking eliminates deadlocks, `apply-split` folds self-transfers cleanly with `internal bs:` keys and `25P02`-safe idempotency, and `VIEWER` `403` / foreign `PRIVATE` stealth-`404` boundaries hold across all 25 endpoints.
- **Production Hardening & Web UI Cleared:** Recursive secret/token redaction (`src/logging/logger.ts`) and the encrypted `age` backup & restore runbook (`docs/guides/02-self-hosting-and-backup-runbook.md`) close `QG-SEC-016`; `.nvmrc` pins Node `22`; `dist/` excludes all demo and in-memory modules (CI-enforced); `frontend/dist/` contains zero demo credentials or XSS sinks; Privacy Mask covers every monetary display and pre-populated edit input across all 5 tabs; and **25/25 Frontend ↔ Backend endpoints match 100%**.
- **Ready for Release:** Safe for final Human Sign-Off, GitHub push (triggering live PG16 `pg-m1`/`pg-m2`/`pg-m3` integration suites in CI), and private self-hosted deployment following `docs/guides/02-self-hosting-and-backup-runbook.md`.
