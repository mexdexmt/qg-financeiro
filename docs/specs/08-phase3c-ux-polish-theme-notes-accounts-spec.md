# QG Financeiro — Specification 08: Phase 3C — Official Dark Mode, Interactive Minimalist Background & Wheel-Scroll Card Deck, Dedicated Notes Editor (20k Chars + 5s Preview), and Focused Account Sub-Balloons Editing

- **Status:** Canonical (Phase 3C Kickoff — 100% Strictly Additive Parallel Execution Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` through `docs/specs/07-phase3b-cards-deck-containment-spec.md`
  - `db/migrations/001_initial_schema.sql` through `db/migrations/008_phase3b_cards_appearance_and_plans.sql`
- **Compatibility Guarantee:** Phase 3C is **100% strictly additive** — ZERO breaking changes to any existing M0–Phase 3B endpoint, table, migration, domain contract, or existing automated Jest test.

---

## Non-Negotiable Phase 3C Axioms

1. **Integer Cents Only (`account_pockets`):** Every pocket's `allocated_cents` (`>= 0`, `<= 10^13`) and optional `target_cents` (`>= 0`, `<= 10^13`) is a signed 64-bit integer (`BIGINT` in PostgreSQL). Pockets are organizational planning sub-balloons and NEVER mutate authoritative double-entry ledger balances (`ledger_transactions` / `ledger_entries` remain 100% immutable).
2. **CSP-Safe Zero-FOUC Theme Initialization:** Pre-hydration theme detection MUST live in an external static script (`/theme-init.js` served from `frontend/public/theme-init.js`) compatible with strict `script-src 'self'` CSP (zero inline `<script>` tags), guarded by `try/catch` around `localStorage.getItem('qg_theme')`.
3. **Zero-XSS Structured Document Rendering:** Long strategic notes (`format = 'document'`, up to `20_000` chars) MUST be rendered strictly via escaped React text or a safe structured AST/line parser (headings, bullets, checklists) — NEVER `dangerouslySetInnerHTML`, `innerHTML`, or raw HTML injection.
4. **Least-Privilege `qg_app` & Soft-Deletes Only:** `public.account_pockets` grants `SELECT, INSERT, UPDATE` ONLY to `qg_app` (zero `DELETE`/`TRUNCATE`). Removed pockets soft-deactivate via `is_active = false`. Never apply `FOR UPDATE` locks to append-only tables (`ledger_transactions`, `ledger_entries`, `security_audit_logs`).
5. **Brand-Coherent Dark Mode (Zero Legacy Green UI):** Both Light and Dark modes run on semantic CSS custom properties (`--bg-app`, `--bg-surface`, `--bg-elevated`, `--bg-edit-surface`, `--border-subtle`, `--text-primary`, `--text-secondary`, `--accent-primary`, `--accent-soft`). Semantic green/red exceptions remain strictly confined to ledger directional triangles (`▲ #16A34A` / `▼ #DC2626`) and user-selected card skins.

---

## 1. User Stories, Business Rules & Pure Domain Constants

### 1.1 User Theme Preference & Zero-FOUC Dark Mode

- **US-801 (Toggle Light / Dark Mode from Topbar):** As a user, I can toggle between Light Mode (default) and Official Dark Mode via a clean Sun/Moon icon button positioned immediately to the right of the topbar user avatar, with instant visual transition, zero white flash on reload, and optional backend persistence via `PATCH /api/v1/me/preferences`.

**Business Rules:**
- **BR-801 (`user_preferences.theme` Additive Sync):**
  - Default `theme` is `'light'` (both on virtual defaults before first preference write and as PostgreSQL `DEFAULT 'light'`).
  - Allowed values: `'light' | 'dark'`.
  - `GET /api/v1/me` and `GET /api/v1/me/preferences` include `theme: 'light' | 'dark'` alongside `locale`, `hide_values`, and `home_modules`.
  - `PATCH /api/v1/me/preferences` accepts optional `theme?: 'light' | 'dark'` (requiring at least one of `locale`, `hide_values`, `home_modules`, or `theme`), upserts `public.user_preferences`, writes `'PREFERENCES_UPDATED'` to `security_audit_logs`, and returns `{ locale, hide_values, home_modules, theme, updated_at }`.
- **BR-802 (CSP-Safe Zero-FOUC Strategy):**
  - `frontend/index.html` loads `<script src="/theme-init.js"></script>` in `<head>` (no inline script; preserves `script-src 'self'`).
  - `/theme-init.js` reads `localStorage.getItem('qg_theme')` inside `try/catch`; when `'dark'`, synchronously sets `document.documentElement.setAttribute('data-theme', 'dark')` and `document.documentElement.classList.add('dark')` before first paint.
  - On authenticated hydration (`GET /api/v1/me`), `ThemeContext` synchronizes `preferences.theme` with DOM attributes and `localStorage` (`qg_theme`). Clicking the Topbar toggle applies the theme optimistically, writes `qg_theme` to `localStorage`, and fires `PATCH /api/v1/me/preferences` (`{ theme }`) when authenticated (reverting with translated toast on API failure).

---

### 1.2 Extended Financial Notes (`format` & 20,000-Char Documents)

- **US-802 (Sticky Notes & Long Strategic Plan Documents):** As an `OWNER` or authorized `PARTNER`, I can author both quick sticky notes (`format = 'sticky'`) and long structured 1/5/10-year planning documents (`format = 'document'`, up to `20_000` chars with headings, bullet lists, and checklists) inside a dedicated notebook-style editor.
- **US-803 (5-Second Non-Intrusive Note Preview):** As an authorized member, I can hover over a note card for 5 seconds on desktop (or long-press for 5 seconds on mobile without triggering native context menus) to inspect an overlaid preview without leaving my current screen.

**Business Rules:**
- **BR-803 (Note Format Defaults & Validation):**
  - `NOTE_FORMATS = ['sticky', 'document'] as const`.
  - `MAX_NOTE_CONTENT_LENGTH = 20_000` (raised from `4_000` in both Zod schemas and PostgreSQL `CHECK`).
  - On `POST /api/v1/notes`: optional `format?: 'sticky' | 'document'`; when omitted, defaults to **`'document'` if `source_type === 'plan'`, else `'sticky'`**.
  - On `PATCH /api/v1/notes/:noteId`: optional `format?: 'sticky' | 'document'` alongside `title`, `content`, `category`, `note_date`, `horizon`.
  - Every serialized note DTO includes `format: 'sticky' | 'document'`.
- **BR-804 (Multi-Line Document Sanitization vs. Formula Sanitization):**
  - `content` (and `title`) MUST use `sanitizeNoteContent(raw, 20_000)`: normalizes `\r\n` → `\n`, preserves intentional `\n` newlines, `\t` tabs, Markdown headings (`#`), bullet lists (`- `), and checklists (`- [ ] ` / `- [x] `), while stripping dangerous ASCII control chars (`[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]`) and Unicode invisible/bidi format chars (`\p{Cf}`).
  - Single-line metadata fields (`category`, `account.name`, `pocket.name`, `pocket.note`) MUST use `sanitizeMetadataString()` (CWE-1236 fixed-point formula neutralization stripping leading `=`, `+`, `-`, `@`, `\t`, `\r`).

---

### 1.3 Account Sub-Balloons (`account_pockets`) & Focused Account Edit API

- **US-804 (Manage Account Details & Sub-Balloons Atomically):** As an `OWNER` or `PARTNER`, I can enter a focused blurred-backdrop edit mode on any active account I can access, edit its `name`, `subtype`, `visibility` (when permitted), and up to 20 organizational sub-balloons (`pockets`: `name`, `allocated_cents`, optional `target_cents`, optional `note`, `sort_order`), preview changes in an isolated local draft, and save atomically via `PATCH /api/v1/accounts/:accountId`.

**Business Rules:**
- **BR-805 (Pocket Bounds & Uniqueness):**
  - `MAX_ACCOUNT_POCKETS = 20` active pockets per account (`pockets.length` in `0..20`).
  - Each pocket item:
    - `id?`: optional UUID; when provided, MUST reference an existing pocket belonging to `(accountId, workspaceId)` (else `404 POCKET_NOT_FOUND`); duplicate `id`s inside one request return `400 VALIDATION_ERROR`.
    - `name`: sanitized via `sanitizeMetadataString(raw, 80)`, required `1..80` chars; case-insensitive unique among active pockets of that account (`422 DUPLICATE_POCKET_NAME`).
    - `allocated_cents`: safe integer in `[0, 10_000_000_000_000]` (default `0`).
    - `target_cents`: `null` or safe integer in `[0, 10_000_000_000_000]` (default `null`).
    - `note`: `null` or sanitized via `sanitizeMetadataString(raw, 280)` (`1..280` chars, default `null`).
    - `sort_order`: optional integer in `[0, 100]` (defaults to 0-based array index).
- **BR-806 (Atomic `PATCH /api/v1/accounts/:accountId` Execution Order & Guards):**
  Inside ONE `withTransaction`:
  1. Load `public.accounts` by `accountId` with `FOR UPDATE` (never locking append-only ledger tables!) + active `workspace_members` row for `auth.userId`.
  2. If account not found, caller not an `ACTIVE` member of `account.workspace_id`, OR (`account.visibility === 'PRIVATE'` AND `account.owner_user_id !== auth.userId`) → stealth **`404 ACCOUNT_NOT_FOUND`**.
  3. If `membership.role === 'VIEWER'` → **`403 INSUFFICIENT_ROLE`**.
  4. If `account.is_archived === true` → **`422 ARCHIVED_ACCOUNT`**.
  5. **Visibility Mutation Guard (aligned with `002_m1_security_hardening.sql`):**
     - Consistent with `POST /api/v1/accounts`, `visibility` accepts `'PRIVATE' | 'SHARED'`.
     - If `body.visibility !== undefined && body.visibility !== account.visibility`:
       - If any `public.ledger_entries` exist for `accountId` → **`422 ACCOUNT_VISIBILITY_LOCKED`** (matching DB trigger `trg_accounts_guard_credit_card_type`).
       - If changing `'SHARED'` → `'PRIVATE'` while linked to a `'SHARED'` `credit_cards`, `'SHARED'` active `allocation_buckets`, or `'SHARED'` active `savings_goals` row → **`422 VISIBILITY_MISMATCH`**.
  6. Update `public.accounts` (`name`, `subtype`, `visibility`, `updated_at = now()`), mapping unique-name `23505` cleanly to **`409 ACCOUNT_NAME_CONFLICT`**.
  7. When `body.pockets` is supplied:
     - First validate all supplied pocket `id`s belong to `(accountId, workspaceId)` and validate unique normalized pocket names.
     - **Soft-deactivate omitted pockets FIRST** (`UPDATE public.account_pockets SET is_active = false, updated_at = now() WHERE account_id = $1 AND workspace_id = $2 AND is_active = true AND NOT (id = ANY($keptIds))`) so the partial unique name index never collides when replacing/re-creating a pocket with the same name!
     - Update existing `id` pockets in place (`is_active = true`, updated fields) and `INSERT` new pockets (without `id`).
  8. Append `'ACCOUNT_UPDATED'` (with `ip_hash`) to `public.security_audit_logs`.
  9. Return `200 OK` with full updated account DTO including sorted active `pockets[]` (`sort_order ASC, created_at ASC, id ASC`).
- **BR-807 (Additive `GET /api/v1/accounts` & `POST /api/v1/accounts` Enrichment):**
  - `GET /api/v1/accounts` enriches every account object with `pockets: AccountPocketDto[]` (sorted by `sort_order ASC, created_at ASC, id ASC`; `[]` when none exist).
  - `POST /api/v1/accounts` returns `pockets: []` additively. All 10 existing account fields remain identical (100% backward-compatible).

---

### 1.4 Shared Phase 3C Constants (`src/domain/account-pockets.ts` / Shared Contract)

```ts
export const USER_THEMES = ['light', 'dark'] as const;
export type UserTheme = (typeof USER_THEMES)[number];

export const NOTE_FORMATS = ['sticky', 'document'] as const;
export type NoteFormat = (typeof NOTE_FORMATS)[number];

export const MAX_NOTE_CONTENT_LENGTH = 20_000 as const;
export const MAX_ACCOUNT_POCKETS = 20 as const;
export const MAX_POCKET_NAME_LENGTH = 80 as const;
export const MAX_POCKET_NOTE_LENGTH = 280 as const;
export const MAX_POCKET_SORT_ORDER = 100 as const;
export const MAX_POCKET_CENTS = 10_000_000_000_000 as const; // R$ 100 billion

// Frontend UX Timing & Physics Constants (shared contract for ui-builder & qa-tester)
export const NOTE_PREVIEW_DELAY_MS = 5_000 as const;
export const NOTE_PREVIEW_INDICATOR_DELAY_MS = 1_000 as const;
export const WHEEL_DELTA_THRESHOLD = 30 as const;
export const CARD_DECK_LOCK_DURATION_MS = 550 as const;
```

---

## 2. Financial & Security Invariants (Executable Assertions for `qa-tester`)

| ID | Domain | Mathematical / System Assertion |
| :--- | :--- | :--- |
| **INV-801** | Theme Preference Backward Compatibility | Fresh users without a `user_preferences` row receive `theme: 'light'` from `GET /api/v1/me` and `GET /api/v1/me/preferences`. `PATCH /api/v1/me/preferences` with `{ theme: 'dark' }` persists across reloads while preserving existing `locale`, `hide_values`, and `home_modules`, and rejects invalid theme values (`400`). |
| **INV-802** | Extended Note Format & 20,000-Char Bounds | `POST /api/v1/notes` defaults `format` to `'document'` when `source_type === 'plan'` and `'sticky'` otherwise; accepts structured multi-line markdown content up to `20_000` chars (preserving `\n`, `\t`, `#`, `- `, `- [ ] `); strips ASCII control chars and `\p{Cf}` bidi chars; rejects `> 20_000` chars with `400 VALIDATION_ERROR`. |
| **INV-803** | Account Pockets Bounds & Ledger Non-Mutation | `PATCH /api/v1/accounts/:accountId` enforces `0..20` active pockets, safe-integer `allocated_cents >= 0`, `target_cents === null || >= 0`, case-insensitive unique active pocket names (`422 DUPLICATE_POCKET_NAME`), CWE-1236 sanitization on names/notes, and NEVER alters `ledger_entries` or `GET /api/v1/accounts/:accountId/balance`. |
| **INV-804** | Atomic Pocket Soft-Delete & Rename Swap | Omitting an existing pocket from `PATCH /api/v1/accounts/:accountId` sets `is_active = false` (zero `DELETE` SQL statements), preserves existing `id`s for retained pockets, and cleanly supports replacing/swapping pocket names in a single atomic transaction without false `23505` collisions. |
| **INV-805** | Account Edit RBAC, Stealth Isolation & Visibility Lock | `VIEWER` receives `403 INSUFFICIENT_ROLE`; non-members and other members targeting a foreign `PRIVATE` account receive stealth `404 ACCOUNT_NOT_FOUND`; archived accounts return `422 ARCHIVED_ACCOUNT`; mutating `visibility` on an account with existing `ledger_entries` returns `422 ACCOUNT_VISIBILITY_LOCKED`; cross-account pocket `id` returns `404 POCKET_NOT_FOUND`. |
| **INV-806** | Migration `009` Least-Privilege & Audit Trail | `qg_app` has `SELECT, INSERT, UPDATE` ONLY on `public.account_pockets` (zero `DELETE`/`TRUNCATE`); `PATCH /api/v1/accounts/:accountId` records `'ACCOUNT_UPDATED'` with 64-hex `ip_hash` in append-only `public.security_audit_logs`. |

---

## 3. Data Model Delta (`db/migrations/009_phase3c_theme_notes_format_and_account_pockets.sql`)

### 3.1 Strictly Additive ER Additions

```mermaid
erDiagram
    accounts ||--o{ account_pockets : organizes_sub_balloons

    account_pockets {
        uuid id PK
        uuid account_id FK
        uuid workspace_id FK
        text name
        bigint allocated_cents
        bigint target_cents
        text note
        integer sort_order
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
    }
```

### 3.2 Exact PostgreSQL 16 Migration Blueprint (`db/migrations/009_phase3c_theme_notes_format_and_account_pockets.sql`)

```sql
-- QG Financeiro — Phase 3C Strictly Additive Migration
-- (User Theme Preference, Financial Note Formats/20k Content & Account Sub-Balloon Pockets)
-- Depends on: 001_initial_schema.sql .. 008_phase3b_cards_appearance_and_plans.sql
-- Security hardening:
--   * Zero alterations to immutable double-entry ledger tables
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE only on `public.account_pockets` (zero DELETE/TRUNCATE)

-- ============================================================================
-- 1. USER PREFERENCES: ADD theme ('light' | 'dark')
-- ============================================================================

ALTER TABLE public.user_preferences
  ADD COLUMN IF NOT EXISTS theme TEXT NOT NULL DEFAULT 'light';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_user_preferences_theme'
       AND conrelid = 'public.user_preferences'::regclass
  ) THEN
    ALTER TABLE public.user_preferences
      ADD CONSTRAINT chk_user_preferences_theme
      CHECK (theme IN ('light', 'dark'));
  END IF;
END
$$;

-- ============================================================================
-- 2. FINANCIAL NOTES: ADD format ('sticky' | 'document') & EXPAND content TO 20,000 CHARS
-- ============================================================================

ALTER TABLE public.financial_notes
  ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'sticky';

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_financial_notes_format'
       AND conrelid = 'public.financial_notes'::regclass
  ) THEN
    ALTER TABLE public.financial_notes
      ADD CONSTRAINT chk_financial_notes_format
      CHECK (format IN ('sticky', 'document'));
  END IF;

  -- Dynamically drop prior content length CHECK (4,000 chars) and widen to 20,000 chars
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_attribute a
        ON a.attrelid = c.conrelid
       AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'public.financial_notes'::regclass
       AND c.contype = 'c'
       AND a.attname = 'content'
       AND c.conname <> 'chk_financial_notes_content_length'
  LOOP
    EXECUTE format('ALTER TABLE public.financial_notes DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_financial_notes_content_length'
       AND conrelid = 'public.financial_notes'::regclass
  ) THEN
    ALTER TABLE public.financial_notes
      ADD CONSTRAINT chk_financial_notes_content_length
      CHECK (char_length(trim(content)) BETWEEN 1 AND 20000);
  END IF;
END
$$;

-- Align existing strategic plan notes cleanly to 'document' format
UPDATE public.financial_notes
   SET format = 'document'
 WHERE source_type = 'plan'
   AND format = 'sticky';

-- ============================================================================
-- 3. ACCOUNT POCKETS (SUB-BALLOONS — SOFT-DELETE, MAX 20 ACTIVE PER ACCOUNT)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.account_pockets (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       UUID NOT NULL,
  workspace_id     UUID NOT NULL,
  name             TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 80),
  allocated_cents  BIGINT NOT NULL DEFAULT 0 CHECK (
                     allocated_cents >= 0 AND allocated_cents <= 10000000000000
                   ),
  target_cents     BIGINT NULL CHECK (
                     target_cents IS NULL
                     OR (target_cents >= 0 AND target_cents <= 10000000000000)
                   ),
  note             TEXT NULL CHECK (note IS NULL OR char_length(trim(note)) BETWEEN 1 AND 280),
  sort_order       INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 100),
  is_active        BOOLEAN NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_account_pockets_account_workspace
    FOREIGN KEY (account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_account_pockets_account_name_active
  ON public.account_pockets (account_id, lower(trim(name)))
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_account_pockets_account_active_order
  ON public.account_pockets (account_id, sort_order ASC, created_at ASC)
  WHERE is_active = true;

-- ============================================================================
-- 4. EXTEND SECURITY AUDIT LOGS ACTION CHECK (ADD 'ACCOUNT_UPDATED')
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
        'STATEMENT_IMPORTED',
        'FAMILY_WIZARD_CREATED',
        'LEDGER_METADATA_UPDATED',
        'NOTE_CREATED',
        'NOTE_DELETED',
        'CARD_APPEARANCE_UPDATED',
        'CONTAINMENT_PLAN_UPDATED',
        'CREDIT_EXIT_PLAN_UPDATED',
        'ACCOUNT_UPDATED'
      )
    );
END
$$;

-- ============================================================================
-- 5. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.account_pockets TO qg_app;
  END IF;
END
$$;
```

---

## 4. API Contract (Additive Phase 3C Endpoints & Enrichments + UX Contracts)

### 4.1 Endpoint Matrix

| Method | Path | Change Type | Role | Audit Action | Success |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/me` | Additive (`preferences.theme`) | Authenticated | None | `200 OK` |
| `GET` / `PATCH` | `/api/v1/me/preferences` | Additive (`theme?: 'light' \| 'dark'`) | Authenticated | `PREFERENCES_UPDATED` | `200 OK` |
| `GET` / `POST` / `PATCH` | `/api/v1/notes(/:noteId)` | Additive (`format`, `content <= 20_000`) | Existing RBAC | Existing (`NOTE_CREATED`) | `200` / `201` |
| `GET` / `POST` | `/api/v1/accounts` | Additive (`pockets: AccountPocketDto[]`) | Existing RBAC | None | `200` / `201` |
| `PATCH` | `/api/v1/accounts/:accountId` | **New Endpoint** | `OWNER`, `PARTNER` (`VIEWER` → `403`) | `ACCOUNT_UPDATED` | `200 OK` |

---

### 4.2 Exact JSON Contracts

#### 4.2.1 `GET /api/v1/me` & `GET / PATCH /api/v1/me/preferences` (Additive `theme`)
- `PATCH /api/v1/me/preferences` Request (`.strict()`, at least 1 of `locale`, `hide_values`, `home_modules`, `theme`):
```json
{
  "theme": "dark"
}
```
- `GET / PATCH /api/v1/me/preferences` Response `200 OK`:
```json
{
  "locale": "pt-BR",
  "hide_values": false,
  "home_modules": [
    { "module_id": "wealth_hero", "visible": true, "order": 0 },
    { "module_id": "accounts_assets", "visible": true, "order": 1 },
    { "module_id": "cards_summary", "visible": true, "order": 2 },
    { "module_id": "long_term_planning", "visible": true, "order": 3 },
    { "module_id": "yield_simulator", "visible": true, "order": 4 },
    { "module_id": "recent_activity", "visible": true, "order": 5 }
  ],
  "theme": "dark",
  "updated_at": "2026-03-24T12:20:00.000Z"
}
```
  *(In `GET /api/v1/me`, `preferences` likewise includes `"theme": "light" | "dark"`.)*

#### 4.2.2 `POST / PATCH / GET /api/v1/notes` (Additive `format` & 20k `content`)
- `POST /api/v1/notes` Request (`.strict()`): accepts all Phase 3A fields plus optional `"format": "sticky" | "document"` (defaults to `'document'` when `source_type === 'plan'`, else `'sticky'`) and `"content"` up to `20_000` chars.
- `PATCH /api/v1/notes/:noteId` Request (`.strict()`): accepts optional `"format": "sticky" | "document"` alongside `title`, `content` (`<= 20_000`), `category`, `note_date`, `horizon` (at least 1 field required).
- Serialized `NoteDto` additively includes `"format": "document"`.

#### 4.2.3 `PATCH /api/v1/accounts/:accountId` (New) & `GET /api/v1/accounts` (Enriched)
- **Request (`.strict()`, at least 1 of `name`, `subtype`, `visibility`, `pockets` required):**
```json
{
  "name": "Conta Corrente Principal",
  "subtype": "CHECKING",
  "visibility": "PRIVATE",
  "pockets": [
    {
      "id": "a1111111-1111-4111-8111-111111111111",
      "name": "Impostos & IPVA",
      "allocated_cents": 150000,
      "target_cents": 300000,
      "note": "Reserva anual para IPVA e IPTU",
      "sort_order": 0
    },
    {
      "name": "Viagem Férias",
      "allocated_cents": 80000,
      "target_cents": 500000,
      "note": null,
      "sort_order": 1
    }
  ]
}
```
- **Response `200 OK` (exact same account DTO returned in `GET /api/v1/accounts` items):**
```json
{
  "id": "33333333-3333-4333-8333-333333333333",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "owner_user_id": "11111111-1111-4111-8111-111111111111",
  "name": "Conta Corrente Principal",
  "type": "ASSET",
  "subtype": "CHECKING",
  "currency": "BRL",
  "visibility": "PRIVATE",
  "is_archived": false,
  "created_at": "2026-03-15T12:01:00.000Z",
  "pockets": [
    {
      "id": "a1111111-1111-4111-8111-111111111111",
      "account_id": "33333333-3333-4333-8333-333333333333",
      "name": "Impostos & IPVA",
      "allocated_cents": 150000,
      "target_cents": 300000,
      "note": "Reserva anual para IPVA e IPTU",
      "sort_order": 0,
      "created_at": "2026-03-20T10:00:00.000Z",
      "updated_at": "2026-03-24T12:25:00.000Z"
    },
    {
      "id": "a2222222-2222-4222-8222-222222222222",
      "account_id": "33333333-3333-4333-8333-333333333333",
      "name": "Viagem Férias",
      "allocated_cents": 80000,
      "target_cents": 500000,
      "note": null,
      "sort_order": 1,
      "created_at": "2026-03-24T12:25:00.000Z",
      "updated_at": "2026-03-24T12:25:00.000Z"
    }
  ]
}
```
- **Errors:**
  - `400 VALIDATION_ERROR` (empty body, `> 20` pockets, negative/float cents, duplicate pocket `id`, invalid `subtype`/`visibility`, unknown fields like `type`, `currency`, `balance_cents`)
  - `401 UNAUTHORIZED`
  - `403 INSUFFICIENT_ROLE` (`VIEWER`)
  - `404 ACCOUNT_NOT_FOUND` (unknown, cross-workspace, or foreign `PRIVATE` account) / `404 POCKET_NOT_FOUND` (supplied pocket `id` not belonging to this account)
  - `409 ACCOUNT_NAME_CONFLICT`
  - `422 ARCHIVED_ACCOUNT` / `422 ACCOUNT_VISIBILITY_LOCKED` / `422 VISIBILITY_MISMATCH` / `422 DUPLICATE_POCKET_NAME`

---

### 4.3 Phase 3C Frontend UX, Theme, Motion & Accessibility Contracts (Parallel `ui-builder`)

#### A. Official Dark Mode Tokens & Topbar Placement
- **Semantic CSS Tokens (`frontend/src/index.css`):**

| Token | Light Mode (`:root`) | Official Dark Mode (`[data-theme="dark"]` / `.dark`) |
| :--- | :--- | :--- |
| `--bg-app` | `#F9FAFC` | `#0B0D11` |
| `--bg-surface` | `#FFFFFF` | `#13161D` |
| `--bg-elevated` | `#FFFFFF` | `#1A1E28` |
| `--bg-edit-surface` | `#E8ECF2` | `#1F2430` |
| `--bg-edit-pocket` | `#F7F8FA` | `#161A23` |
| `--border-subtle` | `#E2E8F0` | `#232834` |
| `--border-edit` | `#CBD5E1` | `#334155` |
| `--text-primary` | `#111317` | `#F3F4F6` |
| `--text-secondary` | `#64748B` | `#94A3B8` |
| `--accent-primary` | `#FF5500` | `#FF6214` |
| `--accent-soft` | `#FFF0E6` | `rgba(255, 98, 20, 0.14)` |

- **Topbar Button Order:** `[Logo QG (G adapts to #F3F4F6 in dark mode, Q stays orange)]` — `[Navigation Tabs]` — `[Avatar Trigger]` `[Light/Dark Sun-Moon Toggle immediately to the RIGHT of Avatar]` (translated `aria-label` in `pt-BR`/`en-US`, WCAG AA contrast across all views/charts/modals).

#### B. Interactive Minimalist Background & Wheel-Scroll Card Deck
- **Interactive Background (`InteractiveBackground.tsx`):**
  - Fixed non-interactive layer (`position: fixed; inset: 0; pointer-events: none; z-index: 0`), main content above (`z-index: 1`).
  - Layer 1: subtle geometric dot-grid (`opacity: 0.04`–`0.06`).
  - Layer 2: two diffuse radial halos (soft warm orange `rgba(255, 85, 0, 0.05)` + cool slate in Light; deep charcoal + soft amber `rgba(255, 98, 20, 0.07)` in Dark).
  - Desktop fine pointer (`matchMedia('(pointer: fine)')`) with `!prefers-reduced-motion`: tracks cursor via `requestAnimationFrame` lerp updating `--mouse-x`/`--mouse-y`, automatically stopping the `rAF` loop once settled (`Math.abs(target - current) < 0.1`) so idle CPU usage is 0%. Static on mobile and under `prefers-reduced-motion: reduce`.
- **Wheel-Scroll Card Deck (`CardDeck.tsx` — Home AND Cards Tab):**
  - Attach a native **non-passive** `wheel` listener (`addEventListener('wheel', handler, { passive: false })`) on the desktop deck container (`pointer: fine`) calling `event.preventDefault()` so page scroll never leaks while scrolling over the deck.
  - Anti-inertia cadence control: accumulate `deltaY` until `Math.abs(accumulatedDelta) >= WHEEL_DELTA_THRESHOLD` (`30`), trigger exactly **1 card step** (`+1` or `-1`), reset accumulator to `0`, and ignore all residual inertia `wheel` events for `CARD_DECK_LOCK_DURATION_MS` (`550ms`).
  - GPU-accelerated spring shuffle transition (equivalent to `stiffness: 260, damping: 26, mass: 0.9` via `transform`/`opacity`), degrading gracefully under `prefers-reduced-motion: reduce`. Keep arrow buttons, mobile swipe, and `ArrowLeft`/`ArrowRight` keyboard fallbacks.

#### C. Dedicated Note Editor + 5-Second Preview
- **Dedicated Note Editor Modal/View (`NoteEditorModal.tsx`):** Opens on clicking any note (especially 1/5/10-year plans); clean notebook layout with format switcher (`sticky` vs `document`), structured markdown toolbar helpers (heading, bullet list, checklist `- [ ] `), character counter (`20,000`), explicit Save button + last-updated timestamp, safe escaped React rendering (zero `dangerouslySetInnerHTML`).
- **5-Second Preview (`useLongHoverPreview` / `NotePreviewPopover.tsx`):**
  - Constants: `NOTE_PREVIEW_DELAY_MS = 5000`, `NOTE_PREVIEW_INDICATOR_DELAY_MS = 1000`.
  - After `1000ms` of continuous hover (desktop) or pointer press (mobile), show a subtle orange micro progress ring/bar (`#FF5500`) on the card corner filling smoothly to `5000ms`.
  - At `5000ms`, open overlaid preview card/sheet (full text for sticky notes; structured scrollable preview for long documents).
  - Desktop: pointer leave or `Esc` closes preview and cancels timer.
  - Mobile (`pointer: coarse` / touch): `onPointerDown` starts timer while suppressing native context menu (`onContextMenu -> preventDefault()` and `user-select: none` during hold), canceling cleanly on `pointermove` scroll (`> 10px`) or early `pointerup`.

#### D. Focused Account Edit Mode (Blurred Backdrop + Desktop vs. Mobile Exit Rules)
- Triggered by an explicit **"Editar" / "Edit"** button on each account card (pockets/sub-balloons are read-only outside edit mode).
- Elevated account container sits above a blurred translucent backdrop (`backdrop-filter: blur(8px)`):
  - Light mode container: `--bg-edit-surface` (`#E8ECF2`), inner sub-balloons `--bg-edit-pocket` (`#F7F8FA` / `#FFFFFF`) with `--border-edit` (`#CBD5E1`).
  - Dark mode container: `--bg-edit-surface` (`#1F2430`), inner sub-balloons `--bg-edit-pocket` (`#161A23`) with `--border-edit` (`#334155`).
- All edits stay strictly inside isolated local `draftState` (including live add/edit/reorder/remove preview of sub-balloons, honoring `PrivacyContext` Privacy Mask on `MoneyInput` fields!) until the user clicks **"Salvar alterações" / "Save changes"** (`PATCH /api/v1/accounts/:accountId`).
- **Device-Specific Outside-Click Exit Rule (Strict!):**
  - **Desktop (`window.matchMedia('(pointer: fine)').matches && window.innerWidth >= 768`):** clicking anywhere on the blurred external backdrop immediately exits edit mode and discards `draftState` with **NO confirmation modal**.
  - **Mobile (`!matchMedia('(pointer: fine)').matches || window.innerWidth < 768`):** clicking the blurred backdrop MUST **NOT** close edit mode; ONLY clicking the explicit **"Sair da edição" / "Cancel"** button discards `draftState` and closes edit mode.

---

## 5. Edge Cases & Failure Modes Checklist

### 5.1 Backend (`backend-engineer`)
- [ ] **Migration `009` Safety:** Idempotently add `user_preferences.theme`, `financial_notes.format`, widen `financial_notes.content` CHECK to `20_000` via dynamic `pg_constraint` lookup, create `public.account_pockets` with composite FK `(account_id, workspace_id)` and partial unique active name index, extend `security_audit_logs.action` with `'ACCOUNT_UPDATED'`, and grant `SELECT, INSERT, UPDATE` only on `account_pockets` to `qg_app`.
- [ ] **Atomic Pocket Sync Order (`PATCH /api/v1/accounts/:accountId`):** Lock `public.accounts` (`FOR UPDATE`), soft-deactivate omitted pockets (`is_active = false`) **before** updating/inserting submitted pockets so partial unique active names never collide on swap/replace; sanitize `name` and `note` via `sanitizeMetadataString()`.
- [ ] **Preserve Markdown in Notes (`src/routes/notes.ts`):** Raise Zod `content` max to `20_000`, keep `sanitizeNoteContent(raw, 20_000)` (preserving `\n`, `\t`, `#`, `- `, `- [ ] ` while stripping control/bidi chars), default `format` to `'document'` for `source_type === 'plan'`.
- [ ] **In-Memory Demo/Test Parity (`QG-SEC-027`):** Update in-memory repositories (`m1`/`m4`/`m6`) to match PostgreSQL identically for `theme`, `format`/`20_000` content, and `account_pockets` while keeping them excluded from `tsconfig.build.json` and CI production `dist/`.

### 5.2 UI (`ui-builder`)
- [ ] **Zero-FOUC CSP Compliance:** Place `/theme-init.js` in `frontend/public/theme-init.js` (zero inline `<script>` in `index.html`), reading `qg_theme` inside `try/catch`.
- [ ] **Non-Passive Wheel Listener & Cleanup:** Register `wheel` with `{ passive: false }` inside `useEffect` and clean up on unmount; ensure `rAF` cursor lerp stops automatically when settled and disables on touch / `prefers-reduced-motion`.
- [ ] **Mobile Long-Press Without Native Menu:** Suppress `contextmenu` and `user-select` only while holding a note card, and cancel the 5s timer on scroll displacement `> 10px`.
- [ ] **Strict Desktop vs. Mobile Backdrop Exit:** Evaluate `(pointer: fine) && innerWidth >= 768` at click time so resizing viewports behaves accurately; mask all pocket amounts under `PrivacyContext` (`QG-SEC-030`); keep 100% `pt-BR`/`en-US` parity and zero `dangerouslySetInnerHTML`.

### 5.3 QA (`qa-tester`)
- [ ] **Theme & Preferences Suite:** Verify default `theme: 'light'`, `PATCH /me/preferences` `{ theme: 'dark' }` persistence, invalid theme `400`, and zero regression on existing `locale`/`hide_values`/`home_modules` tests.
- [ ] **Notes Format & 20k Suite:** Verify `plan` defaults to `'document'`, `free`/`transaction`/`card` default to `'sticky'`, `20_000`-char markdown with headings/bullets/checklists persists cleanly, `20_001` chars fails `400`, control/bidi chars stripped, and `PATCH` updates `format`.
- [ ] **Account Edit & Pockets Suite:** Verify `PATCH /accounts/:id` updates `name`/`subtype`/`pockets`, preserves retained pocket `id`s, soft-deletes omitted pockets, rejects `> 20` pockets (`400`), rejects negative cents (`400`), rejects duplicate pocket names (`422`), rejects cross-account pocket `id` (`404`), blocks visibility change after ledger entries (`422 ACCOUNT_VISIBILITY_LOCKED`), blocks `VIEWER` (`403`), returns stealth `404` on foreign `PRIVATE` account, leaves ledger balances untouched, and enriches `GET /accounts` with sorted `pockets[]`.

### 5.4 AppSec (`appsec-auditor`)
- [ ] **CSP & Zero-XSS Audit:** Confirm `index.html` contains zero inline `<script>` tags, `/theme-init.js` touches only `data-theme`/`.dark` from an exact `'dark'` string check, and 20k markdown note rendering uses zero `dangerouslySetInnerHTML` or unsafe link protocols (`javascript:`).
- [ ] **Pocket BOLA & Mass Assignment:** Fuzz `PATCH /api/v1/accounts/:accountId` with foreign `pocket.id`, `type`, `currency`, `balance_cents`, `owner_user_id`, `is_archived`, and CWE-1236 formula strings (`=CMD(...)`).
- [ ] **Least-Privilege DB Audit (`009`):** Verify `qg_app` cannot `DELETE`/`TRUNCATE` `public.account_pockets`, `'ACCOUNT_UPDATED'` logs to append-only `public.security_audit_logs` with `ip_hash` only, and no `FOR UPDATE` locks touch append-only tables.
