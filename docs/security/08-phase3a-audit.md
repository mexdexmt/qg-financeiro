# QG Bank (QG Financeiro) — Phase 3A Security & Contract Parity Audit

- **Document ID:** `SEC-08` (Phase 3A Family Onboarding Wizard, Safe Leave, Immutable Ledger Metadata & Unified Notes / 1-5-10y Plans Gatekeeper Audit)
- **Auditor:** Agent 5 (`appsec-auditor` — strictly read-only on `src/`, `db/`, `frontend/`, `tests/`, and infra)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/06-phase3a-family-notes-ledger-spec.md`, `db/migrations/007_phase3a_family_notes_ledger_meta.sql`
  - **Backend Domain, Repositories, Routes, Middleware & CI:** `src/domain/notes-facets.ts`, `src/repositories/m6-types.ts`, `src/repositories/pg-m6-repository.ts`, `src/repositories/in-memory-m6-repository.ts`, `src/repositories/pg-m1-repository.ts`, `src/repositories/in-memory-m1-repository.ts`, `src/routes/families.ts`, `src/routes/notes.ts`, `src/routes/control.ts`, `src/routes/transactions.ts`, `src/app.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `dist/`
  - **Frontend Family Wizard, ConfirmDeleteModal, Interactive Ledger, Notes & Plans & 51-Endpoint Parity:** `frontend/src/api/{types,client}.ts`, `frontend/src/components/{ConfirmDeleteModal,FamilyWizardModal,FamilyWorkspaceModal,ProfileDrawer,TabNav,TopBar}.tsx`, `frontend/src/views/{AccountsLedgerView,NotesPlansView,BucketsGoalsView,ForecastView}.tsx`, `frontend/src/views/ledger/TransactionDetailDrawer.tsx`, `frontend/src/lib/categories.ts`, `frontend/src/i18n/{types,locales/pt-BR,locales/en-US}.ts`, `frontend/src/App.tsx`, `frontend/dist/`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..6}-repository.js` **ABSENT**)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `frontend/dist/` contains **0** demo credentials, sample CSV strings, or demo UI controls)
  - Backend `npm test`: **PASS** (`18/18` active suites, `339/339` active tests passed, `0` failed; `6` PG16 integration suites skip cleanly without local Postgres and run live as `qg_app` in CI)
  - Code, Schema & Artifact Scans: **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`); **0** frontend XSS/DOM sinks; **0** `window.confirm` or residual inline delete confirmations; `#16A34A` strictly confined to directional ledger inflow triangles (`2` exact matches, `0` other green classes/hex codes); **0** old-brand residuals; `0` invite tokens in Web Storage; **51/51** Frontend ↔ Backend endpoints verified 100%.

---

## 1. Phase 3A Gate Verdict

> [!TIP]
> ### **PHASE 3A GATE VERDICT: `PASS`**
> **QG Bank Phase 3A (Global `ConfirmDeleteModal`, 4-Step Family Onboarding Wizard & Safe Leave, Immutable Ledger Metadata Sidecar with Drag-and-Drop Categorization, and Unified Multi-Faceted Notes & 1/5/10-Year Plans) is CLEARED for Human Sign-Off, GitHub push, and private self-hosted deployment.**
>
> - **Blocking Findings:** **0**
> - **Non-Blocking Findings:** **2** (`QG-SEC-036` — `LOW` [`backend-engineer`]; `QG-SEC-037` — `INFO` [`backend-engineer`])
> - **Frontend Blocking Findings:** **0**
> - **API Contract Parity:** **51/51 FULL MATCH (100%)** (`8` new Phase 3A endpoints + `43` M0–Phase 2 baseline endpoints).

---

## 2. Phase 3A Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **Family Wizard Atomicity, Hash-Only Invites & Anti-Hijack Join (`families.ts`, `pg-m6-repository.ts`, `007`)** | **PASS** | `POST /api/v1/families` runs inside ONE `withTransaction` (`pg-m6:112-426`); validates creator email, duplicate emails (`400`), self-invite (`422 SELF_INVITE_FORBIDDEN`), `custom_buckets` count/dups/`SUM === 10_000` bps (`422 INVALID_BASIS_POINTS_SUM`), and sanitized `initial_plan_note` before/atomically with inserts (`in-memory-m6:218-296` validates before mutating any map). Generates 32-byte CSPRNG `base64url` tokens storing ONLY SHA-256 `token_hash` in `public.workspace_invitations` (`pg-m6:371-391`), never exposed by `GET /invites`. `POST /api/v1/families/join` registered statically at `families.ts:276` BEFORE `/:workspaceId/leave` (`:305`), throttled `10/15m` per user + IP, delegating to email-bound `familyRepo.acceptInvite` (`403 INVITE_EMAIL_MISMATCH`, `410 INVITE_EXPIRED`, `404 INVITE_NOT_FOUND`). |
| **Safe Leave & Concurrency Lock DAG (`pg-m6-repository.ts`, `pg-m5-repository.ts`)** | **PASS** | `DELETE /api/v1/families/:workspaceId/leave` locks `workspaces (FOR UPDATE)` → `workspace_members (ORDER BY user_id ASC FOR UPDATE)` (`pg-m6:430-496`), matching `acceptInvite`'s root lock (`pg-m5:517-524`) so concurrent sole-owner leave vs. invite acceptance is strictly serialized with zero deadlocks and zero ownerless orphan states. Blocks non-members (`404`), `PERSONAL` workspaces (`422 PERSONAL_WORKSPACE_PROTECTED`), and last `OWNER` when `active_total_members > 1` (`422 LAST_OWNER_PROTECTED`). Allows sole remaining `OWNER` (`active_total_members === 1`) to exit while atomically revoking lingering `PENDING` `workspace_invitations` (`status = 'REVOKED', revoked_at = now()`) and leaving Personal workspace data 100% untouched. |
| **Immutable Ledger Metadata Sidecar & CWE-1236 Sanitization (`control.ts`, `pg-m6-repository.ts`, `pg-m1-repository.ts`, `007`)** | **PASS** | `PATCH /api/v1/control/ledger/:transactionId/metadata` performs a plain `SELECT` on `ledger_transactions` (zero `FOR UPDATE`) and upserts ONLY `public.transaction_metadata` (composite FK `(transaction_id, workspace_id)` → `ledger_transactions(id, workspace_id)`), never mutating immutable ledger rows. Blocks `VIEWER` (`403 INSUFFICIENT_ROLE`) and returns stealth `404 TRANSACTION_NOT_FOUND` for unknown/foreign `PRIVATE` transactions. All non-null `description`, `category`, and `counterparty` inputs pass through fixed-point CWE-1236 `sanitizeMetadataString()` → `sanitizeImportDescription()` (`m6-types.ts:192-194`, empirically verified against compiled `dist/` for `=\uFEFF=CMD|calc`, `+\u3000=SUM(1,2)`, `\u200B=HYPERLINK(evil)`, bidi/control/dot vectors, and trigger-only `400` rejection). |
| **Notes Tenant Isolation, Facet Accuracy, `members_can_edit_plans` & Soft-Delete (`notes.ts`, `notes-facets.ts`, `pg-m6-repository.ts`, `pg-m1-repository.ts`)** | **PASS** | `GET /api/v1/notes` enforces strict BR-606 visibility in SQL BEFORE `filterAndComputeNoteFacets()`: `fn.is_active = true`, active membership, `personal` restricted strictly to `author_user_id = $1`, `family` requiring `w.type = 'FAMILY'` and `share_notes = true OR author_user_id = $1`, plus visibility checks on linked `account_id`, `transaction`, and `card` — guaranteeing ZERO leaks in `items`, `total`, ALL 7 `facets`, AND `GET /api/v1/transactions` `notes_count` (`pg-m1:1113-1131`). `POST`/`PATCH`/`DELETE /notes` enforce `VIEWER` `403`, `members_can_edit_plans = false` → `403 PLAN_EDITING_RESTRICTED`, author-or-`OWNER` edits/deletes on non-plan notes (`403`), stealth `404` on foreign personal/unshared notes, and soft-delete (`is_active = false`). |
| **PG16 Migration `007` Hardening & Least-Privilege `qg_app` (`007_phase3a_family_notes_ledger_meta.sql`)** | **PASS** | Strictly additive migration. Both PL/pgSQL trigger functions (`fn_validate_family_workspace_settings`, `fn_validate_financial_note`) pin `SET search_path = pg_catalog, public` and fully qualify `public.*`. `qg_app` receives `SELECT, INSERT, UPDATE` ONLY (zero `DELETE` / `TRUNCATE`) on `family_workspace_settings`, `transaction_metadata`, and `financial_notes` (asserted via `42501` in `pg-m6.integration.test.ts:302-319`). Zero `FOR UPDATE` / `FOR SHARE` on append-only tables (`FOR UPDATE OF fn` in `updateNote`/`deleteNote` targets mutable `financial_notes` only). Audit log `CHECK` constraint cleanly adds `FAMILY_WIZARD_CREATED`, `LEDGER_METADATA_UPDATED`, `NOTE_CREATED`, `NOTE_DELETED`. |
| **Prod Build Hygiene, CI Guardrails, Frontend Security, Color Discipline & 51/51 Parity (`tsconfig.build.json`, `ci.yml`, `frontend/`)** | **PASS** | `dist/demo-server.js` and `dist/repositories/in-memory-m{1..6}-repository.js` excluded in `tsconfig.build.json`, absent in freshly compiled `dist/`, and asserted in `.github/workflows/ci.yml:28-36`. `frontend/dist/` has `0` demo/sample strings. `0` XSS/DOM sinks; `0` `window.confirm` or residual inline red delete states (`ConfirmDeleteModal` wired in all 6 destructive flows); `#16A34A` strictly limited to directional ledger inflow triangles (`AccountsLedgerView.tsx:775` & `TransactionDetailDrawer.tsx:434`, `0` other green anywhere); `FamilyWizardModal.tsx:113-118`, `FamilyWorkspaceModal.tsx:125-134`, and `ProfileDrawer.tsx:113-127` purge one-time invite tokens & password inputs immediately on `!isOpen` and never store invite tokens in Web Storage; Privacy Mask intact; `0` npm audit vulns; **51/51** endpoints match 100%. |

---

## 3. Findings Table & Optional Hardening Notes

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-036`** | **`LOW`** | Non-Blocking | `backend-engineer` | OWASP A04 / CWE-307 (Split Invite Rate-Limit Buckets) | `src/routes/families.ts:127-156`, `src/routes/workspaces.ts:86-104`, `src/app.ts:144-169` | `families.ts` and `workspaces.ts` instantiate separate `SlidingWindowRateLimiter` instances (`families:invite:*` vs `workspaces:invite:*`), doubling the combined invite-accept quota across equivalent routes (`20/15m` vs `10/15m`) and counting batched `initial_invites` (up to `10` invites/request) as `1` hit. |
| **`QG-SEC-037`** | **`INFO`** | Non-Blocking | `backend-engineer` | Defense-in-Depth Trigger Scope / C1 Control Hygiene | `db/migrations/007_phase3a_family_notes_ledger_meta.sql:46-49`, `src/repositories/m6-types.ts:190` | `trg_family_workspace_settings_validate` fires `BEFORE INSERT` (not `OR UPDATE OF workspace_id`), and `NOTE_FORBIDDEN_CONTROL_RE` strips C0 controls + `0x7F` + `\p{Cf}` while leaving C1 controls (`\u0080-\u009F`). |

### Finding `QG-SEC-036` — Split Invite Rate-Limit Buckets Across `/families/*` & `/workspaces/*` (`NON-BLOCKING`)

- **Impact:** Because invite tokens use 256-bit CSPRNG entropy (`crypto.randomBytes(32)`) and all invite endpoints sit behind `preAuthIpRateLimiter`, `requireAuth`, and `apiRateLimiter`, brute-force feasibility remains zero. However, calling `POST /api/v1/families/join` and `POST /api/v1/workspaces/invites/accept` hits two separate in-memory limiters (`10/15m` each), and calling `POST /api/v1/families` with `10` `initial_invites` consumes only `1` hit on `families:invite:create:*` separately from `workspaces:invite:create:*`.
- **Directional Remediation Hint (`backend-engineer`):** Hoist shared `inviteCreateLimiter` and `inviteAcceptLimiter` middleware instances into `src/app.ts` (matching the existing `preAuthIpRateLimiter` / `apiRateLimiter` injection pattern) and pass them to both `createWorkspacesRouter` and `createFamiliesRouter`.
- **QA Regression Case (`qa-tester`):** Assert that exhausting `10` failed invite accept attempts across a mix of `POST /api/v1/families/join` and `POST /api/v1/workspaces/invites/accept` triggers `429 RATE_LIMIT_EXCEEDED` on the 11th combined request.

### Finding `QG-SEC-037` — Settings Trigger Update Coverage & C1 Control Strip (`NON-BLOCKING`)

- **Impact:** Zero exploitable issue (`workspace_id` is the immutable PK on `family_workspace_settings` with no `UPDATE` path in the app, and React renders note text strictly as escaped text nodes).
- **Directional Remediation Hint (`backend-engineer`):** In a future cleanup pass, widen `trg_family_workspace_settings_validate` to `BEFORE INSERT OR UPDATE OF workspace_id` and include `\u0080-\u009F` in `NOTE_FORBIDDEN_CONTROL_RE`.

---

## 4. Machine-Readable Phase 3A Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE3A-001",
  "stage": "PHASE3A_FAMILY_NOTES_LEDGER_META",
  "verdict": "PASS",
  "blocking_findings": [],
  "non_blocking_findings": [
    {
      "id": "QG-SEC-036",
      "severity": "LOW",
      "category": "OWASP A04 / CWE-307 (Split Invite Rate-Limit Buckets)",
      "owner": "backend-engineer",
      "location": "src/routes/families.ts:127-156; src/routes/workspaces.ts:86-104; src/app.ts:144-169",
      "issue": "createFamiliesRouter and createWorkspacesRouter instantiate independent SlidingWindowRateLimiter instances for invite creation and invite acceptance, splitting the 10/15m accept and 10/1h create quotas across equivalent endpoints.",
      "remediation_spec": "Hoist shared inviteCreateLimiter and inviteAcceptLimiter instances into src/app.ts and inject them into both routers.",
      "qa_regression_case": "Verify 10 combined failed attempts split across POST /api/v1/families/join and POST /api/v1/workspaces/invites/accept trigger 429 RATE_LIMIT_EXCEEDED on the 11th request."
    },
    {
      "id": "QG-SEC-037",
      "severity": "INFO",
      "category": "Defense-in-Depth Trigger & Control-Char Hygiene",
      "owner": "backend-engineer",
      "location": "db/migrations/007_phase3a_family_notes_ledger_meta.sql:46-49; src/repositories/m6-types.ts:190",
      "issue": "trg_family_workspace_settings_validate fires BEFORE INSERT only (not UPDATE OF workspace_id), and NOTE_FORBIDDEN_CONTROL_RE omits C1 control range (\\u0080-\\u009F).",
      "remediation_spec": "Optionally extend trigger to BEFORE INSERT OR UPDATE OF workspace_id and strip \\u0080-\\u009F in NOTE_FORBIDDEN_CONTROL_RE."
    }
  ],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 18,
    "jest_suites_skipped": 6,
    "jest_tests_passed": 339,
    "jest_tests_failed": 0,
    "append_only_for_update_violations": 0,
    "frontend_xss_sinks": 0,
    "frontend_confirm_delete_modal_wired_files": 6,
    "frontend_residual_inline_delete_confirmations": 0,
    "frontend_green_color_hits_strictly_ledger_inflow_triangles": 2,
    "rebrand_old_brand_residuals": 0,
    "web_storage_invite_tokens": 0,
    "backend_dist_demo_and_in_memory_m1_to_m6_excluded": true,
    "frontend_dist_demo_and_sample_strings_absent": true,
    "compiled_dist_8_phase3a_routes_unauth_401_no_store_and_strict_400": "PASS",
    "api_contract_parity": "51/51 FULL MATCH (100%)"
  }
}
```

---

## 5. Full Frontend ↔ Backend API Contract Parity Table (51/51 Endpoints)

### 5.1 Phase 3A Endpoints (8 New — Verified Line-by-Line)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/`) | Headers / Query / Request & Response `snake_case` Parity | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 44 | `POST /api/v1/families` | `api.createFamilyWizard()` (`:786`) | `families.ts:158` | Auth `Bearer` (+ invite limiter when `initial_invites.length > 0`); Req `{ name, default_currency?, settings?, initial_invites?, initial_setup? }` `.strict()`; Res `201` `{ workspace{6}, settings{6}, invites[{ invite{7}, invite_token }], starter_summary{4} }`. | **MATCH** |
| 45 | `POST /api/v1/families/join` | `api.joinFamily()` (`:798`) | `families.ts:276` *(before `/:workspaceId`)* | Auth `Bearer` (`10/15m` user+IP); Req `{ token }` `.strict()`; Res `200` `{ workspace{6} }`. | **MATCH** |
| 46 | `DELETE /api/v1/families/:workspaceId/leave` | `api.leaveFamily()` (`:806`) | `families.ts:305` | Auth `Bearer`; Res `200` `{ workspace_id, user_id, status: 'REVOKED' }`. | **MATCH** |
| 47 | `PATCH /api/v1/control/ledger/:transactionId/metadata` | `api.updateTransactionMetadata()` (`:815`) | `control.ts:144` | Auth `Bearer` (`OWNER`/`PARTNER`); Req `{ description?, category?, counterparty?, effective_date? }` `.strict()` (nullable, >=1 key); Res `200` `{ transaction_id, workspace_id, custom_description, category, counterparty, custom_date, updated_by_user_id, updated_at }`. *(Additive `GET /transactions` fields `custom_description`, `category`, `counterparty`, `custom_date`, `notes_count`, `direction` also 100% MATCH.)* | **MATCH** |
| 48 | `GET /api/v1/notes` | `api.listNotes()` (`:827`) | `notes.ts:146` | Auth `Bearer`; Query `{ workspace_id?, scope?, account_id?, year?, month?, category?, source_type?, horizon?, source_id?, q?, limit?, offset? }` `.strict()`; Res `200` `{ items[NoteDto(16)], total, facets{ scope, account, year, month, category, source_type, horizon } }`. | **MATCH** |
| 49 | `POST /api/v1/notes` | `api.createNote()` (`:850`) | `notes.ts:190` | Auth `Bearer` (`OWNER`/`PARTNER`, checks `members_can_edit_plans`); Req `{ workspace_id, scope, source_type, horizon?, source_id?, account_id?, category?, note_date?, title, content }` `.strict()`; Res `201` `NoteDto(16)`. | **MATCH** |
| 50 | `PATCH /api/v1/notes/:noteId` | `api.updateNote()` (`:859`) | `notes.ts:243` | Auth `Bearer` (Author/`OWNER`, plan edits respect `members_can_edit_plans`); Req `{ title?, content?, category?, note_date?, horizon? }` `.strict()` (>=1 key); Res `200` `NoteDto(16)`. | **MATCH** |
| 51 | `DELETE /api/v1/notes/:noteId` | `api.deleteNote()` (`:868`) | `notes.ts:315` | Auth `Bearer` (Author/`OWNER`, plan deletes respect `members_can_edit_plans`); Res `200` `{ id, is_active: false }`. | **MATCH** |

### 5.2 Stages M0–Phase 2 Baseline Endpoints (43 Carried Forward — Verified Intact)

- **1–9 (M0/M1):** Health, Register, Login, Workspaces Me, Accounts, Balances, Transactions (now with additive Phase 3A metadata/direction/notes_count fields) → **9/9 MATCH**
- **10–17 (M2):** Cards, Purchases, Statements, Statement Pay, Installments, Cash-Flow Forecast, Recurring CRUD → **8/8 MATCH**
- **18–25 (M3):** Buckets (List/Replace/Preview/Apply Split), Goals (List/Create/Update/Delete) → **8/8 MATCH**
- **26–32 (Wave 2):** Profile (`/me`), Preferences (`/me/preferences`), Change Password, Server Logout, Yield Simulator → **7/7 MATCH**
- **33–43 (Phase 2):** Family Workspaces, Invites, Members, Statement Imports (Preview/Commit/Batches) → **11/11 MATCH**

**Total Cumulative API Contract Parity:** **51/51 endpoints verified 100% with ZERO contract mismatches.**

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 3A Verdict (`PASS`):** Zero blocking findings across backend, SQL migration `007`, and frontend.
- **Verified End-to-End Security & Financial Controls:**
  - **Family Wizard & Safe Leave:** Single-transaction atomic creation (validating exact `10_000` bps buckets and blocking self-invites before commit), 32-byte CSPRNG invite tokens stored hash-only (`CHAR(64)` SHA-256), email-bound `POST /families/join` (`10/15m`), lock-DAG-serialized `DELETE /families/:id/leave` preventing `PERSONAL` leave (`422`) and last-`OWNER` abandonment when members remain (`422`), while safely allowing sole-owner exit with atomic revocation of lingering `PENDING` invites and zero impact on Personal data.
  - **Immutable Ledger & Strict Note Isolation:** Sidecar `public.transaction_metadata` keeps double-entry `ledger_transactions`/`ledger_entries` 100% immutable with zero `FOR UPDATE` on append-only tables and fixed-point CWE-1236 metadata sanitization; `financial_notes` enforces zero cross-tenant, foreign `personal`, `share_notes = false`, or foreign `PRIVATE` leaks across `items`, `total`, ALL 7 `facets`, AND `GET /transactions` `notes_count`, enforces `members_can_edit_plans = false` → `403 PLAN_EDITING_RESTRICTED`, `VIEWER` → `403`, and least-privilege soft-deletes (`qg_app` has `SELECT, INSERT, UPDATE` only, zero `DELETE`, all new triggers pin `SET search_path = pg_catalog, public`).
  - **Frontend & Artifact Hygiene:** Global `ConfirmDeleteModal` wired across all 6 destructive flows (zero inline red confirmations), zero XSS/DOM sinks, `#16A34A` strictly confined to directional ledger inflow triangles, one-time invite tokens purged on modal close and absent from Web Storage, Privacy Mask preserved, `dist/demo-server.js` & `dist/repositories/in-memory-m{1..6}-repository.js` absent and CI-guarded, `frontend/dist/` free of demo/sample strings, `0` npm audit vulns, `339/339` Jest tests passing, and **51/51** endpoints matching 100%.
- **Optional Future Polish (Non-Blocking):** `QG-SEC-036` (`LOW` — share invite rate-limit instances between `families.ts` and `workspaces.ts` via `app.ts`) and `QG-SEC-037` (`INFO` — trigger `UPDATE OF workspace_id` & C1 control strip).
- **Ready for Release:** Cleared for Human Sign-Off, GitHub push (executing live PG16 `pg-m1`..`pg-m6` integration suites as `qg_app` in CI), and private self-hosted deployment.
