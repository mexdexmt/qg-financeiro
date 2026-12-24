# QG Bank (QG Financeiro) — Phase 2 Security & Contract Parity Audit

- **Document ID:** `SEC-07` (Phase 2 Shared Family Workspaces, Invites & Hardened CSV/OFX Statement Import Gatekeeper Audit)
- **Auditor:** Agent 5 (`appsec-auditor` — strictly read-only on `src/`, `db/`, `frontend/`, `tests/`, and infra)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/05-phase2-family-and-imports-spec.md`, `db/migrations/006_phase2_family_and_imports.sql`
  - **Backend Domain, Repositories, Routes, Middleware & CI:** `src/domain/statement-import.ts`, `src/repositories/m5-types.ts`, `src/repositories/pg-m5-repository.ts`, `src/repositories/in-memory-m5-repository.ts`, `src/routes/workspaces.ts`, `src/routes/imports.ts`, `src/middleware/rate-limit.ts`, `src/app.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `dist/`
  - **Frontend Family Management, Import Wizard & 43-Endpoint Parity:** `frontend/src/api/{types,client}.ts`, `frontend/src/context/AuthContext.tsx`, `frontend/src/components/{ProfileDrawer,FamilyWorkspaceModal,Badge}.tsx`, `frontend/src/views/AccountsLedgerView.tsx`, `frontend/src/views/ledger/ImportStatementModal.tsx`, `frontend/src/i18n/{types,formatters,locales/pt-BR,locales/en-US}.ts`, `frontend/dist/`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..5}-repository.js` **ABSENT**)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `frontend/dist/` contains **0** demo credentials, sample CSV strings, or demo UI buttons)
  - Backend `npm test`: **PASS** (`16/16` active suites, `316/316` active tests passed, `0` failed; `5` PG integration suites skip cleanly without local Postgres and run live as `qg_app` in CI)
  - Code & Static Scans: **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`); **0** frontend XSS/DOM sinks; **0** green/old-brand residuals; `localStorage` limited strictly to `qg_bank_locale`; **43/43** Frontend ↔ Backend endpoints verified 100%.

---

## 1. Phase 2 Gate Verdict

> [!TIP]
> ### **PHASE 2 GATE VERDICT: `PASS` (Post-`[RETEST]`)**
> **QG Bank Phase 2 (Shared Family Workspaces, Hash-Only Invites, RBAC & Hardened CSV/OFX Bank Statement Imports) is CLEARED for Human Sign-Off, GitHub push, and private self-hosted deployment.**
>
> - **Round 1 Verdict:** `BLOCK_STAGE` (`1` blocking `MEDIUM` backend finding `QG-SEC-033`; `1` non-blocking `LOW` `QG-SEC-034`; `1` non-blocking `INFO` `QG-SEC-035`)
> - **Round 2 `[RETEST]` Verdict:** **`PASS`** (`QG-SEC-033`, `QG-SEC-034`, and `QG-SEC-035` ALL empirically verified **`CLOSED`** against freshly compiled `dist/` & `frontend/dist/`; **`0`** blocking findings remaining; **43/43** Frontend ↔ Backend API endpoints verified 100%!)

- **Blocking Findings Remaining:** **0**
- **Non-Blocking Phase 2 Findings Remaining:** **0** (all `3` Round 1 findings closed in `[RETEST]`)
- **Frontend Blocking Findings:** **0**.

---

## 2. Phase 2 Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **Family Invites, CSPRNG Tokens, Hash-Only Storage & Anti-Hijack (`workspaces.ts`, `pg-m5-repository.ts`, `006`)** | **PASS** | Tokens generated via `crypto.randomBytes(32).toString('base64url')` (`m5-types.ts:193-195`); DB stores ONLY SHA-256 `token_hash CHAR(64)` (`006:21`, `pg-m5:236,331-351`); `GET /invites` never selects or returns `token_hash` or `invite_token` (`pg-m5:409-413`, `workspaces.ts:242-255`). `POST /workspaces/invites/accept` registered at `workspaces.ts:157` BEFORE `/:workspaceId` (`:185`), throttled `10/15m` per user + IP (`rate-limit.ts:38`, `workspaces.ts:94-103`), enforces `lower(invite.invitee_email) === lower(authUser.email)` (`403 INVITE_EMAIL_MISMATCH`, `pg-m5:573-579`), rejects expired (`410 INVITE_EXPIRED`) and revoked/accepted (`404 INVITE_NOT_FOUND`). |
| **Workspace RBAC, Last-Owner Guard, `PERSONAL` Trigger & Instant Revocation (`006`, `pg-m5-repository.ts`, `pg-m{1..4}`)** | **PASS** | Invite create (`10/1h` per user + IP), list, and revoke enforce `OWNER`-only (`PARTNER`/`VIEWER` → `403`, non-member → stealth `404`). `PERSONAL` workspaces blocked at API (`422 PERSONAL_WORKSPACE_NO_INVITES` / `422 PERSONAL_WORKSPACE_PROTECTED`) AND DB trigger `public.fn_validate_workspace_invitation()` pinning `SET search_path = pg_catalog, public` (`006:40-70`). Last active `OWNER` protected against demote/remove under serialized lock DAG `workspaces (FOR UPDATE)` → `workspace_members (ORDER BY user_id ASC FOR UPDATE)` (`pg-m5:674-721,762-820`). All M1–M5 `workspace_members` queries enforce `status = 'ACTIVE'`, guaranteeing instant stealth-`404` lockout on revocation. |
| **PG16 Least-Privilege & Concurrency on Imports (`006`, `pg-m5-repository.ts`)** | **PASS** | Strictly additive migration. Full codebase grep confirms **ZERO** `FOR UPDATE`/`FOR SHARE` on append-only `ledger_transactions`, `ledger_entries`, `security_audit_logs`, `statement_import_batches`, or `imported_statement_rows`. `006:208-213` grants `SELECT, INSERT, UPDATE` on `workspace_invitations` and `SELECT, INSERT` ONLY on `statement_import_batches` & `imported_statement_rows` to `qg_app`, backed by `fn_prevent_ledger_mutation()` triggers (`006:109-114,146-151`). `commitStatement` locks mutable `accounts (ORDER BY id ASC FOR UPDATE)` + `pg_advisory_xact_lock('qg_import:...')`, runs post-lock replay check + `25P02`-safe `ON CONFLICT DO NOTHING`, derives whitespace-disjoint `internal im:<sha256>` keys (`m5-types.ts:246-256`), enforces `VIEWER` `403`, foreign `PRIVATE` account/batch stealth `404`, and `SHARED` touching `PRIVATE` → `422 VISIBILITY_MISMATCH`. |
| **OFX/CSV Parser (Zero XXE, Zero ReDoS, Zero Float) & Post-Auth Scoped Body Limit (`statement-import.ts`, `app.ts`)** | **PASS (`[RETEST]`)** | `parseOfxStatement` rejects `<!DOCTYPE` / `<!ENTITY` case-insensitively with `422 UNSAFE_IMPORT_PAYLOAD` (`statement-import.ts:681-686`) and scans `<STMTTRN>` linearly via `indexOf` (zero backtracking regexes, zero ReDoS). `parseMoneyStringToCents` uses pure `BigInt` math (zero floats; rejects non-zero sub-cents and `> 10^13` caps). **`QG-SEC-034` CLOSED:** `app.ts:106-119` mounts `/api/v1/imports` behind `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter` → `express.json({ limit: '768kb' })` BEFORE the global `100kb` parser, ensuring unauthenticated large payloads fail with `401 UNAUTHORIZED` + `Cache-Control: no-store` without buffering `768kb`, while non-import routes retain strict `413` above `100kb`. |
| **CWE-1236 Formula Neutralization (`statement-import.ts`, `m5-types.ts`)** | **PASS (`[RETEST]`)** | **`QG-SEC-033` CLOSED:** `sanitizeImportDescription()` (`statement-import.ts:73-122`) strips Unicode format/invisible/bidi chars (`\p{Cf}`, `\uFEFF`, `\u200B`, `\u034F`, `\u180E`, `\u115F`, `\u1160`, `\uFFA0`), control chars (`\p{Cc}`), and normalizes all Unicode whitespace (`\p{Z}`, `\s`) before stripping leading `[=+\-@\t\r ]` in a fixed-point loop. `sanitizeImportFilename()` (`m5-types.ts:207-220`) runs `sanitizeImportDescription()` and leading-dot stripping (`^\.+`) together in a fixed-point loop, falling back to `statement.{csv,ofx}`. Empirically verified against freshly compiled `dist/`. |
| **Prod Build Hygiene, Demo Strip & Frontend Security (`ci.yml`, `tsconfig.build.json`, `frontend/`)** | **PASS (`[RETEST]`)** | `dist/demo-server.js` & `dist/repositories/in-memory-m{1..5}-repository.js` excluded in `tsconfig.build.json`, absent in freshly compiled `dist/`, and asserted in `.github/workflows/ci.yml:28-35`. Freshly built `frontend/dist/` contains `0` demo credentials or sample CSV strings (`DEV_SAMPLE_CSV` cleanly tree-shaken via `import.meta.env.DEV`). Zero XSS sinks, zero green/old-brand residuals, full Privacy Mask across `ImportStatementModal` (Steps 2 & 3) and `AccountsLedgerView` batch history, one-time invite token cleared on `FamilyWorkspaceModal` close (`:121-123`) and never stored in `localStorage`/`sessionStorage`, **`QG-SEC-035` CLOSED** (composite preview row key `` `${row.external_fingerprint}-${idx}` `` at `ImportStatementModal.tsx:789` and immediate `!isOpen` purge of `inviteTokenInput` & password inputs at `ProfileDrawer.tsx:113-124`), and **43/43** endpoints match 100%. |

---

## 3. Findings Table & Detailed Remediation Specs

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-033`** | **`MEDIUM`** | **`CLOSED` (`[RETEST]`)** | `backend-engineer` | OWASP A03 / CWE-1236 (CSV Formula Injection) | `src/domain/statement-import.ts:73-122`, `src/repositories/m5-types.ts:207-220` | ~~Post-loop `.trim()` (Unicode whitespace) in `sanitizeImportDescription` and post-sanitization `.replace(/^\.+/, '')` in `sanitizeImportFilename` allowed crafted formula payloads to persist.~~ **Verified FIXED in `[RETEST]` via fixed-point Unicode/dot/trigger sanitization.** |
| **`QG-SEC-034`** | **`LOW`** | **`CLOSED` (`[RETEST]`)** | `backend-engineer` | OWASP A04 / CWE-400 (Pre-Auth Body Size Surface) | `src/app.ts:106-119` | ~~Scoped `768kb` JSON body parser on `/api/v1/imports` executed before `preAuthIpRateLimiter` & `requireAuth`.~~ **Verified FIXED in `[RETEST]` (`768kb` parser moved strictly behind `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter`).** |
| **`QG-SEC-035`** | **`INFO`** | **`CLOSED` (`[RETEST]`)** | `ui-builder` | React Key Uniqueness / Token Input Cleanup | `frontend/src/views/ledger/ImportStatementModal.tsx:789`, `frontend/src/components/ProfileDrawer.tsx:113-124` | ~~Duplicate intra-file OFX `<FITID>` shared `key={row.external_fingerprint}`; `inviteTokenInput` cleared on open/submit/cancel rather than `!isOpen`.~~ **Verified FIXED in `[RETEST]`.** |

### Finding `QG-SEC-033` — CWE-1236 Formula Injection Bypass in Description & Filename Sanitizers (`CLOSED` in `[RETEST]`)

- **Empirically Verified PoC (executed against compiled `dist/`):**
  1. **Description Bypass (`src/domain/statement-import.ts:95-119`):**
     - Attack input: CSV/OFX description `"=\uFEFF=CMD|calc"` or `"=\u3000=CMD|calc"` (leading trigger + Unicode whitespace such as `\uFEFF`, `\u2000`..`\u200A`, or `\u3000` + second formula trigger).
     - Execution trace: the normalization loop only treats ASCII `0x09, 0x0a, 0x0d, 0x20, 0xa0` as whitespace (`:96`), leaving `\uFEFF` / `\u3000` intact. The `while` loop (`:111`) exits upon hitting `\uFEFF` / `\u3000`, and then `cleaned.slice(start).trim()` (`:115`) strips Unicode whitespace *after* the loop — returning **`"=CMD|calc"`** un-neutralized on both `/preview` and `/commit` (and persisting it into immutable `ledger_transactions`, `ledger_entries`, and `imported_statement_rows`).
  2. **Filename Bypass (`src/repositories/m5-types.ts:207-215`):**
     - Attack input: `POST /api/v1/imports/commit` with `filename: "..=CMD|calc.csv"` or `".=HYPERLINK(evil).csv"`.
     - Execution trace: `noTraversal` becomes `".=CMD|calc.csv"`. `sanitizeImportDescription(".=CMD|calc.csv")` sees leading `'.'` (not a formula trigger) and leaves the string untouched. `.replace(/^\.+/, '')` (`:211`) then strips the leading dot *after* formula sanitization — returning **`"=CMD|calc.csv"`** and persisting it into immutable `public.statement_import_batches.filename`.
- **Directional Remediation Spec (`backend-engineer`):**
  1. In `src/domain/statement-import.ts` (`sanitizeImportDescription`): collapse/treat ALL Unicode whitespace & invisible BOM/zero-width format chars (e.g., `/\s/` and `\uFEFF`/`\u200B`) as whitespace during cleaning (or strip leading `[=+\-@\s\uFEFF\u200B]+` in a fixed-point loop / single anchored regex *after* `.trim()`, and never trim again in a way that uncovers a trigger without re-checking).
  2. In `src/repositories/m5-types.ts` (`sanitizeImportFilename`): strip leading dots (`^\.+`) **before** (and/or inside a convergence loop with) `sanitizeImportDescription()`, ensuring the final returned filename can never begin with `=`, `+`, `-`, `@`, `.`, or control/whitespace characters. (Optionally mirror the leading-dot strip in `ImportStatementModal.tsx:sanitizeClientFilename` for consistent preview display.)
- **QA Regression Case (`qa-tester`):**
  - Add unit & API assertions in `tests/domain/statement-import.test.ts` and `tests/api/m5-family-and-imports.test.ts` verifying:
    - `sanitizeImportDescription("=\uFEFF=CMD|' /C calc'!A0")` and `sanitizeImportDescription("+\u3000-@\u2003=SUM(A1:A9)")` produce safe strings with NO leading `=`, `+`, `-`, `@`.
    - `sanitizeImportFilename("..=CMD|calc.csv", "CSV")` and `sanitizeImportFilename(".=HYPERLINK(x).csv", "CSV")` (and `POST /api/v1/imports/commit` with `filename: "..=CMD|calc.csv"`) strip both dots and formula triggers, never persisting a leading `=`, `+`, `-`, `@`.

### Finding `QG-SEC-034` — Scoped `768kb` Import Body Parser Runs Pre-Auth (`CLOSED` in `[RETEST]`)

- **Impact:** In `src/app.ts:81-82`, `express.json({ limit: '768kb' })` parses JSON bodies on `/api/v1/imports` before `preAuthIpRateLimiter` and `requireAuth`. All other routes cleanly keep the `100kb` cap, and `preAuthIpRateLimiter` limits request frequency right afterward, so blast radius is low on private self-hosted deployments.
- **Directional Remediation Spec (`backend-engineer`):** In a post-Phase-2 polish pass, apply `preAuthIpRateLimiter` → `requireAuth` → `express.json({ limit: '768kb' })` on `/api/v1/imports` while skipping global `100kb` parsing for `/api/v1/imports` so unauthenticated callers never parse `768kb` payloads.

### Finding `QG-SEC-035` — Preview Duplicate FITID Key & Drawer Close Cleanup (`CLOSED` in `[RETEST]`)

- **Impact:** Minor UX/hygiene polish only (zero security exploit). If an OFX file contains duplicate `<FITID>` tags in the same upload, two preview rows share `key={row.external_fingerprint}` (`ImportStatementModal.tsx:786`); using `` `${row.external_fingerprint}-${idx}` `` avoids React key collisions. In `ProfileDrawer.tsx:113-135`, clearing `inviteTokenInput` in an `else` branch on `!isOpen` also clears unsubmitted pasted tokens immediately when closing the drawer.

---

## 4. Machine-Readable Phase 2 Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE2-001-RETEST",
  "stage": "PHASE2_FAMILY_AND_IMPORTS",
  "verdict": "PASS",
  "blocking_findings": [],
  "retest_closures": [
    {
      "id": "QG-SEC-033",
      "severity": "MEDIUM",
      "status": "CLOSED",
      "owner": "backend-engineer",
      "verified_at": "src/domain/statement-import.ts:73-122; src/repositories/m5-types.ts:207-220; tests/domain/statement-import-invariants.test.ts:61-82; tests/api/m5-family-and-imports.test.ts:681-775",
      "verification_summary": "Verified against freshly compiled dist/: sanitizeImportDescription strips Unicode format/invisible/bidi chars (\\p{Cf}, \\u034F, \\u180E, \\u115F, \\u1160, \\uFFA0), control chars (\\p{Cc}), and all Unicode whitespace (\\p{Z}, \\s) before stripping leading [=+-@\\t\\r ] in a fixed-point loop; sanitizeImportFilename runs sanitizeImportDescription + leading-dot strip in a fixed-point loop with safe fallback. All 7 description and 7 filename adversarial vectors (including '=\\uFEFF=CMD|calc', '+\\u3000=SUM(1,2)', '\\u200B=HYPERLINK(evil)', '..=CMD|calc.csv', and '..\\uFEFF.+@.=evil.ofx') never output leading =, +, -, @, or dots."
    },
    {
      "id": "QG-SEC-034",
      "severity": "LOW",
      "status": "CLOSED",
      "owner": "backend-engineer",
      "verified_at": "src/app.ts:106-119; tests/api/m5-family-and-imports.test.ts:709-729",
      "verification_summary": "Verified against freshly compiled dist/app.js: /api/v1/imports chains preAuthIpRateLimiter -> requireAuth -> apiRateLimiter -> express.json({ limit: '768kb' }) before the global 100kb parser. Unauthenticated 500KB valid JSON and 900KB malformed JSON to /api/v1/imports/preview both fail with 401 UNAUTHORIZED + Cache-Control: no-store without invoking the 768KB parser; authenticated ~450KB import returns 200 OK; authenticated 850KB import returns 413; non-import routes (/api/v1/transactions, /api/v1/auth/login) reject 150KB payloads with 413."
    },
    {
      "id": "QG-SEC-035",
      "severity": "INFO",
      "status": "CLOSED",
      "owner": "ui-builder",
      "verified_at": "frontend/src/views/ledger/ImportStatementModal.tsx:789; frontend/src/components/ProfileDrawer.tsx:113-124",
      "verification_summary": "ImportStatementModal preview table uses composite row key `${row.external_fingerprint}-${idx}`; ProfileDrawer useEffect clears inviteTokenInput, familyFeedback, familyPanel, showFamilyModal, and password fields immediately when !isOpen."
    }
  ],
  "non_blocking_findings": [],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 16,
    "jest_suites_skipped": 5,
    "jest_tests_passed": 316,
    "jest_tests_failed": 0,
    "append_only_for_update_violations": 0,
    "frontend_xss_sinks": 0,
    "rebrand_green_or_old_brand_residuals": 0,
    "local_storage_keys": ["qg_bank_locale"],
    "backend_dist_demo_and_in_memory_excluded": true,
    "frontend_dist_demo_and_sample_csv_absent": true,
    "api_contract_parity": "43/43 FULL MATCH (100%)"
  }
}
```

---

## 5. Full Frontend ↔ Backend API Contract Parity Table (43/43 Endpoints)

### 5.1 Phase 2 Endpoints (11 New — Verified Line-by-Line)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/`) | Headers / Query / Request & Response `snake_case` Parity | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 33 | `POST /api/v1/workspaces` | `api.createFamilyWorkspace()` (`:631`) | `workspaces.ts:131` | Auth `Bearer`; Req `{ name, default_currency? }` `.strict()`; Res `201` `{ workspace{id, name, type, default_currency, role, joined_at} }`. | **MATCH** |
| 34 | `POST /api/v1/workspaces/:workspaceId/invites` | `api.createWorkspaceInvite()` (`:641`) | `workspaces.ts:185` | Auth `Bearer` (`OWNER`, `10/1h` user+IP); Req `{ email, role, expires_in_hours? }` `.strict()`; Res `201` `{ invite{7 fields}, invite_token }` (one-time). | **MATCH** |
| 35 | `GET /api/v1/workspaces/:workspaceId/invites` | `api.listWorkspaceInvites()` (`:653`) | `workspaces.ts:224` | Auth `Bearer` (`OWNER`); Res `200` `{ workspace_id, invites[{9 fields — zero token_hash/invite_token}], count }`. | **MATCH** |
| 36 | `DELETE /api/v1/workspaces/:workspaceId/invites/:inviteId` | `api.revokeWorkspaceInvite()` (`:661`) | `workspaces.ts:258` | Auth `Bearer` (`OWNER`); Res `200` `{ id, status: 'REVOKED' }`. | **MATCH** |
| 37 | `POST /api/v1/workspaces/invites/accept` | `api.acceptWorkspaceInvite()` (`:672`) | `workspaces.ts:157` *(before `/:workspaceId`)* | Auth `Bearer` (`10/15m` user+IP); Req `{ token }` `.strict()`; Res `200` `{ workspace{6 fields} }`. | **MATCH** |
| 38 | `GET /api/v1/workspaces/:workspaceId/members` | `api.listWorkspaceMembers()` (`:683`) | `workspaces.ts:279` | Auth `Bearer` (active member); Res `200` `{ workspace_id, members[{user_id, display_name, email, role, joined_at}], count }`. | **MATCH** |
| 39 | `PATCH /api/v1/workspaces/:workspaceId/members/:userId` | `api.updateWorkspaceMemberRole()` (`:691`) | `workspaces.ts:306` | Auth `Bearer` (`OWNER`); Req `{ role }` `.strict()`; Res `200` `{ member{5 fields} }`. | **MATCH** |
| 40 | `DELETE /api/v1/workspaces/:workspaceId/members/:userId` | `api.revokeWorkspaceMember()` (`:704`) | `workspaces.ts:336` | Auth `Bearer` (`OWNER` or self-leave on `FAMILY`); Res `200` `{ user_id, status: 'REVOKED' }`. | **MATCH** |
| 41 | `POST /api/v1/imports/preview` | `api.previewStatementImport()` (`:716`) | `imports.ts:95` | Auth `Bearer` (`OWNER`/`PARTNER`, `768kb` scoped JSON); Req `{ workspace_id, target_account_id, format, content }` `.strict()`; Res `200` `{ format, target_account_id, total_rows, duplicate_rows, ready_rows, total_inflow_cents, total_outflow_cents, rows[{6 fields}] }`. | **MATCH** |
| 42 | `POST /api/v1/imports/commit` | `api.commitStatementImport()` (`:727`) | `imports.ts:132` | Auth `Bearer` + `Idempotency-Key` header; Req `{ workspace_id, target_account_id, default_income_account_id, default_expense_account_id, visibility, format, filename, rows[{4 fields}] }` `.strict()`; Res `201`/`200` (`Idempotency-Replayed: true`) `{ batch_id, workspace_id, target_account_id, format, filename, visibility, imported_count, skipped_duplicates_count, total_inflow_cents, total_outflow_cents, created_at }`. | **MATCH** |
| 43 | `GET /api/v1/imports/batches` | `api.listImportBatches()` (`:741`) | `imports.ts:199` | Auth `Bearer`; Query `workspace_id, limit? (1..50)` `.strict()`; Res `200` `{ workspace_id, batches[{10 fields}], count }`. | **MATCH** |

### 5.2 Stages M0–M3 & Wave 2 Baseline Endpoints (32 Carried Forward — Verified Intact)

- **1–9 (M0/M1):** Health, Register, Login, Workspaces Me, Accounts, Balances, Transactions → **9/9 MATCH**
- **10–17 (M2):** Cards, Purchases, Statements, Statement Pay, Installments, Cash-Flow Forecast, Recurring CRUD → **8/8 MATCH**
- **18–25 (M3):** Buckets (List/Replace/Preview/Apply Split), Goals (List/Create/Update/Delete) → **8/8 MATCH**
- **26–32 (Wave 2):** Profile (`/me`), Preferences (`/me/preferences`), Change Password, Server Logout, Yield Simulator → **7/7 MATCH**

**Total Cumulative API Contract Parity:** **43/43 endpoints verified 100% with ZERO contract mismatches.**

---

## 6. Retest Addendum (`[RETEST]` — `QG-SEC-033`, `QG-SEC-034` & `QG-SEC-035` Closure Verification)

| Verification Item | Status | Empirical Evidence Against Freshly Compiled `dist/` & `frontend/dist/` |
| :--- | :--- | :--- |
| **`QG-SEC-033` (Blocking CWE-1236 Sanitizers)** | **`CLOSED`** | Freshly compiled `dist/domain/statement-import.js` & `dist/repositories/m5-types.js` empirically verified: `sanitizeImportDescription("=\uFEFF=CMD\|calc")` → `"CMD\|calc"`, `sanitizeImportDescription("+\u3000=SUM(1,2)")` → `"SUM(1,2)"`, `sanitizeImportDescription("\u200B=HYPERLINK(evil)")` → `"HYPERLINK(evil)"`, `sanitizeImportFilename("..=CMD\|calc.csv", "CSV")` → `"CMD\|calc.csv"`, and `sanitizeImportFilename("..\uFEFF.+@.=evil.ofx", "OFX")` → `"evil.ofx"`, plus extended bidi/control/traversal/all-trigger fuzz vectors (`"..=+.@..\uFEFF"` → `"statement.ofx"`). Fixed-point loops in both helpers guarantee outputs can never start with `=`, `+`, `-`, `@`, `.`, control, or invisible characters; both `pg-m5-repository.ts` and `in-memory-m5-repository.ts` re-sanitize filename and row descriptions on commit. |
| **`QG-SEC-034` (`LOW` — Post-Auth `768kb` Parser Order)** | **`CLOSED`** | Freshly compiled `dist/app.js` empirically verified over live middleware execution (`src/app.ts:106-119`): unauthenticated `500KB` valid JSON and `900KB` malformed JSON (`>768KB`) to `POST /api/v1/imports/preview` BOTH reject with `401 UNAUTHORIZED` + `Cache-Control: no-store` + `Pragma: no-cache` before body parsing (`0` repository calls, proving the `768KB` JSON buffer is never allocated pre-auth); authenticated `~450KB` CSV preview succeeds (`200 OK`); authenticated `850KB` import fails with `413 PAYLOAD_TOO_LARGE`; non-import routes (`POST /api/v1/transactions`, `POST /api/v1/auth/login`) reject `150KB` payloads with `413 PAYLOAD_TOO_LARGE`. |
| **`QG-SEC-035` (`INFO` — Preview Key & Drawer Cleanup)** | **`CLOSED`** | Verified in `frontend/src/views/ledger/ImportStatementModal.tsx:789` (``key={`${row.external_fingerprint}-${idx}`}``) and `frontend/src/components/ProfileDrawer.tsx:113-124` (`useEffect` immediately resets `inviteTokenInput`, `familyFeedback`, `familyPanel`, `showFamilyModal`, `currentPassword`, `newPassword`, `confirmPassword`, and `showPasswords` on `!isOpen`). |
| **Fresh Builds, Tests, Dependency Audit & Production Artifact Hygiene** | **`PASS`** | `npm run typecheck` & `npm run build` (`0` errors); `npm --prefix frontend run typecheck` & `build` (`0` errors); `npm test` (`16/16` active suites, `316/316` tests passed, `0` failed, `5` PG integration suites skipped locally); `npm audit --audit-level=low` & `npm --prefix frontend audit --audit-level=low` (`0` vulnerabilities); `dist/demo-server.js` and `dist/repositories/in-memory-m{1..5}-repository.js` confirmed **ABSENT**; `frontend/dist/` (`6` files scanned) confirmed **0** demo/sample strings (`extrato-exemplo`, `Carregar exemplo CSV`, `Load sample CSV`, `DEV_SAMPLE_CSV`, `demo-server`, demo credentials). |

---

## 7. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 2 Verdict (`PASS`):** Zero blocking and zero non-blocking Phase 2 findings remain after closing `QG-SEC-033`, `QG-SEC-034`, and `QG-SEC-035` in `[RETEST]`.
- **Verified End-to-End Controls:** Shared `FAMILY` workspaces, 32-byte CSPRNG invite tokens stored hash-only (`CHAR(64)` SHA-256), `403 INVITE_EMAIL_MISMATCH` anti-hijack binding, `410` expired / `404` revoked-or-used handling, `10/1h` & `10/15m` per-user + per-IP invite rate limits, `PERSONAL` workspace DB trigger (`SET search_path = pg_catalog, public`), serialized last-`OWNER` lock DAG, instant member revocation across all M1–M5 routes, zero `FOR UPDATE` on append-only tables, least-privilege `qg_app` grants, zero-XXE / linear-$O(N)$ OFX & CSV parsing, `BigInt` money parsing, fixed-point CWE-1236 formula & dot-traversal sanitization, post-auth scoped `768kb` `/api/v1/imports` body limit (preserving `100kb` elsewhere), clean `dist/` & `frontend/dist/` (zero demo/sample artifacts), full Privacy Mask, `0` npm audit vulns, `316/316` Jest tests passing, and **43/43** Frontend ↔ Backend endpoints matching 100%.
- **Ready for Release:** Cleared for final Human Sign-Off, GitHub push (executing live PG16 `pg-m1`..`pg-m5` integration suites as `qg_app` in CI), and private self-hosted deployment.
