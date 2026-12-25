# QG Bank (QG Financeiro) — Phase 6A (Stage 11A) Reconciliation, Categorization Rules, CDI/IPCA Profitability, Subscriptions Radar, Safe-to-Spend & Rollover Budgets Security & Parity Audit

- **Document ID:** `SEC-13` (Phase 6A / Stage 11A Gatekeeper Audit: Migration `012`, Internal Transfer Reconciliation Overlay, ReDoS-Proof Categorization Rules, `BigInt` CDI/IPCA Profitability, Subscriptions Price-Hike Radar, Safe-to-Spend, Rollover Budgets, Proactive Alerts, and Frontend Intelligence Hub)
- **Auditor:** Agent 5 (`appsec-auditor` — independent security & contract parity verification)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/11-phase6a-reconciliation-rules-subscriptions-spec.md`, `db/migrations/012_phase6a_reconciliation_rules_benchmarks.sql`
  - **Backend Domain, Repositories, Routes & CI:** `src/domain/{reconciliation-and-rules,profitability-and-subscriptions}.ts`, `src/repositories/{m4-types,types,m10-reconciliation-types,pg-m1-repository,in-memory-m1-repository,pg-m10-reconciliation-repository,in-memory-m10-reconciliation-repository}.ts`, `src/routes/reconciliation.ts`, `src/app.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `dist/`
  - **Frontend Intelligence UI, Overview Cards, i18n & Parity:** `frontend/src/api/{types,client}.ts`, `frontend/src/i18n/{types,locales/pt-BR,locales/en-US}.ts`, `frontend/src/components/{TabNav,TopBar}.tsx`, `frontend/src/App.tsx`, `frontend/src/views/OverviewView.tsx`, `frontend/src/views/ReconciliationView.tsx`, `frontend/src/views/reconciliation/{helpers,ProfitabilityCard,TransfersPanel,RulesPanel,SubscriptionsAndBudgetsPanel}.tsx`, `frontend/dist/`
  - **Tests & External Report:** `tests/domain/reconciliation-invariants.test.ts`, `tests/api/m11-phase11a-reconciliation.test.ts`, `tests/integration/pg-m11.integration.test.ts`, `Fase-11-Inteligencia/relatorio-fase-11A.md`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` runtime dependencies added)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` runtime dependencies added)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..10}*.js` **ABSENT**; `0` `.map` files in `dist/`)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `1,697` modules transformed; `0` `.map` files in `frontend/dist/`; `0` inline `<script>` tags; `theme-init.js` byte-identical; `0` demo credentials or old-brand residuals)
  - Backend `npm test`: **PASS** (`30/30` active suites, **`495/495`** active tests passed, `0` failed; `11` PG16 integration suites including `pg-m11.integration.test.ts` skip cleanly without local Postgres and execute live as `qg_app` in CI)
  - Live Compiled-`dist/` Adversarial Checks: **PASS** (all `12` `/api/v1/reconciliation/*` endpoints return `401` + `Cache-Control: no-store` + `Pragma: no-cache` when unauthenticated; ReDoS stress payload `(a+)+$` on `50,000`-char description completes in `<5ms` with literal non-regex matching; CWE-1236 formula prefixes `=CMD|calc` and `+@EVIL` stripped; `BigInt` monthly compounding & Fisher real return match exact expected basis points)
  - Code, Schema, Color & Privacy Scans: **0** SQL `DELETE`/`TRUNCATE` in `src/repositories/`; **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`); **11/11** PL/pgSQL functions pin `SET search_path = pg_catalog, public`; **0** frontend XSS/DOM sinks; **0** `window.confirm`/`alert`/`prompt`; **0** unapproved green colors; **0** secrets, private keys, or local home paths; **106/106** authenticated client↔server API contract parity (**108** total backend routes incl. Open Finance webhook + `/health/ready`).

---

## 1. Phase 6A (Stage 11A) Gate Verdict

> [!TIP]
> ### **PHASE 6A (STAGE 11A RECONCILIATION & INTELLIGENCE) GATE VERDICT: `PASS`**
> **QG Bank Phase 6A / Stage 11A (Migration `012`, Internal Transfer Reconciliation, ReDoS-Proof Auto-Categorization Rules, `BigInt` CDI/IPCA Real Profitability, Subscriptions Price-Hike Radar, Safe-to-Spend, Rollover Budgets, Proactive Alerts, and Frontend Intelligence Hub) is CLEARED for Human Sign-Off and Git commit.**
>
> - **Blocking Findings:** **0**
> - **New Non-Blocking Findings (Phase 6A):** **2** (`QG-SEC-046` — `INFO` [`backend-engineer`]; `QG-SEC-047` — `INFO` [`backend-engineer`])
> - **Carried-Forward Non-Blocking Findings (Phases 3C–5, unchanged):** **7** (`QG-SEC-039`..`QG-SEC-045`)
> - **Frontend Blocking Findings:** **0**
> - **API Contract Parity:** **106/106 AUTHENTICATED CLIENT↔SERVER FULL MATCH (100%)** (`94` M0–Phase 10 baseline + `12` Phase 11A endpoints; `108` total backend handlers including S2S Open Finance webhook and infra `GET /health/ready`).

---

## 2. Phase 6A Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **PG16 Migration `012`, Workspace-Safe FKs & Least-Privilege `qg_app` (`012`, `pg-m10-reconciliation-repository.ts`)** | **PASS** | Strictly additive & idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`, guarded `DO $$`, idempotent 48-row `CDI`/`IPCA` seed with `ON CONFLICT DO NOTHING`). Enforces composite workspace FKs on `internal_transfer_links` (`ledger_transactions (id, workspace_id)`) and `detected_subscriptions` (`accounts (id, workspace_id)`). Dynamically extends `chk_security_audit_logs_action` to `50` actions and grants `qg_app` **`SELECT, INSERT, UPDATE` ONLY** on all `5` new tables (zero `DELETE`/`TRUNCATE`; verified via PG `42501` in `pg-m11.integration.test.ts`). Plain `SELECT` only on append-only `ledger_transactions`/`ledger_entries` (zero `FOR UPDATE`). |
| **ReDoS-Proof Rules, CWE-1236 Hygiene & Ledger Immutability (`reconciliation-and-rules.ts`, `reconciliation.ts`)** | **PASS** | `evaluateTransactionRules` supports strictly literal `CONTAINS`, `EXACT`, and `STARTS_WITH` matching (zero user-supplied regexes — ReDoS impossible; empirically tested on `50,000`-char `(a+)+$` payload on compiled `dist/`). All rule names, patterns, target categories, counterparties, subscription display names, and budget categories pass `sanitizeMetadataString()` (CWE-1236). Confirming an internal transfer leaves `ledger_transactions` and `ledger_entries` 100% immutable while deducting confirmed volume from analytics & profitability. |
| **RBAC, BOLA Isolation, Zod `.strict()` & Safe-Integer Math (`reconciliation.ts`, `profitability-and-subscriptions.ts`)** | **PASS** | All `12` endpoints sit behind `preAuthIpRateLimiter -> requireAuth -> apiRateLimiter`, emit `Cache-Control: no-store` + `Pragma: no-cache`, and validate inputs via Zod `.strict()` with safe integer cent bounds `[1..10^13]`. `VIEWER` receives `403 INSUFFICIENT_ROLE` on all `7` mutation routes and never causes write side effects on `GET /subscriptions`. Cross-workspace IDs and foreign `PRIVATE` records return stealth `404`. All return compounding & Fisher real return math execute in `BigInt` basis points (zero floating-point drift). |
| **Frontend Privacy Mask, Zero-XSS, Accessibility & Color Discipline (`OverviewView.tsx`, `ReconciliationView.tsx`, `reconciliation/*`)** | **PASS** | All monetary amounts (`Safe-to-Spend`, net deposits, effective return, transfer volumes, subscriptions, rollover carryover, budget progress) honor `MoneyAmount` / Privacy Mask. Proactive alert descriptions render via localized i18n keys (zero backend HTML/raw text injection). Rule deletion uses `ConfirmDeleteModal` (`0` `window.confirm`), modals enforce `Esc`/`Tab` focus traps, `0` unapproved green colors, `0` XSS sinks, `0` `.map` files, `0` inline scripts, `0` npm audit vulns. |

---

## 3. Findings Table

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-046`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP API4:2023 / CWE-770 (Workspace Rules Cap & Apply Bounds) | `src/repositories/pg-m10-reconciliation-repository.ts`, `src/routes/reconciliation.ts:403-431` | `transaction_rules` has no explicit per-workspace active rule ceiling (e.g., `100` rules) and `POST /rules/apply` evaluates all visible workspace transactions. Adding a `MAX_WORKSPACE_RULES = 100` guard and optional `from_date` / `max_transactions` cap prevents O(R × T) CPU amplification on very large multi-year ledgers. |
| **`QG-SEC-047`** | **`INFO`** | Non-Blocking | `backend-engineer` | REST Semantics / Side-Effect Purity on `GET /subscriptions` | `src/routes/reconciliation.ts:487-508`, `src/repositories/pg-m10-reconciliation-repository.ts` | `GET /api/v1/reconciliation/subscriptions` upserts newly discovered `SUGGESTED` subscriptions for `OWNER`/`PARTNER` callers (already read-only for `VIEWER`). Extracting scan persistence to a dedicated `POST /subscriptions/scan` (or Open Finance webhook/sync hook) keeps `GET` 100% side-effect-free. |

---

## 4. Machine-Readable Phase 6A Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE6A-RECONCILIATION-001",
  "stage": "PHASE6A_STAGE11A_RECONCILIATION_RULES_SUBSCRIPTIONS",
  "verdict": "PASS",
  "blocking_findings": [],
  "non_blocking_findings": [
    {
      "id": "QG-SEC-046",
      "severity": "INFO",
      "category": "OWASP API4:2023 / CWE-770 (Rules Count Cap & Apply Bounds)",
      "owner": "backend-engineer",
      "location": "src/repositories/pg-m10-reconciliation-repository.ts; src/routes/reconciliation.ts:403-431",
      "issue": "No per-workspace ceiling on active transaction_rules or transaction batch bound in POST /rules/apply.",
      "remediation_spec": "Enforce MAX_WORKSPACE_RULES = 100 on createRule and optional from_date/limit cap on applyRules.",
      "qa_regression_case": "Assert 101st active rule in a workspace is rejected cleanly with 422."
    },
    {
      "id": "QG-SEC-047",
      "severity": "INFO",
      "category": "REST Side-Effect Purity on GET /subscriptions",
      "owner": "backend-engineer",
      "location": "src/routes/reconciliation.ts:487-508",
      "issue": "GET /subscriptions persists newly discovered SUGGESTED records for OWNER/PARTNER callers (already skipped for VIEWER).",
      "remediation_spec": "Optionally move discovery upsert to POST /subscriptions/scan or Open Finance sync hooks.",
      "qa_regression_case": "Assert GET /subscriptions performs zero DB writes when pure-read mode is enabled."
    }
  ],
  "carried_forward_non_blocking_ids": ["QG-SEC-039", "QG-SEC-040", "QG-SEC-041", "QG-SEC-042", "QG-SEC-043", "QG-SEC-044", "QG-SEC-045"],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "new_runtime_npm_dependencies": 0,
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 30,
    "jest_suites_skipped": 11,
    "jest_tests_passed": 495,
    "jest_tests_failed": 0,
    "migration_012_additive_idempotent_least_privilege_qg_app": true,
    "plpgsql_functions_search_path_pinned": "11/11",
    "repository_sql_delete_or_truncate_statements": 0,
    "append_only_for_update_violations": 0,
    "compiled_dist_adversarial_phase11a_checks": "PASS",
    "frontend_inline_scripts_in_index_html": 0,
    "frontend_xss_sinks": 0,
    "frontend_window_confirm_hits": 0,
    "frontend_green_color_strictly_scoped_to_card_skin_and_2_ledger_triangles": true,
    "backend_dist_demo_and_in_memory_m1_to_m10_excluded": true,
    "dist_and_frontend_dist_sourcemap_files": 0,
    "frontend_dist_demo_and_sample_strings_absent": true,
    "public_repo_privacy_and_secret_leaks": 0,
    "external_stage11a_report_present": true,
    "api_contract_parity_exact_handlers": "106/106 authenticated client-server handlers (100%; 108 total backend routes incl. Open Finance webhook + /health/ready)"
  }
}
```

---

## 5. Phase 6A (Stage 11A) API Contract Parity Table (106/106 Client↔Server | 108 Total Backend Routes)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/reconciliation.ts`) | Role | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **95** | `GET /api/v1/reconciliation/overview` | `api.getReconciliationOverview()` | `GET /overview` | Member | **MATCH** |
| **96** | `GET /api/v1/reconciliation/transfers` | `api.listInternalTransfers()` | `GET /transfers` | Member | **MATCH** |
| **97** | `POST /api/v1/reconciliation/transfers/confirm` | `api.confirmInternalTransfer()` | `POST /transfers/confirm` | `OWNER`/`PARTNER` | **MATCH** |
| **98** | `GET /api/v1/reconciliation/rules` | `api.listTransactionRules()` | `GET /rules` | Member | **MATCH** |
| **99** | `POST /api/v1/reconciliation/rules` | `api.createTransactionRule()` | `POST /rules` | `OWNER`/`PARTNER` | **MATCH** |
| **100** | `PATCH /api/v1/reconciliation/rules/:ruleId` | `api.updateTransactionRule()` | `PATCH /rules/:ruleId` | `OWNER`/`PARTNER` | **MATCH** |
| **101** | `DELETE /api/v1/reconciliation/rules/:ruleId` | `api.deleteTransactionRule()` | `DELETE /rules/:ruleId` | `OWNER`/`PARTNER` | **MATCH** |
| **102** | `POST /api/v1/reconciliation/rules/apply` | `api.applyTransactionRules()` | `POST /rules/apply` | `OWNER`/`PARTNER` | **MATCH** |
| **103** | `GET /api/v1/reconciliation/subscriptions` | `api.listSubscriptions()` | `GET /subscriptions` | Member | **MATCH** |
| **104** | `PATCH /api/v1/reconciliation/subscriptions/:subscriptionId` | `api.updateSubscription()` | `PATCH /subscriptions/:subscriptionId` | `OWNER`/`PARTNER` | **MATCH** |
| **105** | `GET /api/v1/reconciliation/budgets` | `api.listCategoryBudgets()` | `GET /budgets` | Member | **MATCH** |
| **106** | `PUT /api/v1/reconciliation/budgets` | `api.upsertCategoryBudget()` | `PUT /budgets` | `OWNER`/`PARTNER` | **MATCH** |

*(Plus all **94/94** M0–Phase 10 authenticated endpoints + S2S Open Finance webhook + infra `GET /health/ready` = **108** total backend handlers, zero regressions.)*

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 6A (Stage 11A) Verdict (`PASS`):** Zero blocking findings across Migration `012`, internal transfer deduplication, ReDoS-proof categorization rules, `BigInt` CDI/IPCA profitability, subscriptions radar, Safe-to-Spend, rollover budgets, proactive alerts, and the React Intelligence UI.
- **Verified End-to-End Controls:**
  - `qg_app` keeps strictly `SELECT, INSERT, UPDATE` across all 5 new tables (zero `DELETE`/`TRUNCATE`), zero `FOR UPDATE` locks on append-only tables, and confirmed transfers never mutate historical ledger records.
  - Zero new runtime npm dependencies; `0` vulnerabilities across backend and frontend; **`495/495`** active Jest tests pass (`+30` new Phase 11A tests); `dist/` and `frontend/dist/` clean; external report `relatorio-fase-11A.md` present; **106/106** authenticated client↔server endpoints match 100%.

---

## 7. AppSec Reinforcement Questions for the Human Lead

1. **Automated BCB / IBGE Benchmark Updates (`benchmark_series`):** Migration `012` seeds realistic `2025-01`..`2026-12` `CDI`/`IPCA` monthly rates idempotently. In production, do you want a scheduled read-only job querying the Banco Central SGS API (`series 4391` CDI / `433` IPCA) on the 1st of each month, or keep manual/admin updates?
2. **Rule Cap Policy (`QG-SEC-046`):** Is `100` active categorization rules per workspace generous enough for your personal & family workflows, or would you prefer a higher ceiling (e.g., `250`) when we tighten `/rules/apply` bounds in Phase 11B?
3. **Proactive Alert Delivery Channels:** Phase 11A surfaces all 7 proactive alerts live in `OverviewView` and `ReconciliationView`. When Phase 13 outbound webhooks / email notifications go live, which alerts should trigger immediate out-of-band notifications (e.g., `CREDIT_CONTAINMENT_EXCEEDED`, `OPEN_FINANCE_CONSENT_EXPIRING`, and `SUBSCRIPTION_PRICE_HIKE`)?
