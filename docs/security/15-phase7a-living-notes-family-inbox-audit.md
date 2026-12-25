# QG Bank (QG Financeiro) — Phase 7A (Stage 12A) Living Financial Notes & Family Collaborative Review Inbox Security & Parity Audit

- **Document ID:** `SEC-15` (Phase 7A / Stage 12A Gatekeeper Audit: Migration `014`, ReDoS-Proof Living Financial Notes with Zero-BOLA/Zero-IDOR Metric Resolution & Soft-Synced Backlinks, Family Collaborative Review Inbox, 3-Way Privacy-Safe Ownership Filters, Inline Transaction Comments & Reactions, and Zero-XSS React Rendering)
- **Auditor:** Agent 5 (`appsec-auditor` — independent security & contract parity verification)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/13-phase7a-living-notes-family-inbox-spec.md`, `db/migrations/014_phase7a_living_notes_family_inbox.sql`
  - **Backend Domain, Repositories, Routes, CI & Demo Seed:** `src/domain/{living-notes,family-collaboration}.ts`, `src/repositories/{m4-types,types,pg-m6-repository,in-memory-m6-repository,m11-collaboration-types,m11-living-metrics-helper,pg-m11-collaboration-repository,in-memory-m11-collaboration-repository,pg-m1-repository,in-memory-m1-repository}.ts`, `src/routes/{notes,collaboration,transactions}.ts`, `src/app.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `dist/`
  - **Frontend Living Notes & Family Inbox UI, i18n & Parity:** `frontend/src/api/{types,client}.ts`, `frontend/src/i18n/{types,locales/pt-BR,locales/en-US}.ts`, `frontend/src/lib/noteDocument.ts`, `frontend/src/views/notes/{LivingMetricChip,NoteEditorModal,NotePreviewCard}.tsx`, `frontend/src/views/ledger/{FamilyReviewInboxPanel,TransactionDetailDrawer,AccountEditOverlay}.tsx`, `frontend/src/views/{NotesPlansView,AccountsLedgerView,OverviewView}.tsx`, `frontend/dist/`
  - **Tests & External Report:** `tests/domain/phase12a-invariants.test.ts`, `tests/api/m13-phase12a-living-notes-family-inbox.test.ts`, `tests/integration/pg-m13.integration.test.ts`, `Fase-12-Narrativa-e-IA/relatorio-fase-12A.md`
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` runtime dependencies added)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` runtime dependencies added)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..11}*.js` **ABSENT**; `0` `.map` files in `dist/`)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `1,702` modules transformed; `0` `.map` files in `frontend/dist/`; `0` inline `<script>` tags; `theme-init.js` byte-identical; `0` demo credentials or old-brand residuals)
  - Backend `npm test`: **PASS** (`34/34` active suites, **`528/528`** active tests passed, `0` failed; `13` PG16 integration suites including `pg-m13.integration.test.ts` skip cleanly without local Postgres and execute live as `qg_app` in CI)
  - Live Compiled-`dist/` Adversarial Checks: **PASS** (all `9` new Phase 12A endpoints return `401` + `Cache-Control: no-store` + `Pragma: no-cache` when unauthenticated; ReDoS stress payload of `100k` malformed braces on `parseLiveMetricTokens` completes in `0ms`; `MAX_NOTE_METRIC_TOKENS = 50` cap verified exact; `matchesOwnershipFilter` verified zero leakage of foreign `PRIVATE` entries across all 4 ownership modes)
  - Code, Schema, Color & Privacy Scans: **0** executable SQL `DELETE`/`TRUNCATE` in `src/repositories/`; **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`); **11/11** active PL/pgSQL functions pin `SET search_path = pg_catalog, public`; **0** executable frontend XSS/DOM sinks; **0** `window.confirm`/`alert`/`prompt`; **0** unapproved green colors; **0** secrets, private keys, or local home paths; **121/121** client↔server API contract parity (**123** total backend routes incl. S2S Open Finance webhook + infra `GET /health/ready`).

---

## 1. Phase 7A (Stage 12A) Gate Verdict

> [!TIP]
> ### **PHASE 7A (STAGE 12A LIVING NOTES & FAMILY REVIEW INBOX) GATE VERDICT: `PASS`**
> **QG Bank Phase 7A / Stage 12A (Migration `014`, Living Financial Notes with Zero-BOLA Live Metric Chips & Backlinks, Family Collaborative Review Inbox, 3-Way Privacy-Safe Ownership Filters, and Inline Transaction Comments & Reactions) is CLEARED for Human Sign-Off and Git commit.**
>
> - **Blocking Findings:** **0**
> - **New Non-Blocking Findings (Phase 7A):** **2** (`QG-SEC-050` — `INFO` [`backend-engineer`]; `QG-SEC-051` — `INFO` [`backend-engineer`])
> - **Carried-Forward Non-Blocking Findings (Phases 3C–6B, unchanged):** **11** (`QG-SEC-039`..`QG-SEC-049`)
> - **Frontend Blocking Findings:** **0**
> - **API Contract Parity:** **121/121 CLIENT↔SERVER FULL MATCH (100%)** (`112` M0–Phase 11B baseline + `9` Phase 12A endpoints; `123` total backend handlers including S2S Open Finance webhook and infra `GET /health/ready`).

---

## 2. Phase 7A Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **PG16 Migration `014`, Workspace-Safe FKs & Least-Privilege `qg_app` (`014`, `pg-m6-repository.ts`, `pg-m11-collaboration-repository.ts`)** | **PASS** | Strictly additive & idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`, guarded `DO $$`). Enforces composite workspace-safe FKs on `transaction_reviews` and `transaction_comments` referencing `public.ledger_transactions (id, workspace_id)`. Syncs `financial_note_references` and deletes comments strictly via soft-deactivation (`UPDATE ... SET is_active = false`, zero SQL `DELETE`). Dynamically extends `chk_security_audit_logs_action` to `56` actions and grants `qg_app` **`SELECT, INSERT, UPDATE` ONLY** on all `3` new tables (verified via PG `42501` in `pg-m13.integration.test.ts`). Plain `SELECT` only on append-only `ledger_transactions` (zero `FOR UPDATE`). |
| **Zero-BOLA / Zero-IDOR Living Metric Resolver & ReDoS Defense (`living-notes.ts`, `m11-living-metrics-helper.ts`)** | **PASS** | `parseLiveMetricTokens` uses a linear fixed-width UUID/literal regex (`0ms` on `100k`-char malformed input on compiled `dist/`) capped at `50` unique tokens (`MAX_NOTE_METRIC_TOKENS`). Cross-workspace UUIDs, unknown UUIDs, foreign `PRIVATE` entities, and `PRIVATE` entities referenced inside `scope = 'family'` notes all return the exact same zero-oracle `status: 'RESTRICTED'` DTO with null financial fields. Backlink lookups enforce full note visibility (`scope = 'personal'` strictly limited to `author_user_id`; `family_workspace_settings.share_notes` respected). |
| **Family RBAC, 3-Way Privacy Filter, Zod `.strict()` & CWE-1236 Hygiene (`family-collaboration.ts`, `collaboration.ts`, `transactions.ts`)** | **PASS** | All `9` new endpoints sit behind `preAuthIpRateLimiter -> requireAuth -> apiRateLimiter`, emit `Cache-Control: no-store` + `Pragma: no-cache`, and enforce Zod `.strict()`. `ownership=partner` on both `GET /transactions` and `GET /collaboration/review-inbox` restricts strictly to `visibility = 'SHARED' AND owner_user_id <> callerUserId` (zero leakage of partner `PRIVATE` ledger records). `VIEWER` receives `403` on all review/comment writes; non-author `PARTNER` receives `403` deleting another member's comment; `OWNER` retains moderation rights; assigning a `PRIVATE` tx to another member rejects with `422 VISIBILITY_MISMATCH`. All comment bodies and `note_hint` strings pass CWE-1236 neutralization + C0/C1/bidi stripping. |
| **Frontend Zero-XSS Living Chips, Privacy Mask & Design Parity (`noteDocument.ts`, `LivingMetricChip.tsx`, `FamilyReviewInboxPanel.tsx`)** | **PASS** | `parseInlineMetricSegments` + `NoteDocumentRenderer` + `LivingMetricChip` render live metric pills purely via escaped React nodes (`0` `dangerouslySetInnerHTML`, `0` HTML parsing). All chip balances and inbox amounts render through `MoneyAmount` (auto-masking `R$` under Privacy Mask while preserving `%` shares). Comment deletion uses `ConfirmDeleteModal` (`0` `window.confirm`), `0` unapproved green colors, `0` `.map` files, `0` inline scripts, and `0` npm audit vulns across backend and frontend. |

---

## 3. Findings Table

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-050`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP API4:2023 / CWE-770 (Per-Transaction Comment Cap) | `src/repositories/pg-m11-collaboration-repository.ts:624-706` | `transaction_comments` enforces `500`-char body length and `apiRateLimiter`, without an explicit per-transaction active comment count ceiling (e.g., `200` comments). Adding a `MAX_COMMENTS_PER_TRANSACTION = 200` guard prevents unbounded thread growth on long-lived workspaces. |
| **`QG-SEC-051`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP API4:2023 (Batch Summary Query Optimization) | `src/repositories/pg-m11-collaboration-repository.ts:346-412` | `listReviewInbox` currently fetches visible workspace transactions before slicing `offset/limit` in order to compute exact `summary` counts across `FLAGGED`/`NEEDS_REVIEW`/`REVIEWED`/`commented` alongside filtered rows. Splitting into a lightweight aggregate `COUNT(*) FILTER (...)` SQL query + SQL `LIMIT/OFFSET` will keep latency O(1) on workspaces with >10,000 historical transactions. |

---

## 4. Machine-Readable Phase 7A Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE7A-LIVING-NOTES-FAMILY-INBOX-001",
  "stage": "PHASE7A_STAGE12A_LIVING_NOTES_FAMILY_INBOX",
  "verdict": "PASS",
  "blocking_findings": [],
  "non_blocking_findings": [
    {
      "id": "QG-SEC-050",
      "severity": "INFO",
      "category": "OWASP API4:2023 / CWE-770 (Per-Transaction Comment Ceiling)",
      "owner": "backend-engineer",
      "location": "src/repositories/pg-m11-collaboration-repository.ts:624-706",
      "issue": "No explicit per-transaction active comment count cap beyond apiRateLimiter and 500-char body limit.",
      "remediation_spec": "Optionally enforce MAX_COMMENTS_PER_TRANSACTION = 200 inside createTransactionComment.",
      "qa_regression_case": "Assert 201st active comment on the same transaction returns 422 COMMENT_LIMIT_REACHED."
    },
    {
      "id": "QG-SEC-051",
      "severity": "INFO",
      "category": "OWASP API4:2023 (SQL-Level Pagination for Review Inbox)",
      "owner": "backend-engineer",
      "location": "src/repositories/pg-m11-collaboration-repository.ts:346-412",
      "issue": "listReviewInbox materializes visible workspace rows before pagination to compute summary counts.",
      "remediation_spec": "Split into a SQL COUNT(*) FILTER (...) summary query and a SQL LIMIT/OFFSET page query when workspaces exceed 10k rows.",
      "qa_regression_case": "Verify identical summary counts and paginated slices across 1,000+ transactions."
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
    "QG-SEC-047",
    "QG-SEC-048",
    "QG-SEC-049"
  ],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "new_runtime_npm_dependencies": 0,
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 34,
    "jest_suites_skipped": 13,
    "jest_tests_passed": 528,
    "jest_tests_failed": 0,
    "migration_014_additive_idempotent_least_privilege_qg_app": true,
    "plpgsql_functions_search_path_pinned": "11/11",
    "repository_sql_delete_or_truncate_statements": 0,
    "append_only_for_update_violations": 0,
    "compiled_dist_adversarial_phase12a_checks": "PASS",
    "frontend_inline_scripts_in_index_html": 0,
    "frontend_xss_sinks": 0,
    "frontend_window_confirm_hits": 0,
    "frontend_green_color_strictly_scoped_to_card_skin_and_2_ledger_triangles": true,
    "backend_dist_demo_and_in_memory_m1_to_m11_excluded": true,
    "dist_and_frontend_dist_sourcemap_files": 0,
    "frontend_dist_demo_and_sample_strings_absent": true,
    "public_repo_privacy_and_secret_leaks": 0,
    "external_stage12a_report_present": true,
    "api_contract_parity_exact_handlers": "121/121 client-server handlers (100%; 123 total backend routes incl. S2S Open Finance webhook + /health/ready)"
  }
}
```

---

## 5. Phase 7A (Stage 12A) API Contract Parity Table (121/121 Client↔Server | 123 Total Backend Routes)

| # | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/`) | Role | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **113** | `GET /api/v1/notes/metric-catalog` | `api.getNoteMetricCatalog()` | `notes.ts` `GET /metric-catalog` | Member | **MATCH** |
| **114** | `POST /api/v1/notes/resolve-metrics` | `api.resolveNoteMetrics()` | `notes.ts` `POST /resolve-metrics` | Member | **MATCH** |
| **115** | `GET /api/v1/notes/backlinks` | `api.listNoteBacklinks()` | `notes.ts` `GET /backlinks` | Member | **MATCH** |
| **116** | `GET /api/v1/collaboration/review-inbox` | `api.listReviewInbox()` | `collaboration.ts` `GET /review-inbox` | Member | **MATCH** |
| **117** | `PUT /api/v1/collaboration/transactions/:transactionId/review` | `api.upsertTransactionReview()` | `collaboration.ts` `PUT /transactions/:transactionId/review` | `OWNER`/`PARTNER` | **MATCH** |
| **118** | `POST /api/v1/collaboration/transactions/bulk-review` | `api.bulkUpdateTransactionReviews()` | `collaboration.ts` `POST /transactions/bulk-review` | `OWNER`/`PARTNER` | **MATCH** |
| **119** | `GET /api/v1/collaboration/transactions/:transactionId/comments` | `api.listTransactionComments()` | `collaboration.ts` `GET /transactions/:transactionId/comments` | Member | **MATCH** |
| **120** | `POST /api/v1/collaboration/transactions/:transactionId/comments` | `api.createTransactionComment()` | `collaboration.ts` `POST /transactions/:transactionId/comments` | `OWNER`/`PARTNER` | **MATCH** |
| **121** | `DELETE /api/v1/collaboration/transactions/:transactionId/comments/:commentId` | `api.deleteTransactionComment()` | `collaboration.ts` `DELETE /transactions/:transactionId/comments/:commentId` | Author / `OWNER` | **MATCH** |

*(Plus all **112/112** M0–Phase 11B client↔server endpoints including backward-compatible `ownership` filter on `GET /api/v1/transactions` + S2S `POST /api/v1/open-finance/webhooks/:provider` + infra `GET /health/ready` = **123** total backend handlers, zero regressions.)*

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 7A (Stage 12A) Verdict (`PASS`):** Zero blocking findings across Migration `014`, Living Financial Notes (zero-BOLA/zero-IDOR live chips, ReDoS-proof parser, soft-synced backlinks), Family Collaborative Review Inbox (`Mine / Partner / Ours`, bulk confirm, inline comments & reactions), and React UI.
- **Verified End-to-End Controls:**
  - `qg_app` holds strictly `SELECT, INSERT, UPDATE` across all `3` new tables (zero `DELETE`/`TRUNCATE`), zero `FOR UPDATE` locks on append-only tables, and `ownership=partner` strictly hides another member's `PRIVATE` entries.
  - Zero new runtime npm dependencies; `0` vulnerabilities across backend and frontend; **`528/528`** active Jest tests pass (`+13` new Phase 12A tests); `dist/` and `frontend/dist/` clean (`in-memory-m11` excluded); external report `relatorio-fase-12A.md` present; **121/121** client↔server endpoints match 100%.

---

## 7. AppSec Reinforcement Questions for the Human Lead

1. **Family Review Default Policy:** Currently, unreviewed transactions default to `NEEDS_REVIEW` in the Review Inbox until confirmed. When Phase 12B adds the guided **Monthly "Money Date"** wizard, would you like manually posted transactions by the workspace `OWNER` to auto-mark as `REVIEWED` while imported Open Finance/CSV entries and partner entries enter `NEEDS_REVIEW`?
2. **Comment Moderation Scope (`family_workspace_settings`):** Right now, both `OWNER` and `PARTNER` can comment on `SHARED` transactions, while `VIEWER` stays strictly read-only (`403`). In Phase 12B, would you like a workspace setting allowing `VIEWER` members (e.g., family advisors or dependents) to post `QUESTION`-only comments without changing review statuses?
3. **Living Notes Snapshot Export (Phase 13):** When we add Obsidian/Notion/Markdown export in Phase 13, should exported `.md` files preserve the raw `{{account:...}}` tokens, replace them with frozen snapshot values (`R$ 28.000,00 as of 2026-12-24`), or offer a toggle between both?
