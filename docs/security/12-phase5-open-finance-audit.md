# QG Bank (QG Financeiro) — Phase 5 (Stage 10) Open Finance Brasil & Bank Aggregation Security, Contract Parity & Privacy Audit

- **Document ID:** `SEC-12` (Phase 5 / Stage 10 Open Finance Brasil: Migration `011`, Zero-Password Regulated Aggregator Flow, HMAC-SHA256 Raw-Body Webhooks, AES-256-GCM Credential Encryption, Step-Up Auth on Bank Consent/Revocation, Double-Entry Ledger Ingestion & Deduplication, Reserve/*Caixinha* Mapping Isolation, and Frontend Consent Management Gatekeeper Audit)
- **Auditor:** Agent 5 (`appsec-auditor` — independent security & contract parity verification)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/10-phase5-open-finance-spec.md`, `db/migrations/011_phase5_open_finance.sql`
  - **Backend Domain, Adapters, Env, Repositories, Routes & CI:** `src/config/env.ts`, `.env.example`, `src/domain/open-finance.ts`, `src/security/open-finance-provider.ts`, `src/repositories/{m4-types,types,m9-open-finance-types,pg-m1-repository,in-memory-m1-repository,pg-m9-open-finance-repository,in-memory-m9-open-finance-repository}.ts`, `src/routes/open-finance.ts`, `src/app.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `dist/`
  - **Frontend Open Finance UI, Modals, Helpers, i18n & Parity:** `frontend/src/api/{types,client}.ts`, `frontend/src/i18n/{types,locales/pt-BR,locales/en-US}.ts`, `frontend/src/views/OpenFinanceView.tsx`, `frontend/src/views/open-finance/{helpers,ConnectBankModal,ReserveMappingModal}.tsx`, `frontend/src/components/{TabNav,TopBar}.tsx`, `frontend/src/App.tsx`, `frontend/dist/`
  - **Tests & External Report:** `tests/domain/open-finance-invariants.test.ts`, `tests/api/m10-open-finance.test.ts`, `tests/integration/pg-m10.integration.test.ts`, `Fase-10-Open-Finance/relatorio-fase-10.md`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low; **0** runtime dependencies added)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low; **0** runtime dependencies added)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..9}*.js` **ABSENT**; `0` `.map` files in `dist/`)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `1,691` modules transformed; `0` `.map` files in `frontend/dist/`; `0` inline `<script>` tags in `frontend/dist/index.html`; `frontend/dist/theme-init.js` byte-identical; `0` demo credentials or old-brand residuals in `frontend/dist/`)
  - Backend `npm test`: **PASS** (`28/28` active suites, **`465/465`** active tests passed, `0` failed; `10` PG16 integration suites including `pg-m10.integration.test.ts` skip cleanly without local Postgres and execute live as `qg_app` in CI `postgres-integration`)
  - Live Compiled-`dist/` Adversarial Checks: **PASS** (production `loadEnv` rejects `OPEN_FINANCE_SANDBOX_ENABLED=true`; all `9` authenticated `/api/v1/open-finance/*` endpoints return `401` + `Cache-Control: no-store` when unauthenticated; webhook endpoint rejects forged signatures, tampered raw bytes, stale `>300s` timestamps, and unconfigured providers with `401`/`503` while emitting SHA-256 `ipHash` redacted logs)
  - Code, Schema, Color & Privacy Scans: **0** SQL `DELETE`/`TRUNCATE` in `src/repositories/`; **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`); **11/11** PL/pgSQL functions pin `SET search_path = pg_catalog, public`; **0** frontend XSS/DOM sinks; **0** `window.confirm`/`alert`/`prompt`; **0** unapproved green colors; **0** secrets, private keys, or local home paths; **94/94** authenticated client↔server API contract parity (**96** total backend routes incl. webhook + `/health/ready`).

---

## 1. Phase 5 (Stage 10 Open Finance) Gate Verdict

> [!TIP]
> ### **PHASE 5 (STAGE 10 OPEN FINANCE) GATE VERDICT: `PASS`**
> **QG Bank Phase 5 / Stage 10 Open Finance Brasil & Regulated Bank Aggregation (Migration `011`, Pluggy/Belvo/Sandbox Adapters, Raw-Body HMAC-SHA256 Webhooks, Step-Up Protected Consent & Revocation, Double-Entry Deduplicated Ledger Ingestion, *Caixinhas*/CDB Reserve Mapping, and Frontend Consent Dashboard) is CLEARED for Human Sign-Off and Git commit.**
>
> - **Blocking Findings:** **0**
> - **New Non-Blocking Findings (Phase 5):** **2** (`QG-SEC-044` — `INFO` [`backend-engineer`]; `QG-SEC-045` — `INFO` [`backend-engineer`])
> - **Carried-Forward Non-Blocking Findings (Phases 3C & 4, unchanged):** **5** (`QG-SEC-039` LOW, `QG-SEC-040` INFO, `QG-SEC-041` LOW, `QG-SEC-042` INFO, `QG-SEC-043` INFO)
> - **Frontend Blocking Findings:** **0**
> - **API Contract Parity:** **94/94 AUTHENTICATED CLIENT↔SERVER FULL MATCH (100%)** (`85` M0–Phase 4 baseline + `9` Phase 10 client endpoints; `96` total backend handlers including server-to-server `POST /api/v1/open-finance/webhooks/:provider` and infra `GET /health/ready`).

---

## 2. Phase 5 Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **PG16 Migration `011`, Tenant-Safe FKs & Least-Privilege `qg_app` (`011`, `pg-m9-open-finance-repository.ts`)** | **PASS** | Strictly additive & idempotent (`IF NOT EXISTS`, guarded `DO $$`). Adds `uq_financial_notes_id_workspace` on `public.financial_notes` and binds every linked account's `qg_account_id`, `qg_card_id`, `mapped_bucket_id`, and `mapped_plan_note_id` with composite `(id, workspace_id)` foreign keys, structurally preventing cross-workspace references at the DB level. Dynamically extends `chk_security_audit_logs_action` to `44` actions and grants `qg_app` **`SELECT, INSERT, UPDATE` ONLY** on all `4` new tables (zero `DELETE`/`TRUNCATE`; asserted via PG `42501` in `pg-m10.integration.test.ts`). Full repo scan confirms **0** `DELETE`/`TRUNCATE` SQL statements and **0** `FOR UPDATE` locks on append-only tables. |
| **Zero-Password Consent, Step-Up Auth, RBAC & AES-256-GCM Encryption (`open-finance.ts`, `step-up.ts`, `env.ts`)** | **PASS** | No endpoint accepts or stores bank passwords or PINs; all authentication delegates to regulated aggregator widgets (`connect_token` / `widget_url`). Ephemeral connect credentials are encrypted via AES-256-GCM with workspace+connection AAD (`of_conn:${workspaceId}:${connectionId}`) and wiped (`credentials_encrypted = NULL`) on revoke. `POST /connect/start`, `POST /connections/:id/renew`, and `DELETE /connections/:id` enforce `requireStepUp(300)` (`403 STEP_UP_REQUIRED` when stale) AND workspace `OWNER`/`PARTNER` RBAC (`403 INSUFFICIENT_ROLE` for `VIEWER`, stealth `404` across workspaces). `loadEnv` strictly rejects `OPEN_FINANCE_SANDBOX_ENABLED=true`, partial Pluggy/Belvo credentials, or non-HTTPS aggregator URLs in `NODE_ENV=production`. |
| **Signed Webhook Ingestion, Replay Defense & Idempotency (`app.ts`, `open-finance.ts`, `domain/open-finance.ts`)** | **PASS** | `/api/v1/open-finance/webhooks` is mounted BEFORE global `express.json()` using `express.raw({ limit: '256kb' })` so HMAC-SHA256 verification (`crypto.timingSafeEqual`) operates on exact unmodified raw bytes. Enforces `±300s` timestamp replay window, fails closed (`401`) on missing/forged/expired signatures or unconfigured webhook secrets, records `OPEN_FINANCE_WEBHOOK_REJECTED` with SHA-256 `ipHash`, and enforces atomic `(provider, external_event_id)` deduplication returning `200 IGNORED_DUPLICATE`. |
| **Double-Entry Integer-Cent Accounting, Deduplication & CWE-1236 Hygiene (`domain/open-finance.ts`, `pg-m9`, `in-memory-m9`)** | **PASS** | All balances, credit limits, and synced transactions use safe integer cents; yield rates use integer basis points (`yield_rate_bps`). Ingested bank transactions post balanced zero-sum entries (`SUM(amount_cents) = 0`, verified via `assertBalancedEntries`), deduplicate atomically by `(linked_account_id, external_tx_id)` and `(linked_account_id, fingerprint_hash)`, and sanitize external bank names, product names, descriptions, and counterparties through `sanitizeMetadataString()` (CWE-1236 formula-prefix neutralization). Revoking consent preserves all historical ledger entries immutably and blocks future syncs (`422 OPEN_FINANCE_CONNECTION_REVOKED`). |
| **Frontend Open Finance UX, Widget URL Safety, Privacy Mask & Build Hygiene (`OpenFinanceView.tsx`, `ConnectBankModal.tsx`, `ReserveMappingModal.tsx`, `helpers.ts`)** | **PASS** | `isSafeOpenFinanceWidgetUrl` strictly enforces `https:` (and `http://localhost|127.0.0.1` only in `DEV`) and external widget links use `rel="noopener noreferrer"`. Every monetary balance/limit renders via `MoneyAmount` (Privacy Mask compliant). Revocation requires `ConfirmDeleteModal` (zero `window.confirm`) and integrates transparently with `StepUpModal`. Zero XSS sinks, zero unapproved green UI classes/hexes, 100% `pt-BR`/`en-US` i18n parity, `0` `.map` files, `0` inline scripts, `0` npm audit vulnerabilities. |

---

## 3. Findings Table

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-044`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP API4:2023 / CWE-770 (Pre-Parser Rate-Limiting on Webhook Route) | `src/app.ts:163-173`, `src/routes/open-finance.ts:843-855` | `express.raw({ limit: '256kb' })` runs before `webhookIpLimiter` (`60/1m`). Moving `webhookIpLimiter` ahead of `express.raw` prevents rate-limited IPs from allocating a `256kb` buffer (matching `QG-SEC-034` on `/api/v1/imports`). |
| **`QG-SEC-045`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP A02 / CWE-312 (Ephemeral Connect-Token Data Minimization) | `src/repositories/pg-m9-open-finance-repository.ts`, `src/routes/open-finance.ts:390-460` | `credentials_encrypted` (containing the short-lived `1800s` `connect_token`) is encrypted via AES-256-GCM with per-workspace AAD and wiped on revoke; also wiping `credentials_encrypted = NULL` immediately upon `completeConnection` (once `external_item_id` is stored) further minimizes ephemeral token retention. |

---

## 4. Machine-Readable Phase 5 Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE5-OPENFINANCE-001",
  "stage": "PHASE5_STAGE10_OPEN_FINANCE_BRASIL",
  "verdict": "PASS",
  "blocking_findings": [],
  "non_blocking_findings": [
    {
      "id": "QG-SEC-044",
      "severity": "INFO",
      "category": "OWASP API4:2023 / CWE-770 (Webhook Pre-Parser Rate-Limit Ordering)",
      "owner": "backend-engineer",
      "location": "src/app.ts:163-173; src/routes/open-finance.ts:843-855",
      "issue": "express.raw({ limit: '256kb' }) executes before webhookIpLimiter (60/1m).",
      "remediation_spec": "Apply webhookIpLimiter middleware before express.raw() in src/app.ts so rate-limited IPs never allocate a 256kb request buffer.",
      "qa_regression_case": "Assert 61st rapid webhook request returns 429 before body parsing."
    },
    {
      "id": "QG-SEC-045",
      "severity": "INFO",
      "category": "OWASP A02 / CWE-312 (Ephemeral Connect-Token Minimization)",
      "owner": "backend-engineer",
      "location": "src/repositories/pg-m9-open-finance-repository.ts",
      "issue": "Encrypted short-lived connect_token remains in credentials_encrypted until revocation.",
      "remediation_spec": "Set credentials_encrypted = NULL inside completeConnection once external_item_id is persisted.",
      "qa_regression_case": "Assert credentials_encrypted is NULL immediately after POST /open-finance/connections/:id/complete."
    }
  ],
  "carried_forward_non_blocking_ids": ["QG-SEC-039", "QG-SEC-040", "QG-SEC-041", "QG-SEC-042", "QG-SEC-043"],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "new_runtime_npm_dependencies": 0,
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 28,
    "jest_suites_skipped": 10,
    "jest_tests_passed": 465,
    "jest_tests_failed": 0,
    "migration_011_additive_idempotent_least_privilege_qg_app": true,
    "plpgsql_functions_search_path_pinned": "11/11",
    "repository_sql_delete_or_truncate_statements": 0,
    "append_only_for_update_violations": 0,
    "compiled_dist_adversarial_open_finance_checks": "PASS",
    "production_sandbox_fail_closed": true,
    "frontend_inline_scripts_in_index_html": 0,
    "frontend_xss_sinks": 0,
    "frontend_window_confirm_hits": 0,
    "frontend_green_color_strictly_scoped_to_card_skin_and_2_ledger_triangles": true,
    "backend_dist_demo_and_in_memory_m1_to_m9_excluded": true,
    "dist_and_frontend_dist_sourcemap_files": 0,
    "frontend_dist_demo_and_sample_strings_absent": true,
    "public_repo_privacy_and_secret_leaks": 0,
    "external_stage10_report_present": true,
    "api_contract_parity_exact_handlers": "94/94 authenticated client-server handlers (100%; 96 total backend routes incl. signed webhook + /health/ready)"
  }
}
```

---

## 5. Phase 5 (Stage 10) API Contract Parity Table (94/94 Client↔Server | 96 Total Backend Routes)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/open-finance.ts`) | Auth / Guard | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **86** | `GET /api/v1/open-finance/institutions` | `api.listOpenFinanceInstitutions()` | `GET /institutions` | `requireAuth` | **MATCH** |
| **87** | `POST /api/v1/open-finance/connect/start` | `api.startOpenFinanceConnect()` | `POST /connect/start` | `requireAuth` + `requireStepUp` + `OWNER`/`PARTNER` | **MATCH** |
| **88** | `POST /api/v1/open-finance/connections/:connectionId/complete` | `api.completeOpenFinanceConnect()` | `POST /connections/:connectionId/complete` | `requireAuth` + `OWNER`/`PARTNER` | **MATCH** |
| **89** | `GET /api/v1/open-finance/connections` | `api.listOpenFinanceConnections()` | `GET /connections` | `requireAuth` (workspace member) | **MATCH** |
| **90** | `POST /api/v1/open-finance/connections/:connectionId/sync` | `api.syncOpenFinanceConnection()` | `POST /connections/:connectionId/sync` | `requireAuth` + `OWNER`/`PARTNER` + `15/15m` | **MATCH** |
| **91** | `PATCH /api/v1/open-finance/linked-accounts/:linkedAccountId/mapping` | `api.updateOpenFinanceLinkedAccountMapping()` | `PATCH /linked-accounts/:linkedAccountId/mapping` | `requireAuth` + `OWNER`/`PARTNER` | **MATCH** |
| **92** | `POST /api/v1/open-finance/connections/:connectionId/renew` | `api.renewOpenFinanceConnection()` | `POST /connections/:connectionId/renew` | `requireAuth` + `requireStepUp` + `OWNER`/`PARTNER` | **MATCH** |
| **93** | `DELETE /api/v1/open-finance/connections/:connectionId` | `api.revokeOpenFinanceConnection()` | `DELETE /connections/:connectionId` | `requireAuth` + `requireStepUp` + `OWNER`/`PARTNER` | **MATCH** |
| **94** | `GET /api/v1/open-finance/events` | `api.listOpenFinanceEvents()` | `GET /events` | `requireAuth` (workspace member) | **MATCH** |
| *S2S* | `POST /api/v1/open-finance/webhooks/:provider` | *(Server-to-server aggregator callback)* | `POST /:provider` (raw-body router) | HMAC-SHA256 + `±300s` + `60/1m` IP | **VERIFIED** |

*(Plus all **85/85** M0–Phase 4 client↔server endpoints + infra `GET /health/ready` = **96** total backend route handlers, zero regressions.)*

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 5 (Stage 10 Open Finance) Verdict (`PASS`):** Zero blocking findings across Migration `011`, Pluggy/Belvo/Sandbox adapters, raw-body HMAC-SHA256 webhooks, Step-Up protected consent & revocation, double-entry deduplicated ledger ingestion, *Caixinha*/CDB reserve mapping, and the React Consent Management dashboard.
- **Verified End-to-End Controls:**
  - `qg_app` keeps strictly `SELECT, INSERT, UPDATE` across all 4 new Open Finance tables (zero `DELETE`/`TRUNCATE`), composite workspace-safe foreign keys prevent cross-tenant linking at the DB layer, and sandbox mode fails closed in production.
  - Zero new runtime npm dependencies; `0` vulnerabilities across backend and frontend; `465/465` active Jest tests pass (`+49` new Phase 10 tests); `dist/` and `frontend/dist/` clean; external report `relatorio-fase-10.md` present; **94/94** authenticated client↔server endpoints match 100%.

---

## 7. AppSec Reinforcement Questions for the Human Lead

1. **Regulated Aggregator Selection for Live Production:** Between **Pluggy** and **Belvo**, which Open Finance Brasil aggregator will you activate first in production (`PLUGGY_CLIENT_ID`/`PLUGGY_CLIENT_SECRET`/`PLUGGY_WEBHOOK_SECRET` vs `BELVO_*`), and have you configured its webhook endpoint URL to point to `https://<your-api-domain>/api/v1/open-finance/webhooks/<provider>` over TLS 1.2+?
2. **Proactive Consent Renewal Notifications (Phase 11 Readiness):** `computeConsentHealth` flags consents expiring within 30 days (`EXPIRING_SOON`), and `CONSENT_EXPIRING` webhooks update connection status automatically — in Phase 11, do you want automated email alerts wired through `securityAlertHook` when any bank consent reaches `<= 15 days` remaining?
3. **Family Workspace Sharing Policy for Connected Banks:** In a `FAMILY` workspace, `ConnectBankModal` defaults bank connections to `PRIVATE` with an explicit opt-in to `SHARED`. Should shared bank connections require `OWNER` approval or stay open to both `OWNER` and `PARTNER` members?
