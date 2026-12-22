# QG Financeiro — Stage M2 Security & Contract Parity Audit

- **Document ID:** `SEC-04` (Updated with Round 2 `[RETEST]` Final Sign-Off)
- **Auditor:** Agent 5 (`appsec-auditor` — strictly read-only on `src/`, `db/`, `frontend/`, `tests/`, and infra)
- **Audit Scope:**
  - Stage M2 Migration & Domain: `db/migrations/003_m2_cards_forecast.sql`, `src/domain/money.ts`, `src/domain/forecast.ts`
  - Stage M2 Repositories, Routes, CI & Demo Boundary: `src/repositories/m2-types.ts`, `src/repositories/pg-m2-repository.ts`, `src/repositories/in-memory-m2-repository.ts`, `src/routes/cards.ts`, `src/routes/forecast.ts`, `src/app.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `Dockerfile`, `.github/workflows/ci.yml`, `package.json`, `dist/`
  - Banking Web UI & API Contract Parity: `frontend/package.json`, `frontend/vite.config.ts`, `frontend/index.html`, `frontend/src/api/*`, `frontend/src/context/*`, `frontend/src/components/*`, `frontend/src/lib/*`, `frontend/src/views/**/*`, `frontend/dist/` vs `src/routes/{health,auth,workspaces,accounts,transactions,cards,forecast}.ts`
- **Verified Automated Signals (Read-Only — Post-Remediation):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low across 434 packages)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low across 160 packages)
  - Backend `npm run typecheck`: **PASS** (`0` errors)
  - Frontend `npm --prefix frontend run typecheck`: **PASS** (`0` errors)
  - Backend `npm test`: **PASS** (`10/10` active suites, `237/237` tests passed, `0` failed; `pg-m1` and `pg-m2` integration suites skip cleanly without local Postgres and execute live in CI's `postgres-integration` job)
  - Production Artifact Checks: `dist/demo-server.js` & `dist/repositories/in-memory-*.js` **ABSENT**; `frontend/dist/` contains **0** demo credential strings or demo UI controls.

---

## 1. Stage M2 Gate Verdict

> [!TIP]
> ### **STAGE M2 GATE VERDICT: `PASS`** *(Upgraded from Round 1 `BLOCK_STAGE` after full `[RETEST]`)*
> **Stage M2 (Credit Cards, Installments / *Parcelas*, 6–12 Month Cash-Flow Forecast & Banking Web UI) is CLEARED for Human Stage Sign-Off and GitHub push.**

- **Blocking Findings Remaining:** **0** — Both Round 1 blocking defects (`QG-SEC-027`, `QG-SEC-028`) and both non-blocking polish items (`QG-SEC-029`, `QG-SEC-030`) were remediated by `backend-engineer` and `ui-builder` and verified **`CLOSED`** on disk and in compiled production bundles with zero regressions.
- **Prior Carry-Forward Closed:** **`QG-SEC-009` → `CLOSED`** (`MAX_INSTALLMENT_COUNT = 120` enforced at Domain [`src/domain/money.ts:4,75-84`], API Zod [`src/routes/cards.ts:99-103`], and PostgreSQL `CHECK` [`db/migrations/001_initial_schema.sql:408`]).
- **Remaining Pre-Production Carry-Forwards (M3 / Pre-Prod Only):** `QG-SEC-014` (`@sha256` base-image digest pinning), `QG-SEC-015` (`.nvmrc` + SHA-pinned GitHub Actions), `QG-SEC-016` (structured PII-redacted security audit logging + encrypted `pg_dump` backup runbook), and optional M3 upgrade from tab-scoped `sessionStorage` access tokens to `HttpOnly` refresh cookies.

---

## 2. Verified Clean Stage M2 Security Controls

| Control Area | Verification Result | Verified File & Line Evidence |
| :--- | :--- | :--- |
| **PG16 Least-Privilege & Zero `42501` Row-Lock Traps** | **PASS** | Zero `FOR UPDATE` / `FOR SHARE` on append-only `ledger_transactions`, `ledger_entries`, or `statement_payments`. Row locks apply strictly to mutable tables (`accounts`, `credit_cards`, `card_statements`, `recurring_cashflows` via `FOR UPDATE OF rc`). `003_m2_cards_forecast.sql:265-276` grants `SELECT, INSERT` only on `statement_payments` and `SELECT, INSERT, UPDATE` only on `recurring_cashflows` to `qg_app`. |
| **Hardened Trigger `search_path` (`QG-SEC-017`)** | **PASS** | `public.fn_validate_statement_payment_insert()` (`003_m2_cards_forecast.sql:163-228`) pins `SET search_path = pg_catalog, public` and schema-qualifies `public.card_statements`, `public.credit_cards`, and `public.accounts`. `trg_statement_payments_immutable` reuses hardened `public.fn_prevent_ledger_mutation()`. |
| **Deadlock-Free Concurrency & `25P02`-Safe Idempotency** | **PASS** | Global DAG lock order across M1 + M2: `accounts (ORDER BY id ASC FOR UPDATE)` → `credit_cards (FOR UPDATE)` → `card_statements (FOR UPDATE)`. Serializes concurrent credit-limit races (`pg-m2-repository.ts:742-860`) and double-payments (`:1249-1410`). Uses post-lock idempotency re-checks (`:786-796`, `:1306-1316`), `ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING`, whitespace-prefixed internal ledger keys (`QG-SEC-029`), and user-scoped `FAMILY` isolation. |
| **M2 RBAC, BOLA/IDOR & Financial Integrity** | **PASS** | All 5 M2 write endpoints reject `VIEWER` with `403 INSUFFICIENT_ROLE`. Foreign `PRIVATE` cards, accounts, statements, and recurring items return stealth `404` and are excluded from lists/forecasts. Cross-card `statementId` hijacking blocked at both repository (`WHERE id = $1 AND credit_card_id = $2`) and DB trigger (`trg_statement_payments_validate`). Negative/zero amounts, `0` or `>120` installments, overpayment (`422`), already-paid statements (`409`), and mass-assignment fields (PAN/CVV/expiry/status/balance) are rejected via Zod `.strict()` and `CHECK` constraints. |
| **Triple-Layer Rate Limiting & No-Store Headers** | **PASS** | `/api/v1/cards` and `/api/v1/forecast` mounted behind `preAuthIpRateLimiter` → `requireAuth` (canonical HS256 + live `token_version`) → `apiRateLimiter`, plus `Cache-Control: no-store` / `Pragma: no-cache` (`src/app.ts:81-143`). |
| **Demo Server Boundary & Production Build Hygiene** | **PASS** | `src/demo-server.ts` fails closed on `NODE_ENV=production` AND fails closed on any non-loopback `HOST` outside `127.0.0.1`/`::1` (`resolveDemoBindHost`). `tsconfig.build.json` excludes `demo-server.ts` and `in-memory-*.ts`, verified absent from `dist/` and guarded in `.github/workflows/ci.yml:28-32` (`QG-SEC-027`). |
| **Frontend XSS, Vite Loopback, Bundle Hygiene & Privacy Mask** | **PASS** | Zero `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `eval`, `new Function`, `localStorage`, or unsafe `href` sinks. `<meta name="referrer" content="no-referrer" />` set. `vite.config.ts` pins `127.0.0.1` on dev (`5173`) and preview (`4173`) with `/api` + `/health` proxy only. Production `frontend/dist/` contains zero demo credentials or demo UI controls (`QG-SEC-028`). `client.ts` uses `credentials: 'omit'`, `cache: 'no-store'`, `encodeURIComponent` on path IDs, and clear-on-`401` (including `register()`). All read-only monetary displays AND pre-populated modal/What-If inputs honor Privacy Mask (`QG-SEC-030`). |

---

## 3. Round 2 `[RETEST]` Verification Addendum (`QG-SEC-027` through `QG-SEC-030`)

| ID | Round 1 Severity | Owner | Final M2 Status | Verified File & Artifact Evidence |
| :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-027`** | **MEDIUM** *(Previously Blocking)* | `backend-engineer` | **`CLOSED`** | `src/demo-server.ts:318-360` adds `resolveDemoBindHost()` restricting binds strictly to `127.0.0.1` / `::1` and throwing fail-closed on non-loopback `HOST` values (e.g., `0.0.0.0`); `tsconfig.build.json:8-17` excludes `src/demo-server.ts` and `src/repositories/in-memory-{m1,m2}-repository.ts`; `.github/workflows/ci.yml:28-32` asserts their absence in CI alongside new `frontend-verify` job; verified on disk (`dist/demo-server.js` and `dist/repositories/in-memory-*.js` do not exist). |
| **`QG-SEC-028`** | **MEDIUM** *(Previously Blocking)* | `ui-builder` | **`CLOSED`** | `frontend/src/views/AuthView.tsx:19-26, 60-69, 146-166, 224-228, 329-340` gates all demo credentials, fill handler, demo button, and `dev:demo` text strictly behind `const IS_DEV = import.meta.env.DEV`; verified on disk across `frontend/dist/` that zero demo credential strings, demo emails, `"Use Local Demo Credentials"`, or `dev:demo` references survive production Vite tree-shaking. |
| **`QG-SEC-029`** | **LOW** *(Non-Blocking)* | `backend-engineer` | **`CLOSED`** | `src/repositories/m2-types.ts:340-355` prefixes internal ledger keys as `` `internal ${prefix}:${digest}` `` (containing whitespace, mathematically disjoint from HTTP `IDEMPOTENCY_KEY_REGEX = /^[!-~]{1,128}$/`); `src/repositories/pg-m2-repository.ts:1129-1138, 1594-1603` explicitly maps PG `23505` idempotency constraint violations to `409 IDEMPOTENCY_KEY_CONFLICT`. |
| **`QG-SEC-030`** | **LOW** *(Non-Blocking)* | `ui-builder` | **`CLOSED`** | `frontend/src/context/AuthContext.tsx:195-202` checks `err instanceof ApiClientError && err.status === 401` inside `register()`, clears session state, and rethrows without re-persisting rejected tokens; `frontend/src/components/MoneyInput.tsx:12,28,34-36,62-68` adds `masked` mode (`•••••`), wired into `ForecastView.tsx:225-240,297-349` (What-If), `PayStatementModal.tsx:58,211-225` (Partial Payment), and `PostTransactionModal.tsx:617` (Reversal). *(Tab-scoped `sessionStorage` remains an accepted SPA refresh trade-off pending optional M3 `HttpOnly` refresh cookies.)* |

---

## 4. Machine-Readable Verdict Block (Coordinator & Human Reviewer Handoff)

```json
{
  "audit_id": "QG-APPSEC-M2-RETEST-002",
  "stage": "M2_CARDS_FORECAST_UI",
  "verdict": "PASS",
  "blocking_findings": [],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0, "packages": 434 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0, "packages": 160 },
    "backend_typecheck": "PASS",
    "frontend_typecheck": "PASS",
    "jest_suites_passed": 10,
    "jest_suites_skipped": 2,
    "jest_tests_passed": 237,
    "jest_tests_failed": 0,
    "backend_dist_demo_excluded": true,
    "frontend_dist_demo_credentials_absent": true,
    "api_contract_parity": "17/17 PASS"
  },
  "carry_forward_closed": [
    {
      "id": "QG-SEC-009",
      "severity": "MEDIUM",
      "status": "CLOSED",
      "verified_at": "src/domain/money.ts:4,75-84; src/routes/cards.ts:99-103; db/migrations/001_initial_schema.sql:408"
    }
  ],
  "m2_retest_verification": [
    {
      "id": "QG-SEC-027",
      "severity": "MEDIUM",
      "cwe": "CWE-668",
      "owner": "backend-engineer",
      "status": "CLOSED",
      "verified_at": "src/demo-server.ts:318-360; tsconfig.build.json:8-17; .github/workflows/ci.yml:28-32; dist/ verified clean"
    },
    {
      "id": "QG-SEC-028",
      "severity": "MEDIUM",
      "cwe": "CWE-798",
      "owner": "ui-builder",
      "status": "CLOSED",
      "verified_at": "frontend/src/views/AuthView.tsx:19-26,60-69,146-166,224-228,329-340; frontend/dist/ verified clean"
    },
    {
      "id": "QG-SEC-029",
      "severity": "LOW",
      "cwe": "CWE-755",
      "owner": "backend-engineer",
      "status": "CLOSED",
      "verified_at": "src/repositories/m2-types.ts:340-355; src/repositories/pg-m2-repository.ts:1129-1138,1594-1603"
    },
    {
      "id": "QG-SEC-030",
      "severity": "LOW",
      "cwe": "CWE-922",
      "owner": "ui-builder",
      "status": "CLOSED",
      "verified_at": "frontend/src/context/AuthContext.tsx:195-202; frontend/src/components/MoneyInput.tsx:12-68; frontend/src/views/ForecastView.tsx:225-349; frontend/src/views/cards/PayStatementModal.tsx:58,211-225; frontend/src/views/ledger/PostTransactionModal.tsx:617"
    }
  ],
  "deferred_pre_prod_polish": [
    "QG-SEC-014 (Pre-prod @sha256 base-image digest pinning)",
    "QG-SEC-015 (Pre-prod .nvmrc & SHA-pinned CI Actions)",
    "QG-SEC-016 (Pre-prod structured PII-redacted audit logs & encrypted pg_dump runbook)",
    "M3 Optional: HttpOnly refresh cookie session architecture replacing tab-scoped sessionStorage"
  ]
}
```

---

## 5. Frontend ↔ Backend API Contract Parity Verification Table

Every single endpoint called in `frontend/src/api/client.ts` and typed in `frontend/src/api/types.ts` was verified line-by-line against `src/routes/*.ts` (paths, HTTP methods, query params, headers, Zod `.strict()` request bodies, and `snake_case` JSON responses):

| # | Method & Path | Frontend Client (`client.ts`) | Backend Route (`src/routes/`) | Headers / Query / Request & Response `snake_case` Parity | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `GET /health` | `api.getHealth()` | `health.ts:14` | `auth: false`; `{ status, service, timestamp }` exact match. | **MATCH** |
| 2 | `POST /api/v1/auth/register` | `api.register()` | `auth.ts:83` | Req `{ email, password, display_name }` `.strict()`; Res `201` `{ access_token, token_type, expires_in, user, default_workspace }`. | **MATCH** |
| 3 | `POST /api/v1/auth/login` | `api.login()` | `auth.ts:143` | Req `{ email, password }` `.strict()`; Res `200` `{ access_token, token_type, expires_in, user }`. | **MATCH** |
| 4 | `GET /api/v1/workspaces/me` | `api.getWorkspacesMe()` | `workspaces.ts:14` | Res `200` `{ default_workspace_id, workspaces[] }` (`AuthContext` safely handles `null` `default_workspace_id`). | **MATCH** |
| 5 | `GET /api/v1/accounts` | `api.listAccounts()` | `accounts.ts:83` | Query `workspace_id, type?, visibility?, include_archived?`; Res `200` `{ workspace_id, accounts[], count }`. | **MATCH** |
| 6 | `POST /api/v1/accounts` | `api.createAccount()` | `accounts.ts:108` | Req `{ workspace_id, name, type, subtype, currency, visibility }` `.strict()`; Res `201` `Account`. | **MATCH** |
| 7 | `GET /api/v1/accounts/:accountId/balance` | `api.getAccountBalance()` | `accounts.ts:133` | Query `as_of?`; Res `200` all 11 fields (`balance_cents`, `signed_balance_cents`, `normal_side`, `entry_count`, etc.). | **MATCH** |
| 8 | `GET /api/v1/transactions` | `api.listTransactions()` | `transactions.ts:108` | Query `workspace_id, account_id?, from_date?, to_date?, visibility?, limit?, offset?`; Res `200` `{ workspace_id, transactions[], pagination }`. | **MATCH** |
| 9 | `POST /api/v1/transactions` | `api.createTransaction()` | `transactions.ts:141` | Header `Idempotency-Key`; Req `{ workspace_id, effective_date, description, visibility, reversal_of_transaction_id, entries[] }` `.strict()`; Res `201`/`200` + `Idempotency-Replayed`. | **MATCH** |
| 10 | `GET /api/v1/cards` | `api.listCards()` | `cards.ts:281` | Query `workspace_id, include_archived?`; Res `200` `{ workspace_id, cards[], count }` (all 20 card fields match). | **MATCH** |
| 11 | `POST /api/v1/cards` | `api.createCard()` | `cards.ts:254` | Req mutually exclusive `auto_create_account: true` vs `liability_account_id`, optional 4-digit `last_four`; Res `201` all 15 fields. | **MATCH** |
| 12 | `POST /api/v1/cards/:cardId/purchases` | `api.createCardPurchase()` | `cards.ts:302` | Header `Idempotency-Key`; Req `{ description, purchase_date, total_cents, installment_count, expense_account_id, remainder_strategy, allow_over_limit }` `.strict()`; Res `201`/`200` + `items[]`. | **MATCH** |
| 13 | `GET /api/v1/cards/:cardId/statements` | `api.listCardStatements()` | `cards.ts:348` | Query `status?, from_month?, to_month?`; Res `200` `{ credit_card_id, workspace_id, currency, statements[], count }`. | **MATCH** |
| 14 | `POST /api/v1/cards/:cardId/statements/:statementId/pay` | `api.payCardStatement()` | `cards.ts:387` | Header `Idempotency-Key`; Req `{ source_account_id, amount_cents?, effective_date?, memo? }` `.strict()`; Res `201`/`200` `{ payment_id, ..., statement }`. | **MATCH** |
| 15 | `GET /api/v1/cards/:cardId/installments` | `api.listCardInstallments()` | `cards.ts:438` | Query `status` (`ACTIVE`/`ALL`); Res `200` `{ credit_card_id, workspace_id, currency, installment_plans[], count }`. | **MATCH** |
| 16 | `GET /api/v1/forecast/cashflow` | `api.getCashflowForecast()` | `forecast.ts:108` | Query `workspace_id, months?, from_month?, currency?, expected_monthly_income_cents?, expected_monthly_fixed_expenses_cents?`; Res `200` `{ ..., baseline_source, months[], summary }`. | **MATCH** |
| 17 | `GET`/`POST`/`DELETE /api/v1/forecast/recurring(/:id)` | `api.*RecurringCashflow()` | `forecast.ts:169,197,223` | Exact query, `.strict()` body (`day_of_month` `1..28`), `items[]` + `totals`, and soft-delete `{ id, is_active: false }`. | **MATCH** |

**Result:** **17/17 endpoints verified with ZERO runtime contract mismatches.**

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Gate Decision (`PASS`):** All **4 Stage M2 findings** (`QG-SEC-027`..`030`) plus carry-forward **`QG-SEC-009`** (`MAX_INSTALLMENT_COUNT = 120`) are verified **`CLOSED`** with zero regressions. Both backend (`434` pkgs) and frontend (`160` pkgs) report **0** `npm audit` vulnerabilities, both TypeScript typechecks pass, and all `237/237` active Jest tests pass cleanly.
- **PostgreSQL 16 & Financial Core Verified:** Zero `FOR UPDATE` / `FOR SHARE` on append-only tables (`qg_app` will never hit `42501` in live PG16 CI), all triggers pin `SET search_path = pg_catalog, public`, deadlock-free DAG locking serializes concurrent credit-limit and payment races, `ON CONFLICT DO NOTHING` + post-lock replay checks + disjoint internal ledger keys eliminate `25P02`/namespace collisions, and strict `VIEWER` `403` + foreign `PRIVATE` stealth-`404` isolation holds across all 10 M2 endpoints.
- **Production Artifacts & Banking Web UI Verified Clean:** `demo-server.ts` enforces fail-closed `NODE_ENV=production` AND strict loopback-only (`127.0.0.1` / `::1`) binding; `dist/` contains zero demo/in-memory modules (enforced by CI); `frontend/dist/` contains zero demo credentials or demo UI buttons; zero XSS sinks exist; Privacy Mask covers both read-only displays and pre-filled modal inputs; and **17/17 Frontend ↔ Backend endpoints match 100%**.
- **Safe to Sign Off & Push:** Stage M2 is cleared for Human Sign-Off and GitHub push (where CI runs `verify`, `frontend-verify`, and live PostgreSQL 16 `postgres-integration` tests as `qg_app`). Only pre-production hardening polish (`QG-SEC-014`..`016` and optional M3 `HttpOnly` refresh cookies) remains for later milestones.
