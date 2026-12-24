# QG Financeiro — Specification 06: Phase 3A — ConfirmDeleteModal, 4-Step Family Onboarding Wizard, Unified Notes & 1/5/10-Year Plans, and Interactive Drag-and-Drop Ledger

- **Status:** Canonical (Phase 3A Kickoff — 100% Additive Parallel Execution Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` through `docs/specs/05-phase2-family-and-imports-spec.md`
  - `db/migrations/001_initial_schema.sql` through `db/migrations/006_phase2_family_and_imports.sql`
- **Compatibility Guarantee:** Phase 3A is **100% strictly additive** — ZERO breaking changes to any existing M0–Phase 2 route, table, migration, domain module, or existing automated Jest test (`317+` tests remain green untouched).

---

## Non-Negotiable Phase 3A Axioms

1. **100% Double-Entry Ledger Immutability Preserved:** Editing a transaction's description, category, counterparty, or display date NEVER mutates `public.ledger_transactions` or `public.ledger_entries`. Editable metadata lives exclusively in `public.transaction_metadata` (1-to-1 composite FK `(transaction_id, workspace_id)`). Changing monetary amounts or accounts STILL requires an explicit double-entry reversal (`POST /api/v1/transactions` with `reversal_of_transaction_id`).
2. **Integer Cents & Exact Basis Points in Family Wizard:** Starter bucket presets (`50_20_22_8`) and `custom_buckets` in `POST /api/v1/families` enforce exact `SUM(target_bps) === 10_000`; starter goals use safe-integer `target_cents` (`1..10^13`) and `monthly_contribution_cents` (`0..10^13`). Zero floats anywhere.
3. **Strict Personal vs. Family Separation & Non-Trapping Solo Exit:** Personal notes (`scope = 'personal'`) are strictly private to `author_user_id`. Exiting a `FAMILY` workspace (`DELETE /api/v1/families/:workspaceId/leave`) never touches personal data, blocks `PERSONAL` workspaces (`422 PERSONAL_WORKSPACE_PROTECTED`), blocks the last `OWNER` ONLY when other active members remain (`active_owner_count === 1 && active_total_members > 1` → `422 LAST_OWNER_PROTECTED`), and cleanly lets a sole remaining `OWNER` disconnect while auto-revoking any lingering `PENDING` invites.
4. **Least-Privilege `qg_app` & Soft-Deletes Everywhere:** `family_workspace_settings`, `transaction_metadata`, and `financial_notes` grant `SELECT, INSERT, UPDATE` only (zero `DELETE`). `DELETE /api/v1/notes/:noteId` soft-deactivates (`is_active = false`). All new PL/pgSQL trigger functions pin `SET search_path = pg_catalog, public`.
5. **Semantic Color Exception Only on Ledger Direction:** Keep the minimalist light banking palette (`#F9FAFC`, `#FFFFFF`, `#111317`, `#64748B`, `#FF5500` / `#FFF0E6`), reserving green upward triangle (`▲ #16A34A`) exclusively for ledger **inflows** and red downward triangle (`▼ #DC2626`) exclusively for ledger **outflows** (`AccountsLedgerView.tsx`).

---

## 1. User Stories, Business Rules & Pure Domain Helpers

### 1.1 4-Step Family Onboarding Wizard & Family Lifecycle

- **US-601 (Create Family via 4-Step Onboarding Wizard):** As an authenticated user, I can create a `FAMILY` workspace via `POST /api/v1/families` with sharing settings (`share_accounts`, `share_goals`, `share_notes`, `share_cards`, `members_can_edit_plans`), optional initial email invites, and optional starter shared accounts, allocation buckets (`50_20_22_8` or `custom`), initial goal, and initial 1/5/10-year plan note in ONE atomic transaction.
- **US-602 (Join Family via Invite Token):** As an authenticated user, I can accept a family invite token via `POST /api/v1/families/join` (delegating to the exact Phase 2 anti-hijack email-bound invite acceptance flow).
- **US-603 (Leave / Disconnect from Family Safely):** As a member of a `FAMILY` workspace, I can leave (`DELETE /api/v1/families/:workspaceId/leave`) via `ConfirmDeleteModal` without deleting any of my personal workspace data.

**Business Rules:**
- **BR-601 (Atomic Family Wizard Creation):** `POST /api/v1/families` runs inside ONE `withTransaction`:
  1. Creates `public.workspaces` (`type = 'FAMILY'`, `default_currency`, `created_by_user_id = auth.userId`) and `public.workspace_members` (`role = 'OWNER'`, `status = 'ACTIVE'`).
  2. Inserts `public.family_workspace_settings` with the wizard's 5 booleans.
  3. Optional `initial_setup.create_shared_accounts === true`: creates 3 starter `SHARED` accounts (`currency = default_currency`):
     - `'Conta Conjunta'` (`ASSET`, `CHECKING`, `SHARED`)
     - `'Receitas da Família'` (`INCOME`, `SALARY`, `SHARED`)
     - `'Despesas da Família'` (`EXPENSE`, `OPERATING_EXPENSE`, `SHARED`)
  4. Optional `initial_setup.bucket_preset`:
     - `'50_20_22_8'`: creates 4 `SHARED` active `allocation_buckets` summing to **10,000 bps**: `'Essenciais'` (`ESSENTIALS`, `5000`, `sort_order: 0`), `'Reserva de Emergência'` (`EMERGENCY_RESERVE`, `2000`, `sort_order: 1`), `'Investimentos'` (`FIXED_INCOME`, `2200`, `sort_order: 2`), `'Lazer & Metas'` (`GOALS`, `800`, `sort_order: 3`).
     - `'custom'`: requires `custom_buckets` (`1..20` items `{ name, target_bps }`, unique case-insensitive names, `SUM(target_bps) === 10_000` else `422 INVALID_BASIS_POINTS_SUM`), created as `SHARED` buckets (`category = 'CUSTOM'`).
     - `'none'` or omitted: creates 0 buckets.
  5. Optional `initial_setup.initial_goal`: creates 1 `SHARED` `savings_goals` row (`currency = default_currency`).
  6. Optional `initial_setup.initial_plan_note`: creates 1 `financial_notes` row (`scope = 'family'`, `source_type = 'plan'`, `horizon`, `title`, `content`, `note_date = current UTC YYYY-MM-DD`).
  7. Optional `initial_invites` (`0..10` items `{ email, role: 'PARTNER' | 'VIEWER', expires_in_hours?: 1..168 }`): deduplicated/rejected on duplicate email (`400 VALIDATION_ERROR`), rejects creator's own email (`422 SELF_INVITE_FORBIDDEN`), generates 32-byte CSPRNG `base64url` tokens storing ONLY SHA-256 `token_hash` in `public.workspace_invitations`, and returns one-time `invite_token` strings ONLY in the `201` response.
  8. Appends `'FAMILY_WIZARD_CREATED'` to `public.security_audit_logs`.
- **BR-602 (Solo-Owner Non-Trapping Leave Rule):** On `DELETE /api/v1/families/:workspaceId/leave`:
  - Lock `workspaces (FOR UPDATE)` → `workspace_members (ORDER BY user_id ASC FOR UPDATE)`.
  - Non-member → stealth `404 WORKSPACE_NOT_FOUND`.
  - `workspace.type === 'PERSONAL'` → `422 PERSONAL_WORKSPACE_PROTECTED`.
  - Count `active_total_members` and `active_owner_count`:
    - If `caller.role === 'OWNER'` AND `active_owner_count === 1` AND `active_total_members > 1` → **`422 LAST_OWNER_PROTECTED`** (must transfer ownership or remove remaining members first).
    - If `caller.role === 'OWNER'` AND `active_owner_count === 1` AND `active_total_members === 1` (sole member exiting Family mode) → **ALLOWED**: soft-revoke caller (`status = 'REVOKED'`) AND atomically revoke all lingering `PENDING` rows in `public.workspace_invitations` for `workspaceId` (`status = 'REVOKED', revoked_at = now()`) so the abandoned workspace cannot later be joined without an owner.
  - Appends `'WORKSPACE_MEMBER_REVOKED'` to `public.security_audit_logs`.
  - *(Note: Existing Phase 2 `DELETE /api/v1/workspaces/:workspaceId/members/:userId` remains 100% unchanged to preserve backward compatibility with all Phase 2 tests.)*

---

### 1.2 Interactive Ledger Metadata & Direction Classification

- **US-604 (Edit Transaction Metadata & Drag-and-Drop Categorization):** As an `OWNER` or `PARTNER`, I can update a transaction's display `description`, `category`, `counterparty`, or `effective_date` via `PATCH /api/v1/control/ledger/:transactionId/metadata` (including via drag-and-drop onto category dropzones) without altering immutable accounting entries.
- **US-605 (Transaction Detail Drawer with Synced Notes):** As an authorized member, I can click any ledger transaction to view its origin account, destination/counterparty, category metadata, and attached notes (`source_type = 'transaction'`, `source_id = transaction.id`), which immediately appear in the **Notes & Plans** tab.

**Business Rules:**
- **BR-603 (Immutability Preserved via Sidecar Table):** `PATCH /api/v1/control/ledger/:transactionId/metadata` upserts ONLY `public.transaction_metadata`. Original `ledger_transactions.description` and `ledger_transactions.effective_date` remain untouched; `GET /api/v1/transactions` returns both original fields AND additive metadata fields (`custom_description`, `category`, `counterparty`, `custom_date`, `notes_count`, `direction`).
- **BR-604 (Sanitization on Metadata Writes):** All non-null string fields (`description`, `category`, `counterparty`) MUST be sanitized via `sanitizeImportDescription()` (stripping control chars and leading CSV formula triggers `= + - @ \t \r`) before persisting. Clearing a field to `null` removes the custom override cleanly.
- **BR-605 (Deterministic Direction Derivation):** Derived purely from entry account types and signs (see §1.4 `deriveTransactionDirection`): `'inflow'` (green ▲ `#16A34A`), `'outflow'` (red ▼ `#DC2626`), or `'transfer'` (neutral slate).

---

### 1.3 Unified Notes, 1/5/10-Year Plans & Multi-Faceted Search

- **US-606 (1 / 5 / 10-Year Strategic Plans):** As an `OWNER` or authorized `PARTNER`, I can create, edit, and review strategic financial plan notes across three horizons (`1y`, `5y`, `10y`) in either `personal` or `family` scope.
- **US-607 (Unified Multi-Faceted Notes Center):** As an authorized member, I can search and filter all my accessible notes (`free`, `plan`, `transaction`, `card`) across my `PERSONAL` and active `FAMILY` workspaces using combinable Amazon/Mercado Livre-style facets (`scope`, `account`, `year`, `month`, `category`, `source_type`, `horizon`) with live per-facet counts and instant text search (`q`).

**Business Rules:**
- **BR-606 (Strict Note Visibility Universe):** A note `n` in `public.financial_notes` is visible to `auth.userId` if and only if ALL hold:
  1. `n.is_active === true` AND `auth.userId` is an `ACTIVE` member of `n.workspace_id`.
  2. If `n.scope === 'personal'`: `n.author_user_id === auth.userId` (strictly private — never visible to other household members).
  3. If `n.scope === 'family'`: `workspace.type === 'FAMILY'` AND (`family_workspace_settings.share_notes !== false` OR `n.author_user_id === auth.userId`).
  4. Any linked `n.account_id`, transaction (`source_type = 'transaction'`), or card (`source_type = 'card'`) is itself visible to `auth.userId` (never leaks foreign `PRIVATE` accounts/transactions/cards).
- **BR-607 (Plan & Source Integrity):**
  - `source_type === 'plan'` REQUIRES `horizon IN ('1y', '5y', '10y')` and `source_id === null`.
  - `source_type === 'free'` REQUIRES `horizon === null` and `source_id === null`.
  - `source_type IN ('transaction', 'card')` REQUIRES `horizon === null` and a valid visible `source_id` in `workspace_id`.
  - `scope === 'family'` REQUIRES `workspace.type === 'FAMILY'` (else `422 INVALID_NOTE_SCOPE`).
- **BR-608 (`members_can_edit_plans` Governance):** When creating or editing a `family`-scoped `plan` note (`scope === 'family' && source_type === 'plan'`), an `OWNER` is always allowed; a `PARTNER` is allowed iff `family_workspace_settings.members_can_edit_plans === true` (else `403 PLAN_EDITING_RESTRICTED`); a `VIEWER` always receives `403 INSUFFICIENT_ROLE`. For non-plan `family` notes, `PATCH`/`DELETE` is allowed for `author_user_id === auth.userId` or workspace `OWNER`.
- **BR-609 (Self-Excluding Multi-Faceted Counts):** On `GET /api/v1/notes`:
  - `items` and `total` apply ALL query filters (`scope`, `account_id`, `year`, `month`, `category`, `source_type`, `horizon`, `source_id`, `q`).
  - Each facet `k` in `facets` computes counts over the visible universe filtered by **all active filters EXCEPT facet `k` itself** (keeping `q` and `source_id` applied), so users can switch values within an active facet while seeing exact dynamically narrowed counts in every other facet.

---

### 1.4 Pure Domain Helpers Contract (`src/domain/notes-facets.ts`)

> **Contract Lock:** Binding for **Agent 2 (`backend-engineer`)** and **Agent 4 (`qa-tester`)**. Zero DB/Express dependencies; shared identically by PostgreSQL and in-memory repositories.

```ts
export type NoteScope = 'personal' | 'family';
export type NoteSourceType = 'free' | 'plan' | 'transaction' | 'card';
export type NoteHorizon = '1y' | '5y' | '10y';
export type LedgerDirection = 'inflow' | 'outflow' | 'transfer';

export const FAMILY_PRESET_50_20_22_8 = [
  { name: 'Essenciais', category: 'ESSENTIALS', targetBps: 5000, sortOrder: 0 },
  { name: 'Reserva de Emergência', category: 'EMERGENCY_RESERVE', targetBps: 2000, sortOrder: 1 },
  { name: 'Investimentos', category: 'FIXED_INCOME', targetBps: 2200, sortOrder: 2 },
  { name: 'Lazer & Metas', category: 'GOALS', targetBps: 800, sortOrder: 3 },
] as const;

export interface DirectionEntryInput {
  accountType: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
  amountCents: number;
}

/**
 * Pure deterministic ledger direction classifier:
 *   1. INCOME present & no EXPENSE: SUM(INCOME) < 0 -> 'inflow', else 'outflow' (reversal)
 *   2. EXPENSE present & no INCOME: SUM(EXPENSE) > 0 -> 'outflow', else 'inflow' (refund/reversal)
 *   3. ASSET + LIABILITY only (card payment) or multi-ASSET transfer -> 'transfer'
 *   4. Otherwise: pure ASSET inflows (net > 0, no negative ASSET) -> 'inflow';
 *      pure ASSET outflows (net < 0, no positive ASSET) -> 'outflow'; else 'transfer'.
 */
export function deriveTransactionDirection(entries: readonly DirectionEntryInput[]): LedgerDirection;

export interface FacetableNote {
  id: string;
  workspaceId: string;
  scope: NoteScope;
  sourceType: NoteSourceType;
  horizon: NoteHorizon | null;
  sourceId: string | null;
  accountId: string | null;
  accountName: string | null;
  category: string | null;
  noteDate: string; // 'YYYY-MM-DD'
  title: string;
  content: string;
  createdAt: string;
}

export interface NotesFilterInput {
  scope?: 'personal' | 'family' | 'both';
  accountId?: string;
  year?: number;
  month?: number;
  category?: string;
  sourceType?: NoteSourceType;
  horizon?: NoteHorizon;
  sourceId?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface FacetValueCount<T extends string | number = string> {
  value: T;
  count: number;
}

export interface AccountFacetCount {
  id: string;
  name: string;
  count: number;
}

export interface NotesFacetsResult {
  scope: FacetValueCount<NoteScope>[];
  account: AccountFacetCount[];
  year: FacetValueCount<number>[];
  month: FacetValueCount<number>[];
  category: FacetValueCount<string>[];
  sourceType: FacetValueCount<NoteSourceType>[];
  horizon: FacetValueCount<NoteHorizon>[];
}

export interface FilteredNotesResult<T extends FacetableNote> {
  items: T[];
  total: number;
  facets: NotesFacetsResult;
}

/**
 * Applies combinable filters + self-excluding multi-faceted counting over an already
 * authorization-filtered list of visible notes. Sorts results by noteDate DESC, createdAt DESC, id DESC.
 */
export function filterAndComputeNoteFacets<T extends FacetableNote>(
  visibleNotes: readonly T[],
  filters: NotesFilterInput,
): FilteredNotesResult<T>;
```

---

## 2. Financial & Security Invariants (Executable Assertions for `qa-tester`)

| ID | Domain | Mathematical / System Assertion |
| :--- | :--- | :--- |
| **INV-601** | Family Wizard Atomicity & 10,000-BPS Integrity | `POST /api/v1/families` with `bucket_preset = '50_20_22_8'` creates 4 active `SHARED` buckets summing to `10_000` bps (`5000 + 2000 + 2200 + 800`); invalid `custom_buckets` (`sum !== 10_000`) or invalid invite rolls back the ENTIRE transaction (`0` workspaces, `0` settings, `0` invites created). |
| **INV-602** | Non-Trapping Solo Exit & Abandoned-Invite Cleanup | `DELETE /api/v1/families/:workspaceId/leave` rejects `PERSONAL` (`422`), rejects last `OWNER` when `active_total_members > 1` (`422 LAST_OWNER_PROTECTED`), succeeds when `active_total_members === 1`, revokes all lingering `PENDING` invites for that workspace, and leaves the user's `PERSONAL` workspace data 100% untouched. |
| **INV-603** | Ledger Immutability Under Metadata Edits | `PATCH /api/v1/control/ledger/:transactionId/metadata` NEVER alters `ledger_transactions.description`, `ledger_transactions.effective_date`, or `ledger_entries.amount_cents`; Workspace Trial Balance (`SUM = 0`) and account balances remain identical before and after metadata edits. |
| **INV-604** | Deterministic Direction Classification | `deriveTransactionDirection` classifies salary (`+ASSET/-INCOME`) as `'inflow'`, Pix/card expense (`+EXPENSE/-ASSET` or `+EXPENSE/-LIABILITY`) as `'outflow'`, and checking-to-savings / card statement payments as `'transfer'`. |
| **INV-605** | Note Horizon & Source Referential Integrity | `financial_notes` accepts `horizon` (`1y`/`5y`/`10y`) iff `source_type === 'plan'`, requires `source_id` iff `source_type IN ('transaction', 'card')`, and rejects `scope === 'family'` inside a `PERSONAL` workspace (`422 INVALID_NOTE_SCOPE`) at both API and DB layers. |
| **INV-606** | Self-Excluding Facet Count Accuracy | On `GET /api/v1/notes`, for every facet `k`, the sum of counts across mutually exclusive values of `k` (`scope`, `year`, `month`, `source_type`) equals the exact number of visible notes matching all filters *excluding* `k`; narrowing by `q` or another facet dynamically updates counts accurately. |
| **INV-607** | Strict Cross-Workspace & Personal Note Isolation | User B (even a `FAMILY` `OWNER`) NEVER sees User A's `scope = 'personal'` notes in `GET /api/v1/notes` (`items` or `facets`) and receives stealth `404` on `PATCH`/`DELETE` of User A's personal notes or notes from workspaces User B is not an active member of. |
| **INV-608** | `VIEWER` & `members_can_edit_plans` Governance | `VIEWER` receives `403 INSUFFICIENT_ROLE` on `PATCH /control/ledger/:id/metadata` and `POST`/`PATCH`/`DELETE /notes`. When `members_can_edit_plans === false`, a `PARTNER` receives `403 PLAN_EDITING_RESTRICTED` on `family` `plan` note create/edit while `OWNER` succeeds. |

---

## 3. Data Model Delta (`db/migrations/007_phase3a_family_notes_ledger_meta.sql`)

### 3.1 Strictly Additive ER Additions

```mermaid
erDiagram
    workspaces ||--o| family_workspace_settings : configures
    ledger_transactions ||--o| transaction_metadata : annotates
    workspaces ||--o{ financial_notes : scopes
    users ||--o{ financial_notes : authors
    accounts ||--o{ financial_notes : tags_optional

    family_workspace_settings {
        uuid workspace_id PK,FK
        boolean share_accounts
        boolean share_goals
        boolean share_notes
        boolean share_cards
        boolean members_can_edit_plans
        timestamptz updated_at
    }

    transaction_metadata {
        uuid transaction_id PK,FK
        uuid workspace_id FK
        text custom_description
        text category
        text counterparty
        date custom_date
        uuid updated_by_user_id FK
        timestamptz updated_at
    }

    financial_notes {
        uuid id PK
        uuid workspace_id FK
        uuid author_user_id FK
        text scope
        text source_type
        text horizon
        uuid source_id
        uuid account_id FK
        text category
        date note_date
        text title
        text content
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
    }
```

### 3.2 Exact PostgreSQL 16 Migration Blueprint (`db/migrations/007_phase3a_family_notes_ledger_meta.sql`)

```sql
-- QG Financeiro — Phase 3A Strictly Additive Migration
-- (Family Onboarding Settings, Ledger Metadata Sidecar & Unified Notes/Plans)
-- Depends on: 001_initial_schema.sql .. 006_phase2_family_and_imports.sql
-- Security hardening:
--   * Zero modifications to immutable ledger_transactions / ledger_entries
--   * All trigger functions pin `SET search_path = pg_catalog, public` and qualify `public.*` (QG-SEC-017)
--   * Least-privilege `qg_app`: SELECT/INSERT/UPDATE only (zero DELETE/TRUNCATE)

-- ============================================================================
-- 1. FAMILY WORKSPACE SETTINGS (1-TO-1 WITH FAMILY WORKSPACES)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.family_workspace_settings (
  workspace_id            UUID PRIMARY KEY REFERENCES public.workspaces (id) ON DELETE CASCADE,
  share_accounts          BOOLEAN NOT NULL DEFAULT true,
  share_goals             BOOLEAN NOT NULL DEFAULT true,
  share_notes             BOOLEAN NOT NULL DEFAULT true,
  share_cards             BOOLEAN NOT NULL DEFAULT true,
  members_can_edit_plans  BOOLEAN NOT NULL DEFAULT true,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.fn_validate_family_workspace_settings()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ws_type TEXT;
BEGIN
  SELECT type INTO v_ws_type FROM public.workspaces WHERE id = NEW.workspace_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace % not found', NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF v_ws_type <> 'FAMILY' THEN
    RAISE EXCEPTION 'family_workspace_settings requires a FAMILY workspace (found %)', v_ws_type
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_family_workspace_settings_validate ON public.family_workspace_settings;

CREATE TRIGGER trg_family_workspace_settings_validate
  BEFORE INSERT ON public.family_workspace_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_family_workspace_settings();

-- ============================================================================
-- 2. TRANSACTION METADATA SIDECAR (PRESERVES 100% LEDGER IMMUTABILITY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.transaction_metadata (
  transaction_id      UUID PRIMARY KEY,
  workspace_id        UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  custom_description  TEXT NULL CHECK (
                        custom_description IS NULL
                        OR char_length(trim(custom_description)) BETWEEN 1 AND 200
                      ),
  category            TEXT NULL CHECK (
                        category IS NULL
                        OR char_length(trim(category)) BETWEEN 1 AND 64
                      ),
  counterparty        TEXT NULL CHECK (
                        counterparty IS NULL
                        OR char_length(trim(counterparty)) BETWEEN 1 AND 120
                      ),
  custom_date         DATE NULL CHECK (
                        custom_date IS NULL
                        OR custom_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'
                      ),
  updated_by_user_id  UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_transaction_metadata_tx_workspace
    FOREIGN KEY (transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transaction_metadata_workspace_category
  ON public.transaction_metadata (workspace_id, category)
  WHERE category IS NOT NULL;

-- ============================================================================
-- 3. UNIFIED FINANCIAL NOTES & 1/5/10-YEAR PLANS (SOFT-DELETE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.financial_notes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  author_user_id  UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  scope           TEXT NOT NULL CHECK (scope IN ('personal', 'family')),
  source_type     TEXT NOT NULL CHECK (source_type IN ('free', 'plan', 'transaction', 'card')),
  horizon         TEXT NULL CHECK (horizon IS NULL OR horizon IN ('1y', '5y', '10y')),
  source_id       UUID NULL,
  account_id      UUID NULL,
  category        TEXT NULL CHECK (category IS NULL OR char_length(trim(category)) BETWEEN 1 AND 64),
  note_date       DATE NOT NULL CHECK (note_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  title           TEXT NOT NULL CHECK (char_length(trim(title)) BETWEEN 1 AND 140),
  content         TEXT NOT NULL CHECK (char_length(trim(content)) BETWEEN 1 AND 4000),
  is_active       BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_financial_notes_plan_horizon CHECK (
    (source_type = 'plan' AND horizon IS NOT NULL)
    OR (source_type <> 'plan' AND horizon IS NULL)
  ),
  CONSTRAINT chk_financial_notes_source_id CHECK (
    (source_type IN ('transaction', 'card') AND source_id IS NOT NULL)
    OR (source_type IN ('free', 'plan') AND source_id IS NULL)
  ),
  CONSTRAINT fk_financial_notes_account_workspace
    FOREIGN KEY (account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE SET NULL (account_id)
);

CREATE INDEX IF NOT EXISTS idx_financial_notes_workspace_scope_date
  ON public.financial_notes (workspace_id, is_active, scope, note_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_financial_notes_source
  ON public.financial_notes (source_type, source_id)
  WHERE is_active = true AND source_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_financial_notes_author_personal
  ON public.financial_notes (author_user_id, note_date DESC)
  WHERE is_active = true AND scope = 'personal';

CREATE OR REPLACE FUNCTION public.fn_validate_financial_note()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ws_type TEXT;
  v_tx      RECORD;
  v_card    RECORD;
  v_acct    RECORD;
BEGIN
  SELECT type INTO v_ws_type FROM public.workspaces WHERE id = NEW.workspace_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace % not found', NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NEW.scope = 'family' AND v_ws_type <> 'FAMILY' THEN
    RAISE EXCEPTION 'family-scoped note requires a FAMILY workspace (found %)', v_ws_type
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.is_active AND NEW.account_id IS NOT NULL THEN
    SELECT visibility, owner_user_id
      INTO v_acct
      FROM public.accounts
     WHERE id = NEW.account_id AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'account % not found in workspace %', NEW.account_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NEW.scope = 'family' AND v_acct.visibility = 'PRIVATE' THEN
      RAISE EXCEPTION 'family-scoped note cannot reference PRIVATE account %', NEW.account_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_acct.visibility = 'PRIVATE' AND v_acct.owner_user_id <> NEW.author_user_id THEN
      RAISE EXCEPTION 'cannot link note to another user''s PRIVATE account %', NEW.account_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.is_active AND NEW.source_type = 'transaction' THEN
    SELECT visibility, owner_user_id
      INTO v_tx
      FROM public.ledger_transactions
     WHERE id = NEW.source_id AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'transaction % not found in workspace %', NEW.source_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NEW.scope = 'family' AND v_tx.visibility = 'PRIVATE' THEN
      RAISE EXCEPTION 'family-scoped note cannot reference PRIVATE transaction %', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_tx.visibility = 'PRIVATE' AND v_tx.owner_user_id <> NEW.author_user_id THEN
      RAISE EXCEPTION 'cannot link note to another user''s PRIVATE transaction %', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.is_active AND NEW.source_type = 'card' THEN
    SELECT visibility, owner_user_id
      INTO v_card
      FROM public.credit_cards
     WHERE id = NEW.source_id AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'credit card % not found in workspace %', NEW.source_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NEW.scope = 'family' AND v_card.visibility = 'PRIVATE' THEN
      RAISE EXCEPTION 'family-scoped note cannot reference PRIVATE credit card %', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_card.visibility = 'PRIVATE' AND v_card.owner_user_id <> NEW.author_user_id THEN
      RAISE EXCEPTION 'cannot link note to another user''s PRIVATE credit card %', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_financial_notes_validate ON public.financial_notes;

CREATE TRIGGER trg_financial_notes_validate
  BEFORE INSERT OR UPDATE OF workspace_id, author_user_id, scope, source_type, source_id, account_id, is_active
  ON public.financial_notes
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_financial_note();

-- ============================================================================
-- 4. EXTEND SECURITY AUDIT LOGS ACTION CHECK (DYNAMIC CONSTRAINT REPLACEMENT)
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
        'NOTE_DELETED'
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
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public.family_workspace_settings,
      public.transaction_metadata,
      public.financial_notes
    TO qg_app;
  END IF;
END
$$;
```

---

## 4. API Contract (8 Additive Phase 3A Endpoints + UI Contract Map)

All endpoints require `Authorization: Bearer <access_token>` (canonical HS256 + live `users.token_version`), return `Cache-Control: no-store` / `Pragma: no-cache`, use strict `snake_case` JSON, and enforce Zod `.strict()` schemas.

### 4.1 Family Onboarding Wizard & Leave Endpoints

| Method | Path | Role & Rate Limit | Audit Action | Success |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/families` | Any authenticated user (`apiRateLimiter` + invite limiter if invites present) | `FAMILY_WIZARD_CREATED` | `201 Created` |
| `POST` | `/api/v1/families/join` | Any authenticated user (**`10/15m` per user + IP**) | `WORKSPACE_INVITE_ACCEPTED` | `200 OK` |
| `DELETE` | `/api/v1/families/:workspaceId/leave` | Active member of `FAMILY` workspace (`apiRateLimiter`) | `WORKSPACE_MEMBER_REVOKED` | `200 OK` |

- **`POST /api/v1/families` Request (`.strict()`):**
```json
{
  "name": "Família Silva",
  "default_currency": "BRL",
  "settings": {
    "share_accounts": true,
    "share_goals": true,
    "share_notes": true,
    "share_cards": true,
    "members_can_edit_plans": true
  },
  "initial_invites": [
    { "email": "partner@example.com", "role": "PARTNER" }
  ],
  "initial_setup": {
    "create_shared_accounts": true,
    "bucket_preset": "50_20_22_8",
    "initial_goal": {
      "name": "Reserva Familiar",
      "target_cents": 3000000,
      "target_date": "2027-12-31",
      "monthly_contribution_cents": 150000
    },
    "initial_plan_note": {
      "horizon": "5y",
      "title": "Plano 5 Anos da Família",
      "content": "Construir reserva de 12 meses e quitar financiamento."
    }
  }
}
```
  - **Response `201 Created`:**
```json
{
  "workspace": {
    "id": "22222222-2222-4222-8222-222222222224",
    "name": "Família Silva",
    "type": "FAMILY",
    "default_currency": "BRL",
    "role": "OWNER",
    "joined_at": "2026-03-22T10:00:00.000Z"
  },
  "settings": {
    "share_accounts": true,
    "share_goals": true,
    "share_notes": true,
    "share_cards": true,
    "members_can_edit_plans": true,
    "updated_at": "2026-03-22T10:00:00.000Z"
  },
  "invites": [
    {
      "invite": {
        "id": "i2222222-2222-4222-8222-222222222222",
        "workspace_id": "22222222-2222-4222-8222-222222222224",
        "invitee_email": "partner@example.com",
        "role": "PARTNER",
        "status": "PENDING",
        "expires_at": "2026-03-25T10:00:00.000Z",
        "created_at": "2026-03-22T10:00:00.000Z"
      },
      "invite_token": "<one-time-base64url-token>"
    }
  ],
  "starter_summary": {
    "accounts_created": 3,
    "buckets_created": 4,
    "goals_created": 1,
    "plan_notes_created": 1
  }
}
```
  - Errors: `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `422 INVALID_BASIS_POINTS_SUM`, `422 DUPLICATE_BUCKET_NAME`, `422 SELF_INVITE_FORBIDDEN`, `429 RATE_LIMIT_EXCEEDED`.

- **`POST /api/v1/families/join`:** Req `{ "token": "<20..128>" }` → Res `200` `{ "workspace": { "id", "name", "type", "default_currency", "role", "joined_at" } }` (Errors: `403 INVITE_EMAIL_MISMATCH`, `404 INVITE_NOT_FOUND`, `410 INVITE_EXPIRED`, `429 RATE_LIMIT_EXCEEDED`).
- **`DELETE /api/v1/families/:workspaceId/leave`:** Res `200` `{ "workspace_id": "...", "user_id": "...", "status": "REVOKED" }` (Errors: `404 WORKSPACE_NOT_FOUND`, `422 PERSONAL_WORKSPACE_PROTECTED`, `422 LAST_OWNER_PROTECTED`).

---

### 4.2 Interactive Ledger Metadata Endpoint (+ Additive `GET /api/v1/transactions` Enrichment)

- **`PATCH /api/v1/control/ledger/:transactionId/metadata`** (`OWNER` / `PARTNER`; `VIEWER` → `403 INSUFFICIENT_ROLE`; non-member or foreign `PRIVATE` tx → stealth `404 TRANSACTION_NOT_FOUND`):
  - **Request (`.strict()`, at least 1 key required; values nullable to clear override):**
```json
{
  "description": "Supermercado Semanal",
  "category": "Alimentação",
  "counterparty": "Mercado Central",
  "effective_date": "2026-03-16"
}
```
  - **Response `200 OK`:**
```json
{
  "transaction_id": "55555555-5555-4555-8555-555555555555",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "custom_description": "Supermercado Semanal",
  "category": "Alimentação",
  "counterparty": "Mercado Central",
  "custom_date": "2026-03-16",
  "updated_by_user_id": "11111111-1111-4111-8111-111111111111",
  "updated_at": "2026-03-16T14:00:00.000Z"
}
```
- **Additive `GET /api/v1/transactions` Fields (100% Backward-Compatible):** Each transaction object retains all 11 existing fields identically AND includes `custom_description`, `category`, `counterparty`, `custom_date`, `notes_count` (integer `>= 0`), and `direction` (`'inflow' | 'outflow' | 'transfer'`).

---

### 4.3 Unified Notes & Faceted Search Endpoints

| Method | Path | Role | Audit Action | Success |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/notes` | Any authenticated member (strict visibility universe) | None | `200 OK` |
| `POST` | `/api/v1/notes` | `OWNER`, `PARTNER` (`VIEWER` → `403`; checks `members_can_edit_plans`) | `NOTE_CREATED` | `201 Created` |
| `PATCH` | `/api/v1/notes/:noteId` | Author or `OWNER` (plan edits respect `members_can_edit_plans`; `VIEWER` → `403`) | None | `200 OK` |
| `DELETE` | `/api/v1/notes/:noteId` | Author or `OWNER` (`VIEWER` → `403`; soft-delete) | `NOTE_DELETED` | `200 OK` |

- **`GET /api/v1/notes`:**
  - Query params (`.strict()`): `workspace_id?` (UUID), `scope?: 'personal' | 'family' | 'both'` (default `'both'`), `account_id?` (UUID), `year?` (`1970..2100`), `month?` (`1..12`), `category?` (`1..64`), `source_type?: 'free' | 'plan' | 'transaction' | 'card'`, `horizon?: '1y' | '5y' | '10y'`, `source_id?` (UUID), `q?` (`1..100`), `limit?` (`1..100`, default `50`), `offset?` (`>= 0`, default `0`).
  - **Response `200 OK`:**
```json
{
  "items": [
    {
      "id": "n1111111-1111-4111-8111-111111111111",
      "workspace_id": "22222222-2222-4222-8222-222222222224",
      "author_user_id": "11111111-1111-4111-8111-111111111111",
      "author_display_name": "Primary User",
      "scope": "family",
      "source_type": "plan",
      "horizon": "5y",
      "source_id": null,
      "account_id": null,
      "account_name": null,
      "category": "Investimentos",
      "note_date": "2026-03-22",
      "title": "Plano 5 Anos da Família",
      "content": "Construir reserva de 12 meses e quitar financiamento.",
      "created_at": "2026-03-22T10:00:00.000Z",
      "updated_at": "2026-03-22T10:00:00.000Z"
    }
  ],
  "total": 1,
  "facets": {
    "scope": [{ "value": "family", "count": 1 }],
    "account": [],
    "year": [{ "value": 2026, "count": 1 }],
    "month": [{ "value": 3, "count": 1 }],
    "category": [{ "value": "Investimentos", "count": 1 }],
    "source_type": [{ "value": "plan", "count": 1 }],
    "horizon": [{ "value": "5y", "count": 1 }]
  }
}
```
- **`POST /api/v1/notes`:** Req (`.strict()`): `{ workspace_id, scope, source_type, horizon?, source_id?, account_id?, category?, note_date?, title, content }` → Res `201 Created` (`NoteDto`). Errors: `400 VALIDATION_ERROR`, `403 INSUFFICIENT_ROLE` / `403 PLAN_EDITING_RESTRICTED`, `404 WORKSPACE_NOT_FOUND` / `ACCOUNT_NOT_FOUND` / `TRANSACTION_NOT_FOUND` / `CARD_NOT_FOUND`, `422 INVALID_NOTE_SCOPE` / `422 VISIBILITY_MISMATCH`.
- **`PATCH /api/v1/notes/:noteId`:** Req (`.strict()`, at least 1 field): `{ title?, content?, category?, note_date?, horizon? }` → Res `200 OK` (`NoteDto`). Errors: `400`, `403 INSUFFICIENT_ROLE` / `403 PLAN_EDITING_RESTRICTED`, `404 NOTE_NOT_FOUND`, `422 INVALID_NOTE_HORIZON`.
- **`DELETE /api/v1/notes/:noteId`:** Soft-deactivates (`is_active = false`), Res `200 OK` `{ "id": "<uuid>", "is_active": false }` (Errors: `403 INSUFFICIENT_ROLE`, `404 NOTE_NOT_FOUND`).

---

### 4.4 Phase 3A UI Contract Map (Parallel `ui-builder`)

| Component / View (`frontend/src/`) | Primary APIs Consumed | Key UX, Accessibility & Palette Requirements |
| :--- | :--- | :--- |
| **`ConfirmDeleteModal.tsx` (Global Reusable)** | Wired into Goals, Buckets, Recurring Cashflows, Notes & Plans, Family Leave/Revoke | Centered modal, soft backdrop, subtle alert icon, clear item summary + impact warning, secondary `Cancel` + destructive `Delete` CTA, focus trap, `Esc` & backdrop close. Replaces ALL inline red delete confirmations across the app. |
| **`FamilyWizardModal.tsx` + `ProfileDrawer.tsx`** | `POST /api/v1/families`, `POST /api/v1/families/join`, `DELETE /api/v1/families/:id/leave` | 4-step orange `#FF5500` stepper (1: Identity, Invites & `members_can_edit_plans`; 2: Sharing Settings; 3: Starter Accounts, `50_20_22_8`/Custom Buckets, Initial Goal & Plan; 4: Review & Confirm → one-time copyable invite tokens). When user has no active `FAMILY` workspace, Profile Drawer shows clean empty state with **"Criar uma família"** and **"Entrar em uma família"**. Leaving a family uses `ConfirmDeleteModal` and switches back to `PERSONAL` workspace cleanly. |
| **`AccountsLedgerView.tsx` + `TransactionDetailDrawer.tsx`** | `GET /api/v1/transactions`, `PATCH /api/v1/control/ledger/:id/metadata`, `GET/POST/DELETE /api/v1/notes` | Directional triangles ONLY: green `▲ #16A34A` for `'inflow'`, red `▼ #DC2626` for `'outflow'`, neutral icon for `'transfer'`, `tabular-nums` honoring `PrivacyContext` Privacy Mask. Drag-and-drop transactions onto category dropzones (`#FFF0E6` highlight + Optimistic UI + error rollback toast) + accessible category `<select>` fallback on mobile. Clicking a row opens `TransactionDetailDrawer` showing origin account, destination/counterparty, editable metadata form, and synced transaction notes (`source_type: 'transaction'`). |
| **New Tab `Notas & Planos` (`NotesPlansView.tsx`)** | `GET/POST/PATCH/DELETE /api/v1/notes` | Top segmented scope toggle **`Individual | Família | Ambos`** (shown when user has active `FAMILY` workspace). **Upper Block:** 3 clean columns for **Curto Prazo (1 ano)**, **Médio Prazo (5 anos)**, **Longo Prazo (10 anos)** strategic plans with inline create/edit/delete (`ConfirmDeleteModal`). **Lower Block (Amazon/ML Faceted Notes Center):** Collapsible left desktop sidebar with live counts (`scope`, `account`, `year`, `month`, `category`, `source_type`, `horizon`), mobile "Filtros" drawer, removable active filter chips, instant search (`q`), "Limpar filtros" button, and source origin badges (`Plano 1/5/10a`, `Extrato`, `Cartões`, `Nota livre`). 100% translated in `pt-BR` and `en-US`. |

---

## 5. Edge Cases & Failure Modes Checklist

### 5.1 Backend (`backend-engineer`)
- [ ] **Pure Helper (`src/domain/notes-facets.ts`):** Export `FAMILY_PRESET_50_20_22_8`, `deriveTransactionDirection`, and `filterAndComputeNoteFacets` with zero external deps so PG and in-memory repos produce identical facet counts and directions.
- [ ] **Zero Breaking Changes on `GET /api/v1/transactions` & `/workspaces/*`:** Keep all 11 existing transaction fields intact (only append metadata/direction/notes_count) and keep Phase 2 `DELETE /workspaces/:id/members/:userId` behavior intact while adding `/api/v1/families/*`.
- [ ] **Atomic Wizard & Solo-Leave Invite Cleanup:** Wrap `POST /api/v1/families` in ONE `withTransaction` (any invalid bucket/invite rolls back everything); on solo-owner `DELETE /families/:id/leave`, revoke lingering `PENDING` `workspace_invitations`.
- [ ] **Route Order & Lock Order:** Mount static `POST /api/v1/families/join` before parameterized routes; lock `workspaces (FOR UPDATE)` → `workspace_members (ORDER BY user_id ASC FOR UPDATE)`; NEVER lock append-only tables (`ledger_transactions`, `security_audit_logs`).
- [ ] **In-Memory Parity (`QG-SEC-027`):** Implement Phase 3A repository methods in in-memory repository (excluded from `tsconfig.build.json` and CI production `dist/` checks) matching PG behavior identically.

### 5.2 UI (`ui-builder`)
- [ ] **Global `ConfirmDeleteModal` Replacement:** Audit every view (`Goals`, `Buckets`, `Forecast` recurring, `NotesPlansView`, `ProfileDrawer`) so ZERO inline red text delete confirmations remain.
- [ ] **Accessible Drag-and-Drop + Mobile Fallback:** Provide native HTML5 drag-and-drop (or lightweight `@dnd-kit`) with `#FFF0E6` dropzone highlight, Optimistic UI with rollback toast on `PATCH` failure, AND an accessible quick-category dropdown on mobile/keyboard.
- [ ] **Privacy Mask & Strict Palette (`QG-SEC-030`):** Mask all monetary values in `AccountsLedgerView`, `TransactionDetailDrawer`, and `FamilyWizardModal` (`MoneyInput masked={isPrivacyMasked}`); restrict green/red strictly to directional ledger triangles (`▲ #16A34A` / `▼ #DC2626`) and destructive delete buttons.
- [ ] **100% `pt-BR` / `en-US` Parity & Zero Demo Leaks (`QG-SEC-028`):** Translate all wizard steps, facet labels, horizon labels, drawer headers, and error codes; keep `frontend/dist/` free of demo strings and XSS sinks.

### 5.3 QA (`qa-tester`)
- [ ] **Domain Suite (`notes-facets.ts`):** Test `deriveTransactionDirection` across inflows, outflows, refunds/reversals, checking-to-savings, card purchases, and card payments; test `filterAndComputeNoteFacets` self-excluding multi-facet counts, `q` search, pagination, and deterministic sorting.
- [ ] **Family Wizard & Solo-Leave Suite:** Test 4-step `POST /api/v1/families` with `50_20_22_8` preset, `custom` buckets, invalid bps rollback (`422`), self-invite rejection (`422`), `POST /families/join` (`200`, `403`, `410`, `429`), `DELETE /families/:id/leave` blocking `PERSONAL` (`422`), blocking last `OWNER` when `> 1` member (`422`), allowing sole `OWNER` exit + revoking lingering pending invites.
- [ ] **Ledger Metadata & Notes API Suite:** Test `PATCH /control/ledger/:id/metadata` preserves `ledger_transactions`/`ledger_entries` immutability, neutralizes formula strings, reflects in `GET /transactions` alongside `notes_count` and `direction`; test `GET/POST/PATCH/DELETE /notes` with combined facets, `personal` vs `family` isolation, `members_can_edit_plans = false` (`403`), `VIEWER` (`403`), and soft-delete (`200 { id, is_active: false }`).

### 5.4 AppSec (`appsec-auditor`)
- [ ] **Cross-Tenant & Personal Note BOLA:** Verify a `FAMILY` `OWNER` cannot read, facet-count, edit, or delete a `PARTNER`'s `scope = 'personal'` notes (`404`), and cannot attach a `family` note to another member's `PRIVATE` account/transaction/card (`404`/`422`).
- [ ] **Metadata Formula Injection & Immutability:** Fuzz `PATCH /control/ledger/:id/metadata` and `POST /notes` with `=CMD`, SQL payloads, and mass-assignment fields (`amount_cents`, `entries`, `author_user_id`, `is_active`); confirm strict `.strict()` rejection and zero mutation of `ledger_transactions`.
- [ ] **Migration `007` Hardening Audit:** Confirm `fn_validate_family_workspace_settings` and `fn_validate_financial_note` pin `SET search_path = pg_catalog, public`, `qg_app` receives `SELECT, INSERT, UPDATE` only (zero `DELETE`), and all 15 `security_audit_logs` action codes remain append-only.
