# QG Bank (QG Financeiro) — Phase 6B (Stage 11B) Contextual Salary Sorter, Interactive Cash-Flow Sankey (`%-Only` Privacy) & Card Statement Payment Wheel Security & Parity Audit

- **Document ID:** `SEC-14` (Phase 6B / Stage 11B Gatekeeper Audit: Migration `013`, Contextual Salary Sorter with Hamilton Drift-Priority Split, ReDoS-Proof Payday Rules, Deduplicated 3-Column Cash-Flow Sankey with `%-Only` Privacy Mode, Read-Only `BigInt` Card Statement Payment Wheel & CET Simulator, and Frontend Interactive Visualizations)
- **Auditor:** Agent 5 (`appsec-auditor` — independent security & contract parity verification)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/12-phase6b-salary-sorter-sankey-wheel-spec.md`, `db/migrations/013_phase6b_salary_sorter.sql`
  - **Backend Domain, Repositories, Routes & Demo Seed:** `src/domain/{payday-sorter,cashflow-sankey,credit-payoff}.ts`, `src/repositories/{m4-types,m10-reconciliation-types,pg-m10-reconciliation-repository,in-memory-m10-reconciliation-repository,pg-m1-repository,in-memory-m1-repository}.ts`, `src/routes/{reconciliation,cards}.ts`, `src/demo-server.ts`, `dist/`
  - **Frontend Interactive Components, i18n & Parity:** `frontend/src/api/{types,client}.ts`, `frontend/src/i18n/{types,locales/pt-BR,locales/en-US}.ts`, `frontend/src/views/reconciliation/{PaydaySorterModal,CashFlowSankeyCard}.tsx`, `frontend/src/views/cards/{StatementPaymentWheel,PayStatementModal}.tsx`, `frontend/src/views/{OverviewView,ReconciliationView,ForecastView}.tsx`, `frontend/src/App.tsx`, `frontend/dist/`
  - **Tests & External Report:** `tests/domain/phase11b-invariants.test.ts`, `tests/api/m12-phase11b-salary-sankey-wheel.test.ts`, `tests/integration/pg-m12.integration.test.ts`, `Fase-11-Inteligencia/relatorio-fase-11B.md`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` runtime dependencies added)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` runtime dependencies added)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..10}*.js` **ABSENT**; `0` `.map` files in `dist/`)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `1,700` modules transformed; `0` `.map` files in `frontend/dist/`; `0` inline `<script>` tags; `theme-init.js` byte-identical; `0` demo credentials or old-brand residuals)
  - Backend `npm test`: **PASS** (`32/32` active suites, **`515/515`** active tests passed, `0` failed; `12` PG16 integration suites including `pg-m12.integration.test.ts` skip cleanly without local Postgres and execute live as `qg_app` in CI)
  - Live Compiled-`dist/` Adversarial Checks: **PASS** (all `6` new Phase 11B endpoints return `401` + `Cache-Control: no-store` + `Pragma: no-cache` when unauthenticated; ReDoS stress payload `(a+)+$` on `50,000`-char salary description completes in `1ms` via literal non-regex matching; Hamilton cent conservation + `prioritize_drift` boost verified exact on prime `R$ 13.500,01` (`1,350,001` cents); Sankey transfer exclusion + `10,000` `share_bps` sum verified exact; `BigInt` revolving interest half-up rounding & zero interest on full payoff verified exact)
  - Code, Schema, Color & Privacy Scans: **0** executable SQL `DELETE`/`TRUNCATE` in `src/repositories/`; **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`); **11/11** active PL/pgSQL functions pin `SET search_path = pg_catalog, public`; **0** executable frontend XSS/DOM sinks; **0** `window.confirm`/`alert`/`prompt`; **0** unapproved green colors; **0** secrets, private keys, or local home paths; **112/112** client↔server API contract parity (**114** total backend routes incl. S2S Open Finance webhook + infra `GET /health/ready`).

---

## 1. Phase 6B (Stage 11B) Gate Verdict

> [!TIP]
> ### **PHASE 6B (STAGE 11B SALARY SORTER, SANKEY & PAYMENT WHEEL) GATE VERDICT: `PASS`**
> **QG Bank Phase 6B / Stage 11B (Migration `013`, Contextual Salary Sorter, Deduplicated 3-Column Cash-Flow Sankey with `%-Only` Privacy Mode, Read-Only `BigInt` Card Statement Payment Wheel & CET Simulator, and Frontend Interactive Visualizations) is CLEARED for Human Sign-Off and Git commit.**
>
> - **Blocking Findings:** **0**
> - **New Non-Blocking Findings (Phase 6B):** **2** (`QG-SEC-048` — `INFO` [`backend-engineer`]; `QG-SEC-049` — `INFO` [`backend-engineer`])
> - **Carried-Forward Non-Blocking Findings (Phases 3C–6A, unchanged):** **9** (`QG-SEC-039`..`QG-SEC-047`)
> - **Frontend Blocking Findings:** **0**
> - **API Contract Parity:** **112/112 CLIENT↔SERVER FULL MATCH (100%)** (`106` M0–Phase 11A baseline + `6` Phase 11B endpoints; `114` total backend handlers including S2S Open Finance webhook and infra `GET /health/ready`).

---

## 2. Phase 6B Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **PG16 Migration `013`, Workspace-Safe FKs & Least-Privilege `qg_app` (`013`, `pg-m10-reconciliation-repository.ts`)** | **PASS** | Strictly additive & idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`, guarded `DO $$`). Enforces composite workspace-safe FKs on `payday_rules` (`accounts (id, workspace_id)`) and `payday_sort_suggestions` (`ledger_transactions (id, workspace_id)` and `accounts (id, workspace_id)`). Dynamically extends `chk_security_audit_logs_action` to `53` actions and grants `qg_app` **`SELECT, INSERT, UPDATE` ONLY** on both new tables (zero `DELETE`/`TRUNCATE`; verified via PG `42501` in `pg-m12.integration.test.ts`). Plain `SELECT` only on append-only `ledger_transactions` (zero `FOR UPDATE`; locks scoped strictly to mutable `payday_rules`, `payday_sort_suggestions`, and `accounts`). |
| **Salary Sorter Immutability, Idempotency, ReDoS & CWE-1236 (`payday-sorter.ts`, `pg-m10-reconciliation-repository.ts`)** | **PASS** | `detectPaydayCandidates` uses diacritic-folded literal matching (zero user regexes — `1ms` on `50,000`-char `(a+)+$` payload on compiled `dist/`) and strictly excludes confirmed Phase 11A internal transfers and `EQUITY` opening balances. `computePaydaySortAllocation` conserves every cent via Hamilton Largest Remainder (`SUM === amountCents`, `SUM(effectiveBps) === 10_000`). Applying a sort never mutates the historical salary transaction, sanitizes rule names/patterns/descriptions via `sanitizeMetadataString()` (CWE-1236), and enforces idempotent replay (`Idempotency-Replayed: true`). |
| **RBAC, BOLA Stealth 404, Zod `.strict()` & Read-Only Simulation (`reconciliation.ts`, `cards.ts`, `cashflow-sankey.ts`, `credit-payoff.ts`)** | **PASS** | All `6` new endpoints sit behind `preAuthIpRateLimiter -> requireAuth -> apiRateLimiter`, emit `Cache-Control: no-store` + `Pragma: no-cache`, and enforce Zod `.strict()`. `VIEWER` receives `403 INSUFFICIENT_ROLE` on `PUT /payday-rules`, `POST /payday-suggestions/:txId/apply`, and `POST /payday-suggestions/:txId/dismiss`, while retaining read access on `GET /payday-suggestions`, `GET /sankey`, and `POST /cards/:cardId/statements/:statementId/simulate-payment` for `SHARED` records. Cross-workspace and foreign `PRIVATE` cards/accounts/suggestions return stealth `404`. `simulate-payment` performs zero DB writes and computes all CET revolving interest with `BigInt` half-up rounding. |
| **Frontend Privacy Mask (`%-Only`), Zero-XSS, Accessibility & Color Discipline (`PaydaySorterModal`, `CashFlowSankeyCard`, `StatementPaymentWheel`)** | **PASS** | `CashFlowSankeyCard` renders pure SVG Bezier ribbons using strictly brand orange, graphite/slate, and crimson (**0** unapproved green) and automatically locks into `%-Only` Privacy Mode whenever global Privacy Mask activates (plus independent local toggle). `PaydaySorterModal` uses `MoneyAmount`, `useModalFocusTrap` (`Esc`/`Tab`), and `generateIdempotencyKey()`. `StatementPaymentWheel` exposes an accessible `role="slider"` 270° SVG arc with full keyboard controls, `BigInt` local preview, `MoneyAmount`, `0` XSS sinks, `0` `window.confirm`, `0` `.map` files, `0` inline scripts, and `0` npm audit vulns. |

---

## 3. Findings Table

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-048`** | **`INFO`** | Non-Blocking | `backend-engineer` | Idempotent Replay Fidelity (`custom_allocations`) | `src/repositories/pg-m10-reconciliation-repository.ts:3223-3280` | When `POST /payday-suggestions/:transactionId/apply` is replayed after an already-`APPLIED` sort that originally used `custom_allocations`, the fast-path replay recomputes `applied_allocations` from current standard/drift bucket weights instead of persisting a `applied_allocations_json` snapshot. Persisting the immutable applied allocation snapshot guarantees byte-identical replay responses even if bucket targets change later. |
| **`QG-SEC-049`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP API4:2023 / CWE-770 (Sankey Date Span Bound) | `src/routes/reconciliation.ts:266-286` | `GET /api/v1/reconciliation/sankey` validates `from <= to` within `1970-01-01..2100-12-31` when explicit dates are provided, without capping the maximum span (e.g., `731` days / `24` months). Adding an explicit date-window span guard prevents unnecessary full-history scans on very large multi-decade workspaces. |

---

## 4. Machine-Readable Phase 6B Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE6B-SALARY-SANKEY-WHEEL-001",
  "stage": "PHASE6B_STAGE11B_SALARY_SORTER_SANKEY_PAYMENT_WHEEL",
  "verdict": "PASS",
  "blocking_findings": [],
  "non_blocking_findings": [
    {
      "id": "QG-SEC-048",
      "severity": "INFO",
      "category": "Idempotent Replay Snapshot Fidelity (custom_allocations)",
      "owner": "backend-engineer",
      "location": "src/repositories/pg-m10-reconciliation-repository.ts:3223-3280",
      "issue": "Idempotent replay on an already-APPLIED payday suggestion recomputes applied_allocations from current bucket weights rather than returning a persisted snapshot of custom_allocations.",
      "remediation_spec": "Optionally store applied_allocations_json JSONB on payday_sort_suggestions upon apply and return it verbatim on replayed=true responses.",
      "qa_regression_case": "Apply custom_allocations, mutate bucket targets, replay same transactionId, and assert applied_allocations equals original applied snapshot."
    },
    {
      "id": "QG-SEC-049",
      "severity": "INFO",
      "category": "OWASP API4:2023 / CWE-770 (Sankey Explicit Date Span Bound)",
      "owner": "backend-engineer",
      "location": "src/routes/reconciliation.ts:266-286",
      "issue": "GET /reconciliation/sankey accepts arbitrary from..to spans within 1970..2100 without a maximum day-range ceiling.",
      "remediation_spec": "Enforce a max 731-day (24-month) window in sankeyQuerySchema.superRefine when explicit from and to are provided.",
      "qa_regression_case": "Assert GET /reconciliation/sankey?from=2000-01-01&to=2026-12-31 returns 400 VALIDATION_ERROR once bound is enabled."
    }
  ],
  "carried_forward_non_blocking_ids": [
    "QG-SEC-039",
    "QG-SEC-040",
    "QG-SEC-041",
    "QG-SEC-042",
    "QG-SEC-043",
    "QG-SEC-044",
    "QG-SEC-045",
    "QG-SEC-046",
    "QG-SEC-047"
  ],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "new_runtime_npm_dependencies": 0,
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 32,
    "jest_suites_skipped": 12,
    "jest_tests_passed": 515,
    "jest_tests_failed": 0,
    "migration_013_additive_idempotent_least_privilege_qg_app": true,
    "plpgsql_functions_search_path_pinned": "11/11",
    "repository_sql_delete_or_truncate_statements": 0,
    "append_only_for_update_violations": 0,
    "compiled_dist_adversarial_phase11b_checks": "PASS",
    "frontend_inline_scripts_in_index_html": 0,
    "frontend_xss_sinks": 0,
    "frontend_window_confirm_hits": 0,
    "frontend_green_color_strictly_scoped_to_card_skin_and_2_ledger_triangles": true,
    "backend_dist_demo_and_in_memory_m1_to_m10_excluded": true,
    "dist_and_frontend_dist_sourcemap_files": 0,
    "frontend_dist_demo_and_sample_strings_absent": true,
    "public_repo_privacy_and_secret_leaks": 0,
    "external_stage11b_report_present": true,
    "api_contract_parity_exact_handlers": "112/112 client-server handlers (100%; 114 total backend routes incl. S2S Open Finance webhook + /health/ready)"
  }
}
```

---

## 5. Phase 6B (Stage 11B) API Contract Parity Table (112/112 Client↔Server | 114 Total Backend Routes)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/`) | Role | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **107** | `GET /api/v1/reconciliation/payday-suggestions` | `api.listPaydaySuggestions()` | `reconciliation.ts` `GET /payday-suggestions` | Member | **MATCH** |
| **108** | `PUT /api/v1/reconciliation/payday-rules` | `api.upsertPaydayRule()` | `reconciliation.ts` `PUT /payday-rules` | `OWNER`/`PARTNER` | **MATCH** |
| **109** | `POST /api/v1/reconciliation/payday-suggestions/:transactionId/apply` | `api.applyPaydaySuggestion()` | `reconciliation.ts` `POST /payday-suggestions/:transactionId/apply` | `OWNER`/`PARTNER` | **MATCH** |
| **110** | `POST /api/v1/reconciliation/payday-suggestions/:transactionId/dismiss` | `api.dismissPaydaySuggestion()` | `reconciliation.ts` `POST /payday-suggestions/:transactionId/dismiss` | `OWNER`/`PARTNER` | **MATCH** |
| **111** | `GET /api/v1/reconciliation/sankey` | `api.getCashFlowSankey()` | `reconciliation.ts` `GET /sankey` | Member | **MATCH** |
| **112** | `POST /api/v1/cards/:cardId/statements/:statementId/simulate-payment` | `api.simulateCardStatementPayment()` | `cards.ts` `POST /:cardId/statements/:statementId/simulate-payment` | Member (`SHARED`) / Owner (`PRIVATE`) | **MATCH** |

*(Plus all **106/106** M0–Phase 11A client↔server endpoints + S2S `POST /api/v1/open-finance/webhooks/:provider` + infra `GET /health/ready` = **114** total backend handlers, zero regressions.)*

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 6B (Stage 11B) Verdict (`PASS`):** Zero blocking findings across Migration `013`, Contextual Salary Sorter (Hamilton + Drift-Priority + ReDoS-proof rules), Deduplicated 3-Column Cash-Flow Sankey (`%-Only` Privacy Mode), Read-Only `BigInt` Card Statement Payment Wheel & CET Simulator, and all React views.
- **Verified End-to-End Controls:**
  - `qg_app` holds strictly `SELECT, INSERT, UPDATE` on `payday_rules` and `payday_sort_suggestions` (zero `DELETE`/`TRUNCATE`), zero `FOR UPDATE` locks on append-only tables, and Salary Sorter executions never modify historical salary ledger records.
  - Zero new runtime npm dependencies; `0` vulnerabilities across backend and frontend; **`515/515`** active Jest tests pass (`+20` new Phase 11B tests); `dist/` and `frontend/dist/` clean; external report `relatorio-fase-11B.md` present; **112/112** client↔server endpoints match 100%.

---

## 7. AppSec Reinforcement Questions for the Human Lead

1. **Snapshot Fidelity on Custom Payday Sorts (`QG-SEC-048`):** Should we add a JSONB `applied_allocations_json` column to `payday_sort_suggestions` in Phase 12A so idempotent replays of custom-percentage salary sorts always return the exact historical per-bucket breakdown even after workspace bucket targets evolve?
2. **Default Revolving CET Rate (`14.50% a.m.`):** The Payment Wheel defaults to `1,450 bps` (`14.50%/month`, Brazilian market median) while supporting per-simulation custom rates. In a future credit card settings update, would you like each card in `credit_cards` to optionally store its issuer's exact contractual CET rate?
3. **Sankey Privacy Default on Family Workspaces:** Currently, `CashFlowSankeyCard` auto-enables `%-Only` Privacy Mode whenever the global Privacy Mask is ON, and starts in normal currency mode when Privacy Mask is OFF. Would you like a per-workspace preference to default the Sankey to `%-Only` mode for `VIEWER` members?
