# QG Bank (QG Financeiro) — Phase 7A (Stage 12A) Living Financial Notes & Family Collaborative Review Inbox Specification

- **Document ID:** `SPEC-13` (Phase 7A / Stage 12A)
- **Status:** Canonical Engineering & Security Specification
- **Baseline:** Strictly additive on top of M0–Phase 11B (`efc4c69`, Migration `001`..`013`, `112/112` authenticated/client API routes, `515/515` active tests).
- **Roadmap Traceability:** `Ideias/roadmap-integracao-fases-11-a-14.md` — **Idea 1 (Living Financial Notes)** & **Idea 4 Part 1 (Family Collaborative Review Inbox, `Mine / Partner / Ours`, Inline Transaction Comments & Reactions)**.

---

## 1. Objectives & Non-Negotiable Invariants

1. **Zero Breaking Changes:** All `112` existing client↔server endpoints and `515` existing tests remain 100% intact. Existing `financial_notes` and `ledger_transactions` rows remain immutable/compatible without migration downtime.
2. **Zero Floating-Point Money or Rates:** All resolved metric amounts use signed safe integer cents (`number` / `BigInt`) and basis points (`10_000 = 100.00%`).
3. **Zero `DELETE`/`TRUNCATE` SQL & Least-Privilege `qg_app`:** Migration `014` grants `qg_app` strictly `SELECT, INSERT, UPDATE` on all 3 new tables (`financial_note_references`, `transaction_reviews`, `transaction_comments`). References and comments use soft-deactivation (`is_active = false`).
4. **Zero `FOR UPDATE` on Append-Only Tables:** Never issue `FOR UPDATE`/`FOR SHARE` against `ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, or `imported_statement_rows`.
5. **Zero-BOLA / Zero-IDOR Metric Resolution (`INV-1201`):**
   - Server-side metric resolver validates workspace membership AND entity visibility on every single `{{...}}` token.
   - Any cross-workspace UUID, non-existent UUID, foreign `PRIVATE` entity, or `PRIVATE` entity referenced inside a `scope = 'family'` note resolves strictly to `{ status: 'RESTRICTED', label: null, primary_cents: null, ... }` — indistinguishable from non-existent to prevent existence or balance oracle leaks.
6. **Zero XSS & ReDoS-Proof Parsing (`INV-1202`):**
   - Token regex uses strictly linear fixed-width UUID/literal matching (zero nested quantifiers, ReDoS-proof).
   - Maximum `50` unique tokens resolved per note/request (`MAX_NOTE_METRIC_TOKENS = 50`) to prevent API4 resource amplification.
   - Frontend renders Living Note text and inline metric chips strictly via pure React escaped nodes — **ZERO `dangerouslySetInnerHTML`** and **ZERO raw HTML parsing**.
   - All comment bodies and review hints pass `sanitizeMetadataString` / `sanitizeNoteContent` (CWE-1236 formula neutralization + C0/C1/bidi control stripping).
7. **Zero New Runtime Dependencies:** Uses existing Express, Zod, pg, React, Tailwind, and Lucide only.

---

## 2. Database Migration (`db/migrations/014_phase7a_living_notes_family_inbox.sql`)

Strictly additive and idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`, guarded `DO $$`):

### 2.1 `public.financial_note_references`
Tracks active live-metric tokens embedded in `public.financial_notes` to power fast backlinks ("Mencionado em N planos/notas") with zero `DELETE` SQL:
- `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- `note_id UUID NOT NULL REFERENCES public.financial_notes (id) ON DELETE CASCADE`
- `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
- `target_type TEXT NOT NULL CHECK (target_type IN ('account', 'bucket', 'goal', 'card', 'networth'))`
- `target_id UUID NULL`
- `target_key TEXT NOT NULL CHECK (char_length(trim(target_key)) BETWEEN 1 AND 64)`
- `is_active BOOLEAN NOT NULL DEFAULT true`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- `CONSTRAINT chk_financial_note_references_target_id CHECK ((target_type = 'networth' AND target_id IS NULL AND target_key = 'networth') OR (target_type <> 'networth' AND target_id IS NOT NULL))`
- `CONSTRAINT uq_financial_note_references_note_target UNIQUE (note_id, target_type, target_key)`
- Partial index: `idx_financial_note_references_backlinks ON public.financial_note_references (workspace_id, target_type, target_id) WHERE is_active = true`

### 2.2 `public.transaction_reviews`
Non-destructive family review state sidecar anchored 1-to-1 to `public.ledger_transactions`:
- `transaction_id UUID PRIMARY KEY`
- `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
- `review_status TEXT NOT NULL DEFAULT 'NEEDS_REVIEW' CHECK (review_status IN ('NEEDS_REVIEW', 'REVIEWED', 'FLAGGED'))`
- `assigned_to_user_id UUID NULL REFERENCES public.users (id) ON DELETE SET NULL`
- `reviewed_by_user_id UUID NULL REFERENCES public.users (id) ON DELETE SET NULL`
- `reviewed_at TIMESTAMPTZ NULL`
- `note_hint TEXT NULL CHECK (note_hint IS NULL OR char_length(trim(note_hint)) BETWEEN 1 AND 200)`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- Composite workspace-safe FK: `fk_transaction_reviews_tx_workspace FOREIGN KEY (transaction_id, workspace_id) REFERENCES public.ledger_transactions (id, workspace_id) ON DELETE CASCADE`
- Index: `idx_transaction_reviews_workspace_status ON public.transaction_reviews (workspace_id, review_status, updated_at DESC)`

### 2.3 `public.transaction_comments`
Collaborative inline comments & structured reaction tags on visible transactions (soft-delete only):
- `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- `transaction_id UUID NOT NULL`
- `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
- `author_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE`
- `body TEXT NOT NULL CHECK (char_length(trim(body)) BETWEEN 1 AND 500)`
- `reaction_tag TEXT NULL CHECK (reaction_tag IS NULL OR reaction_tag IN ('CONFIRMED', 'QUESTION', 'SPLIT_50_50', 'PERSONAL_EXPENSE', 'HOUSEHOLD_EXPENSE'))`
- `is_active BOOLEAN NOT NULL DEFAULT true`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- Composite workspace-safe FK: `fk_transaction_comments_tx_workspace FOREIGN KEY (transaction_id, workspace_id) REFERENCES public.ledger_transactions (id, workspace_id) ON DELETE CASCADE`
- Partial index: `idx_transaction_comments_tx_active ON public.transaction_comments (workspace_id, transaction_id, created_at ASC) WHERE is_active = true`

### 2.4 Audit Log Extension & Least-Privilege Grants
- Dynamically replace `chk_security_audit_logs_action` to include **56 canonical actions** (`53` existing + `TRANSACTION_REVIEW_UPDATED`, `TRANSACTION_COMMENT_CREATED`, `TRANSACTION_COMMENT_DELETED`).
- Grant `SELECT, INSERT, UPDATE` ONLY on `public.financial_note_references`, `public.transaction_reviews`, `public.transaction_comments` to `qg_app`.

---

## 3. Pure Domain Engines

### 3.1 `src/domain/living-notes.ts`
- `NOTE_METRIC_TARGET_TYPES = ['account', 'bucket', 'goal', 'card', 'networth'] as const`
- `MAX_NOTE_METRIC_TOKENS = 50`
- `parseLiveMetricTokens(content: string)`: deterministic linear scan extracting unique ordered tokens (`{ rawToken, targetType, targetId, targetKey }`), deduplicated and capped at `50`.
- `evaluateLivingNoteDriftAlerts(resolvedMetrics)`: deterministic drift/risk evaluator producing structured alerts (`BUCKET_NEGATIVE_DRIFT` when `driftBps <= -300`, `CARD_CEILING_PRESSURE` when `utilizationBps >= 8000`, `GOAL_BEHIND_PACE` when `status === 'BEHIND'`) for inline callouts inside rendered Living Notes.

### 3.2 `src/domain/family-collaboration.ts`
- `TRANSACTION_REVIEW_STATUSES = ['NEEDS_REVIEW', 'REVIEWED', 'FLAGGED'] as const`
- `TRANSACTION_REACTION_TAGS = ['CONFIRMED', 'QUESTION', 'SPLIT_50_50', 'PERSONAL_EXPENSE', 'HOUSEHOLD_EXPENSE'] as const`
- `OWNERSHIP_FILTERS = ['all', 'mine', 'partner', 'shared'] as const`
- `matchesOwnershipFilter(tx, callerUserId, filter)`: pure privacy-safe filter:
  - `'all'`: any visible tx (`SHARED` or caller's own `PRIVATE`)
  - `'mine'`: visible tx where `tx.ownerUserId === callerUserId`
  - `'partner'`: strictly `tx.visibility === 'SHARED' && tx.ownerUserId !== callerUserId` (NEVER leaks another member's `PRIVATE` records)
  - `'shared'`: strictly `tx.visibility === 'SHARED'`
- `summarizeReviewInbox(items)`: pure deterministic counter (`needsReviewCount`, `flaggedCount`, `reviewedCount`, `commentedCount`).

---

## 4. API Contracts (9 Additive Endpoints + 1 Backward-Compatible Query Param)

All endpoints sit behind `preAuthIpRateLimiter -> requireAuth -> apiRateLimiter`, return `Cache-Control: no-store` & `Pragma: no-cache`, and validate all inputs via Zod `.strict()`.

### 4.1 Backward-Compatible Query Extension on Existing Ledger Endpoint
- `GET /api/v1/transactions`: optional `ownership=all|mine|partner|shared` (default `'all'`). Strictly honors `matchesOwnershipFilter`.

### 4.2 Living Financial Notes Endpoints (`/api/v1/notes`)
*(Static paths MUST be registered BEFORE parameterized `/:noteId` routes!)*
1. **`GET /api/v1/notes/metric-catalog?workspace_id=<uuid>&scope=personal|family`** (`Member`)
   - Returns insertable live metric tokens grouped for the slash-command picker (`networth`, `accounts`, `buckets`, `goals`, `cards`). When `scope === 'family'`, excludes `PRIVATE` entities so authors cannot accidentally embed private balances into shared family plans.
2. **`POST /api/v1/notes/resolve-metrics`** (`Member`)
   - Body: `{ workspace_id: uuid, scope: 'personal' | 'family', content: string (1..20000) }`.
   - Parses up to `50` unique tokens and resolves live integer-cent values & basis-point ratios from workspace accounts, buckets, goals, cards, and net worth. Returns `{ workspace_id, currency, metrics: ResolvedNoteMetric[], stale_alerts: NoteDriftAlert[] }`. Any unauthorized, cross-workspace, non-existent, or `PRIVATE`-in-`family` token returns `status: 'RESTRICTED'` with null metrics.
3. **`GET /api/v1/notes/backlinks?workspace_id=<uuid>&target_type=account|bucket|goal|card|networth&target_id=<uuid?>`** (`Member`)
   - Returns active visible notes (`id`, `title`, `scope`, `source_type`, `horizon`, `note_date`, `updated_at`) referencing the requested entity via `financial_note_references`.

### 4.3 Family Collaborative Review Inbox Endpoints (`/api/v1/collaboration`)
4. **`GET /api/v1/collaboration/review-inbox?workspace_id=<uuid>&status=ALL|NEEDS_REVIEW|REVIEWED|FLAGGED&ownership=all|mine|partner|shared&limit=50&offset=0`** (`Member`)
   - Lists visible transactions with collaborative review metadata, counts (`needs_review_count`, `flagged_count`, `reviewed_count`, `commented_count`), and active workspace `members` (`user_id`, `display_name`, `role`).
5. **`PUT /api/v1/collaboration/transactions/:transactionId/review`** (`OWNER`/`PARTNER`)
   - Body: `{ workspace_id, review_status, assigned_to_user_id?: uuid | null, note_hint?: string | null }`.
   - Updates/upserts `transaction_reviews` row. Rejects `VIEWER` (`403`), cross-workspace / foreign `PRIVATE` tx (stealth `404`), non-member assignee (`422`), or assigning a `PRIVATE` tx to another user (`422 VISIBILITY_MISMATCH`). Audits `TRANSACTION_REVIEW_UPDATED`.
6. **`POST /api/v1/collaboration/transactions/bulk-review`** (`OWNER`/`PARTNER`)
   - Body: `{ workspace_id, transaction_ids: uuid[] (1..50), review_status }`.
   - Atomically updates review status on all specified accessible transactions (stealth `404` if any transaction is inaccessible). Audits `TRANSACTION_REVIEW_UPDATED`.
7. **`GET /api/v1/collaboration/transactions/:transactionId/comments`** (`Member`)
   - Returns active chronological comments (`is_active = true`) on a visible transaction (`SHARED` or own `PRIVATE`; stealth `404` otherwise).
8. **`POST /api/v1/collaboration/transactions/:transactionId/comments`** (`OWNER`/`PARTNER`)
   - Body: `{ workspace_id, body (1..500), reaction_tag?: ReactionTag | null, auto_flag_on_question?: boolean }`.
   - Sanitizes `body` (CWE-1236 + control strip), inserts into `transaction_comments`, optionally flags `transaction_reviews` when `reaction_tag === 'QUESTION' && auto_flag_on_question === true`, and audits `TRANSACTION_COMMENT_CREATED`.
9. **`DELETE /api/v1/collaboration/transactions/:transactionId/comments/:commentId`** (`Author` or `OWNER`)
   - Soft-deactivates (`is_active = false`, ZERO `DELETE` SQL). Rejects `VIEWER` or non-author `PARTNER` with `403 INSUFFICIENT_ROLE`; stealth `404` on unknown/inaccessible comment. Audits `TRANSACTION_COMMENT_DELETED`.

---

## 5. Invariant Matrix (`INV-1201..INV-1210`)

| ID | Invariant |
| :--- | :--- |
| **`INV-1201`** | Zero-BOLA/Zero-IDOR token resolution: cross-workspace, non-existent, foreign `PRIVATE`, and `PRIVATE`-in-`family` tokens always resolve strictly to `RESTRICTED` with null financial fields. |
| **`INV-1202`** | ReDoS-proof linear token parser capped at `50` unique tokens; zero XSS / zero `dangerouslySetInnerHTML`; CWE-1236 neutralization on comment bodies and review hints. |
| **`INV-1203`** | Automatic soft-synced `financial_note_references` backlinks on note create/update/delete (zero SQL `DELETE`, live backlink query scoped strictly to caller-visible notes). |
| **`INV-1204`** | Deterministic live metric accuracy (exact integer cents & basis points for `networth`, `account`, `bucket`, `goal`, `card`) and drift alert synthesis (`BUCKET_NEGATIVE_DRIFT`, `CARD_CEILING_PRESSURE`, `GOAL_BEHIND_PACE`). |
| **`INV-1205`** | Migration `014` idempotency, composite workspace-safe FKs, `56`-action `chk_security_audit_logs_action`, and `qg_app` `SELECT, INSERT, UPDATE` only (zero `DELETE`/`TRUNCATE` verified via PG `42501`). |
| **`INV-1206`** | 3-way ownership filter (`all` / `mine` / `partner` / `shared`) never leaks another member's `PRIVATE` transactions on `GET /transactions` or `GET /collaboration/review-inbox`. |
| **`INV-1207`** | Review Inbox lifecycle (`NEEDS_REVIEW` → `REVIEWED` / `FLAGGED`), assignee validation (`VISIBILITY_MISMATCH` on `PRIVATE` tx), and atomic bulk review without ever mutating `ledger_transactions`. |
| **`INV-1208`** | Collaborative transaction comments & reaction tags (`CONFIRMED`, `QUESTION`, `SPLIT_50_50`, `PERSONAL_EXPENSE`, `HOUSEHOLD_EXPENSE`), `auto_flag_on_question`, soft-delete RBAC (author or `OWNER` only), and `VIEWER` read-only enforcement (`403`). |
| **`INV-1209`** | Frontend Privacy Mask parity: all Living Note live metric chips use `MoneyAmount` (hiding `R$` while preserving `%`/structure), zero unapproved green, Light & Dark mode, 100% `pt-BR`/`en-US` i18n, zero `window.confirm`. |
| **`INV-1210`** | Cumulative `121/121` client↔server API contract parity (`123` total backend routes), `dist/` clean (`QG-SEC-027` excludes `in-memory-m11-*`), `0` npm audit vulns, and zero regressions on M0–Phase 11B (`>= 515` existing tests). |
