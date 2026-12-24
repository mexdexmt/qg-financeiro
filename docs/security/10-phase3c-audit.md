# QG Bank (QG Financeiro) — Phase 3C Security, Contract Parity & Privacy Audit

- **Document ID:** `SEC-10` (Phase 3C Official Dark Mode, Interactive Background & Wheel-Scroll Card Deck, Dedicated 20k Notes Editor & 5s Preview, Focused Account Pockets Editing, and `QG-SEC-037` Closure Gatekeeper Audit)
- **Auditor:** Agent 5 (`appsec-auditor` — strictly read-only on `src/`, `db/`, `frontend/`, `tests/`, `.github/`, and infra)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/08-phase3c-ux-polish-theme-notes-accounts-spec.md`, `db/migrations/009_phase3c_theme_notes_format_and_account_pockets.sql`
  - **Backend Domain, Repositories, Routes, Middleware & CI:** `src/domain/account-pockets.ts`, `src/domain/statement-import.ts`, `src/repositories/{types,m4-types,m6-types}.ts`, `src/repositories/{pg-m1,pg-m4,pg-m6}-repository.ts`, `src/repositories/{in-memory-m1,in-memory-m4,in-memory-m6}-repository.ts`, `src/routes/{me,notes,accounts}.ts`, `src/app.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `docker-compose.yml`, `Dockerfile`, `.env.example`, `.gitignore`, `dist/`
  - **Frontend Theme/CSP, Notes Editor & Preview, Account Pockets Overlay, Interactive Background, Card Deck & 58/58 Parity:** `frontend/index.html`, `frontend/public/theme-init.js`, `frontend/src/context/{ThemeContext,AuthContext}.tsx`, `frontend/src/lib/noteDocument.ts`, `frontend/src/views/notes/{NotePreviewCard,NoteEditorModal}.tsx`, `frontend/src/views/ledger/AccountEditOverlay.tsx`, `frontend/src/views/{AccountsLedgerView,NotesPlansView}.tsx`, `frontend/src/components/{TopBar,CardDeck,InteractiveBackground,GraphicalCreditCard}.tsx`, `frontend/src/api/{types,client}.ts`, `frontend/src/index.css`, `frontend/src/App.tsx`, `frontend/dist/`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..7}-repository.js` **ABSENT**; `0` `.map` files in `dist/`)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `0` `.map` files in `frontend/dist/`; `0` inline `<script>` tags in `frontend/dist/index.html`; `frontend/dist/theme-init.js` byte-identical to `frontend/public/theme-init.js`; `0` demo credentials, sample CSV strings, or old-brand residuals in `frontend/dist/`)
  - Backend `npm test`: **PASS** (`21/21` active suites, `356/356` active tests passed, `0` failed; `8` PG16 integration suites including `pg-m8.integration.test.ts` skip cleanly without local Postgres and execute live as `qg_app` in CI)
  - Live Compiled-`dist/` Adversarial Checks: **PASS** (unauthenticated `401` + `Cache-Control: no-store` + `Pragma: no-cache` across all Phase 3C routes; `.strict()` mass-assignment & bounds checks across `15` adversarial account payloads + invalid preference/note payloads; CWE-1236 fixed-point sanitization on account `name`, pocket `name`, and pocket `note`; `QG-SEC-037` C0/C1/DEL/`\p{Cf}` stripping; SHA-256 `ip_hash` audit emission; sandboxed `frontend/dist/theme-init.js` allowlist & `try/catch` resilience)
  - Code, Schema, Color & Privacy Scans: **0** `FOR UPDATE`/`FOR SHARE` on append-only tables; **11/11** active PL/pgSQL trigger functions pin `SET search_path = pg_catalog, public` and qualify `public.*`; **0** frontend XSS/DOM sinks; **0** `window.confirm`/`alert`/`prompt`; **0** unapproved green colors (strictly confined to `#16A34A` ledger inflow triangles + `GraphicalCreditCard.tsx` `green` skin); **0** secrets, private keys, or local home paths across the repository; all **3** external Phase 3C frontend change reports verified present (`relatorio-modo-escuro.md`, `relatorio-background-deck.md`, `relatorio-notas-edicao-contas.md`); **58/58** canonical API contract parity verified (**60/60** individual HTTP client↔server endpoints; `61` total backend handlers including infra `GET /health/ready`).

---

## 1. Phase 3C Gate Verdict

> [!TIP]
> ### **PHASE 3C GATE VERDICT: `PASS`**
> **QG Bank Phase 3C (CSP-Safe Zero-FOUC Official Dark Mode, Interactive Minimalist Background & Wheel-Scroll Card Deck, Dedicated 20k-Char Markdown Notes Editor & 5-Second Preview, Focused Account Sub-Balloons Editing with Atomic Pockets API, and `QG-SEC-037` Closure) is CLEARED for Human Sign-Off, GitHub push, and private self-hosted deployment.**
>
> - **Blocking Findings:** **0**
> - **Carried-Forward Closures Verified:** **`QG-SEC-037` (`INFO` — `family_workspace_settings` Trigger Update Coverage & C1 Control Strip) → `CLOSED`**
> - **Non-Blocking Findings:** **2** (`QG-SEC-039` — `LOW` [`backend-engineer`]; `QG-SEC-040` — `INFO` [`backend-engineer`])
> - **Frontend Blocking Findings:** **0**
> - **API Contract Parity:** **58/58 CANONICAL FULL MATCH (100%)** (`57` M0–Phase 3B baseline + `PATCH /api/v1/accounts/:accountId`; **60/60** exact individual HTTP method+path handlers across `frontend/src/api/client.ts` ↔ `src/routes/`, plus infra `GET /health/ready`).

---

## 2. Phase 3C Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **PG16 Migration `009` Safety, Least-Privilege `qg_app` & `QG-SEC-037` Closure (`009`, `002..007`, `m6-types.ts`)** | **PASS (`QG-SEC-037 CLOSED`)** | Strictly additive and idempotent on re-run (`ADD COLUMN IF NOT EXISTS` on `user_preferences.theme` and `financial_notes.format`; `CREATE TABLE/INDEX IF NOT EXISTS` on `public.account_pockets`; dynamic `pg_catalog.pg_constraint` drops before recreating `chk_financial_notes_content_length` `[1..20000]` and `chk_security_audit_logs_action` with `19` actions including `'ACCOUNT_UPDATED'`). `009:191-198` grants `qg_app` `SELECT, INSERT, UPDATE` ONLY on `public.account_pockets` (zero `DELETE`/`TRUNCATE`, asserted via PG `42501` in `pg-m8.integration.test.ts:419-424`). All `11` active PL/pgSQL functions across `002..007` pin `SET search_path = pg_catalog, public` and qualify `public.*`. Full `src/` scan confirms **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`). **`QG-SEC-037` CLOSED:** `009:127-134` recreates `trg_family_workspace_settings_validate` as `BEFORE INSERT OR UPDATE OF workspace_id`, and `m6-types.ts:192` strips C0 + C1 (`\u0080-\u009F`) + DEL (`0x7F`) + `\p{Cf}` while preserving `\n` and `\t` (empirically verified on compiled `dist/repositories/m6-types.js`). |
| **Theme Preferences & Extended 20k Notes Security (`me.ts`, `notes.ts`, `pg-m4`, `pg-m6`, compiled `dist/`)** | **PASS** | `GET/PATCH /api/v1/me/preferences` (`me.ts:88-105,172-226`) uses Zod `.strict()`, allowlists `theme: 'light' | 'dark'`, requires `>= 1` field, runs behind `preAuthIpRateLimiter -> requireAuth -> apiRateLimiter`, emits `Cache-Control: no-store` + `Pragma: no-cache`, and records `'PREFERENCES_UPDATED'` with 64-hex SHA-256 `ip_hash`. `POST/PATCH/GET /api/v1/notes` (`notes.ts:21,59,66,114-116,227,255,314`) enforces `format` allowlist (`'sticky' | 'document'`), defaults `plan -> 'document'` and others `-> 'sticky'`, enforces `20,000`-char ceiling (rejecting `20,001` with `400`), strips C0/C1/DEL/bidi via `sanitizeNoteContent`, sanitizes `category` via `sanitizeMetadataString`, and preserves `members_can_edit_plans`, `VIEWER` `403`, and tenant isolation (`pg-m6:680-1085`). |
| **Atomic Account Edit & Pockets Security (`accounts.ts`, `pg-m1-repository.ts`, `in-memory-m1-repository.ts`, compiled `dist/`)** | **PASS** | `PATCH /api/v1/accounts/:accountId` (`accounts.ts:232-330`, `pg-m1:643-926`) locks ONLY mutable `public.accounts` (`FOR UPDATE OF a`) inside ONE `withTransaction`; returns stealth `404 ACCOUNT_NOT_FOUND` for unknown/cross-workspace/foreign `PRIVATE` accounts, `403 INSUFFICIENT_ROLE` for `VIEWER`, `422 ARCHIVED_ACCOUNT` for archived accounts, `404 POCKET_NOT_FOUND` for foreign pocket IDs, `422 ACCOUNT_VISIBILITY_LOCKED` via plain `SELECT EXISTS` on append-only `ledger_entries` (zero lock!), and `422 VISIBILITY_MISMATCH` on `SHARED -> PRIVATE` with linked shared cards, buckets, goals, or family notes. Soft-deactivates active pockets FIRST (`is_active = false`, zero `DELETE`) enabling collision-free A↔B swaps, caps at `20` pockets, validates non-negative integer cents `[0..10^13]` and `280`-char note ceiling, logs `'ACCOUNT_UPDATED'` with 64-hex SHA-256 `ip_hash`, and leaves ledger balances 100% immutable. Empirically fuzzed against compiled `dist/app.js` with CWE-1236 payloads (`=\uFEFF=CMD\|calc`, `+\u3000=SUM(1,2)`, `\u200B@HYPERLINK(evil)`, `\t\r-=+@Tax Reserve`, trigger-only `===+++---@@@`) and `15` adversarial mass-assignment/bounds payloads — all cleanly sanitized or rejected with `400 VALIDATION_ERROR`. |
| **Frontend CSP, Zero-FOUC & Zero-XSS Notes Rendering (`index.html`, `theme-init.js`, `noteDocument.ts`, `NotePreviewCard.tsx`, `NoteEditorModal.tsx`)** | **PASS** | `frontend/index.html` and compiled `frontend/dist/index.html` contain **0** inline `<script>` tags (`<script src="/theme-init.js"></script>` preserves strict `script-src 'self'`). `theme-init.js` (`513` bytes, byte-identical in `public/` and `dist/`) strictly checks `saved === 'dark'` inside `try/catch` and sets only `data-theme`, `.dark`, and `colorScheme` (empirically tested in a VM sandbox against XSS payloads & throwing `localStorage` — zero DOM/HTML/eval injection). `noteDocument.ts`, `NotePreviewCard.tsx`, and `NoteEditorModal.tsx` parse headings/bullets/checklists into plain-text React nodes with **0** `dangerouslySetInnerHTML`, **0** `innerHTML`, **0** `eval`, and **0** clickable link parsing (`javascript:` URI XSS structurally impossible). |
| **Focused Account Edit Mode, Privacy Mask, Wheel Deck & Motion Hygiene (`AccountEditOverlay.tsx`, `CardDeck.tsx`, `InteractiveBackground.tsx`, `index.css`)** | **PASS** | `AccountEditOverlay.tsx` isolates all edits inside local `draft` state until explicit save, uses `MoneyInput masked={isPrivacyMasked}` (`:716,727`) and `MoneyAmount` throughout, and dynamically checks `window.matchMedia('(pointer: fine)').matches && window.innerWidth >= 768` (`:76-81`) so desktop backdrop clicks discard immediately with zero modal while mobile backdrop clicks are ignored (explicit exit CTA only). `CardDeck.tsx` attaches `{ passive: false }` native `wheel` listener and removes it cleanly in `useEffect` cleanup (`:175-178`), clears `leavingTimerRef` on unmount, and respects `prefers-reduced-motion: reduce` in both JS (`:73`) and CSS (`index.css:384-399`). `InteractiveBackground.tsx` self-terminates `rAF` on settle (`< 0.12%` delta -> `0%` idle CPU), cancels `rAF` and removes all 3 listeners on unmount (`:82-87`), and hides cursor glow on touch / `prefers-reduced-motion: reduce` (`index.css:278-282`). `NotePreviewCard.tsx` & `NoteEditorModal.tsx` clean up all timers and `keydown` listeners on unmount. |
| **Color Discipline, Prod Build Hygiene, Privacy Scan & 58/58 Parity (`tsconfig.build.json`, `ci.yml`, `dist/`, `frontend/dist/`, `client.ts`)** | **PASS** | Exhaustive hex & Tailwind class scan across `frontend/src/` confirms **0** unapproved green colors — strictly confined to `#16A34A` ledger inflow triangles (`AccountsLedgerView.tsx:886`, `TransactionDetailDrawer.tsx:434`) and `GraphicalCreditCard.tsx:36-38` `green` skin (`#0E3F30`/`#145238`/`#08291F`). `dist/demo-server.js` & `dist/repositories/in-memory-m{1..7}-repository.js` absent and CI-verified; **0** `.map` files in `dist/` and `frontend/dist/`; **0** demo credentials/samples or old-brand strings in `frontend/dist/`; **0** npm audit vulns (backend & frontend); **0** secrets, private keys, or local home paths in the repo; all **3** external Phase 3C frontend reports verified present; **58/58** canonical endpoints (**60/60** exact HTTP method+path handlers) match 100%. |

---

## 3. Findings & Closure Table

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-037`** | **`INFO`** | **`CLOSED`** | `backend-engineer` | Defense-in-Depth Trigger Scope / C1 Control Hygiene | `db/migrations/009_phase3c_theme_notes_format_and_account_pockets.sql:127-134`, `src/repositories/m6-types.ts:192` | ~~`trg_family_workspace_settings_validate` fired `BEFORE INSERT` only, and `NOTE_FORBIDDEN_CONTROL_RE` omitted `\u0080-\u009F`.~~ **Empirically verified CLOSED in Migration `009` (`BEFORE INSERT OR UPDATE OF workspace_id`) and compiled `dist/repositories/m6-types.js` (C0/C1/DEL/`\p{Cf}` stripped while preserving `\n`/`\t`).** |
| **`QG-SEC-039`** | **`LOW`** | Non-Blocking | `backend-engineer` | OWASP A01 / CWE-863 (Incorrect Authorization on Visibility Demotion) | `src/repositories/pg-m1-repository.ts:741-815`, `src/repositories/in-memory-m1-repository.ts:615-647` | A non-owner `PARTNER` can demote another member's empty `SHARED` account (`0` ledger entries, `0` shared links) to `PRIVATE` via `PATCH /api/v1/accounts/:accountId`; `owner_user_id` remains immutable (zero privilege escalation), but the account is silently hidden from the `PARTNER` and other family members until its original creator re-shares it. |
| **`QG-SEC-040`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP A03 / CWE-1236 (Create/Update Formula-Sanitization Parity) | `src/routes/accounts.ts:209-229` | `PATCH /api/v1/accounts/:accountId` runs `sanitizeMetadataString()` on account `name`, whereas M1's `POST /api/v1/accounts` stores trimmed `body.name` without CWE-1236 formula-prefix neutralization. |

### Finding `QG-SEC-039` — Non-Owner `PARTNER` Can Demote Empty `SHARED` Account to `PRIVATE` (`LOW`, Non-Blocking)

- **OWASP / CWE Mapping:** OWASP API1:2023 / A01 Broken Access Control — CWE-863 (Incorrect Authorization).
- **Attack Vector / Conceptual PoC:** In a `FAMILY` workspace, `OWNER` creates a new `SHARED` account (`owner_user_id = OWNER`, `0` ledger entries, `0` linked cards/buckets/goals/notes). A `PARTNER` calls `PATCH /api/v1/accounts/:accountId` with `{ "visibility": "PRIVATE" }`. Because `pg-m1-repository.ts:700-715` allows `PARTNER` edits on `SHARED` accounts and `741-815` checks only ledger entries and linked shared resources, the update succeeds (`200 OK`), flipping the account to `PRIVATE` while keeping `owner_user_id = OWNER`. No confidentiality or privilege escalation occurs (the `PARTNER` cannot access or take ownership of the privatized account), and accounts with any ledger entries or shared links are already blocked (`422`), limiting impact to nuisance hiding of an unused shared account.
- **Directional Mitigation Hint (`backend-engineer`):** When `nextVisibility !== existing.visibility` and `existing.visibility === 'SHARED' && nextVisibility === 'PRIVATE'`, require `existing.owner_user_id === input.userId || existing.member_role === 'OWNER'` (returning `403 INSUFFICIENT_ROLE` otherwise) in both `pg-m1-repository.ts` and `in-memory-m1-repository.ts`.
- **QA Regression Case (`qa-tester`):** In a `FAMILY` workspace, have `OWNER` create an empty `SHARED` account and assert that `PARTNER` calling `PATCH /api/v1/accounts/:accountId` with `{ visibility: 'PRIVATE' }` is rejected with `403 INSUFFICIENT_ROLE` while `PARTNER` renaming the account or editing its pockets still returns `200 OK`, and `OWNER` demoting the empty account to `PRIVATE` returns `200 OK`.

### Finding `QG-SEC-040` — CWE-1236 Sanitization Parity Between `POST /api/v1/accounts` & `PATCH /api/v1/accounts/:accountId` (`INFO`, Non-Blocking)

- **OWASP / CWE Mapping:** OWASP A03 Injection — CWE-1236 (Improper Neutralization of Formula Elements in a CSV File).
- **Attack Vector / Conceptual PoC:** Creating an account via `POST /api/v1/accounts` with `"name": "=\uFEFF=CMD|calc"` persists the unstripped formula string, whereas updating via `PATCH /api/v1/accounts/:accountId` strips it to `"CMD|calc"`. No CSV export of accounts exists today, so current exploitability is none; adding CSV export later would re-expose unsanitized M1 account names.
- **Directional Mitigation Hint (`backend-engineer`):** Apply `sanitizeMetadataString(body.name, 100)` inside `POST /api/v1/accounts` (`src/routes/accounts.ts`) with the same `cleanName.length === 0 -> 400 VALIDATION_ERROR` check already enforced on `PATCH /api/v1/accounts/:accountId`.
- **QA Regression Case (`qa-tester`):** Assert `POST /api/v1/accounts` neutralizes `"=\uFEFF=CMD|calc"` to `"CMD|calc"` and rejects trigger-only `"===+--@"` with `400 VALIDATION_ERROR`.

---

## 4. Machine-Readable Phase 3C Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE3C-001",
  "stage": "PHASE3C_THEME_NOTES_20K_ACCOUNT_POCKETS",
  "verdict": "PASS",
  "blocking_findings": [],
  "retest_closures": [
    {
      "id": "QG-SEC-037",
      "severity": "INFO",
      "status": "CLOSED",
      "owner": "backend-engineer",
      "verified_at": "db/migrations/009_phase3c_theme_notes_format_and_account_pockets.sql:127-134; src/repositories/m6-types.ts:192",
      "verification_summary": "Migration 009 widens trg_family_workspace_settings_validate to BEFORE INSERT OR UPDATE OF workspace_id; compiled dist/repositories/m6-types.js sanitizeNoteContent empirically verified to strip C0, C1 (\\u0080-\\u009F), DEL (0x7F), and \\p{Cf} while preserving \\n and \\t."
    }
  ],
  "non_blocking_findings": [
    {
      "id": "QG-SEC-039",
      "severity": "LOW",
      "category": "OWASP A01 / CWE-863 (Shared Account Visibility Demotion Authorization)",
      "owner": "backend-engineer",
      "location": "src/repositories/pg-m1-repository.ts:741-815; src/repositories/in-memory-m1-repository.ts:615-647",
      "issue": "A non-owner PARTNER can demote another user's empty SHARED account (0 ledger entries, 0 shared links) to PRIVATE via PATCH /api/v1/accounts/:accountId, hiding it from family members while owner_user_id stays unchanged.",
      "remediation_spec": "Restrict SHARED -> PRIVATE visibility transitions to account owner_user_id === userId or workspace OWNER (returning 403 INSUFFICIENT_ROLE otherwise).",
      "qa_regression_case": "Verify PARTNER receives 403 INSUFFICIENT_ROLE when attempting SHARED -> PRIVATE on an OWNER-created empty account, while name/pocket edits remain 200 OK."
    },
    {
      "id": "QG-SEC-040",
      "severity": "INFO",
      "category": "OWASP A03 / CWE-1236 (Account Create/Update Sanitization Parity)",
      "owner": "backend-engineer",
      "location": "src/routes/accounts.ts:209-229",
      "issue": "POST /api/v1/accounts does not pass account name through sanitizeMetadataString() like PATCH /api/v1/accounts/:accountId does.",
      "remediation_spec": "Apply sanitizeMetadataString(body.name, 100) with empty-result 400 rejection in POST /api/v1/accounts.",
      "qa_regression_case": "Verify POST /api/v1/accounts sanitizes leading formula triggers and rejects trigger-only account names with 400 VALIDATION_ERROR."
    }
  ],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 21,
    "jest_suites_skipped": 8,
    "jest_tests_passed": 356,
    "jest_tests_failed": 0,
    "migration_009_additive_idempotent_least_privilege_qg_app": true,
    "plpgsql_functions_search_path_pinned": "11/11",
    "append_only_for_update_violations": 0,
    "compiled_dist_cwe1236_and_15_adversarial_payloads": "PASS",
    "frontend_inline_scripts_in_index_html": 0,
    "frontend_theme_init_strict_allowlist_and_try_catch": true,
    "frontend_xss_sinks": 0,
    "frontend_window_confirm_hits": 0,
    "frontend_prefers_reduced_motion_honored": true,
    "frontend_green_color_strictly_scoped_to_card_skin_and_2_ledger_triangles": true,
    "backend_dist_demo_and_in_memory_m1_to_m7_excluded": true,
    "dist_and_frontend_dist_sourcemap_files": 0,
    "frontend_dist_demo_and_sample_strings_absent": true,
    "public_repo_privacy_and_secret_leaks": 0,
    "external_phase3c_frontend_reports_present": "3/3",
    "api_contract_parity_canonical": "58/58 FULL MATCH (100%)",
    "api_contract_parity_exact_handlers": "60/60 client-server handlers (61 total backend routes incl. /health/ready)"
  }
}
```

---

## 5. Full Frontend ↔ Backend API Contract Parity Table (58/58 Canonical | 60/60 Exact Handlers)

### 5.1 Phase 3C New & Additively Enriched Endpoints (Verified Line-by-Line)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/`) | Headers / Query / Request & Response `snake_case` Parity | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **58** *(New)* | `PATCH /api/v1/accounts/:accountId` | `api.updateAccount()` (`:319`) | `accounts.ts:232` | Auth `Bearer` (`OWNER`/`PARTNER`); Req `.strict()` `{ name?, subtype?, visibility?, pockets?[{ id?, name, allocated_cents, target_cents?, note?, sort_order? }] }` (`>= 1` key, `0..20` pockets); Res `200` `Account` with sorted active `pockets[]` (`9` fields per pocket). | **MATCH** |
| *Additive* | `GET /api/v1/accounts` & `POST /api/v1/accounts` | `api.listAccounts()` (`:290`), `api.createAccount()` (`:310`) | `accounts.ts:184,209` | Both responses additively include `pockets: AccountPocket[]` (`[]` when empty) preserving all `10` existing fields. | **MATCH** |
| *Additive* | `GET /api/v1/me` & `GET/PATCH /api/v1/me/preferences` | `api.getMe()` (`:615`), `api.getPreferences()` (`:632`), `api.updatePreferences()` (`:641`) | `me.ts:114,172,190` | Additively return `theme: 'light' \| 'dark'` (default `'light'`); `PATCH` `.strict()` accepts optional `theme` alongside `locale`/`hide_values`/`home_modules`. | **MATCH** |
| *Additive* | `GET/POST/PATCH /api/v1/notes(/:noteId)` | `api.listNotes()` (`:845`), `api.createNote()` (`:868`), `api.updateNote()` (`:876`) | `notes.ts:170,210,262` | Additively accept/return `format: 'sticky' \| 'document'` (`plan` defaults to `'document'`, others `'sticky'`) and `content` up to `20,000` chars. | **MATCH** |

### 5.2 Stages M0–Phase 3B Baseline Endpoints (57 Canonical / 59 Exact Client Handlers Carried Forward — Verified Intact)

- **M0/M1 (9):** `GET /health`, Auth (`register`, `login`), `GET /workspaces/me`, Accounts (`GET`, `POST`, `GET /:id/balance`), Transactions (`GET`, `POST`) → **MATCH** *(plus infra `GET /health/ready`)*
- **M2 (8 canonical / 10 exact HTTP handlers):** Cards (`GET`, `POST`, `POST /:id/purchases`, `GET /:id/statements`, `POST /:id/statements/:sid/pay`, `GET /:id/installments`), `GET /forecast/cashflow`, Recurring (`GET`, `POST`, `DELETE`) → **MATCH**
- **M3 (8):** Buckets (`GET`, `PUT`, `preview-split`, `apply-split`), Goals (`GET`, `POST`, `PATCH`, `DELETE`) → **MATCH**
- **Wave 2 (7):** Profile (`GET/PATCH /me`), Preferences (`GET/PATCH /me/preferences`), `PATCH /auth/password`, `POST /auth/logout`, `POST /control/simulator` → **MATCH**
- **Phase 2 (11):** Family Workspaces (`POST`), Invites (`POST`, `GET`, `DELETE`, `POST /accept`), Members (`GET`, `PATCH`, `DELETE`), Statement Imports (`preview`, `commit`, `batches`) → **MATCH**
- **Phase 3A (8):** Families (`POST`, `POST /join`, `DELETE /:id/leave`), `PATCH /control/ledger/:txId/metadata`, Notes (`GET`, `POST`, `PATCH`, `DELETE`) → **MATCH**
- **Phase 3B (6):** `PATCH /cards/:id/appearance`, `GET /cards/invoices`, `GET/PUT /cards/containment-plan`, `GET/PUT /cards/credit-exit-plan` → **MATCH**

**Total Cumulative API Contract Parity:** **58/58 canonical tracker endpoints (60/60 exact individual HTTP method+path handlers) verified 100% with ZERO mismatches.**

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 3C Verdict (`PASS`):** Zero blocking findings across Migration `009`, backend API, and frontend, with carried-forward **`QG-SEC-037` empirically `CLOSED`**.
- **Verified End-to-End Controls:**
  - **Database & Backend Hardening:** Migration `009` is strictly additive and idempotent, enforces least-privilege `qg_app` (`SELECT, INSERT, UPDATE` only on `public.account_pockets`, zero `DELETE`/`TRUNCATE`), keeps zero `FOR UPDATE` locks on append-only ledger/audit tables, pins `SET search_path = pg_catalog, public` on all 11 active PL/pgSQL functions, and closes `QG-SEC-037` (`BEFORE INSERT OR UPDATE OF workspace_id` + C1 `\u0080-\u009F` stripping). All Phase 3C routes enforce HS256 JWT auth, `Cache-Control: no-store`, Zod `.strict()`, fixed-point CWE-1236 sanitization on account/pocket text, collision-free atomic pocket soft-deletes & A↔B swaps, ledger-entry visibility locking without locking `ledger_entries`, and SHA-256 `ip_hash` audit logging (`'ACCOUNT_UPDATED'`).
  - **Frontend CSP, Zero-XSS, Accessibility, Color & Build Hygiene:** Zero inline `<script>` tags in `index.html`/`frontend/dist/index.html`; `theme-init.js` strictly allowlists `'dark'` inside `try/catch`; 20k-char structured notes render purely via escaped React nodes (`0` XSS/DOM sinks, `0` `window.confirm`); `AccountEditOverlay` enforces isolated `draftState`, Privacy Mask (`MoneyInput`/`MoneyAmount`), and strict desktop-vs-mobile backdrop dismiss; `CardDeck` & `InteractiveBackground` honor `prefers-reduced-motion` and clean up all listeners/timers/`rAF`; green palette remains strictly confined to the 2 authorized exceptions; `dist/` excludes demo/in-memory modules with `0` `.map` files; `0` npm audit vulns; `356/356` Jest tests pass; `0` privacy/secret leaks; all 3 external frontend reports exist; and **58/58** canonical (**60/60** exact) endpoints match 100%.

---

## 7. AppSec Reinforcement Questions for the Human Lead

1. **Reverse-Proxy CSP Enforcement for `/theme-init.js`:** Now that `frontend/index.html` has zero inline `<script>` tags and loads `/theme-init.js` externally, will your self-hosted reverse proxy (Nginx/Caddy/Cloudflare) enforce a strict `Content-Security-Policy` header (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; frame-ancestors 'none'; object-src 'none'`) and self-host Google Fonts later if you want zero third-party network calls?
2. **Family Visibility Governance (`QG-SEC-039`):** In a shared `FAMILY` workspace, should a `PARTNER` ever be allowed to demote another member's empty `SHARED` account to `PRIVATE`, or do you want to adopt `QG-SEC-039` in the next patch so only the account creator (`owner_user_id`) or workspace `OWNER` can privatize a shared account?
3. **Encrypted Backup & Recovery Verification Before Production Data:** With long-form strategic financial plans (`financial_notes` up to `20,000` chars) and `account_pockets` joining the PostgreSQL schema in Migration `009`, have you validated an automated `pg_dump` → client-side `age`/`gpg` encryption → off-host backup → clean restore dry-run drill (storing the decryption key strictly outside the repo and outside the database host)?
