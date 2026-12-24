# QG Financeiro — Specification 07: Phase 3B — Graphical Credit Card Skins, Stacked Card Deck, Monthly Invoices Carousel, Containment & Credit Exit Plans

- **Status:** Canonical (Phase 3B Kickoff — 100% Additive Parallel Execution Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/02-cards-installments-and-forecast-spec.md` (M2 Credit Cards, Statements & *Parcelas*)
  - `docs/specs/06-phase3a-family-notes-ledger-spec.md` (Phase 3A Unified Notes with `source_type = 'card'`)
  - `db/migrations/001_initial_schema.sql` through `db/migrations/007_phase3a_family_notes_ledger_meta.sql`
- **Compatibility Guarantee:** Phase 3B is **100% strictly additive** — ZERO breaking changes to any existing M0–Phase 3A endpoint, table, migration, domain contract, or existing automated Jest test (`339+` tests remain green untouched).

---

## Non-Negotiable Phase 3B Axioms

1. **Integer Cents & Exact Basis-Point Thresholds (Zero Floats):** All monthly ceilings, credit exit caps, committed totals, excess amounts, and utilization basis points (`0..10_000+`) use pure `BigInt` integer math (`src/domain/credit-plans.ts`). Containment `EXCEEDED` is ALWAYS decided by exact cent inequality (`monthTotalCents > ceilingCents`) so even a 1-cent breach never rounds down to `WARNING`.
2. **Strict PCI-Safe Card Data Minimization:** `credit_cards` stores ONLY an optional 4-digit visual identifier (`last_four` matching `^[0-9]{4}$`, already provisioned in `001_initial_schema.sql`) and an allowlisted visual `skin` enum. Full PANs, CVVs, PINs, and expiry dates are strictly rejected by Zod `.strict()` schemas.
3. **Express Static-Before-Param Route Ordering:** All new static card routes (`GET /invoices`, `GET/PUT /containment-plan`, `GET/PUT /credit-exit-plan`) MUST be mounted **before** parameterized `/:cardId/...` routes in `src/routes/cards.ts`.
4. **Day-1 Family Privacy & RBAC Parity:** `VIEWER` receives `403 INSUFFICIENT_ROLE` on `PATCH /:cardId/appearance`, `PUT /containment-plan`, and `PUT /credit-exit-plan`. Foreign `PRIVATE` cards, invoices, and plans are excluded from aggregations and return stealth `404`.
5. **Color Exception Scoped Strictly to Graphical Card Skins:** Surrounding app UI remains minimalist light off-white/charcoal/orange (`#F9FAFC`, `#FFFFFF`, `#111317`, `#64748B`, `#FF5500` / `#FFF0E6`), while ONLY graphical card components render user-selected card skins (`black`, `platinum`, `green`, `blue`, `qg_orange`, `graphite`, `burgundy`) and containment progress bars use the orange ramp (`#FF8533` → `#FF5500` → `#D9480F`).

---

## 1. User Stories, Business Rules & Pure Domain Math Contract

### 1.1 Graphical Card Skins & Horizontal Monthly Invoices

- **US-701 (Customize Card Visual Skin & Last 4 Digits):** As an `OWNER` or `PARTNER`, I can select a visual skin (`black`, `platinum`, `green`, `blue`, `qg_orange`, `graphite`, `burgundy`) and optional 4-digit suffix (`last_four`) via `PATCH /api/v1/cards/:cardId/appearance` so each card renders with distinct graphical identity in the Home & Cards stacked card deck.
- **US-702 (Browse Horizontal Monthly Invoices & Itemized Detail):** As an authorized workspace member (`OWNER`, `PARTNER`, `VIEWER`), I can query `GET /api/v1/cards/invoices` across a 1–12 month horizontal window (default 6 months) or a single target `month=YYYY-MM` to browse monthly invoice totals/statuses horizontally and open a detailed itemized invoice modal.
- **US-703 (Card Notes Synced with Notes & Plans):** As an authorized member, I can attach notes directly to a card via Phase 3A's existing `GET/POST/PATCH/DELETE /api/v1/notes` (`source_type: 'card'`, `source_id: cardId`), automatically surfacing in the **Notes & Plans** tab with zero duplicate notes endpoints.

**Business Rules:**
- **BR-701 (Additive Card Enrichment):** `GET /api/v1/cards` and `POST /api/v1/cards` retain 100% of existing M2 fields and additively include `skin` (default `'black'`), `last_four` (existing field, default `null`), and `monthly_ceiling_cents` (default `null`). `POST /api/v1/cards` optionally accepts `skin` and `monthly_ceiling_cents` (still 100% backward-compatible when omitted).
- **BR-702 (Card Appearance Update):** `PATCH /api/v1/cards/:cardId/appearance` accepts `.strict()` `{ skin?, last_four?: string | null }` (at least 1 key required; `last_four` strictly `^[0-9]{4}$` or `null`), verifies active workspace membership + visibility (`PRIVATE` card editable only by `owner_user_id`; `VIEWER` → `403 INSUFFICIENT_ROLE`; non-member/foreign `PRIVATE` → stealth `404 CARD_NOT_FOUND`), updates `credit_cards`, and logs `'CARD_APPEARANCE_UPDATED'` to `security_audit_logs`.
- **BR-703 (Monthly Invoices Window & Aggregate Status):** `GET /api/v1/cards/invoices` filters strictly to visible, non-archived cards in `workspace_id` (matching optional `card_id` and `currency`, default workspace `default_currency`). When `month` is supplied, returns a 1-month window for `month`; otherwise returns `months` (`1..12`, default `6`) consecutive calendar months starting at `from_month` (default current UTC `'YYYY-MM'`).
  - Per-month aggregate `status` across visible cards in that month:
    1. `per_card.length === 0 || total_cents === 0` → `'EMPTY'`
    2. Any card statement `'OVERDUE'` → `'OVERDUE'`
    3. `paid_cents === total_cents` (`remaining_cents === 0`) → `'PAID'`
    4. `paid_cents > 0` (`0 < paid_cents < total_cents`) → `'PARTIAL'`
    5. Any card statement `'CLOSED'` → `'CLOSED'`
    6. `month > currentUtcMonth` → `'FUTURE'`
    7. Otherwise → `'OPEN'`

---

### 1.2 Credit Containment Plan & Credit Exit Plan

- **US-704 (Configure Credit Containment Ceilings):** As an `OWNER` or `PARTNER`, I can configure a global monthly credit ceiling (`global_monthly_ceiling_cents`) and optional per-card monthly ceilings (`monthly_ceiling_cents`) via `PUT /api/v1/cards/containment-plan` and inspect live utilization & orange warning/exceeded alerts via `GET /api/v1/cards/containment-plan`.
- **US-705 (Configure Credit Exit Plan & Monitor Glidepath):** As an `OWNER` or `PARTNER`, I can configure a monthly credit spending cap (`monthly_credit_cap_cents`, including `0` for strict zero-credit exit) and target horizon (`target_months` `1..60`, `start_month`) via `PUT /api/v1/cards/credit-exit-plan`, and view month-by-month committed *parcelas* vs cap with didactic alerts via `GET /api/v1/cards/credit-exit-plan`.

**Business Rules:**
- **BR-704 (Plan Visibility Scope — Single Shared vs Per-User Private):**
  - Both `credit_containment_plans` and `credit_exit_plans` use the same clean dual-scope model as `allocation_buckets`:
    - `visibility = 'SHARED'`: unique per `(workspace_id, currency)` (single household plan editable by any `OWNER` or `PARTNER`).
    - `visibility = 'PRIVATE'`: unique per `(workspace_id, owner_user_id, currency)` (private to `owner_user_id`).
  - Default `visibility`: `'SHARED'` in `FAMILY` workspaces, `'PRIVATE'` in `PERSONAL` workspaces (explicit `visibility` query/body param always honored).
  - When `GET` is called with `visibility` omitted: check caller's `'PRIVATE'` plan first, else fall back to workspace `'SHARED'` plan; if neither exists, return `{ is_configured: false, plan: null, evaluation: null }`.
- **BR-705 (Atomic Containment Plan Update):** `PUT /api/v1/cards/containment-plan` runs inside ONE `withTransaction`:
  1. Upserts `public.credit_containment_plans` (`global_monthly_ceiling_cents`).
  2. For each optional item in `card_ceilings[]` (`{ card_id, monthly_ceiling_cents }`): verifies `card_id` is a visible, non-archived card in `workspace_id` matching `currency` (foreign `PRIVATE` or cross-workspace → stealth `404 CARD_NOT_FOUND`; `SHARED` plan targeting `PRIVATE` card → `422 VISIBILITY_MISMATCH`) and updates `credit_cards.monthly_ceiling_cents`.
  3. Appends `'CONTAINMENT_PLAN_UPDATED'` to `security_audit_logs`.
  4. Evaluates live `evaluateContainmentStatus()` for the requested `month` (default current UTC `'YYYY-MM'`) and returns `200 OK`.
- **BR-706 (Credit Exit Plan Evaluation Against Committed Statements):** `GET/PUT /api/v1/cards/credit-exit-plan` aggregates **committed remaining unpaid statement amounts** (`SUM(total_cents - paid_cents)` for visible non-archived cards matching `workspace_id` & `currency`, or `SUM(total_cents)` for unpaid/open/future months — specifically `total_cents - paid_cents` for all `card_statements` with `statement_month >= start_month` where `total_cents > paid_cents`) and evaluates `evaluateCreditExitPlan()` to surface exact `excess_cents`, `is_compromised`, `projected_zero_month`, and `plan_status`!

---

### 1.3 Pure Domain Math Contract (`src/domain/credit-plans.ts`)

> **Contract Lock:** Binding for **Agent 2 (`backend-engineer`)** and **Agent 4 (`qa-tester`)**. 100% pure `BigInt` integer math, zero floats, zero DB/Express/clock dependencies.

```ts
import type { BillingYearMonth } from './billing-cycle';
import type { Cents } from './money';

export const CARD_SKINS = [
  'black',
  'platinum',
  'green',
  'blue',
  'qg_orange',
  'graphite',
  'burgundy',
] as const;

export type CardSkin = (typeof CARD_SKINS)[number];

export const MIN_EXIT_PLAN_MONTHS = 1 as const;
export const MAX_EXIT_PLAN_MONTHS = 60 as const;
export const CONTAINMENT_WARNING_THRESHOLD_BPS = 8_000 as const; // 80.00%
export const CONTAINMENT_EXCEEDED_THRESHOLD_BPS = 10_000 as const; // 100.00%
export const MAX_PLAN_CENTS = 10_000_000_000_000 as const; // R$ 100 billion

export type CreditPlanErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_CEILING_CENTS'
  | 'INVALID_MONTHLY_CAP_CENTS'
  | 'INVALID_TARGET_MONTHS'
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_CARD_ID'
  | 'DUPLICATE_CARD_ID';

export class CreditPlanError extends Error {
  public readonly code: CreditPlanErrorCode;

  constructor(code: CreditPlanErrorCode, message: string) {
    super(message);
    this.name = 'CreditPlanError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type ContainmentAlertStatus = 'SAFE' | 'WARNING' | 'EXCEEDED';

export interface CardContainmentInput {
  cardId: string;
  cardName: string;
  /** Optional per-card monthly ceiling in positive cents (1..10^13), or null if uncapped. */
  monthlyCeilingCents: Cents | null;
  /** Target-month invoice total in non-negative cents (>= 0). */
  monthTotalCents: Cents;
}

export interface ContainmentStatusInput {
  /** Target calendar month ('YYYY-MM', year 1970..2100). */
  month: BillingYearMonth;
  /** Global monthly ceiling in positive cents (1..10^13). */
  globalMonthlyCeilingCents: Cents;
  /** Cards included in containment evaluation. */
  cards: readonly CardContainmentInput[];
}

export interface CardContainmentEvaluation {
  cardId: string;
  cardName: string;
  monthlyCeilingCents: Cents | null;
  monthTotalCents: Cents;
  /** Floored utilization in bps: floor(monthTotalCents * 10_000 / monthlyCeilingCents), or null if uncapped. */
  utilizationBps: number | null;
  /** Signed remaining ceiling: monthlyCeilingCents - monthTotalCents (negative when exceeded), or null if uncapped. */
  remainingCents: Cents | null;
  /** Exact rule: total > ceiling -> 'EXCEEDED'; else total*10000 >= ceiling*8000 -> 'WARNING'; else 'SAFE'. */
  status: ContainmentAlertStatus;
}

export interface ContainmentStatusResult {
  month: BillingYearMonth;
  globalMonthlyCeilingCents: Cents;
  totalMonthCents: Cents;
  globalUtilizationBps: number;
  remainingGlobalCents: Cents;
  globalStatus: ContainmentAlertStatus;
  cards: CardContainmentEvaluation[];
}

/**
 * Evaluates per-card and global monthly credit containment status using exact BigInt arithmetic.
 * Guarantees even a 1-cent breach (monthTotalCents === ceiling + 1) classifies as 'EXCEEDED'.
 */
export function evaluateContainmentStatus(input: ContainmentStatusInput): ContainmentStatusResult;

export type ExitPlanStatus = 'DEBT_FREE' | 'ON_TRACK' | 'COMPROMISED';

export interface CreditExitPlanInput {
  /** Desired monthly credit spending cap in non-negative cents (0..10^13). */
  monthlyCreditCapCents: Cents;
  /** Target exit horizon in months (safe integer in 1..60). */
  targetMonths: number;
  /** Starting calendar month ('YYYY-MM', year 1970..2100). */
  startMonth: BillingYearMonth;
  /** Committed unpaid statement cents keyed by 'YYYY-MM' (months < startMonth are ignored). */
  committedByMonth: Readonly<Record<BillingYearMonth, Cents>>;
}

export interface ExitPlanMonthPoint {
  month: BillingYearMonth;
  monthIndex: number;
  targetCapCents: Cents;
  committedCents: Cents;
  excessCents: Cents;
  isCompromised: boolean;
}

export interface CreditExitPlanSummary {
  compromisedMonthsCount: number;
  firstCompromisedMonth: BillingYearMonth | null;
  totalExcessCents: Cents;
  totalCommittedHorizonCents: Cents;
  beyondHorizonCommittedCents: Cents;
  /** First month >= startMonth where committed installments drop permanently to 0 (null if year > 9999). */
  projectedZeroMonth: BillingYearMonth | null;
  withinTargetHorizon: boolean;
  planStatus: ExitPlanStatus;
}

export interface CreditExitPlanResult {
  startMonth: BillingYearMonth;
  targetMonths: number;
  monthlyCreditCapCents: Cents;
  months: ExitPlanMonthPoint[];
  summary: CreditExitPlanSummary;
}

/**
 * Evaluates a Credit Exit Plan over [startMonth .. startMonth + targetMonths - 1] using BigInt math:
 *   - For each month k (1..targetMonths):
 *       targetCapCents = monthlyCreditCapCents
 *       committedCents = committedByMonth[month] ?? 0
 *       excessCents    = Math.max(0, committedCents - targetCapCents)
 *       isCompromised  = committedCents > targetCapCents
 *   - projectedZeroMonth:
 *       - If zero months >= startMonth have committed > 0 -> startMonth
 *       - Else addMonths(maxMonthWithCommitment, 1) (null if year > 9999)
 *   - planStatus:
 *       - 'DEBT_FREE'   when totalCommittedHorizonCents === 0 && beyondHorizonCommittedCents === 0
 *       - 'COMPROMISED' when compromisedMonthsCount > 0
 *       - 'ON_TRACK'    otherwise
 */
export function evaluateCreditExitPlan(input: CreditExitPlanInput): CreditExitPlanResult;
```

**Exact Worked Reference Vectors (`src/domain/credit-plans.ts`):**
- `evaluateContainmentStatus({ month: '2026-04', globalMonthlyCeilingCents: 100_000, cards: [{ cardId: 'c1', cardName: 'Black', monthlyCeilingCents: 100_000, monthTotalCents: 100_001 }] })`
  → `globalStatus: 'EXCEEDED'`, `remainingGlobalCents: -1`, `cards[0].status: 'EXCEEDED'` (exact 1-cent breach!).
- `evaluateContainmentStatus({ month: '2026-04', globalMonthlyCeilingCents: 100_000, cards: [{ cardId: 'c1', cardName: 'Black', monthlyCeilingCents: 100_000, monthTotalCents: 80_000 }] })`
  → `globalUtilizationBps: 8_000`, `globalStatus: 'WARNING'`, `remainingGlobalCents: 20_000`.
- `evaluateCreditExitPlan({ monthlyCreditCapCents: 50_000, targetMonths: 3, startMonth: '2026-11', committedByMonth: { '2026-11': 70_000, '2026-12': 50_000, '2027-01': 20_000 } })`
  → `months[0]` (`2026-11`, `excessCents: 20_000`, `isCompromised: true`), `months[1]` (`2026-12`, `excessCents: 0`, `isCompromised: false`), `months[2]` (`2027-01`, `excessCents: 0`, `isCompromised: false`); `summary: { compromisedMonthsCount: 1, firstCompromisedMonth: '2026-11', totalExcessCents: 20_000, totalCommittedHorizonCents: 140_000, beyondHorizonCommittedCents: 0, projectedZeroMonth: '2027-02', withinTargetHorizon: true, planStatus: 'COMPROMISED' }`.
- `evaluateCreditExitPlan({ monthlyCreditCapCents: 0, targetMonths: 6, startMonth: '2026-04', committedByMonth: {} })`
  → `summary.planStatus: 'DEBT_FREE'`, `summary.projectedZeroMonth: '2026-04'`, `summary.compromisedMonthsCount: 0`.

---

## 2. Financial & Security Invariants (Executable Assertions for `qa-tester`)

| ID | Domain | Mathematical / System Assertion |
| :--- | :--- | :--- |
| **INV-701** | Containment Exact 1-Cent Breach & Warning Floor | `evaluateContainmentStatus` classifies `monthTotalCents > ceiling` as `'EXCEEDED'` (including `ceiling + 1`), `monthTotalCents === ceiling` and `total * 10_000 >= ceiling * 8_000` (`>= 80%`) as `'WARNING'`, and `< 80%` as `'SAFE'`; `totalMonthCents === SUM(cards[].monthTotalCents)` and `remainingGlobalCents === globalMonthlyCeilingCents - totalMonthCents`. |
| **INV-702** | Exit Plan Glidepath & Year-Boundary Accuracy | `evaluateCreditExitPlan` produces exact length `targetMonths` advancing `+1` month across `Dec -> Jan`; `totalExcessCents === SUM(months[].excessCents)`; `compromisedMonthsCount === COUNT(months where isCompromised)`; `projectedZeroMonth === startMonth` iff debt-free else `lastCommittedMonth + 1`. |
| **INV-703** | Card Skin & PCI Data Minimization | `PATCH /api/v1/cards/:cardId/appearance` accepts ONLY the 7 allowlisted `CARD_SKINS` and optional `last_four` (`^\d{4}$` or `null`), rejecting full card numbers (`16` digits), CVV, expiry, or extra fields with `400 VALIDATION_ERROR`. |
| **INV-704** | Invoice Carousel Exact Parity with Statements | For every month in `GET /api/v1/cards/invoices`: `invoice.total_cents === SUM(per_card[].total_cents)`, `invoice.paid_cents === SUM(per_card[].paid_cents)`, `invoice.remaining_cents === invoice.total_cents - invoice.paid_cents`, and `SUM(installment_items[].amount_cents) === invoice.total_cents` (across active scheduled/billed/paid items for that month). |
| **INV-705** | Containment Plan Atomic Multi-Card Persistence | `PUT /api/v1/cards/containment-plan` atomically persists `global_monthly_ceiling_cents` and every `card_ceilings[]` update inside one transaction; if any `card_id` is invalid, cross-workspace, or a foreign `PRIVATE` card, the entire transaction rolls back with zero partial updates. |
| **INV-706** | Static-vs-Param Route Integrity | `GET /api/v1/cards/invoices`, `GET/PUT /api/v1/cards/containment-plan`, and `GET/PUT /api/v1/cards/credit-exit-plan` ALWAYS resolve to their dedicated handlers and NEVER collide with `/:cardId` UUID param validation. |
| **INV-707** | Phase 3B RBAC & Family Privacy Isolation | `VIEWER` receives `403 INSUFFICIENT_ROLE` on `PATCH /:cardId/appearance`, `PUT /containment-plan`, and `PUT /credit-exit-plan`. Foreign `PRIVATE` cards are excluded from `GET /cards/invoices`, `GET /containment-plan`, and `GET /credit-exit-plan`, and return stealth `404` on direct access. |
| **INV-708** | Card Notes Live Cross-Tab Sync | Creating a note via `POST /api/v1/notes` with `{ source_type: 'card', source_id: cardId }` appears immediately in BOTH the Cards view and `GET /api/v1/notes?source_type=card&source_id=<cardId>`, respecting `PRIVATE` vs `FAMILY` visibility isolation. |

---

## 3. Data Model Delta (`db/migrations/008_phase3b_cards_appearance_and_plans.sql`)

### 3.1 Strictly Additive ER Additions

```mermaid
erDiagram
    workspaces ||--o{ credit_containment_plans : caps_monthly
    users ||--o{ credit_containment_plans : configures
    workspaces ||--o{ credit_exit_plans : schedules_exit
    users ||--o{ credit_exit_plans : configures

    credit_containment_plans {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        text visibility
        bigint global_monthly_ceiling_cents
        char3 currency
        timestamptz updated_at
    }

    credit_exit_plans {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        text visibility
        bigint monthly_credit_cap_cents
        integer target_months
        char7 start_month
        char3 currency
        timestamptz updated_at
    }
```

### 3.2 Exact PostgreSQL 16 Migration Blueprint (`db/migrations/008_phase3b_cards_appearance_and_plans.sql`)

```sql
-- QG Financeiro — Phase 3B Strictly Additive Migration
-- (Card Skins & Monthly Ceilings, Containment Plans & Credit Exit Plans)
-- Depends on: 001_initial_schema.sql .. 007_phase3a_family_notes_ledger_meta.sql
-- Security hardening:
--   * Note: public.credit_cards.last_four CHAR(4) already exists from 001_initial_schema.sql
--   * Least-privilege `qg_app`: SELECT, INSERT, UPDATE only (zero DELETE/TRUNCATE)

-- ============================================================================
-- 1. EXTEND CREDIT CARDS ADDITIVELY (skin & monthly_ceiling_cents)
-- ============================================================================

ALTER TABLE public.credit_cards
  ADD COLUMN IF NOT EXISTS skin TEXT NOT NULL DEFAULT 'black',
  ADD COLUMN IF NOT EXISTS monthly_ceiling_cents BIGINT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_credit_cards_skin'
       AND conrelid = 'public.credit_cards'::regclass
  ) THEN
    ALTER TABLE public.credit_cards
      ADD CONSTRAINT chk_credit_cards_skin
      CHECK (skin IN ('black', 'platinum', 'green', 'blue', 'qg_orange', 'graphite', 'burgundy'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_credit_cards_monthly_ceiling_cents'
       AND conrelid = 'public.credit_cards'::regclass
  ) THEN
    ALTER TABLE public.credit_cards
      ADD CONSTRAINT chk_credit_cards_monthly_ceiling_cents
      CHECK (
        monthly_ceiling_cents IS NULL
        OR (monthly_ceiling_cents > 0 AND monthly_ceiling_cents <= 10000000000000)
      );
  END IF;
END
$$;

-- ============================================================================
-- 2. CREDIT CONTAINMENT PLANS (GLOBAL MONTHLY CEILING PER SCOPE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.credit_containment_plans (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id                  UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id                 UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility                    TEXT NOT NULL DEFAULT 'SHARED' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  global_monthly_ceiling_cents  BIGINT NOT NULL CHECK (
                                  global_monthly_ceiling_cents > 0
                                  AND global_monthly_ceiling_cents <= 10000000000000
                                ),
  currency                      CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Single household plan per (workspace, currency) for SHARED; per-user plan for PRIVATE
CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_containment_plans_shared
  ON public.credit_containment_plans (workspace_id, currency)
  WHERE visibility = 'SHARED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_containment_plans_private
  ON public.credit_containment_plans (workspace_id, owner_user_id, currency)
  WHERE visibility = 'PRIVATE';

-- ============================================================================
-- 3. CREDIT EXIT PLANS (MONTHLY CAP + TARGET MONTHS GLIDEPATH)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.credit_exit_plans (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id             UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  owner_user_id            UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  visibility               TEXT NOT NULL DEFAULT 'SHARED' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  monthly_credit_cap_cents BIGINT NOT NULL CHECK (
                             monthly_credit_cap_cents >= 0
                             AND monthly_credit_cap_cents <= 10000000000000
                           ),
  target_months            INTEGER NOT NULL CHECK (target_months BETWEEN 1 AND 60),
  start_month              CHAR(7) NOT NULL CHECK (start_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  currency                 CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_exit_plans_shared
  ON public.credit_exit_plans (workspace_id, currency)
  WHERE visibility = 'SHARED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_exit_plans_private
  ON public.credit_exit_plans (workspace_id, owner_user_id, currency)
  WHERE visibility = 'PRIVATE';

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
        'NOTE_DELETED',
        'CARD_APPEARANCE_UPDATED',
        'CONTAINMENT_PLAN_UPDATED',
        'CREDIT_EXIT_PLAN_UPDATED'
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
      public.credit_containment_plans,
      public.credit_exit_plans
    TO qg_app;
  END IF;
END
$$;
```

---

## 4. API Contract (6 Additive Phase 3B Endpoints + UI Map)

All endpoints mount under `/api/v1/cards` (inheriting `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter`, `Cache-Control: no-store` / `Pragma: no-cache`, and Zod `.strict()`).

### 4.1 Endpoint Matrix (Mount Static Paths BEFORE `/:cardId`!)

| Method | Path | Role | Audit Action | Success |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/cards/invoices` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | None | `200 OK` |
| `GET` | `/api/v1/cards/containment-plan` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | None | `200 OK` |
| `PUT` | `/api/v1/cards/containment-plan` | `OWNER`, `PARTNER` (`VIEWER` → `403`) | `CONTAINMENT_PLAN_UPDATED` | `200 OK` |
| `GET` | `/api/v1/cards/credit-exit-plan` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | None | `200 OK` |
| `PUT` | `/api/v1/cards/credit-exit-plan` | `OWNER`, `PARTNER` (`VIEWER` → `403`) | `CREDIT_EXIT_PLAN_UPDATED` | `200 OK` |
| `PATCH` | `/api/v1/cards/:cardId/appearance` | `OWNER`, `PARTNER` (`VIEWER` → `403`) | `CARD_APPEARANCE_UPDATED` | `200 OK` |

---

### 4.2 Detailed Endpoint Contracts & JSON Examples

#### 4.2.1 Additive Card Fields (`GET /api/v1/cards` & `POST /api/v1/cards`)
- All existing M2 fields remain identical; additively expose:
  - `"skin": "black"` (`'black' | 'platinum' | 'green' | 'blue' | 'qg_orange' | 'graphite' | 'burgundy'`)
  - `"last_four": "4821"` (or `null` — already returned in M2!)
  - `"monthly_ceiling_cents": 250000` (or `null`)

#### 4.2.2 `PATCH /api/v1/cards/:cardId/appearance`
- **Request (`.strict()`, at least 1 key required):**
```json
{
  "skin": "qg_orange",
  "last_four": "4821"
}
```
- **Response `200 OK`:**
```json
{
  "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "skin": "qg_orange",
  "last_four": "4821",
  "monthly_ceiling_cents": 250000,
  "updated_at": "2026-03-24T11:00:00.000Z"
}
```
- **Errors:** `400 VALIDATION_ERROR` (invalid skin, non-4-digit `last_four`, extra PAN/CVV fields, empty body), `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 CARD_NOT_FOUND`.

#### 4.2.3 `GET /api/v1/cards/invoices`
- **Query Params (`.strict()`):**
  - `workspace_id` (**required** UUID)
  - `card_id` (optional UUID; foreign `PRIVATE`/cross-workspace → `404 CARD_NOT_FOUND`)
  - `month` (optional `'YYYY-MM'` — returns single-month detailed window)
  - `from_month` (optional `'YYYY-MM'`, default current UTC `'YYYY-MM'`, ignored if `month` provided)
  - `months` (optional integer `1..12`, default `6`, ignored if `month` provided)
  - `currency` (optional 3-letter uppercase ISO-4217; default workspace `default_currency`)
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "currency": "BRL",
  "card_id": null,
  "from_month": "2026-03",
  "months_count": 6,
  "invoices": [
    {
      "month": "2026-03",
      "status": "PARTIAL",
      "total_cents": 150000,
      "paid_cents": 50000,
      "remaining_cents": 100000,
      "earliest_due_date": "2026-03-17",
      "per_card": [
        {
          "card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "card_name": "Cartão Principal Black",
          "skin": "black",
          "last_four": "4821",
          "statement_id": "e1111111-1111-4111-8111-111111111111",
          "closing_date": "2026-03-10",
          "due_date": "2026-03-17",
          "status": "PARTIAL",
          "total_cents": 150000,
          "paid_cents": 50000,
          "remaining_cents": 100000
        }
      ],
      "installment_items": [
        {
          "id": "d1111111-1111-4111-8111-111111111111",
          "card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "card_name": "Cartão Principal Black",
          "installment_plan_id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          "description": "Notebook Workstation",
          "purchase_date": "2026-03-09",
          "installment_number": 1,
          "total_installments": 3,
          "amount_cents": 100000,
          "due_date": "2026-03-17",
          "status": "SCHEDULED"
        }
      ]
    }
  ]
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND` / `404 CARD_NOT_FOUND`.

#### 4.2.4 `GET /api/v1/cards/containment-plan` & `PUT /api/v1/cards/containment-plan`
- **`GET` Query Params (`.strict()`):** `workspace_id` (UUID), `month?` (`'YYYY-MM'`, default current UTC month), `visibility?` (`'PRIVATE' | 'SHARED'`), `currency?`.
- **`PUT` Request (`.strict()`):**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "visibility": "PRIVATE",
  "currency": "BRL",
  "month": "2026-03",
  "global_monthly_ceiling_cents": 300000,
  "card_ceilings": [
    { "card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "monthly_ceiling_cents": 200000 }
  ]
}
```
- **Response `200 OK` (same shape on `GET` when configured and on `PUT`):**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "currency": "BRL",
  "is_configured": true,
  "plan": {
    "id": "p1111111-1111-4111-8111-111111111111",
    "visibility": "PRIVATE",
    "global_monthly_ceiling_cents": 300000,
    "updated_at": "2026-03-24T11:05:00.000Z"
  },
  "evaluation": {
    "month": "2026-03",
    "global_monthly_ceiling_cents": 300000,
    "total_month_cents": 150000,
    "global_utilization_bps": 5000,
    "remaining_global_cents": 150000,
    "global_status": "SAFE",
    "cards": [
      {
        "card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "card_name": "Cartão Principal Black",
        "monthly_ceiling_cents": 200000,
        "month_total_cents": 150000,
        "utilization_bps": 7500,
        "remaining_cents": 50000,
        "status": "SAFE"
      }
    ]
  }
}
```
  *(Unconfigured `GET`: `{ workspace_id, currency, is_configured: false, plan: null, evaluation: null }`.)*
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND` / `404 CARD_NOT_FOUND`, `422 VISIBILITY_MISMATCH` / `422 CURRENCY_MISMATCH`.

#### 4.2.5 `GET /api/v1/cards/credit-exit-plan` & `PUT /api/v1/cards/credit-exit-plan`
- **`GET` Query Params (`.strict()`):** `workspace_id` (UUID), `visibility?` (`'PRIVATE' | 'SHARED'`), `currency?`.
- **`PUT` Request (`.strict()`):**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "visibility": "PRIVATE",
  "currency": "BRL",
  "monthly_credit_cap_cents": 50000,
  "target_months": 6,
  "start_month": "2026-04"
}
```
- **Response `200 OK` (same shape on `GET` when configured and on `PUT`):**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "currency": "BRL",
  "is_configured": true,
  "plan": {
    "id": "x1111111-1111-4111-8111-111111111111",
    "visibility": "PRIVATE",
    "monthly_credit_cap_cents": 50000,
    "target_months": 6,
    "start_month": "2026-04",
    "updated_at": "2026-03-24T11:10:00.000Z"
  },
  "evaluation": {
    "start_month": "2026-04",
    "target_months": 6,
    "monthly_credit_cap_cents": 50000,
    "months": [
      {
        "month": "2026-04",
        "month_index": 1,
        "target_cap_cents": 50000,
        "committed_cents": 100000,
        "excess_cents": 50000,
        "is_compromised": true
      }
    ],
    "summary": {
      "compromised_months_count": 1,
      "first_compromised_month": "2026-04",
      "total_excess_cents": 50000,
      "total_committed_horizon_cents": 200000,
      "beyond_horizon_committed_cents": 0,
      "projected_zero_month": "2026-06",
      "within_target_horizon": true,
      "plan_status": "COMPROMISED"
    }
  }
}
```
  *(Unconfigured `GET`: `{ workspace_id, currency, is_configured: false, plan: null, evaluation: null }`.)*
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND`.

---

### 4.3 Phase 3B UI Contract Map (Parallel `ui-builder`)

| Component / Surface (`frontend/src/`) | Primary APIs Consumed | Key Visual, Motion & Accessibility Requirements |
| :--- | :--- | :--- |
| **`GraphicalCreditCard.tsx` + `CardDeck.tsx`** | `GET /api/v1/cards`, `PATCH /api/v1/cards/:id/appearance` | Realistic minimalist 1.586:1 card graphic (metallic chip, contactless glyph, card name, `•••• 1234`, limit utilization progress bar, Privacy Mask on limits). 7 selectable skins (`black`, `platinum`, `green`, `blue`, `qg_orange`, `graphite`, `burgundy` — color exception ONLY on card graphic!). GPU-accelerated `transform`/`opacity` stacked Card Deck shuffle animation (depth offset, subtle rotation, prev/next buttons + swipe/keyboard arrows, honoring `prefers-reduced-motion: reduce`), embedded on **BOTH** `OverviewView` (Home) AND `CardsView`! |
| **Horizontal Monthly Invoices Carousel + `InvoiceDetailModal.tsx`** | `GET /api/v1/cards/invoices`, `POST /api/v1/cards/:id/statements/:sid/pay` | Horizontal scrollable monthly pills (`Mar 2026`, `Abr 2026`, `Mai 2026`...) showing localized month, status badge (`OPEN`, `CLOSED`, `PARTIAL`, `PAID`, `FUTURE`, `OVERDUE`), and `tabular-nums` total (Privacy-Mask aware). Horizontal strips for active *parcelas* and recurring items. Clicking any month opens `InvoiceDetailModal` with per-card breakdown, itemized `installment_items[]`, and one-click Pay Statement trigger. |
| **`CreditPlansPanel.tsx` + Synced Card Notes** | `GET/PUT /api/v1/cards/containment-plan`, `GET/PUT /api/v1/cards/credit-exit-plan`, `GET/POST/DELETE /api/v1/notes` (`source_type: 'card'`) | **Containment Card:** Per-card + global monthly ceiling controls with orange severity ramp (`#FF8533` SAFE → `#FF5500` WARNING `>= 80%` → `#D9480F` EXCEEDED `> 100%`). **Credit Exit Plan Card:** Cap (`MoneyInput masked={isPrivacyMasked}`) + `target_months` (`1..60`) editor, SVG glidepath curve comparing `target_cap_cents` vs `committed_cents`, and didactic warning banner listing `first_compromised_month`, `total_excess_cents`, and `projected_zero_month`. **Card Notes Section:** Inline note composer & list bound to `source_type: 'card'`, `source_id: activeCard.id`, using `ConfirmDeleteModal` and syncing live with **Notas & Planos**! |

---

## 5. Edge Cases & Failure Modes Checklist

### 5.1 Backend (`backend-engineer`)
- [ ] **Pure Domain Math (`src/domain/credit-plans.ts`):** Implement `evaluateContainmentStatus` (exact 1-cent breach detection!) and `evaluateCreditExitPlan` (BigInt sums, Dec→Jan rollovers, `monthly_credit_cap_cents === 0` cold-turkey exit, year `> 9999 -> null`) with zero floats.
- [ ] **Express Static-Before-Param Order (`src/routes/cards.ts`):** Mount `/invoices`, `/containment-plan`, and `/credit-exit-plan` BEFORE `/:cardId` routes.
- [ ] **Lock Order & Atomic Containment Save:** On `PUT /containment-plan`, lock referenced `credit_cards` (`ORDER BY id ASC FOR UPDATE`), validate visibility/currency parity before updating any card, and upsert `credit_containment_plans` inside the same `withTransaction`.
- [ ] **Migration `008` Hygiene:** Do NOT duplicate `last_four` constraint (already in `001`), use partial unique indexes for `SHARED` vs `PRIVATE` plans, dynamically extend `security_audit_logs.action` CHECK, and grant `SELECT, INSERT, UPDATE` only to `qg_app`.
- [ ] **In-Memory Parity (`QG-SEC-027`):** Implement Phase 3B repository methods in in-memory repository (excluded from `tsconfig.build.json` and CI production `dist/` checks) matching PG behavior identically.

### 5.2 UI (`ui-builder`)
- [ ] **Reduced-Motion & GPU Deck Performance:** Use CSS `transform`/`opacity` only for `CardDeck.tsx` shuffle transitions and collapse to instant crossfade under `@media (prefers-reduced-motion: reduce)`.
- [ ] **Privacy Mask Everywhere (`QG-SEC-030`):** Honor `usePrivacy()` on `GraphicalCreditCard` limit/used amounts, horizontal invoice pills, `InvoiceDetailModal`, `CreditPlansPanel` `MoneyInput` fields, and Exit Plan chart tooltips.
- [ ] **100% `pt-BR` / `en-US` Parity & ConfirmDeleteModal:** Translate all 7 skin names, invoice statuses, containment/exit plan labels, and didactic alerts; use `ConfirmDeleteModal` for card note deletions; zero demo strings in `frontend/dist/`.

### 5.3 QA (`qa-tester`)
- [ ] **Pure Math Suite (`credit-plans.ts`):** Verify `100_001 / 100_000 -> EXCEEDED`, `80_000 / 100_000 -> WARNING`, `79_999 / 100_000 -> SAFE`, uncapped cards (`null`), `0`-cap cold-turkey exit plan, `DEBT_FREE` / `ON_TRACK` / `COMPROMISED` transitions, Dec→Jan year boundaries, `beyondHorizonCommittedCents`, and error codes (`targetMonths: 0/61`, negative cap, duplicate `cardId`).
- [ ] **Phase 3B API & Integration Suite:** Test `PATCH /cards/:id/appearance` (all 7 skins, `last_four` valid/null/16-digit reject), `GET /cards/invoices` (6-month window & single-month detail parity), `GET/PUT /cards/containment-plan` (atomic rollback on foreign card, live utilization), `GET/PUT /cards/credit-exit-plan` (compromised alert after adding a large installment purchase), `VIEWER` `403`, foreign `PRIVATE` stealth `404`, and `source_type: 'card'` note sync with `GET /api/v1/notes`.

### 5.4 AppSec (`appsec-auditor`)
- [ ] **PCI Minimization & Mass Assignment:** Fuzz `PATCH /cards/:id/appearance` and `POST /cards` with 16-digit PANs, `cvv`, `expiry`, `credit_limit_cents` overrides, or invalid skins; confirm strict `400 VALIDATION_ERROR`.
- [ ] **Cross-Tenant & Family BOLA:** Attempt `PUT /containment-plan` with a foreign `PRIVATE` `card_id`, `GET /cards/invoices?card_id=<foreign_private>`, and `PATCH /cards/:foreignId/appearance` — all MUST return stealth `404`.
- [ ] **Migration `008` Privilege Audit:** Verify `qg_app` has `SELECT, INSERT, UPDATE` only on `credit_containment_plans` & `credit_exit_plans` (zero `DELETE`), and all 18 `security_audit_logs` actions remain append-only.
