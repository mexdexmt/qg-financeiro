# QG Bank (QG Financeiro) — Phase 3B Security & Contract Parity Audit

- **Document ID:** `SEC-09` (Phase 3B Graphical Card Skins, Stacked Card Deck, Horizontal Monthly Invoices Carousel, Containment & Credit Exit Plans Gatekeeper Audit)
- **Auditor:** Agent 5 (`appsec-auditor` — strictly read-only on `src/`, `db/`, `frontend/`, `tests/`, and infra)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/07-phase3b-cards-deck-containment-spec.md`, `db/migrations/008_phase3b_cards_appearance_and_plans.sql`
  - **Backend Domain, Repositories, Routes, Middleware & CI:** `src/domain/credit-plans.ts`, `src/repositories/m7-types.ts`, `src/repositories/pg-m7-repository.ts`, `src/repositories/in-memory-m7-repository.ts`, `src/routes/cards.ts`, `src/routes/workspaces.ts`, `src/routes/families.ts`, `src/app.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `dist/`
  - **Frontend Graphical Cards, Card Deck, Invoices Carousel, Containment & Exit Plans & 57-Endpoint Parity:** `frontend/src/api/{types,client}.ts`, `frontend/src/components/{GraphicalCreditCard,CardDeck}.tsx`, `frontend/src/views/{OverviewView,CardsView}.tsx`, `frontend/src/views/cards/{NewCardModal,InvoiceDetailModal,CreditPlansPanel}.tsx`, `frontend/src/index.css`, `frontend/src/i18n/{types,locales/pt-BR,locales/en-US}.ts`, `frontend/dist/`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..7}-repository.js` **ABSENT**)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `frontend/dist/` contains **0** demo credentials, sample CSV strings, or demo UI controls)
  - Backend `npm test`: **PASS** (`20/20` active suites, `348/348` active tests passed, `0` failed; `7` PG16 integration suites skip cleanly without local Postgres and run live as `qg_app` in CI)
  - Code, Schema & Artifact Scans: **0** `FOR UPDATE`/`FOR SHARE` on append-only tables; **0** frontend XSS/DOM sinks; **0** `window.confirm`; **0** old-brand residuals; green palette strictly scoped to `GraphicalCreditCard.tsx` (`green` skin) and the `2` directional ledger inflow triangles (`#16A34A`); `@media (prefers-reduced-motion: reduce)` honored on `.qg-card-deck-item`; **`QG-SEC-036` empirically CLOSED** on compiled `dist/app.js`; **57/57** Frontend ↔ Backend endpoints verified 100%.

---

## 1. Phase 3B Gate Verdict

> [!TIP]
> ### **PHASE 3B GATE VERDICT: `PASS`**
> **QG Bank Phase 3B (PCI-Safe Graphical Card Skins, GPU-Accelerated Stacked Card Deck on Home & Cards, Horizontal Monthly Invoices Carousel with Itemized Detail Modal, Credit Containment & Credit Exit Plans, Synced Card Notes, and `QG-SEC-036` Shared Invite Rate Limiters) is CLEARED for Human Sign-Off, GitHub push, and private self-hosted deployment.**
>
> - **Blocking Findings:** **0**
> - **Carried-Forward Closures Verified:** **`QG-SEC-036` (`LOW` — Shared Invite Rate Limiters) → `CLOSED`**
> - **Non-Blocking Findings:** **1** (`QG-SEC-038` — `INFO`, optional minor polish)
> - **Frontend Blocking Findings:** **0**
> - **API Contract Parity:** **57/57 FULL MATCH (100%)** (`6` new Phase 3B endpoints + `51` M0–Phase 3A baseline endpoints).

---

## 2. Phase 3B Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **PCI Data Minimization & Appearance Validation (`cards.ts`, `pg-m7-repository.ts`, `008`)** | **PASS** | `PATCH /api/v1/cards/:cardId/appearance` (`cards.ts:169-179,627-653`) and `POST /api/v1/cards` (`cards.ts:62-99`) enforce Zod `.strict()` schemas permitting ONLY the 7 allowlisted `CARD_SKINS` (`black`, `platinum`, `green`, `blue`, `qg_orange`, `graphite`, `burgundy`) and optional 4-digit `last_four` (`/^\d{4}$/` or `null`). Empirically fuzzed against compiled `dist/app.js` with `11` adversarial payloads (`16`-digit PAN in `last_four`, 3/5-digit strings, non-digits, extra `pan`/`cvv`/`expiry`/`credit_limit_cents`, invalid skins, empty `{}`) — ALL rejected with `400 VALIDATION_ERROR`. `008` enforces DB `CHECK` on `skin` and `monthly_ceiling_cents` without duplicating `001`'s `last_four` constraint. |
| **Static-Before-Param Routing & Auth/Cache Headers (`cards.ts`, `app.ts`)** | **PASS** | Static Phase 3B routes (`GET /invoices`, `GET/PUT /containment-plan`, `GET/PUT /credit-exit-plan`) are mounted at `cards.ts:487-625` strictly BEFORE parameterized `/:cardId/appearance` (`:627`), `/:cardId/purchases` (`:655`), `/:cardId/statements` (`:709`), `/:cardId/statements/:statementId/pay` (`:754`), and `/:cardId/installments`. Empirically verified on compiled `dist/app.js`: all `6` new routes reject unauthenticated calls with `401 UNAUTHORIZED` + `Cache-Control: no-store` + `Pragma: no-cache`, and static paths resolve cleanly without colliding with `/:cardId` UUID validation. |
| **Atomic Multi-Card Containment, Dual-Scope Isolation & RBAC (`pg-m7-repository.ts`, `in-memory-m7-repository.ts`, `credit-plans.ts`)** | **PASS** | `PUT /api/v1/cards/containment-plan` locks referenced `credit_cards` deterministically (`ORDER BY id ASC FOR UPDATE`, `pg-m7:673-684`), validates EVERY `card_id` (stealth `404 CARD_NOT_FOUND` on unknown/cross-workspace/foreign `PRIVATE` card; `422 VISIBILITY_MISMATCH` on `SHARED` plan targeting `PRIVATE` card; `422 CURRENCY_MISMATCH`) BEFORE updating any card or plan inside ONE `withTransaction` (`in-memory-m7:484-518` matches atomically). `VIEWER` blocked with `403 INSUFFICIENT_ROLE` on all 3 Phase 3B write endpoints. `SHARED` evaluations aggregate strictly `SHARED` cards; `PRIVATE` evaluations never include another user's `PRIVATE` cards. Pure `BigInt` math in `dist/domain/credit-plans.js` empirically verified for exact 1-cent breach (`100_001 / 100_000` → `EXCEEDED`, `remaining: -1`), `80%` `WARNING`, `79.99%` `SAFE`, and Dec→Jan exit-plan glidepath. |
| **PG16 Migration `008` Least-Privilege & Zero Append-Only Locks (`008`, `pg-m7-repository.ts`)** | **PASS** | Strictly additive migration. Full `src/` scan confirms **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`); `FOR UPDATE` in `pg-m7-repository.ts` targets strictly mutable `public.credit_cards`. Partial unique indexes cleanly isolate `SHARED` (`workspace_id, currency`) vs `PRIVATE` (`workspace_id, owner_user_id, currency`) plans. `008:159-166` grants `qg_app` `SELECT, INSERT, UPDATE` ONLY (zero `DELETE`) on `credit_containment_plans` & `credit_exit_plans` (asserted via `42501` in `pg-m7.integration.test.ts:249-260`). Audit log `CHECK` cleanly adds `CARD_APPEARANCE_UPDATED`, `CONTAINMENT_PLAN_UPDATED`, `CREDIT_EXIT_PLAN_UPDATED`. |
| **`QG-SEC-036` Closure — Shared Invite Rate Limiters (`app.ts`, `workspaces.ts`, `families.ts`)** | **PASS (`CLOSED`)** | `app.ts:144-164` hoists `sharedInviteCreateLimiter` and `sharedInviteAcceptLimiter` and injects them into BOTH `createFamiliesRouter` (`:177-178`) and `createWorkspacesRouter` (`:196-197`). Empirically verified on compiled `dist/app.js`: `5` requests to `/workspaces/invites/accept` + `5` requests to `/families/join` trigger `429 RATE_LIMIT_EXCEEDED` with numeric `Retry-After` on the 11th combined call; same verified across `/workspaces/:id/invites` + `/families` (`initial_invites`). |
| **Prod Build Hygiene, Frontend Security, Reduced Motion, Color Discipline & 57/57 Parity (`ci.yml`, `tsconfig.build.json`, `frontend/`)** | **PASS** | `dist/demo-server.js` & `dist/repositories/in-memory-m{1..7}-repository.js` excluded in `tsconfig.build.json`, absent in freshly compiled `dist/`, and asserted in `.github/workflows/ci.yml:28-37`. `frontend/dist/` has `0` demo/sample strings. `0` XSS/DOM sinks; `0` `window.confirm`; `0` old-brand residuals; `@media (prefers-reduced-motion: reduce)` collapses `.qg-card-deck-item` shuffle motion to opacity crossfade (`frontend/src/index.css:168-177`); green skin (`#0E3F30`/`#145238`/`#08291F`) confined strictly inside `GraphicalCreditCard.tsx:37-38` (`0` other green anywhere outside the `2` ledger inflow triangles `#16A34A`); Privacy Mask enforced across `GraphicalCreditCard`, `InvoiceDetailModal`, `CreditPlansPanel` (`MoneyAmount`, `MoneyInput masked={isPrivacyMasked}`, SVG `<title>`), and `CardDeck`; `0` npm audit vulns; **57/57** endpoints match 100%. |

---

## 3. Findings & Closure Table

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-036`** | **`LOW`** | **`CLOSED`** | `backend-engineer` | OWASP A04 / CWE-307 (Split Invite Rate-Limit Buckets) | `src/app.ts:144-198`, `src/routes/workspaces.ts:79-111`, `src/routes/families.ts:122-169` | ~~Separate `SlidingWindowRateLimiter` instances across `/workspaces/*` and `/families/*`.~~ **Empirically verified CLOSED on compiled `dist/app.js` (11th combined request across both routes returns `429 RATE_LIMIT_EXCEEDED`).** |
| **`QG-SEC-038`** | **`INFO`** | Non-Blocking | `backend-engineer` / `ui-builder` | Minor Error-Code / Privacy-Chart Polish | `src/repositories/pg-m7-repository.ts:699`, `frontend/src/views/cards/CreditPlansPanel.tsx:1087-1114` | Archived-card ceiling check emits `422 ARCHIVED_ACCOUNT` instead of `422 ARCHIVED_CARD` (both translated cleanly); `ExitPlanGlidepathChart` masks all numeric labels & SVG `<title>` tooltips under Privacy Mask while keeping bar heights proportional (optionally flatten bars under `masked` like `HeroTrendCurve` for ultra-strict shoulder-surfing privacy). |

---

## 4. Machine-Readable Phase 3B Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE3B-001",
  "stage": "PHASE3B_CARDS_DECK_CONTAINMENT_EXIT",
  "verdict": "PASS",
  "blocking_findings": [],
  "retest_closures": [
    {
      "id": "QG-SEC-036",
      "severity": "LOW",
      "status": "CLOSED",
      "owner": "backend-engineer",
      "verified_at": "src/app.ts:144-198; src/routes/workspaces.ts:79-111; src/routes/families.ts:122-169",
      "verification_summary": "Empirically verified on compiled dist/app.js: sharedInviteAcceptLimiter and sharedInviteCreateLimiter enforce unified 10/15m accept and 10/1h create quotas across both /api/v1/workspaces/* and /api/v1/families/* (5+5 combined requests trigger 429 RATE_LIMIT_EXCEEDED with numeric Retry-After on the 11th)."
    }
  ],
  "non_blocking_findings": [
    {
      "id": "QG-SEC-038",
      "severity": "INFO",
      "category": "Minor Error-Code & Shoulder-Surfing Chart Polish",
      "owner": "backend-engineer",
      "location": "src/repositories/pg-m7-repository.ts:699; frontend/src/views/cards/CreditPlansPanel.tsx:1087-1114",
      "issue": "upsertContainmentPlan emits 422 ARCHIVED_ACCOUNT instead of ARCHIVED_CARD for archived cards; ExitPlanGlidepathChart masks all figures/tooltips under Privacy Mask while retaining relative bar proportions.",
      "remediation_spec": "Optionally align archived-card error code to ARCHIVED_CARD and render neutral placeholder bar heights when Privacy Mask is active."
    }
  ],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 20,
    "jest_suites_skipped": 7,
    "jest_tests_passed": 348,
    "jest_tests_failed": 0,
    "append_only_for_update_violations": 0,
    "frontend_xss_sinks": 0,
    "frontend_window_confirm_hits": 0,
    "frontend_prefers_reduced_motion_card_deck": true,
    "frontend_green_color_strictly_scoped_to_card_skin_and_2_ledger_triangles": true,
    "rebrand_old_brand_residuals": 0,
    "backend_dist_demo_and_in_memory_m1_to_m7_excluded": true,
    "frontend_dist_demo_and_sample_strings_absent": true,
    "compiled_dist_6_phase3b_routes_unauth_401_no_store_pci_fuzz_and_static_order": "PASS",
    "compiled_dist_qg_sec_036_shared_invite_limiters": "PASS",
    "api_contract_parity": "57/57 FULL MATCH (100%)"
  }
}
```

---

## 5. Full Frontend ↔ Backend API Contract Parity Table (57/57 Endpoints)

### 5.1 Phase 3B Endpoints (6 New — Verified Line-by-Line)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/cards.ts`) | Headers / Query / Request & Response `snake_case` Parity | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 52 | `PATCH /api/v1/cards/:cardId/appearance` | `api.updateCardAppearance()` (`:878`) | `cards.ts:627` | Auth `Bearer` (`OWNER`/`PARTNER`); Req `.strict()` `{ skin?, last_four? }` (7 skins, `^\d{4}$` or `null`, >=1 key); Res `200` `{ id, workspace_id, skin, last_four, monthly_ceiling_cents, updated_at }`. *(Additive `skin` & `monthly_ceiling_cents` on `GET`/`POST /cards` also 100% MATCH.)* | **MATCH** |
| 53 | `GET /api/v1/cards/invoices` | `api.getCardInvoices()` (`:890`) | `cards.ts:487` *(static BEFORE `/:cardId`)* | Auth `Bearer`; Query `.strict()` `{ workspace_id, card_id?, month?, from_month?, months?, currency? }`; Res `200` `{ workspace_id, currency, card_id, from_month, months_count, invoices[{8 fields, per_card[11], installment_items[11]}] }`. | **MATCH** |
| 54 | `GET /api/v1/cards/containment-plan` | `api.getContainmentPlan()` (`:914`) | `cards.ts:547` *(static BEFORE `/:cardId`)* | Auth `Bearer`; Query `.strict()` `{ workspace_id, month?, visibility?, currency? }`; Res `200` `{ workspace_id, currency, is_configured, plan{4} \| null, evaluation{7, cards[7]} \| null }`. | **MATCH** |
| 55 | `PUT /api/v1/cards/containment-plan` | `api.putContainmentPlan()` (`:934`) | `cards.ts:568` *(static BEFORE `/:cardId`)* | Auth `Bearer` (`OWNER`/`PARTNER`); Req `.strict()` `{ workspace_id, visibility?, currency?, month?, global_monthly_ceiling_cents, card_ceilings?[{ card_id, monthly_ceiling_cents }] }`; Res `200` `ContainmentPlanResponse`. | **MATCH** |
| 56 | `GET /api/v1/cards/credit-exit-plan` | `api.getCreditExitPlan()` (`:945`) | `cards.ts:593` *(static BEFORE `/:cardId`)* | Auth `Bearer`; Query `.strict()` `{ workspace_id, visibility?, currency? }`; Res `200` `{ workspace_id, currency, is_configured, plan{6} \| null, evaluation{4, months[6], summary{8}} \| null }`. | **MATCH** |
| 57 | `PUT /api/v1/cards/credit-exit-plan` | `api.putCreditExitPlan()` (`:963`) | `cards.ts:611` *(static BEFORE `/:cardId`)* | Auth `Bearer` (`OWNER`/`PARTNER`); Req `.strict()` `{ workspace_id, visibility?, currency?, monthly_credit_cap_cents, target_months, start_month }`; Res `200` `CreditExitPlanResponse`. | **MATCH** |

### 5.2 Stages M0–Phase 3A Baseline Endpoints (51 Carried Forward — Verified Intact)

- **1–9 (M0/M1):** Health, Register, Login, Workspaces Me, Accounts, Balances, Transactions → **9/9 MATCH**
- **10–17 (M2):** Cards (now with additive `skin` & `monthly_ceiling_cents`), Purchases, Statements, Statement Pay, Installments, Cash-Flow Forecast, Recurring CRUD → **8/8 MATCH**
- **18–25 (M3):** Buckets (List/Replace/Preview/Apply Split), Goals (List/Create/Update/Delete) → **8/8 MATCH**
- **26–32 (Wave 2):** Profile (`/me`), Preferences (`/me/preferences`), Change Password, Server Logout, Yield Simulator → **7/7 MATCH**
- **33–43 (Phase 2):** Family Workspaces, Invites, Members, Statement Imports (Preview/Commit/Batches) → **11/11 MATCH**
- **44–51 (Phase 3A):** Family Wizard, Join, Safe Leave, Ledger Metadata, Unified Notes CRUD & Faceted Search → **8/8 MATCH**

**Total Cumulative API Contract Parity:** **57/57 endpoints verified 100% with ZERO contract mismatches.**

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 3B Verdict (`PASS`):** Zero blocking findings across backend, SQL migration `008`, and frontend, plus carried-forward **`QG-SEC-036` empirically `CLOSED`**!
- **Verified End-to-End Controls:**
  - **PCI Hygiene & Static Routing:** `PATCH /cards/:cardId/appearance` and `POST /cards` strictly accept only the 7 allowlisted skins and 4-digit `last_four` (`^\d{4}$` or `null`), rejecting full PANs, CVVs, expiry, or extra keys with `400 VALIDATION_ERROR`; all static Phase 3B card routes (`/invoices`, `/containment-plan`, `/credit-exit-plan`) mount cleanly before `/:cardId/*` and enforce `401` + `Cache-Control: no-store`.
  - **Atomic Plans, Dual-Scope Isolation & PG16 Least-Privilege:** `PUT /containment-plan` locks cards in ascending UUID order and rolls back atomically on any foreign/invisible `card_id` (stealth `404`), enforces `VIEWER` `403`, isolates `PRIVATE` vs `SHARED` evaluations, uses exact `BigInt` 1-cent breach detection, grants `qg_app` `SELECT, INSERT, UPDATE` only (zero `DELETE`), maintains zero `FOR UPDATE` on append-only tables, and shares invite create/accept rate limiters across `/workspaces/*` and `/families/*` (`QG-SEC-036` closed).
  - **Frontend, Motion, Palette & Build Hygiene:** `dist/demo-server.js` & `dist/repositories/in-memory-m{1..7}-repository.js` absent and CI-guarded; `frontend/dist/` free of demo/sample strings; `0` XSS/DOM sinks; `0` npm audit vulns; `@media (prefers-reduced-motion: reduce)` honored on `CardDeck`; green skin strictly isolated inside `GraphicalCreditCard.tsx` (zero other green outside the 2 ledger inflow triangles); Privacy Mask enforced across card faces, invoices, containment/exit controls, and tooltips; `348/348` Jest tests passing; and **57/57** endpoints matching 100%.
- **Ready for Release:** Cleared for Human Sign-Off, GitHub push (executing live PG16 `pg-m1`..`pg-m7` integration suites as `qg_app` in CI), and private self-hosted deployment.
