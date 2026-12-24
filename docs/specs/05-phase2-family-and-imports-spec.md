# QG Financeiro — Specification 05: Phase 2 — Shared Family Workspaces, Invites & Hardened CSV/OFX Bank Statement Import

- **Status:** Canonical (Phase 2 Kickoff — 100% Additive Parallel Execution Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` (Auth, Workspaces, RBAC, Immutable Double-Entry Ledger)
  - `docs/specs/04-profile-preferences-and-simulator-spec.md` (Profile Drawer, Preferences, `security_audit_logs`)
  - `db/migrations/001_initial_schema.sql` through `db/migrations/005_user_preferences_and_profile.sql`
- **Compatibility Guarantee:** Phase 2 is **100% strictly additive** — ZERO breaking changes to any existing M0–M3 or Wave 1–2 endpoint, table, migration, domain contract, or automated Jest test.

---

## Non-Negotiable Phase 2 Axioms

1. **Zero-Float Statement Parsing & Exact Double-Entry Import:** `parseMoneyStringToCents()` parses BRL (`1.234,56`, `R$ -450,75`) and US/OFX (`1,234.56`, `-450.75`) strings strictly via `BigInt` integer math (zero floats; rejects non-zero sub-cent decimals). Every committed statement row posts ONE balanced 2-leg double-entry ledger transaction (`SUM(entries) === 0`, zero `0`-cent entries).
2. **Defense-in-Depth Import Security (Zero XXE, Zero ReDoS, Zero Formula Injection):**
   - OFX parsing rejects `<!DOCTYPE` and `<!ENTITY` immediately (`UNSAFE_IMPORT_PAYLOAD`) and scans `<STMTTRN>` blocks in strictly linear $O(N)$ time (zero backtracking regexes).
   - Every description is neutralized against CSV Formula Injection (`CWE-1236`) on BOTH `/preview` and `/commit`.
   - Global Express JSON limit remains `100kb` everywhere; ONLY `/api/v1/imports` mounts a scoped `768kb` JSON body parser (registered *before* global `100kb`) to accommodate `<= 512 KB` statements.
3. **Cryptographic Invite Tokens & Anti-Hijack Binding:** Workspace invites use 32-byte CSPRNG tokens (`base64url`), persist ONLY SHA-256 `token_hash CHAR(64)` in PostgreSQL, return the plaintext token once on `201`, rate-limit creation (`10/1h`) and acceptance (`10/15m`), and bind acceptance strictly to `lower(invite.invitee_email) === lower(authUser.email)` (`403 INVITE_EMAIL_MISMATCH`).
4. **Last-Owner & Personal-Workspace Protection + Live Revocation:** Demoting or removing the last active `OWNER` fails closed (`422 LAST_OWNER_PROTECTED`) under serialized workspace row locks; `PERSONAL` workspaces reject invitations (`422 PERSONAL_WORKSPACE_NO_INVITES`) and member removal (`422 PERSONAL_WORKSPACE_PROTECTED`); soft-revoking a member (`status = 'REVOKED'`) revokes access to all workspace resources immediately.
5. **Least-Privilege `qg_app` & Append-Only Audit Integrity:** `workspace_invitations` grants `SELECT, INSERT, UPDATE` (soft-revoke only). `statement_import_batches` and `imported_statement_rows` are strictly append-only (`SELECT, INSERT` ONLY + immutability triggers; NEVER lock with `FOR UPDATE` to prevent `42501`). All new trigger functions pin `SET search_path = pg_catalog, public`.

---

## 1. User Stories, Business Rules & Pure Domain Parser Contract

### 1.1 Shared Family Workspaces, Invites & Member Management

- **US-501 (Create Shared Family Workspace):** As an authenticated user, I can create a `FAMILY` workspace (`POST /api/v1/workspaces`) where I am atomically enrolled as an active `OWNER`.
- **US-502 (Invite Household Members Securely):** As an `OWNER` of a `FAMILY` workspace, I can create expiring single-use invitations (`POST /api/v1/workspaces/:workspaceId/invites`) with role `PARTNER` or `VIEWER`, list active/historical invitations without exposing token hashes (`GET`), and revoke pending invitations (`DELETE`).
- **US-503 (Accept Household Invitation):** As an authenticated user whose account email matches an active invitation, I can accept an invite token (`POST /api/v1/workspaces/invites/accept`) to join the `FAMILY` workspace with the invited role.
- **US-504 (Manage Workspace Members):** As an active member, I can list members (`GET /api/v1/workspaces/:workspaceId/members`); as an `OWNER`, I can update member roles (`PATCH`) or revoke members (`DELETE`), and any non-last-owner member can self-leave a `FAMILY` workspace (`DELETE`).

**Business Rules:**
- **BR-501 (`FAMILY` Workspace Creation):** `POST /api/v1/workspaces` accepts `.strict()` `{ name (2..80 trimmed), default_currency? ('BRL' default, 3 uppercase ISO-4217) }`, creates `workspaces` (`type = 'FAMILY'`, `created_by_user_id = auth.userId`), inserts `workspace_members` (`role = 'OWNER', status = 'ACTIVE'`), and writes `WORKSPACE_CREATED` to `security_audit_logs`.
- **BR-502 (Invite Creation & Anti-Enumeration):**
  - Only an active `OWNER` of a `FAMILY` workspace may create, list, or revoke invites (`PARTNER`/`VIEWER` → `403 INSUFFICIENT_ROLE`; non-member → stealth `404 WORKSPACE_NOT_FOUND`; `PERSONAL` workspace → `422 PERSONAL_WORKSPACE_NO_INVITES`).
  - Pre-rate-limited to **10 requests / 1 hour** per `user_id` AND per client IP (`429 RATE_LIMIT_EXCEEDED` + `Retry-After`).
  - Inside `withTransaction`: lock `workspaces` row (`FOR UPDATE`), mark any expired `PENDING` invites for `(workspace_id, lower(email))` as `'EXPIRED'`, reject if an `ACTIVE` member already holds that email (`409 MEMBER_ALREADY_EXISTS`) or if a non-expired `PENDING` invite already exists (`409 INVITE_ALREADY_PENDING`). Never reveal whether a non-member email corresponds to a registered user account.
  - Generate `rawToken = crypto.randomBytes(32).toString('base64url')`, persist ONLY `token_hash = sha256Hex(rawToken)`, return `invite_token: rawToken` ONLY in the `201` response, and append `WORKSPACE_INVITE_CREATED` to `security_audit_logs`.
- **BR-503 (Invite Acceptance & Email Binding):**
  - Pre-rate-limited to **10 requests / 15 minutes** per `user_id` AND per client IP (`429 RATE_LIMIT_EXCEEDED` + `Retry-After`).
  - Hash submitted `token` via SHA-256 and lock `workspace_invitations` (`FOR UPDATE`).
  - Missing row, `'REVOKED'`, or `'ACCEPTED'` → **`404 INVITE_NOT_FOUND`** (prevents probing revoked/used tokens).
  - `'EXPIRED'` or `expires_at <= now()` → transition to `'EXPIRED'` and return **`410 INVITE_EXPIRED`**.
  - Verify `lower(invite.invitee_email) === lower(authUser.email)` — mismatch returns **`403 INVITE_EMAIL_MISMATCH`** (prevents forwarded-token hijacking).
  - Atomically upsert `workspace_members` (`role = invite.role, status = 'ACTIVE', joined_at = now()` — cleanly reinstating previously `REVOKED` members), mark invite `'ACCEPTED'` (`accepted_by_user_id = auth.userId, accepted_at = now()`), and append `WORKSPACE_INVITE_ACCEPTED` to `security_audit_logs`.
- **BR-504 (Member Role Update, Removal & Last-Owner Protection):**
  - Always lock `workspaces` (`FOR UPDATE`) and active `workspace_members` (`ORDER BY user_id ASC FOR UPDATE`) to eliminate concurrent last-owner demotion/removal races.
  - Demoting the last active `OWNER` via `PATCH` or removing/leaving as the last active `OWNER` via `DELETE` MUST fail with **`422 LAST_OWNER_PROTECTED`**.
  - `DELETE /api/v1/workspaces/:workspaceId/members/:userId` on a `PERSONAL` workspace MUST fail with **`422 PERSONAL_WORKSPACE_PROTECTED`**.
  - `PARTNER` or `VIEWER` calling `DELETE` for their OWN `userId` (`userId === auth.userId`) is allowed (self-leave); calling `DELETE` for any other `userId` fails with `403 INSUFFICIENT_ROLE`.
  - Removal performs soft-revocation (`UPDATE public.workspace_members SET status = 'REVOKED'`), taking effect instantaneously on all workspace-scoped routes.

---

### 1.2 Hardened CSV & OFX Bank Statement Import

- **US-505 (Preview Bank Statement with Deduplication):** As an `OWNER` or `PARTNER`, I can upload a CSV or OFX bank statement (`<= 512 KB`, `<= 500` rows) via `POST /api/v1/imports/preview` against a visible `ASSET` account to inspect sanitized transactions, inflow/outflow totals, and already-imported duplicate flags before committing anything to the ledger.
- **US-506 (Commit Statement Atomically to Double-Entry Ledger):** As an `OWNER` or `PARTNER`, I can submit reviewed statement rows via `POST /api/v1/imports/commit` (with `Idempotency-Key`) so that every non-duplicate row posts a balanced 2-leg double-entry ledger transaction atomically while previously imported fingerprints are skipped cleanly.
- **US-507 (Inspect Import Batch History):** As an authorized workspace member (`OWNER`, `PARTNER`, `VIEWER`), I can list recent visible import batches (`GET /api/v1/imports/batches?workspace_id=...`).

**Business Rules:**
- **BR-505 (Zero-Cent Row Handling):** Informational `0,00` bank statement lines (e.g., `"SALDO ANTERIOR;0,00"`) are **skipped cleanly** during `parseCsvStatement` and `parseOfxStatement` so every emitted `ParsedStatementRow` satisfies `amountCents !== 0` (matching `INV-02`). If zero non-zero rows remain, the parser throws `StatementImportError('EMPTY_STATEMENT')`. On `/commit`, any `0`-cent row is rejected with `400 VALIDATION_ERROR`.
- **BR-506 (Double-Entry Sign Convention on Commit):**
  - Positive `amount_cents > 0` (**Inflow** to `target_account_id` `ASSET`):
    - `target_account_id` (`ASSET`): **`+amount_cents`** (Debit)
    - `default_income_account_id` (`INCOME`): **`-amount_cents`** (Credit)
  - Negative `amount_cents < 0` (**Outflow** from `target_account_id` `ASSET`; let `abs = Math.abs(amount_cents)`):
    - `default_expense_account_id` (`EXPENSE`): **`+abs`** (Debit)
    - `target_account_id` (`ASSET`): **`-abs`** (Credit)
  - All three accounts (`target_account_id`, `default_income_account_id`, `default_expense_account_id`) MUST exist in `workspace_id`, be non-archived, match required types (`ASSET`, `INCOME`, `EXPENSE`), share the exact same `currency`, and be accessible to the caller.
  - Visibility rule: if `body.visibility === 'SHARED'`, NONE of the three accounts may be `'PRIVATE'` (`422 VISIBILITY_MISMATCH`).
- **BR-507 (Atomic Commit, Deduplication & Re-Sanitization):**
  - Even if a caller bypasses `/preview`, `/commit` MUST re-sanitize every row `description` via `sanitizeImportDescription()` (falling back to `'Statement entry'` if empty) and sanitize `filename` (strip `/`, `\`, control chars, formula triggers, trim to `1..120` chars).
  - Inside `withTransaction`:
    1. Lock `accounts` (`target_account_id`, `default_income_account_id`, `default_expense_account_id`) in `ORDER BY id ASC FOR UPDATE` (global DAG lock order; NEVER lock append-only tables!).
    2. Handle user-scoped idempotency `(workspace_id, owner_user_id, idempotency_key)` via `ON CONFLICT DO NOTHING` / `25P02`-safe post-rollback lookup (`200 OK` + `Idempotency-Replayed: true` on matching `request_hash`; `409 IDEMPOTENCY_KEY_CONFLICT` on mismatch).
    3. Deduplicate within the submitted batch AND against `public.imported_statement_rows` on `(workspace_id, target_account_id, external_fingerprint)`: skip already-imported fingerprints cleanly (`skipped_duplicates_count += 1`), never aborting the batch on partial overlap.
    4. For each new row: post ONE balanced 2-leg `ledger_transaction` with whitespace-disjoint internal key `` `internal im:${sha256Hex(`${batchId}:${row.external_fingerprint}`)}` `` (`QG-SEC-029`), and insert the `imported_statement_rows` record linked to `batch_id` and `ledger_transaction_id`.
    5. Insert append-only `statement_import_batches` summary row and append `STATEMENT_IMPORTED` to `security_audit_logs`.

---

### 1.3 Pure Zero-Dependency Parser Contract (`src/domain/statement-import.ts`)

> **Contract Lock:** Binding for **Agent 2 (`backend-engineer`)** and **Agent 4 (`qa-tester`)**. Zero external npm dependencies (uses only Node.js built-in `crypto`), zero floats, zero DB/Express dependencies, strictly linear $O(N)$ scanning.

```ts
import type { IsoDateString } from './billing-cycle';
import type { Cents } from './money';

export const MAX_IMPORT_BYTES = 524_288 as const; // 512 KiB
export const MAX_IMPORT_ROWS = 500 as const;
export const MAX_IMPORT_DESCRIPTION_LENGTH = 200 as const;
export const MAX_IMPORT_ROW_ABS_CENTS = 10_000_000_000_000 as const; // R$ 100 billion

export type StatementImportFormat = 'CSV' | 'OFX';

export type StatementImportErrorCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSAFE_IMPORT_PAYLOAD'
  | 'UNSUPPORTED_FORMAT'
  | 'TOO_MANY_ROWS'
  | 'EMPTY_STATEMENT'
  | 'MALFORMED_STATEMENT'
  | 'INVALID_AMOUNT'
  | 'INVALID_DATE';

export class StatementImportError extends Error {
  public readonly code: StatementImportErrorCode;

  constructor(code: StatementImportErrorCode, message: string) {
    super(message);
    this.name = 'StatementImportError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface ParsedStatementRow {
  /** Valid Gregorian ISO date 'YYYY-MM-DD' within 1970-01-01..2100-12-31. */
  effectiveDate: IsoDateString;
  /** Signed non-zero safe-integer cents (>0 inflow, <0 outflow; 0-cent lines skipped). */
  amountCents: Cents;
  /** Sanitized CWE-1236-safe description (1..200 chars; 'Statement entry' fallback if blank). */
  description: string;
  /** Optional sanitized OFX <FITID> (max 128 chars) or null for CSV. */
  fitid: string | null;
}

/**
 * Strips ASCII control chars (\x00-\x1F, \x7F), collapses runs of whitespace, repeatedly strips
 * leading CSV formula injection triggers (=, +, -, @, \t, \r, spaces) per CWE-1236, trims, and
 * caps length to MAX_IMPORT_DESCRIPTION_LENGTH (200). Returns '' if no safe characters remain.
 */
export function sanitizeImportDescription(raw: string): string;

/**
 * Pure string/BigInt money parser (ZERO floats).
 * Supports BRL ('1.234,56', '-450,75', 'R$ 1.200,00', '(450,75)', '450,75-') and
 * US/OFX ('1,234.56', '-450.75', '+100.00', '100.5000' trailing-zero decimals).
 * Rejects non-zero sub-cent fractions ('10.125'), exponents ('1e5'), letters, or |cents| > 10^13
 * with StatementImportError('INVALID_AMOUNT').
 * Returns 0 cleanly for '0,00' / '0.00' (parsers skip 0-cent statement rows).
 */
export function parseMoneyStringToCents(raw: string): Cents;

/**
 * Parses CSV bank statements (auto-detecting ',' or ';' delimiter, stripping UTF-8 BOM,
 * matching PT/EN headers case- and accent-insensitively:
 *   date:        data | date | dt | data lancamento | data movimentacao | effective_date
 *   amount:      valor | amount | quantia | valor (r$) | value
 *   description: descricao | description | historico | memo | estabelecimento | lancamento | title | titulo
 * Supports DD/MM/YYYY and YYYY-MM-DD (1970..2100), skips blank lines and 0-cent lines,
 * enforces <= 512 KB and 1..500 non-zero rows).
 */
export function parseCsvStatement(content: string): ParsedStatementRow[];

/**
 * Parses OFX SGML v1 (unclosed tags) and OFX XML v2 (closed tags) bank statements.
 * Security:
 *   1. Rejects > 512 KB with PAYLOAD_TOO_LARGE.
 *   2. Rejects <!DOCTYPE or <!ENTITY (case-insensitive) immediately with UNSAFE_IMPORT_PAYLOAD (zero XXE).
 *   3. Uses strictly linear O(N) indexOf scanning of <STMTTRN>...</STMTTRN> blocks (zero ReDoS).
 * Extracts <DTPOSTED> (leading YYYYMMDD), <TRNAMT>, <FITID>, and <NAME>/<MEMO>,
 * skips 0-cent rows, and enforces 1..500 non-zero rows.
 */
export function parseOfxStatement(content: string): ParsedStatementRow[];

/**
 * Computes deterministic 64-lowercase-hex SHA-256 deduplication fingerprint:
 *   - If row.fitid is non-empty: sha256(`ofx:${accountId}:${row.fitid.trim()}`)
 *   - Otherwise:                 sha256(`row:${accountId}:${row.effectiveDate}:${row.amountCents}:${normalizedDesc}:${occurrenceIndex}`)
 * where normalizedDesc = row.description.trim().toLowerCase().replace(/\s+/g, ' ')
 * and occurrenceIndex is the 0-based count of identical (date, amount, normalizedDesc) rows
 * within the same statement file.
 */
export function computeRowFingerprint(
  accountId: string,
  row: ParsedStatementRow,
  occurrenceIndex: number,
): string;
```

**Worked Reference Vectors (`src/domain/statement-import.ts`):**
- `sanitizeImportDescription("=CMD|' /C calc'!A0")` → `"CMD|' /C calc'!A0"`
- `sanitizeImportDescription("  +=-@\tSUM(A1:A9)\r\n")` → `"SUM(A1:A9)"`
- `sanitizeImportDescription("====")` → `""`
- `parseMoneyStringToCents("R$ 1.234,56")` → `123_456`
- `parseMoneyStringToCents("-450,75")` → `-45_075`
- `parseMoneyStringToCents("(1,234.56)")` → `-123_456`
- `parseMoneyStringToCents("+100.00")` → `10_000`
- `parseMoneyStringToCents("10.125")` → throws `StatementImportError('INVALID_AMOUNT')`
- `parseOfxStatement("<!DOCTYPE foo [<!ENTITY xxe SYSTEM 'file:///etc/passwd'>]><OFX></OFX>")` → throws `StatementImportError('UNSAFE_IMPORT_PAYLOAD')`

---

## 2. Financial & Security Invariants (Executable Assertions for `qa-tester`)

| ID | Domain | Mathematical / System Assertion |
| :--- | :--- | :--- |
| **INV-501** | Last-Owner & Personal Workspace Protection | No sequence of `PATCH`/`DELETE` member calls (including parallel requests) may reduce active `OWNER`s in a workspace below `1` (`422 LAST_OWNER_PROTECTED`), nor remove the owner of a `PERSONAL` workspace (`422 PERSONAL_WORKSPACE_PROTECTED`), nor invite members into a `PERSONAL` workspace (`422 PERSONAL_WORKSPACE_NO_INVITES`). |
| **INV-502** | Invite Token Hash-Only & Email Binding | `workspace_invitations` NEVER stores plaintext tokens; `GET /invites` NEVER returns `token_hash` or `invite_token`; accepting with a mismatched user email fails with `403 INVITE_EMAIL_MISMATCH`; expired tokens return `410 INVITE_EXPIRED`; revoked or already-accepted tokens return `404 INVITE_NOT_FOUND`. |
| **INV-503** | Immediate Member Revocation | Immediately after `DELETE /api/v1/workspaces/:workspaceId/members/:userId` returns `200`, the revoked member's existing valid JWT receives stealth `404` on all workspace resources (accounts, transactions, cards, forecast, buckets, goals, imports). |
| **INV-504** | Zero-Float Statement Money Parsing | `parseMoneyStringToCents` produces exact safe integers for BRL and US/OFX formats (`"1.234,56"` → `123456`, `"-450.75"` → `-45075`) and rejects non-zero sub-cent precision (`"10.125"`) and extreme amounts (`> 10^13`) with `StatementImportError('INVALID_AMOUNT')`. |
| **INV-505** | Formula Injection & XXE Immunity | `sanitizeImportDescription` neutralizes all leading `=`, `+`, `-`, `@`, `\t`, `\r` formula chains (`CWE-1236`), and `parseOfxStatement` rejects any `<!DOCTYPE` / `<!ENTITY` payload with `UNSAFE_IMPORT_PAYLOAD` while parsing 512 KB pathological inputs linearly without ReDoS stall. |
| **INV-506** | Deterministic Deduplication with Same-Day Multiplicity | Two identical same-day CSV transactions receive distinct fingerprints (`occurrenceIndex = 0` vs `1`) and both import on upload #1; re-uploading the exact same file flags BOTH as `is_duplicate: true` and skips both on commit (`imported_count: 0`, `skipped_duplicates_count: 2`). OFX rows deduplicate by `(accountId, fitid)`. |
| **INV-507** | Import Double-Entry Conservation | Committing `K` non-duplicate rows creates exactly `K` balanced 2-leg `ledger_transactions` (`SUM(entries) === 0`, zero `0`-cent entries), changes `target_account_id` (`ASSET`) balance by exact `total_inflow_cents - total_outflow_cents`, and preserves Workspace Trial Balance (`SUM = 0`). |
| **INV-508** | Commit Idempotency & Append-Only Batches | Replaying `POST /api/v1/imports/commit` with identical `(workspace_id, owner_user_id, Idempotency-Key)` and payload returns `200 OK` (`Idempotency-Replayed: true`) with `0` extra ledger rows; differing payload returns `409 IDEMPOTENCY_KEY_CONFLICT`. `UPDATE`/`DELETE` on `statement_import_batches` and `imported_statement_rows` fail at DB trigger and `qg_app` privilege layers. |

---

## 3. Data Model Delta (`db/migrations/006_phase2_family_and_imports.sql`)

### 3.1 Strictly Additive ER Additions

```mermaid
erDiagram
    workspaces ||--o{ workspace_invitations : issues
    users ||--o{ workspace_invitations : invites
    workspaces ||--o{ statement_import_batches : records
    accounts ||--o{ statement_import_batches : targets_asset
    statement_import_batches ||--o{ imported_statement_rows : contains
    ledger_transactions ||--o| imported_statement_rows : posts_entry

    workspace_invitations {
        uuid id PK
        uuid workspace_id FK
        uuid invited_by_user_id FK
        text invitee_email
        text role
        char64 token_hash UK
        text status
        timestamptz expires_at
        uuid accepted_by_user_id FK
        timestamptz accepted_at
        timestamptz revoked_at
        timestamptz created_at
    }

    statement_import_batches {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        uuid target_account_id FK
        text idempotency_key UK
        char64 request_hash
        text format
        text filename
        text visibility
        integer imported_count
        integer skipped_duplicates_count
        bigint total_inflow_cents
        bigint total_outflow_cents
        timestamptz created_at
    }

    imported_statement_rows {
        uuid id PK
        uuid workspace_id FK
        uuid batch_id FK
        uuid target_account_id FK
        uuid ledger_transaction_id UK,FK
        char64 external_fingerprint UK
        date effective_date
        bigint amount_cents
        text description
        timestamptz created_at
    }
```

### 3.2 Exact PostgreSQL 16 Migration Blueprint (`db/migrations/006_phase2_family_and_imports.sql`)

```sql
-- QG Financeiro — Phase 2 Strictly Additive Migration (Family Invites & Hardened Statement Imports)
-- Depends on: 001_initial_schema.sql .. 005_user_preferences_and_profile.sql
-- Security hardening:
--   * All trigger functions pin `SET search_path = pg_catalog, public` and qualify `public.*` (QG-SEC-017)
--   * Append-only `statement_import_batches` & `imported_statement_rows`: SELECT/INSERT ONLY for `qg_app`
--     + immutability triggers reusing `public.fn_prevent_ledger_mutation()` (NEVER lock with FOR UPDATE)
--   * `workspace_invitations`: stores ONLY SHA-256 `token_hash CHAR(64)`, SELECT/INSERT/UPDATE for `qg_app`

-- ============================================================================
-- 1. WORKSPACE INVITATIONS (FAMILY WORKSPACES ONLY — HASHED CSPRNG TOKENS)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.workspace_invitations (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  invited_by_user_id   UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  invitee_email        TEXT NOT NULL CHECK (
                         invitee_email = lower(trim(invitee_email))
                         AND char_length(invitee_email) BETWEEN 3 AND 254
                       ),
  role                 TEXT NOT NULL CHECK (role IN ('PARTNER', 'VIEWER')),
  token_hash           CHAR(64) NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  status               TEXT NOT NULL DEFAULT 'PENDING' CHECK (
                         status IN ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED')
                       ),
  expires_at           TIMESTAMPTZ NOT NULL,
  accepted_by_user_id  UUID NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  accepted_at          TIMESTAMPTZ NULL,
  revoked_at           TIMESTAMPTZ NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_workspace_invitations_token_hash UNIQUE (token_hash)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_invitations_pending_email
  ON public.workspace_invitations (workspace_id, lower(invitee_email))
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_workspace_invitations_workspace_created
  ON public.workspace_invitations (workspace_id, created_at DESC);

-- Enforce that invitations can ONLY be created for FAMILY workspaces (QG-SEC-017 search_path pinned)
CREATE OR REPLACE FUNCTION public.fn_validate_workspace_invitation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ws_type TEXT;
BEGIN
  SELECT type
    INTO v_ws_type
    FROM public.workspaces
   WHERE id = NEW.workspace_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace % not found', NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_ws_type <> 'FAMILY' THEN
    RAISE EXCEPTION 'invitations are only allowed for FAMILY workspaces (workspace % is %)',
      NEW.workspace_id, v_ws_type
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_workspace_invitations_validate ON public.workspace_invitations;

CREATE TRIGGER trg_workspace_invitations_validate
  BEFORE INSERT ON public.workspace_invitations
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_workspace_invitation();

-- ============================================================================
-- 2. STATEMENT IMPORT BATCHES & ROWS (APPEND-ONLY + DEDUPLICATION)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.statement_import_batches (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id              UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  owner_user_id             UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  target_account_id         UUID NOT NULL,
  idempotency_key           TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash              CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  format                    TEXT NOT NULL CHECK (format IN ('CSV', 'OFX')),
  filename                  TEXT NOT NULL CHECK (char_length(trim(filename)) BETWEEN 1 AND 120),
  visibility                TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  imported_count            INTEGER NOT NULL DEFAULT 0 CHECK (imported_count BETWEEN 0 AND 500),
  skipped_duplicates_count  INTEGER NOT NULL DEFAULT 0 CHECK (skipped_duplicates_count BETWEEN 0 AND 500),
  total_inflow_cents        BIGINT NOT NULL DEFAULT 0 CHECK (total_inflow_cents >= 0),
  total_outflow_cents       BIGINT NOT NULL DEFAULT 0 CHECK (total_outflow_cents >= 0),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_statement_import_batches_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_statement_import_batches_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_statement_import_batches_account_workspace
    FOREIGN KEY (target_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_statement_import_batches_workspace_created
  ON public.statement_import_batches (workspace_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_statement_import_batches_immutable ON public.statement_import_batches;

CREATE TRIGGER trg_statement_import_batches_immutable
  BEFORE UPDATE OR DELETE ON public.statement_import_batches
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

CREATE TABLE IF NOT EXISTS public.imported_statement_rows (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  batch_id               UUID NOT NULL,
  target_account_id      UUID NOT NULL,
  ledger_transaction_id  UUID NOT NULL,
  external_fingerprint   CHAR(64) NOT NULL CHECK (external_fingerprint ~ '^[0-9a-f]{64}$'),
  effective_date         DATE NOT NULL CHECK (effective_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  amount_cents           BIGINT NOT NULL CHECK (amount_cents <> 0 AND abs(amount_cents) <= 10000000000000),
  description            TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 200),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_imported_statement_rows_ledger_tx UNIQUE (ledger_transaction_id),
  CONSTRAINT uq_imported_statement_rows_dedup UNIQUE (workspace_id, target_account_id, external_fingerprint),
  CONSTRAINT fk_imported_statement_rows_batch_workspace
    FOREIGN KEY (batch_id, workspace_id)
    REFERENCES public.statement_import_batches (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_imported_statement_rows_account_workspace
    FOREIGN KEY (target_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_imported_statement_rows_tx_workspace
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_imported_statement_rows_batch
  ON public.imported_statement_rows (batch_id, created_at ASC);

DROP TRIGGER IF EXISTS trg_imported_statement_rows_immutable ON public.imported_statement_rows;

CREATE TRIGGER trg_imported_statement_rows_immutable
  BEFORE UPDATE OR DELETE ON public.imported_statement_rows
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- ============================================================================
-- 3. EXTEND SECURITY AUDIT LOGS ACTION ENUM (DYNAMIC CONSTRAINT REPLACEMENT)
-- ============================================================================

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_attribute a
        ON a.attrelid = c.conrelid
       AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'public.security_audit_logs'::regclass
       AND c.contype = 'c'
       AND a.attname = 'action'
       AND c.conname <> 'chk_security_audit_logs_action'
  LOOP
    EXECUTE format('ALTER TABLE public.security_audit_logs DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_security_audit_logs_action'
       AND conrelid = 'public.security_audit_logs'::regclass
  ) THEN
    ALTER TABLE public.security_audit_logs DROP CONSTRAINT chk_security_audit_logs_action;
  END IF;

  ALTER TABLE public.security_audit_logs
    ADD CONSTRAINT chk_security_audit_logs_action
    CHECK (
      action IN (
        'PROFILE_UPDATED',
        'PREFERENCES_UPDATED',
        'PASSWORD_CHANGED',
        'LOGOUT',
        'WORKSPACE_CREATED',
        'WORKSPACE_INVITE_CREATED',
        'WORKSPACE_INVITE_REVOKED',
        'WORKSPACE_INVITE_ACCEPTED',
        'WORKSPACE_MEMBER_UPDATED',
        'WORKSPACE_MEMBER_REVOKED',
        'STATEMENT_IMPORTED'
      )
    );
END
$$;

-- ============================================================================
-- 4. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.workspace_invitations TO qg_app;
    -- Append-only import ledger records: SELECT & INSERT ONLY (zero UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON TABLE
      public.statement_import_batches,
      public.imported_statement_rows
    TO qg_app;
  END IF;
END
$$;
```

---

## 4. API Contract (11 Additive Phase 2 Endpoints + UI Map)

All endpoints require `Authorization: Bearer <access_token>` (canonical HS256 + live `users.token_version`), return `Cache-Control: no-store` / `Pragma: no-cache`, use strict `snake_case` JSON, and enforce Zod `.strict()` schemas.

### 4.1 Family Workspaces, Invites & Members Endpoint Matrix

| Method | Path | Role & Rate Limit | Audit Action | Success |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/workspaces` | Any authenticated user (`apiRateLimiter`) | `WORKSPACE_CREATED` | `201 Created` |
| `POST` | `/api/v1/workspaces/:workspaceId/invites` | `OWNER` on `FAMILY` (`10/1h` per user + IP) | `WORKSPACE_INVITE_CREATED` | `201 Created` |
| `GET` | `/api/v1/workspaces/:workspaceId/invites` | `OWNER` (`apiRateLimiter`) | None | `200 OK` |
| `DELETE` | `/api/v1/workspaces/:workspaceId/invites/:inviteId` | `OWNER` (`apiRateLimiter`) | `WORKSPACE_INVITE_REVOKED` | `200 OK` |
| `POST` | `/api/v1/workspaces/invites/accept` | Any authenticated user (**`10/15m` per user + IP**) | `WORKSPACE_INVITE_ACCEPTED` | `200 OK` |
| `GET` | `/api/v1/workspaces/:workspaceId/members` | Any active member (`OWNER`, `PARTNER`, `VIEWER`) | None | `200 OK` |
| `PATCH` | `/api/v1/workspaces/:workspaceId/members/:userId` | `OWNER` (`apiRateLimiter`) | `WORKSPACE_MEMBER_UPDATED` | `200 OK` |
| `DELETE` | `/api/v1/workspaces/:workspaceId/members/:userId` | `OWNER` OR self-leave (non-last-owner on `FAMILY`) | `WORKSPACE_MEMBER_REVOKED` | `200 OK` |

#### Key Family JSON Payloads

- **`POST /api/v1/workspaces`** → Req: `{ "name": "Casa & Família", "default_currency": "BRL" }` → Res `201`:
```json
{
  "workspace": {
    "id": "22222222-2222-4222-8222-222222222223",
    "name": "Casa & Família",
    "type": "FAMILY",
    "default_currency": "BRL",
    "role": "OWNER",
    "joined_at": "2026-03-20T10:00:00.000Z"
  }
}
```
- **`POST /api/v1/workspaces/:workspaceId/invites`** → Req: `{ "email": "partner@example.com", "role": "PARTNER", "expires_in_hours": 72 }` → Res `201` (ONLY response that returns `invite_token`!):
```json
{
  "invite": {
    "id": "i1111111-1111-4111-8111-111111111111",
    "workspace_id": "22222222-2222-4222-8222-222222222223",
    "invitee_email": "partner@example.com",
    "role": "PARTNER",
    "status": "PENDING",
    "expires_at": "2026-03-23T10:00:00.000Z",
    "created_at": "2026-03-20T10:00:00.000Z"
  },
  "invite_token": "8k9p2vR5mN1qX4zT7wL0cF3bH6yJ2uA9dE4gS8vW1xY"
}
```
  - Errors: `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND`, `409 MEMBER_ALREADY_EXISTS`, `409 INVITE_ALREADY_PENDING`, `422 PERSONAL_WORKSPACE_NO_INVITES`, `429 RATE_LIMIT_EXCEEDED` (+ `Retry-After`).
- **`GET /api/v1/workspaces/:workspaceId/invites`** → Res `200`: `{ "workspace_id": "...", "invites": [{ "id", "invitee_email", "role", "status", "invited_by_user_id", "expires_at", "created_at", "accepted_at", "revoked_at" }], "count": 1 }` (NEVER includes `token_hash` or `invite_token`).
- **`DELETE /api/v1/workspaces/:workspaceId/invites/:inviteId`** → Res `200`: `{ "id": "i1111111-1111-4111-8111-111111111111", "status": "REVOKED" }` (Errors: `403`, `404 INVITE_NOT_FOUND`, `409 INVITE_NOT_PENDING`).
- **`POST /api/v1/workspaces/invites/accept`** → Req: `{ "token": "8k9p2vR5mN1qX4zT7wL0cF3bH6yJ2uA9dE4gS8vW1xY" }` → Res `200`:
```json
{
  "workspace": {
    "id": "22222222-2222-4222-8222-222222222223",
    "name": "Casa & Família",
    "type": "FAMILY",
    "default_currency": "BRL",
    "role": "PARTNER",
    "joined_at": "2026-03-20T10:05:00.000Z"
  }
}
```
  - Errors: `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INVITE_EMAIL_MISMATCH`, `404 INVITE_NOT_FOUND`, `410 INVITE_EXPIRED`, `429 RATE_LIMIT_EXCEEDED` (+ `Retry-After`).
- **`GET /api/v1/workspaces/:workspaceId/members`** → Res `200`: `{ "workspace_id": "...", "members": [{ "user_id", "display_name", "email", "role", "joined_at" }], "count": 2 }`.
- **`PATCH /api/v1/workspaces/:workspaceId/members/:userId`** → Req: `{ "role": "VIEWER" }` → Res `200`: `{ "member": { "user_id", "display_name", "email", "role": "VIEWER", "joined_at" } }` (Errors: `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND` / `MEMBER_NOT_FOUND`, `422 LAST_OWNER_PROTECTED`).
- **`DELETE /api/v1/workspaces/:workspaceId/members/:userId`** → Res `200`: `{ "user_id": "...", "status": "REVOKED" }` (Errors: `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND` / `MEMBER_NOT_FOUND`, `422 PERSONAL_WORKSPACE_PROTECTED`, `422 LAST_OWNER_PROTECTED`).

---

### 4.2 Hardened Statement Import Endpoints

> **Express Body Parser Placement Note (`src/app.ts`):** Register `app.use('/api/v1/imports', express.json({ limit: '768kb' }))` **BEFORE** the global `app.use(express.json({ limit: '100kb' }))` so 512 KB statements encoded inside JSON succeed cleanly on `/api/v1/imports` while all other API routes remain strictly bounded to `100kb`.

| Method | Path | Role | Idempotency | Success |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/imports/preview` | `OWNER`, `PARTNER` | Stateless / read-only | `200 OK` |
| `POST` | `/api/v1/imports/commit` | `OWNER`, `PARTNER` | **Required `Idempotency-Key` header** | `201 Created` / `200 OK` (replay) |
| `GET` | `/api/v1/imports/batches` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Safe / Read | `200 OK` |

#### 4.2.1 `POST /api/v1/imports/preview`
- **Request (`.strict()`):**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "target_account_id": "33333333-3333-4333-8333-333333333333",
  "format": "CSV",
  "content": "Data;Descricao;Valor\n15/03/2026;Supermercado Central;-350,00\n16/03/2026;Salario Mensal;8.000,00"
}
```
  *(Validation: `content` string `<= 524_288` bytes; `target_account_id` must be visible non-archived `ASSET` account in `workspace_id`.)*
- **Response `200 OK`:**
```json
{
  "format": "CSV",
  "target_account_id": "33333333-3333-4333-8333-333333333333",
  "total_rows": 2,
  "duplicate_rows": 0,
  "ready_rows": 2,
  "total_inflow_cents": 800000,
  "total_outflow_cents": 35000,
  "rows": [
    {
      "external_fingerprint": "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      "effective_date": "2026-03-15",
      "amount_cents": -35000,
      "description": "Supermercado Central",
      "is_duplicate": false,
      "fitid": null
    },
    {
      "external_fingerprint": "f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5",
      "effective_date": "2026-03-16",
      "amount_cents": 800000,
      "description": "Salario Mensal",
      "is_duplicate": false,
      "fitid": null
    }
  ]
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND`, `413 PAYLOAD_TOO_LARGE`, `422 UNSAFE_IMPORT_PAYLOAD` / `422 MALFORMED_STATEMENT` / `422 EMPTY_STATEMENT` / `422 TOO_MANY_ROWS` / `422 INVALID_AMOUNT` / `422 INVALID_DATE` / `422 INVALID_ACCOUNT_TYPE` / `422 ARCHIVED_ACCOUNT`.

#### 4.2.2 `POST /api/v1/imports/commit`
- **Headers:** `Authorization: Bearer <access_token>`, `Idempotency-Key: <1..128 ASCII chars, no whitespace>` (**required**).
- **Request (`.strict()`):**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "target_account_id": "33333333-3333-4333-8333-333333333333",
  "default_income_account_id": "41111111-1111-4111-8111-111111111111",
  "default_expense_account_id": "44444444-4444-4444-8444-444444444444",
  "visibility": "PRIVATE",
  "format": "CSV",
  "filename": "extrato-marco-2026.csv",
  "rows": [
    {
      "external_fingerprint": "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      "effective_date": "2026-03-15",
      "amount_cents": -35000,
      "description": "Supermercado Central"
    },
    {
      "external_fingerprint": "f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5",
      "effective_date": "2026-03-16",
      "amount_cents": 800000,
      "description": "Salario Mensal"
    }
  ]
}
```
- **Response `201 Created`** (or `200 OK` + header `Idempotency-Replayed: true` on identical replay):
```json
{
  "batch_id": "b9999999-9999-4999-8999-999999999999",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "target_account_id": "33333333-3333-4333-8333-333333333333",
  "format": "CSV",
  "filename": "extrato-marco-2026.csv",
  "visibility": "PRIVATE",
  "imported_count": 2,
  "skipped_duplicates_count": 0,
  "total_inflow_cents": 800000,
  "total_outflow_cents": 35000,
  "created_at": "2026-03-20T10:15:00.000Z"
}
```
- **Errors:** `400 VALIDATION_ERROR` (missing `Idempotency-Key`, `rows.length` outside `1..500`, `0`-cent row, invalid fingerprint/date), `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND`, `409 IDEMPOTENCY_KEY_CONFLICT`, `422 INVALID_ACCOUNT_TYPE`, `422 CURRENCY_MISMATCH`, `422 VISIBILITY_MISMATCH`, `422 ARCHIVED_ACCOUNT`.

#### 4.2.3 `GET /api/v1/imports/batches`
- **Query Parameters:** `workspace_id` (**required** UUID), `limit` (optional `1..50`, default `20`).
- **Visibility Rule:** Returns ONLY batches in `workspace_id` where `visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = auth.userId)`, ordered by `created_at DESC, id DESC`.
- **Response `200 OK`:** `{ "workspace_id": "...", "batches": [{ "batch_id", "target_account_id", "format", "filename", "visibility", "imported_count", "skipped_duplicates_count", "total_inflow_cents", "total_outflow_cents", "created_at" }], "count": 1 }`.

---

### 4.3 Phase 2 UI Map (Parallel `ui-builder` — Light Minimalist Palette, Zero Green, 100% `pt-BR`/`en-US`, Privacy Mask Compliant)

| UI Surface (`frontend/src/`) | Primary APIs Consumed | Key UX & Privacy Requirements |
| :--- | :--- | :--- |
| **Profile Drawer (`ProfileDrawer.tsx` + `FamilyManagementModal.tsx` + `AcceptInviteModal.tsx`)** | `POST /api/v1/workspaces`, `GET/POST/DELETE /api/v1/workspaces/:id/invites`, `POST /api/v1/workspaces/invites/accept`, `GET/PATCH/DELETE /api/v1/workspaces/:id/members` | Inside Block 1 of `ProfileDrawer`: `+ Criar Espaço Família` button (inline or modal form), `Aceitar Convite` button (paste token → instant switch to joined `FAMILY` workspace), and when active workspace is `FAMILY`, `Gerenciar Família & Convites` modal showing active members list, role selector / remove (`OWNER` only) or self-leave, invite generator with one-time copyable token banner (`#FFF0E6` / `#FF5500`), and pending invites revoke list. |
| **Accounts & Ledger (`AccountsLedgerView.tsx` + `ImportStatementModal.tsx`)** | `POST /api/v1/imports/preview`, `POST /api/v1/imports/commit`, `GET /api/v1/imports/batches` | `Importar Extrato (CSV/OFX)` CTA button (hidden/disabled for `VIEWER`). Step 1: pick target `ASSET` account + drag-and-drop/file picker (`.csv`/`.ofx`, client-side `<= 512 KB` check). Step 2: preview table showing sanitized description, date, formatted integer-cent amount (honoring `PrivacyContext` Privacy Mask!), orange/slate `Duplicado` badge (`is_duplicate`), checkboxes (duplicates unchecked by default), plus default `INCOME` / `EXPENSE` account pickers and `PRIVATE`/`SHARED` selector. Step 3: atomic commit with fresh UUID v4 `Idempotency-Key` → toast summary (`imported_count` / `skipped_duplicates_count`) + instant accounts/balances/ledger refresh. |

---

## 5. Edge Cases & Failure Modes Checklist

### 5.1 Backend (`backend-engineer`)
- [ ] **Route-Scoped Body Limit Order (`src/app.ts`):** Mount `app.use('/api/v1/imports', express.json({ limit: '768kb' }))` BEFORE global `app.use(express.json({ limit: '100kb' }))` so all non-import routes keep the strict `100kb` cap.
- [ ] **Pure Statement Parser (`src/domain/statement-import.ts`):** Zero external XML/CSV libraries (zero XXE, zero prototype pollution), `O(N)` OFX scan, `BigInt` money parsing, CWE-1236 sanitization on both `/preview` and `/commit`.
- [ ] **Express Route Ordering on `/api/v1/workspaces`:** Register static path `POST /api/v1/workspaces/invites/accept` BEFORE parameterized `/:workspaceId/...` routes so `'invites'` is never matched as `:workspaceId`!
- [ ] **Lock Order & `42501` Safety:** Lock `workspaces (FOR UPDATE)` → `workspace_members (ORDER BY user_id ASC FOR UPDATE)` for member/owner mutations; lock `accounts (ORDER BY id ASC FOR UPDATE)` for import commits. NEVER lock append-only `statement_import_batches`, `imported_statement_rows`, `security_audit_logs`, `ledger_transactions`, or `ledger_entries`.
- [ ] **In-Memory Demo/Test Parity (`QG-SEC-027`):** Keep in-memory Phase 2 repo excluded from `tsconfig.build.json` and CI production `dist/` checks while matching PG behavior identically for offline Jest tests.

### 5.2 UI (`ui-builder`)
- [ ] **One-Time Invite Token UX:** Display generated `invite_token` once with a copy button and explicit note that it cannot be viewed again after closing; never persist invite tokens in `sessionStorage`/`localStorage`.
- [ ] **Client-Side File Size & Privacy Guard:** Reject files `> 512 KB` client-side before reading; mask all preview/batch inflow/outflow and row amounts when `PrivacyContext` (`hide_values`) is active (`QG-SEC-030`).
- [ ] **Zero Green & Full i18n:** Strict `#F9FAFC` / `#FFFFFF` / `#111317` / `#FF5500` palette and 100% `pt-BR` / `en-US` translation coverage for all Phase 2 screens, status pills, and error codes (`LAST_OWNER_PROTECTED`, `INVITE_EMAIL_MISMATCH`, `INVITE_EXPIRED`, `UNSAFE_IMPORT_PAYLOAD`).

### 5.3 QA (`qa-tester`)
- [ ] **Pure Parser Suite (`statement-import.ts`):** Test BRL & US/OFX money strings, sub-cent rejection (`10.125`), CWE-1236 formula chains (`=CMD`, `+=-@\tSUM`), OFX SGML v1 & XML v2, XXE (`<!DOCTYPE`, `<!ENTITY`) rejection, ReDoS timing on 512 KB input, `0`-cent row skipping, `> 500` row rejection, and same-day duplicate occurrence fingerprinting (`occurrenceIndex` 0 vs 1).
- [ ] **Family & Invites API Suite:** Create `FAMILY` workspace, invite `PARTNER`/`VIEWER`, reject invite on `PERSONAL` (`422`), reject non-owner invite (`403`), reject wrong-email acceptance (`403 INVITE_EMAIL_MISMATCH`), reject expired (`410`) and revoked (`404`) invites, accept invite + verify immediate access to `SHARED` accounts while `PRIVATE` accounts remain stealth `404`, protect last `OWNER` on demote/remove (`422`), revoke member + verify immediate `404` lockout, verify rate limits (`429` + `Retry-After`).
- [ ] **Import API & Ledger Integration Suite:** Preview CSV & OFX with duplicates, commit atomic batch + verify exact Trial Balance `SUM = 0` & account balance delta, re-upload same file + verify `skipped_duplicates_count`, replay `Idempotency-Key` (`200 Idempotency-Replayed: true` / `409` mismatch), verify `VIEWER` gets `403`, verify `SHARED` commit referencing `PRIVATE` account fails `422`, and verify DB immutability triggers on `statement_import_batches` & `imported_statement_rows`.

### 5.4 AppSec (`appsec-auditor`)
- [ ] **Invite Brute-Force, Token Leakage & Hijack:** Verify `token_hash` never appears in responses, `10/15m` accept rate limit fires `429`, and cross-email acceptance fails `403`.
- [ ] **Import Payload Attacks:** Fuzz `/preview` and `/commit` with XXE (`<!DOCTYPE`/`<!ENTITY`), `> 512 KB` / `> 768 KB` bodies (`413`), CSV formula payloads (`=cmd`), path-traversal filenames (`../../.env`), `0`-cent rows, and cross-workspace / foreign `PRIVATE` account IDs (`404`).
- [ ] **DB Least-Privilege & Trigger Search Path (`006`):** Confirm `qg_app` has `SELECT, INSERT` ONLY on `statement_import_batches` and `imported_statement_rows`, `fn_validate_workspace_invitation` pins `SET search_path = pg_catalog, public`, and all 11 audit log actions persist with 64-char `ip_hash` only.
