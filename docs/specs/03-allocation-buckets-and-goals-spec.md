# QG Financeiro — Specification 03: Configurable Allocation Buckets (`10000 bps`), Savings Goals & MVP v1 Production Hardening

- **Status:** Canonical (Stage M3 Kickoff — Parallel Execution Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` (Auth, Workspaces, Chart of Accounts, Immutable Double-Entry Ledger, `allocateByBasisPoints` in `src/domain/money.ts`)
  - `docs/specs/02-cards-installments-and-forecast-spec.md` (M2 Credit Cards, Cash-Flow Forecast & Banking Web UI)
  - `db/migrations/001_initial_schema.sql`, `002_m1_security_hardening.sql`, `003_m2_cards_forecast.sql`
- **Scope:**
  - Configurable Allocation Buckets summing to exactly **`10_000` basis points (`100.00%`)**, real-time drift & rebalance delta calculation, income split preview, and atomic idempotent multi-leg ledger execution (`apply-split`).
  - Savings Goals with ledger-linked or manual balances, exact floored basis-point progress (`0..10_000`), integer-ceiling required monthly contribution, and deterministic ETA projection (`YYYY-MM`).
  - Pure domain math module (`src/domain/buckets-and-goals.ts`), exact PostgreSQL 16 delta migration (`004_m3_buckets_and_goals.sql`), complete snake_case API contracts, Banking Web UI Tab 5 + Overview Allocation Health Card mapping (with Privacy Mask), and MVP v1 Production Hardening finish line.

---

## Non-Negotiable M3 Financial Axioms

1. **Basis Points & Integer Cents Only:** Every bucket allocation percentage is a safe integer in `[0, 10_000]` summing to **exactly `10_000`** (`100.00%`). Every monetary balance, preview split, rebalance delta, goal target, and monthly contribution is a signed safe integer (`BIGINT` cents). Zero floats anywhere.
2. **Exact Zero-Drift Allocation & Rebalance Conservation:**
   - Income split preview & execution (`allocateByBasisPoints`) MUST satisfy $\sum_i \text{allocated\_cents}_i = \text{total\_cents}$ with BigInt overflow safety.
   - Portfolio drift calculation (`computeBucketDrift`) MUST satisfy $\sum_i \text{actual\_bps}_i = 10\_000$ (whenever positive bucket assets exist) and $\sum_i \text{rebalance\_delta\_cents}_i = 0$.
3. **Self-Transfer Folding on `apply-split`:** When executing an allocation split from `source_account_id`, any bucket whose `linked_account_id === source_account_id` retains its allocation inside `source_account_id` (folded out of the ledger credit) so ZERO self-debits and ZERO zero-cent entries are ever posted, while preserving `SUM(entries) === 0`.
4. **Least-Privilege `qg_app` Compatibility:** Both `PUT /api/v1/buckets` (replacing an active set) and `DELETE /api/v1/goals/:goalId` use soft-deactivation (`UPDATE ... SET is_active = false`), never `DELETE`. Append-only `bucket_split_executions` grants `SELECT, INSERT` only and is protected by `trg_bucket_split_executions_immutable`. Never apply `FOR UPDATE` / `FOR SHARE` to append-only tables (`42501` safety).
5. **Day-1 Family Privacy & Stealth Isolation:** `PRIVATE` buckets, goals, linked accounts, and split executions belong strictly to `owner_user_id` (stealth `404` to all other members, including `FAMILY` `OWNER`s). `VIEWER` receives `403 INSUFFICIENT_ROLE` on all M3 write endpoints.

---

## 1. User Stories, Business Rules & Pure Domain Contracts

### 1.1 Configurable Allocation Buckets (`10000 bps = 100.00%`)

- **US-301 (Configure Allocation Buckets):** As an `OWNER` or `PARTNER`, I can atomically replace my active allocation bucket plan (`PUT /api/v1/buckets`) across 1–20 buckets whose `target_bps` sum to exactly `10_000`, optionally linking each bucket to a distinct `ASSET` account.
- **US-302 (Inspect Portfolio Drift & Rebalance Deltas):** As an authorized workspace member (`OWNER`, `PARTNER`, `VIEWER`), I can call `GET /api/v1/buckets` to see each active bucket's live ledger balance (`actual_cents`), `actual_bps`, `drift_bps`, and exact `rebalance_delta_cents` needed to restore target weights.
- **US-303 (Preview Income Split):** As an authorized workspace member, I can call `POST /api/v1/buckets/preview-split` with any positive `total_cents` to preview the exact cent distribution across my active buckets before moving money.
- **US-304 (Apply Income Split Atomically):** As an `OWNER` or `PARTNER`, I can call `POST /api/v1/buckets/apply-split` with an `Idempotency-Key` to move `total_cents` from a source `ASSET` account into every linked bucket `ASSET` account in ONE atomic balanced double-entry ledger transaction.

**Business Rules:**
- **BR-301 (Bucket Scope Resolution for `PERSONAL` & `FAMILY` Workspaces):**
  - Each active 10,000-bps bucket set is scoped by **`(workspace_id, currency, visibility)`** — and for `visibility = 'PRIVATE'`, further scoped by **`owner_user_id = auth.userId`**.
  - On `PUT /api/v1/buckets`: `visibility` (`'PRIVATE' | 'SHARED'`, default `'PRIVATE'`) and `currency` (ISO-4217 uppercase 3-letter code, default workspace's `default_currency`, `'BRL'`) identify the exact target scope being atomically replaced.
  - On `GET /api/v1/buckets`, `POST /api/v1/buckets/preview-split`, and `POST /api/v1/buckets/apply-split`:
    - If `visibility` is explicitly provided (`'PRIVATE'` or `'SHARED'`), resolve that exact scope.
    - If `visibility` is omitted, resolve the caller's active `'PRIVATE'` bucket set first; if unconfigured, fall back to the workspace's active `'SHARED'` bucket set; if neither is configured, return unconfigured (`is_configured: false` on `GET`, or `422 BUCKETS_NOT_CONFIGURED` on preview/apply).
- **BR-302 (Atomic Set Replacement via `PUT /api/v1/buckets`):**
  - Accepts `1..20` buckets (`buckets.length` outside `1..20` → `400 VALIDATION_ERROR`).
  - `SUM(buckets[].target_bps)` MUST equal **`10_000`** — otherwise reject with **`422 INVALID_BASIS_POINTS_SUM`**.
  - Trimmed case-insensitive bucket `name`s MUST be unique within the submitted set (`400 VALIDATION_ERROR` or `422 DUPLICATE_BUCKET_NAME` — standardize on **`422 DUPLICATE_BUCKET_NAME`**).
  - Non-null `linked_account_id`s MUST be **unique** across buckets in the set (prevents double-counting one bank account's balance across two buckets — duplicate returns **`422 DUPLICATE_LINKED_ACCOUNT`**).
  - Every non-null `linked_account_id` MUST exist in `workspace_id`, be non-archived (`is_archived = false`), have `type = 'ASSET'`, match `currency`, and satisfy visibility rules (foreign `PRIVATE` / cross-workspace → `404 ACCOUNT_NOT_FOUND`; non-`ASSET` → `422 INVALID_ACCOUNT_TYPE`; wrong currency → `422 CURRENCY_MISMATCH`; `SHARED` bucket linking to `PRIVATE` account → `422 VISIBILITY_MISMATCH`).
  - If an item supplies an optional `id`, that UUID must belong to an existing bucket in the exact same `(workspace_id, currency, visibility[, owner_user_id])` scope (else `404 BUCKET_NOT_FOUND`); updating preserves its UUID so existing `savings_goals.allocation_bucket_id` links remain intact!
  - Any previously active buckets in that scope NOT present in the submitted set are soft-deactivated (`UPDATE public.allocation_buckets SET is_active = false, updated_at = now()`) inside the same `withTransaction` (zero `DELETE` statements!).
  - `sort_order`: if omitted, defaults to the bucket's 0-based array index (`0, 1, 2, ...`). `category`: optional enum (`'EMERGENCY_RESERVE' | 'FIXED_INCOME' | 'VARIABLE_INCOME' | 'ESSENTIALS' | 'GOALS' | 'CUSTOM'`, default `'CUSTOM'`).
- **BR-303 (Drift & Rebalance Computation):**
  - For each active bucket, `actual_cents` is the live debit-normal balance (`SUM(ledger_entries.amount_cents)`) of `linked_account_id` (or `0` when `linked_account_id IS NULL`).
  - Feeds active buckets into `computeBucketDrift()` (`src/domain/buckets-and-goals.ts`), producing exact `actual_bps`, `drift_bps = actual_bps - target_bps`, `target_cents`, and `rebalance_delta_cents` (`SUM === 0`).
- **BR-304 (Apply-Split Validation & Self-Account Folding Rule):**
  - Requires `Idempotency-Key` header (1–128 printable ASCII chars, no whitespace), scoped to `(workspace_id, owner_user_id, idempotency_key)` on `bucket_split_executions`.
  - Runs inside `withTransaction` with global DAG lock order: lock referenced `accounts` (`source_account_id` + all linked bucket accounts) in `ORDER BY id ASC FOR UPDATE`, then lock active `allocation_buckets` in `ORDER BY id ASC FOR UPDATE`.
  - Validates `source_account_id` is an active, visible `ASSET` account in `workspace_id` matching the bucket set's `currency`.
  - Computes exact cent allocations via `allocateByBasisPoints(total_cents, activeBuckets)`.
  - For every bucket with `allocated_cents > 0`:
    - If `linked_account_id IS NULL`: abort with **`422 BUCKET_ACCOUNT_UNLINKED`**.
    - Verify linked account is still active (`is_archived = false`), `type = 'ASSET'`, and matches `currency`.
  - **Self-Account Folding Rule (Exact Zero-Sum Ledger Construction):**
    - Partition buckets with `allocated_cents > 0` into:
      - **Self-retained:** buckets where `linked_account_id === source_account_id` → `retained_cents = SUM(allocated_cents)` (at most 1 bucket by `BR-302` uniqueness; `transferred_cents = 0`, `retained_in_source = true`).
      - **External targets:** buckets where `linked_account_id !== source_account_id` → each generates one ledger entry `{ account_id: linked_account_id, amount_cents: +allocated_cents }` (`transferred_cents = allocated_cents`, `retained_in_source = false`).
    - Compute `net_outflow_cents = total_cents - retained_cents`.
    - If `net_outflow_cents === 0` (every funded bucket points back to `source_account_id` itself): abort with **`422 NO_EXTERNAL_TRANSFER_REQUIRED`** (never posts a 0-entry or no-op ledger transaction).
    - Otherwise, construct ONE balanced multi-leg ledger transaction with:
      - 1 credit entry on `source_account_id`: **`-net_outflow_cents`**
      - `K` debit entries (`1 <= K <= 20`) on each external bucket's `linked_account_id`: **`+allocated_cents`**
      - Guaranteed: `2 <= entries.length <= 21 <= 50`, every entry non-zero, `SUM(entries) === 0`!
    - Internal ledger key follows `QG-SEC-029` whitespace-disjoint format: `` `internal bs:${sha256(workspaceId + ':' + ownerUserId + ':' + reqIdempotencyKey)}` ``.
    - Transaction visibility: `tx_visibility = (bucketScopeVisibility === 'PRIVATE' || sourceAccount.visibility === 'PRIVATE' || anyTargetPrivate) ? 'PRIVATE' : 'SHARED'`.
    - Persist append-only `bucket_split_executions` row storing `request_hash`, `ledger_transaction_id`, `total_cents`, `net_transferred_cents = net_outflow_cents`, `retained_in_source_cents = retained_cents`, and exact `allocations_json` snapshot so idempotent replays (`200 OK` + `Idempotency-Replayed: true`) always return the exact original split even if bucket percentages change later.

---

### 1.2 Savings Goals & ETA Projections

- **US-305 (Manage Savings Goals):** As an `OWNER` or `PARTNER`, I can create (`POST /api/v1/goals`), update (`PATCH /api/v1/goals/:goalId`), and archive/deactivate (`DELETE /api/v1/goals/:goalId`) savings goals linked either to a live `ASSET` account balance or to a manual progress amount.
- **US-306 (Track Progress & Completion ETA):** As an authorized workspace member (`OWNER`, `PARTNER`, `VIEWER`), I can list active goals (`GET /api/v1/goals?workspace_id=...`) with real-time `current_cents`, `remaining_cents`, `progress_bps`, `required_monthly_cents`, `estimated_completion_month`, and projection `status`.

**Business Rules:**
- **BR-305 (Authoritative `current_cents` Source):**
  - If `linked_account_id IS NOT NULL`: `current_cents` is ALWAYS computed live from `ledger_entries` (`SUM(amount_cents)` for that `ASSET` account); `manual_current_cents` is ignored for computation (and kept `0` when linked).
  - If `linked_account_id IS NULL`: `current_cents = manual_current_cents` (`>= 0`, updated via `PATCH /api/v1/goals/:goalId`).
- **BR-306 (Goal Bounds & Foreign-Link Parity):**
  - `target_cents`: safe integer in `[1, 10_000_000_000_000]`.
  - `manual_current_cents` and `monthly_contribution_cents`: safe integers in `[0, 10_000_000_000_000]`.
  - `target_date`: optional strict `'YYYY-MM-DD'` within `1970-01-01..2100-12-31` (or `null`).
  - Optional `linked_account_id`: MUST be an active visible `ASSET` account in the same `workspace_id` and `currency` (`SHARED` goal cannot link to `PRIVATE` account → `422 VISIBILITY_MISMATCH`).
  - Optional `allocation_bucket_id`: MUST be an active visible bucket in the same `workspace_id` and `currency` (`SHARED` goal cannot link to `PRIVATE` bucket → `422 VISIBILITY_MISMATCH`).
- **BR-307 (Soft-Delete Contract on `DELETE /api/v1/goals/:goalId`):**
  - Executes `UPDATE public.savings_goals SET is_active = false, status = 'ARCHIVED', updated_at = now() WHERE id = $1` (compatible with `qg_app` no-`DELETE` privileges).
  - Returns **`200 OK`** with `{ "id": "<uuid>", "is_active": false }` (exact parity with M2 `DELETE /api/v1/forecast/recurring/:recurringId`). Calling `DELETE` on an already-inactive, unknown, cross-workspace, or foreign `PRIVATE` goal returns `404 GOAL_NOT_FOUND`.

---

### 1.3 Pure Domain Math Contracts (`src/domain/buckets-and-goals.ts`)

> **Contract Lock:** Binding for **Agent 2 (`backend-engineer`)** and **Agent 4 (`qa-tester`)**. Pure module MUST have zero database, Express, or system-clock dependencies. Uses `BigInt` intermediate arithmetic throughout to guarantee zero overflow across the entire JS safe-integer range.

```ts
import type { BillingYearMonth, IsoDateString } from './billing-cycle';
import type { BasisPoints, Cents } from './money';

export const MAX_ALLOCATION_BUCKETS = 20 as const;

export type BucketsGoalsErrorCode =
  | 'EMPTY_BUCKETS'
  | 'TOO_MANY_BUCKETS'
  | 'INVALID_BUCKET_ID'
  | 'DUPLICATE_BUCKET_ID'
  | 'INVALID_BASIS_POINTS'
  | 'BASIS_POINTS_SUM_MISMATCH'
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_TARGET_CENTS'
  | 'NEGATIVE_CONTRIBUTION'
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_DATE_FORMAT'
  | 'INVALID_CALENDAR_DATE';

export class BucketsGoalsError extends Error {
  public readonly code: BucketsGoalsErrorCode;

  constructor(code: BucketsGoalsErrorCode, message: string) {
    super(message);
    this.name = 'BucketsGoalsError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface BucketDriftInput {
  bucketId: string;
  targetBps: BasisPoints;
  /** Live linked ASSET balance (signed safe integer cents; 0 if unlinked; negative clamped to 0 for weights). */
  actualCents: Cents;
}

export interface BucketDriftItem {
  bucketId: string;
  targetBps: BasisPoints;
  /** Original signed actualCents passed in. */
  actualCents: Cents;
  /** Effective non-negative allocation share in basis points (SUM === 10_000 when totalAssets > 0, else all 0). */
  actualBps: BasisPoints;
  /** Exact signed drift: actualBps - targetBps. */
  driftBps: number;
  /** Target balance for this bucket at current positive total assets (from allocateByBasisPoints). */
  targetCents: Cents;
  /** Signed cents needed to reach target: targetCents - Math.max(0, actualCents). SUM === 0! */
  rebalanceDeltaCents: Cents;
}

export interface BucketDriftResult {
  /** Sum of Math.max(0, actualCents) across all buckets. */
  totalAllocatedAssetsCents: Cents;
  /** Always 10_000 for valid inputs. */
  targetBpsTotal: BasisPoints;
  /** Maximum Math.abs(driftBps) across all buckets. */
  maxAbsDriftBps: number;
  /** Results in ORIGINAL input order. */
  buckets: BucketDriftItem[];
}

/**
 * Computes portfolio actual basis points, drift, and exact zero-sum rebalance deltas.
 *
 * Rules:
 *   1. Validates 1 <= buckets.length <= MAX_ALLOCATION_BUCKETS (20), non-empty unique bucketIds,
 *      each targetBps in [0, 10_000] summing to 10_000, and every actualCents is a safe integer.
 *   2. Uses effectiveCents = Math.max(0, actualCents) so an overdrawn ASSET account never crashes
 *      or produces negative basis points; totalAllocatedAssetsCents = SUM(effectiveCents).
 *   3. Computes targetCents via allocateByBasisPoints(totalAllocatedAssetsCents, ...).
 *   4. Computes actualBps using Hamilton's Largest Remainder Method (BigInt):
 *      - When totalAllocatedAssetsCents === 0: every bucket gets actualBps = 0.
 *      - When totalAllocatedAssetsCents > 0:
 *          numerator = BigInt(effectiveCents) * 10_000n
 *          floorBps  = Number(numerator / totalBig)
 *          remFrac   = numerator % totalBig
 *        Distribute remainingBps = 10_000 - SUM(floorBps) by:
 *          (a) remFrac DESC, (b) effectiveCents DESC, (c) original input index ASC.
 *      Result: SUM(actualBps) === 10_000, zero-balance buckets receive 0 bps, SUM(driftBps) === 0.
 *   5. driftBps = actualBps - targetBps.
 *   6. rebalanceDeltaCents = targetCents - effectiveCents (guaranteed SUM === 0).
 */
export function computeBucketDrift(buckets: readonly BucketDriftInput[]): BucketDriftResult;

export type GoalProjectionStatus = 'COMPLETED' | 'ON_TRACK' | 'BEHIND' | 'NO_CONTRIBUTION';

export interface GoalProjectionInput {
  /** Positive goal target in safe-integer cents (> 0). */
  targetCents: Cents;
  /** Current saved balance in safe-integer cents (negative clamped to 0 for progress). */
  currentCents: Cents;
  /** Planned monthly contribution in non-negative safe-integer cents (>= 0). */
  monthlyContributionCents: Cents;
  /** Reference current month in strict 'YYYY-MM' (year 1970..2100). */
  currentMonth: BillingYearMonth;
  /** Optional target calendar date in strict 'YYYY-MM-DD' (year 1970..2100) or null. */
  targetDate: IsoDateString | null;
}

export interface GoalProjectionResult {
  remainingCents: Cents;
  progressBps: BasisPoints;
  requiredMonthlyCents: Cents | null;
  monthsToCompletion: number | null;
  estimatedCompletionMonth: BillingYearMonth | null;
  status: GoalProjectionStatus;
}

/**
 * Pure deterministic savings goal progress, required contribution, and ETA calculator (BigInt-safe).
 *
 * Rules:
 *   1. Validates targetCents > 0, currentCents safe integer, monthlyContributionCents >= 0,
 *      currentMonth matches /^\d{4}-(0[1-9]|1[0-2])$/ (1970..2100), and targetDate (if non-null)
 *      is a valid Gregorian 'YYYY-MM-DD' (1970..2100).
 *   2. effectiveCurrent = Math.max(0, currentCents).
 *   3. remainingCents = Math.max(0, targetCents - effectiveCurrent).
 *   4. progressBps = remainingCents === 0
 *        ? 10_000
 *        : Number((BigInt(effectiveCurrent) * 10_000n) / BigInt(targetCents))
 *      (Floored integer in [0, 10_000]; equals 10_000 iff effectiveCurrent >= targetCents.)
 *   5. requiredMonthlyCents (when targetDate !== null):
 *      - If remainingCents === 0 -> 0.
 *      - Let targetMonth = targetDate.slice(0, 7).
 *      - Let monthsUntilTarget = Math.max(1, monthIndex(targetMonth) - monthIndex(currentMonth)).
 *      - BigInt integer ceiling: Number((BigInt(remainingCents) + BigInt(monthsUntilTarget) - 1n) / BigInt(monthsUntilTarget)).
 *      (When targetDate === null -> null.)
 *   6. monthsToCompletion & estimatedCompletionMonth:
 *      - If remainingCents === 0 -> monthsToCompletion = 0, estimatedCompletionMonth = currentMonth.
 *      - Else if monthlyContributionCents === 0 -> monthsToCompletion = null, estimatedCompletionMonth = null.
 *      - Else:
 *          monthsToCompletion = Number((BigInt(remainingCents) + BigInt(monthlyContributionCents) - 1n) / BigInt(monthlyContributionCents))
 *          estimatedCompletionMonth = addMonths(currentMonth, monthsToCompletion) if resulting year <= 9999, else null.
 *   7. status:
 *      - remainingCents === 0                                                  -> 'COMPLETED'
 *      - monthlyContributionCents === 0                                        -> 'NO_CONTRIBUTION'
 *      - targetDate === null                                                   -> 'ON_TRACK'
 *      - estimatedCompletionMonth !== null && estimatedCompletionMonth <= targetDate.slice(0, 7) -> 'ON_TRACK'
 *      - otherwise                                                             -> 'BEHIND'
 */
export function computeGoalProjection(input: GoalProjectionInput): GoalProjectionResult;
```

**Worked Reference Vectors (`src/domain/buckets-and-goals.ts`):**
- `computeBucketDrift([{ bucketId: 'a', targetBps: 5000, actualCents: 70_000 }, { bucketId: 'b', targetBps: 3000, actualCents: 20_000 }, { bucketId: 'c', targetBps: 2000, actualCents: 10_000 }])`
  → `a: { actualBps: 7000, driftBps: +2000, targetCents: 50_000, rebalanceDeltaCents: -20_000 }`, `b: { actualBps: 2000, driftBps: -1000, targetCents: 30_000, rebalanceDeltaCents: +10_000 }`, `c: { actualBps: 1000, driftBps: -1000, targetCents: 20_000, rebalanceDeltaCents: +10_000 }`, `maxAbsDriftBps: 2000`.
- `computeGoalProjection({ targetCents: 100_000, currentCents: 0, monthlyContributionCents: 10_000, currentMonth: '2026-03', targetDate: '2026-12-15' })`
  → `{ remainingCents: 100_000, progressBps: 0, requiredMonthlyCents: 11_112, monthsToCompletion: 10, estimatedCompletionMonth: '2027-01', status: 'BEHIND' }`.
- `computeGoalProjection({ targetCents: 100_000, currentCents: 99_999, monthlyContributionCents: 5_000, currentMonth: '2026-03', targetDate: '2026-04-30' })`
  → `{ remainingCents: 1, progressBps: 9_999, requiredMonthlyCents: 1, monthsToCompletion: 1, estimatedCompletionMonth: '2026-04', status: 'ON_TRACK' }`.
- `computeGoalProjection({ targetCents: 100_000, currentCents: 120_000, monthlyContributionCents: 0, currentMonth: '2026-03', targetDate: '2026-12-31' })`
  → `{ remainingCents: 0, progressBps: 10_000, requiredMonthlyCents: 0, monthsToCompletion: 0, estimatedCompletionMonth: '2026-03', status: 'COMPLETED' }`.

---

## 2. Financial Invariants (Executable Assertions for `qa-tester`)

| ID | Domain | Mathematical / System Assertion |
| :--- | :--- | :--- |
| **INV-301** | Exact 10,000-BPS Bucket Conservation | `PUT /api/v1/buckets` and `computeBucketDrift` succeed iff `1 <= count <= 20`, every `target_bps` is an integer in `[0, 10_000]`, and $\sum_i \text{target\_bps}_i = 10\_000$. Any sum `9999` or `10001` fails with `422 INVALID_BASIS_POINTS_SUM`. |
| **INV-302** | Actual-BPS & Drift Conservation | Whenever `totalAllocatedAssetsCents > 0`: $\sum_i \text{actualBps}_i = 10\_000$, $\sum_i \text{driftBps}_i = 0$, every zero-balance bucket has `actualBps === 0`, and $\forall i: \text{driftBps}_i = \text{actualBps}_i - \text{targetBps}_i$. |
| **INV-303** | Zero-Sum Rebalance Deltas | For all valid bucket portfolios (including empty `0` balance and overdrawn negative linked accounts): $\sum_i \text{rebalanceDeltaCents}_i = 0$. |
| **INV-304** | Unique Linked Accounts per Bucket Set | No two active buckets in the same scope may link to the same `linked_account_id` (`422 DUPLICATE_LINKED_ACCOUNT`), guaranteeing assets are never double-counted in `total_allocated_assets_cents`. |
| **INV-305** | Split Preview Conservation | `POST /api/v1/buckets/preview-split` returns exact integer cents per active bucket summing to `total_cents`, with `0 bps` buckets always receiving `0` cents (`INV-12`). |
| **INV-306** | Atomic Apply-Split & Self-Account Folding | `POST /api/v1/buckets/apply-split` posts ONE balanced double-entry ledger transaction (`SUM(entries) === 0`, zero `0`-cent entries, `2 <= entries.length <= 21`). When a bucket links to `source_account_id`, its allocation is folded (`source` credited `-(total - retained)`). Workspace Trial Balance stays `0`. |
| **INV-307** | Apply-Split User-Scoped Idempotency | Replaying `POST /api/v1/buckets/apply-split` with the same `(workspace_id, owner_user_id, Idempotency-Key)` and identical payload creates **0** new ledger rows and returns `200 OK` (`Idempotency-Replayed: true`); differing payload returns `409 IDEMPOTENCY_KEY_CONFLICT`; distinct `FAMILY` members never collide. |
| **INV-308** | Goal Progress Floor Monotonicity | `progressBps` is always an integer in `[0, 10_000]`, and `progressBps === 10_000` if and only if `currentCents >= targetCents` (e.g., `99_999 / 100_000` yields `9_999`, never `10_000`). |
| **INV-309** | Required Monthly Ceiling Exactness | Whenever `targetDate !== null` and `remainingCents > 0`, letting $M = \max(1, \text{targetMonth} - \text{currentMonth})$: $M \cdot \text{requiredMonthlyCents} \ge \text{remainingCents}$ AND $M \cdot (\text{requiredMonthlyCents} - 1) < \text{remainingCents}$. |
| **INV-310** | Goal ETA & Year-Rollover Consistency | Whenever `remainingCents > 0` and `monthlyContributionCents > 0`: `monthsToCompletion * monthlyContributionCents >= remainingCents` and `(monthsToCompletion - 1) * monthlyContributionCents < remainingCents`, advancing cleanly across Dec → Jan and never emitting 5-digit malformed years (`> 9999` → `null`). |
| **INV-311** | Linked Goal Live Balance Parity | When a goal has `linked_account_id`, posting a ledger deposit into that `ASSET` account immediately updates `GET /api/v1/goals`'s `current_cents`, `remaining_cents`, `progress_bps`, and `status` without mutating any cached goal column. |
| **INV-312** | M3 RBAC & Family Privacy Isolation | `VIEWER` gets `403 INSUFFICIENT_ROLE` on `PUT /buckets`, `POST /buckets/apply-split`, `POST /goals`, `PATCH /goals/:id`, `DELETE /goals/:id`. Foreign `PRIVATE` buckets, goals, and accounts are invisible in reads and return stealth `404` on direct access or linking attempts. |

---

## 3. Data Model Delta (`db/migrations/004_m3_buckets_and_goals.sql`)

### 3.1 Already Provisioned in `001_initial_schema.sql` (Do NOT Duplicate)

- `public.allocation_buckets`: `id`, `workspace_id`, `owner_user_id`, `name`, `category`, `target_bps`, `visibility`, `is_active`, `display_order` (renamed to `sort_order` in `004`), `created_at`, `updated_at`, `uq_allocation_buckets_id_workspace`.
- `public.savings_goals`: `id`, `workspace_id`, `owner_user_id`, `allocation_bucket_id` (column-scoped `ON DELETE SET NULL`), `linked_account_id` (column-scoped `ON DELETE SET NULL`), `name`, `currency`, `target_cents`, `target_date`, `visibility`, `status`, `created_at`, `updated_at`.
- `qg_app` ALREADY has `SELECT, INSERT, UPDATE` on both `allocation_buckets` and `savings_goals` from `001_initial_schema.sql:555-556`.

### 3.2 M3 Delta ER Additions

```mermaid
erDiagram
    accounts ||--o{ allocation_buckets : backs_asset
    workspaces ||--o{ bucket_split_executions : executes
    users ||--o{ bucket_split_executions : initiates
    accounts ||--o{ bucket_split_executions : funds_from_asset
    ledger_transactions ||--o| bucket_split_executions : posts_multi_leg
    allocation_buckets ||--o{ savings_goals : organizes
    accounts ||--o{ savings_goals : tracks_live_asset

    bucket_split_executions {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        uuid source_account_id FK
        uuid ledger_transaction_id UK,FK
        text idempotency_key UK
        char64 request_hash
        char3 currency
        text visibility
        bigint total_cents
        bigint net_transferred_cents
        bigint retained_in_source_cents
        date effective_date
        text description
        jsonb allocations_json
        timestamptz created_at
    }
```

### 3.3 Exact PostgreSQL 16 Migration Blueprint (`db/migrations/004_m3_buckets_and_goals.sql`)

```sql
-- QG Financeiro — Stage M3 Delta Migration (Allocation Buckets, Split Executions & Savings Goals)
-- Depends on: 001_initial_schema.sql, 002_m1_security_hardening.sql, 003_m2_cards_forecast.sql
-- Security hardening:
--   * All trigger functions pin `SET search_path = pg_catalog, public` and qualify `public.*` (QG-SEC-017)
--   * Least-privilege `qg_app`: SELECT/INSERT only on append-only `bucket_split_executions` (QG-SEC-003)

-- ============================================================================
-- 1. ALLOCATION BUCKETS: sort_order, currency, linked_account_id & ASSET GUARD
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'allocation_buckets'
       AND column_name = 'display_order'
  ) AND NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'allocation_buckets'
       AND column_name = 'sort_order'
  ) THEN
    ALTER TABLE public.allocation_buckets RENAME COLUMN display_order TO sort_order;
  END IF;
END
$$;

ALTER TABLE public.allocation_buckets
  ALTER COLUMN category SET DEFAULT 'CUSTOM';

ALTER TABLE public.allocation_buckets
  ADD COLUMN IF NOT EXISTS currency CHAR(3) NOT NULL DEFAULT 'BRL',
  ADD COLUMN IF NOT EXISTS linked_account_id UUID NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_allocation_buckets_currency'
       AND conrelid = 'public.allocation_buckets'::regclass
  ) THEN
    ALTER TABLE public.allocation_buckets
      ADD CONSTRAINT chk_allocation_buckets_currency
      CHECK (currency ~ '^[A-Z]{3}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'fk_allocation_buckets_account_workspace'
       AND conrelid = 'public.allocation_buckets'::regclass
  ) THEN
    ALTER TABLE public.allocation_buckets
      ADD CONSTRAINT fk_allocation_buckets_account_workspace
      FOREIGN KEY (linked_account_id, workspace_id)
      REFERENCES public.accounts (id, workspace_id)
      ON DELETE SET NULL (linked_account_id);
  END IF;
END
$$;

-- Enforce unique active bucket names & unique non-null linked_account_id per scope
CREATE UNIQUE INDEX IF NOT EXISTS uq_allocation_buckets_private_name_active
  ON public.allocation_buckets (workspace_id, owner_user_id, currency, lower(trim(name)))
  WHERE is_active = true AND visibility = 'PRIVATE';

CREATE UNIQUE INDEX IF NOT EXISTS uq_allocation_buckets_shared_name_active
  ON public.allocation_buckets (workspace_id, currency, lower(trim(name)))
  WHERE is_active = true AND visibility = 'SHARED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_allocation_buckets_private_account_active
  ON public.allocation_buckets (workspace_id, owner_user_id, currency, linked_account_id)
  WHERE is_active = true AND visibility = 'PRIVATE' AND linked_account_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_allocation_buckets_shared_account_active
  ON public.allocation_buckets (workspace_id, currency, linked_account_id)
  WHERE is_active = true AND visibility = 'SHARED' AND linked_account_id IS NOT NULL;

-- Validate linked_account_id is an active ASSET matching currency & visibility/owner rules (QG-SEC-017)
CREATE OR REPLACE FUNCTION public.fn_validate_allocation_bucket_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_acct RECORD;
BEGIN
  IF NEW.linked_account_id IS NOT NULL AND NEW.is_active THEN
    SELECT type, currency, visibility, owner_user_id, is_archived
      INTO v_acct
      FROM public.accounts
     WHERE id = NEW.linked_account_id
       AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'linked account % not found in workspace %',
        NEW.linked_account_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF v_acct.type <> 'ASSET' THEN
      RAISE EXCEPTION 'allocation bucket linked_account_id % must reference an ASSET account (found %)',
        NEW.linked_account_id, v_acct.type
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_acct.currency <> NEW.currency THEN
      RAISE EXCEPTION 'allocation bucket currency (%) must match linked account currency (%)',
        NEW.currency, v_acct.currency
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_acct.is_archived THEN
      RAISE EXCEPTION 'cannot link allocation bucket to archived account %', NEW.linked_account_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.visibility = 'SHARED' AND v_acct.visibility = 'PRIVATE' THEN
      RAISE EXCEPTION 'SHARED allocation bucket cannot link to PRIVATE account %', NEW.linked_account_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_acct.visibility = 'PRIVATE' AND v_acct.owner_user_id <> NEW.owner_user_id THEN
      RAISE EXCEPTION 'cannot link allocation bucket to another user''s PRIVATE account %', NEW.linked_account_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_allocation_buckets_validate_account ON public.allocation_buckets;

CREATE TRIGGER trg_allocation_buckets_validate_account
  BEFORE INSERT OR UPDATE OF linked_account_id, workspace_id, currency, visibility, owner_user_id, is_active
  ON public.allocation_buckets
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_allocation_bucket_account();

-- ============================================================================
-- 2. BUCKET SPLIT EXECUTIONS (APPEND-ONLY + USER-SCOPED IDEMPOTENCY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.bucket_split_executions (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id              UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  owner_user_id             UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  source_account_id         UUID NOT NULL,
  ledger_transaction_id     UUID NOT NULL,
  idempotency_key           TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash              CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  currency                  CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  visibility                TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  total_cents               BIGINT NOT NULL CHECK (total_cents > 0 AND total_cents <= 10000000000000),
  net_transferred_cents     BIGINT NOT NULL CHECK (net_transferred_cents > 0 AND net_transferred_cents <= total_cents),
  retained_in_source_cents  BIGINT NOT NULL DEFAULT 0 CHECK (retained_in_source_cents >= 0 AND retained_in_source_cents < total_cents),
  effective_date            DATE NOT NULL CHECK (effective_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  description               TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 255),
  allocations_json          JSONB NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_bucket_split_sum CHECK (net_transferred_cents + retained_in_source_cents = total_cents),
  CONSTRAINT uq_bucket_split_executions_ledger_tx UNIQUE (ledger_transaction_id),
  CONSTRAINT uq_bucket_split_executions_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_bucket_split_source_account_workspace
    FOREIGN KEY (source_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_bucket_split_tx_workspace
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_bucket_split_executions_workspace_date
  ON public.bucket_split_executions (workspace_id, effective_date DESC, created_at DESC);

DROP TRIGGER IF EXISTS trg_bucket_split_executions_immutable ON public.bucket_split_executions;

CREATE TRIGGER trg_bucket_split_executions_immutable
  BEFORE UPDATE OR DELETE ON public.bucket_split_executions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- ============================================================================
-- 3. SAVINGS GOALS: manual_current_cents, monthly_contribution_cents, is_active & GUARDS
-- ============================================================================

ALTER TABLE public.savings_goals
  ADD COLUMN IF NOT EXISTS manual_current_cents BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS monthly_contribution_cents BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_savings_goals_target_cents_max'
       AND conrelid = 'public.savings_goals'::regclass
  ) THEN
    ALTER TABLE public.savings_goals
      ADD CONSTRAINT chk_savings_goals_target_cents_max
      CHECK (target_cents <= 10000000000000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_savings_goals_manual_current_cents'
       AND conrelid = 'public.savings_goals'::regclass
  ) THEN
    ALTER TABLE public.savings_goals
      ADD CONSTRAINT chk_savings_goals_manual_current_cents
      CHECK (manual_current_cents >= 0 AND manual_current_cents <= 10000000000000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_savings_goals_monthly_contribution_cents'
       AND conrelid = 'public.savings_goals'::regclass
  ) THEN
    ALTER TABLE public.savings_goals
      ADD CONSTRAINT chk_savings_goals_monthly_contribution_cents
      CHECK (monthly_contribution_cents >= 0 AND monthly_contribution_cents <= 10000000000000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_savings_goals_target_date_range'
       AND conrelid = 'public.savings_goals'::regclass
  ) THEN
    ALTER TABLE public.savings_goals
      ADD CONSTRAINT chk_savings_goals_target_date_range
      CHECK (target_date IS NULL OR target_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31');
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_savings_goals_workspace_active
  ON public.savings_goals (workspace_id, visibility, owner_user_id, target_date)
  WHERE is_active = true;

-- Validate linked_account_id (active ASSET + currency + visibility) & allocation_bucket_id (visibility)
CREATE OR REPLACE FUNCTION public.fn_validate_savings_goal_links()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_acct   RECORD;
  v_bucket RECORD;
BEGIN
  IF NEW.is_active THEN
    IF NEW.linked_account_id IS NOT NULL THEN
      SELECT type, currency, visibility, owner_user_id, is_archived
        INTO v_acct
        FROM public.accounts
       WHERE id = NEW.linked_account_id
         AND workspace_id = NEW.workspace_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'linked account % not found in workspace %',
          NEW.linked_account_id, NEW.workspace_id
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      IF v_acct.type <> 'ASSET' THEN
        RAISE EXCEPTION 'savings goal linked_account_id % must reference an ASSET account (found %)',
          NEW.linked_account_id, v_acct.type
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_acct.currency <> NEW.currency THEN
        RAISE EXCEPTION 'savings goal currency (%) must match linked account currency (%)',
          NEW.currency, v_acct.currency
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_acct.is_archived THEN
        RAISE EXCEPTION 'cannot link savings goal to archived account %', NEW.linked_account_id
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.visibility = 'SHARED' AND v_acct.visibility = 'PRIVATE' THEN
        RAISE EXCEPTION 'SHARED savings goal cannot link to PRIVATE account %', NEW.linked_account_id
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_acct.visibility = 'PRIVATE' AND v_acct.owner_user_id <> NEW.owner_user_id THEN
        RAISE EXCEPTION 'cannot link savings goal to another user''s PRIVATE account %', NEW.linked_account_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF NEW.allocation_bucket_id IS NOT NULL THEN
      SELECT currency, visibility, owner_user_id, is_active
        INTO v_bucket
        FROM public.allocation_buckets
       WHERE id = NEW.allocation_bucket_id
         AND workspace_id = NEW.workspace_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'allocation bucket % not found in workspace %',
          NEW.allocation_bucket_id, NEW.workspace_id
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      IF v_bucket.currency <> NEW.currency THEN
        RAISE EXCEPTION 'savings goal currency (%) must match allocation bucket currency (%)',
          NEW.currency, v_bucket.currency
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.visibility = 'SHARED' AND v_bucket.visibility = 'PRIVATE' THEN
        RAISE EXCEPTION 'SHARED savings goal cannot link to PRIVATE allocation bucket %', NEW.allocation_bucket_id
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_bucket.visibility = 'PRIVATE' AND v_bucket.owner_user_id <> NEW.owner_user_id THEN
        RAISE EXCEPTION 'cannot link savings goal to another user''s PRIVATE allocation bucket %', NEW.allocation_bucket_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_savings_goals_validate_links ON public.savings_goals;

CREATE TRIGGER trg_savings_goals_validate_links
  BEFORE INSERT OR UPDATE OF linked_account_id, allocation_bucket_id, workspace_id, currency, visibility, owner_user_id, is_active
  ON public.savings_goals
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_savings_goal_links();

-- ============================================================================
-- 4. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    -- Append-only split executions: SELECT & INSERT ONLY (zero UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON TABLE public.bucket_split_executions TO qg_app;
    -- allocation_buckets and savings_goals already have SELECT, INSERT, UPDATE from 001_initial_schema.sql
  END IF;
END
$$;
```

---

## 4. API Contract (M3 Endpoints + Banking Web UI Mapping)

All endpoints require `Authorization: Bearer <access_token>` (live `users.token_version` + `workspace_members` RBAC check), are mounted behind `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter`, return `Cache-Control: no-store` / `Pragma: no-cache`, use strict `snake_case` JSON matching M1/M2, and enforce Zod `.strict()` schemas.

### 4.1 Endpoint Matrix

| Method | Path | Role (`workspace_members`) | Idempotency | Success Status |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/buckets` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Safe / Read | `200 OK` |
| `PUT` | `/api/v1/buckets` | `OWNER`, `PARTNER` | Idempotent full set replacement | `200 OK` |
| `POST` | `/api/v1/buckets/preview-split` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Pure read / stateless | `200 OK` |
| `POST` | `/api/v1/buckets/apply-split` | `OWNER`, `PARTNER` | **Required `Idempotency-Key` header** | `201 Created` / `200 OK` (replay) |
| `GET` | `/api/v1/goals` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Safe / Read | `200 OK` |
| `POST` | `/api/v1/goals` | `OWNER`, `PARTNER` | N/A | `201 Created` |
| `PATCH` | `/api/v1/goals/:goalId` | `OWNER`, `PARTNER` | Idempotent update | `200 OK` |
| `DELETE` | `/api/v1/goals/:goalId` | `OWNER`, `PARTNER` (soft-delete) | Soft-deactivate | `200 OK` |

---

### 4.2 Detailed Endpoint Contracts & JSON Examples

#### 4.2.1 `GET /api/v1/buckets`
- **Query Parameters:**
  - `workspace_id` (**required** UUID)
  - `currency` (optional ISO-4217 uppercase 3-letter code; default workspace's `default_currency`, `'BRL'`)
  - `visibility` (optional `'PRIVATE' | 'SHARED'`; if omitted, resolves caller's active `'PRIVATE'` set first, else active `'SHARED'` set)
- **Ordering:** `sort_order ASC, id ASC`.
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "currency": "BRL",
  "visibility": "PRIVATE",
  "buckets": [
    {
      "id": "b1111111-1111-4111-8111-111111111111",
      "workspace_id": "22222222-2222-4222-8222-222222222222",
      "owner_user_id": "11111111-1111-4111-8111-111111111111",
      "name": "Reserva de Emergência",
      "category": "EMERGENCY_RESERVE",
      "target_bps": 5000,
      "linked_account_id": "33333333-3333-4333-8333-333333333333",
      "linked_account_name": "CDB Liquidez Diária",
      "actual_cents": 70000,
      "actual_bps": 7000,
      "drift_bps": 2000,
      "target_cents": 50000,
      "rebalance_delta_cents": -20000,
      "visibility": "PRIVATE",
      "sort_order": 0
    },
    {
      "id": "b2222222-2222-4222-8222-222222222222",
      "workspace_id": "22222222-2222-4222-8222-222222222222",
      "owner_user_id": "11111111-1111-4111-8111-111111111111",
      "name": "Renda Fixa",
      "category": "FIXED_INCOME",
      "target_bps": 3000,
      "linked_account_id": "34444444-4444-4444-8444-444444444444",
      "linked_account_name": "Tesouro IPCA+",
      "actual_cents": 20000,
      "actual_bps": 2000,
      "drift_bps": -1000,
      "target_cents": 30000,
      "rebalance_delta_cents": 10000,
      "visibility": "PRIVATE",
      "sort_order": 1
    },
    {
      "id": "b3333333-3333-4333-8333-333333333333",
      "workspace_id": "22222222-2222-4222-8222-222222222222",
      "owner_user_id": "11111111-1111-4111-8111-111111111111",
      "name": "Renda Variável",
      "category": "VARIABLE_INCOME",
      "target_bps": 2000,
      "linked_account_id": "35555555-5555-4555-8555-555555555555",
      "linked_account_name": "Corretora Ações & ETFs",
      "actual_cents": 10000,
      "actual_bps": 1000,
      "drift_bps": -1000,
      "target_cents": 20000,
      "rebalance_delta_cents": 10000,
      "visibility": "PRIVATE",
      "sort_order": 2
    }
  ],
  "summary": {
    "total_allocated_assets_cents": 100000,
    "target_bps_total": 10000,
    "is_configured": true,
    "max_abs_drift_bps": 2000
  }
}
```
  *(When unconfigured: `buckets: []`, `visibility: requestedVisibility ?? null`, `summary: { total_allocated_assets_cents: 0, target_bps_total: 0, is_configured: false, max_abs_drift_bps: 0 }`.)*
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND`.

#### 4.2.2 `PUT /api/v1/buckets`
- **Request:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "visibility": "PRIVATE",
  "currency": "BRL",
  "buckets": [
    {
      "name": "Reserva de Emergência",
      "category": "EMERGENCY_RESERVE",
      "target_bps": 5000,
      "linked_account_id": "33333333-3333-4333-8333-333333333333",
      "sort_order": 0
    },
    {
      "name": "Renda Fixa",
      "category": "FIXED_INCOME",
      "target_bps": 3000,
      "linked_account_id": "34444444-4444-4444-8444-444444444444",
      "sort_order": 1
    },
    {
      "name": "Renda Variável",
      "category": "VARIABLE_INCOME",
      "target_bps": 2000,
      "linked_account_id": null,
      "sort_order": 2
    }
  ]
}
```
  *(Notes: `id` per bucket is optional UUID to preserve an existing bucket's identity; `currency` defaults to workspace `default_currency`; `category` defaults to `'CUSTOM'`; `linked_account_id` defaults to `null`; `sort_order` defaults to array index.)*
- **Response `200 OK`:** returns the exact same structure as `GET /api/v1/buckets` (`workspace_id`, `currency`, `visibility`, `buckets[]`, `summary`).
- **Errors:**
  - `400 VALIDATION_ERROR` (`buckets.length < 1` or `> 20`, non-integer `target_bps`, out of `0..10_000`, invalid UUID/currency)
  - `401 UNAUTHORIZED`
  - `403 INSUFFICIENT_ROLE` (`VIEWER`)
  - `404 WORKSPACE_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND` / `404 BUCKET_NOT_FOUND`
  - `422 INVALID_BASIS_POINTS_SUM` (`SUM(target_bps) !== 10_000`)
  - `422 DUPLICATE_BUCKET_NAME`
  - `422 DUPLICATE_LINKED_ACCOUNT`
  - `422 INVALID_ACCOUNT_TYPE` (linked account is not `'ASSET'`)
  - `422 CURRENCY_MISMATCH`
  - `422 VISIBILITY_MISMATCH` (`SHARED` bucket linking to `PRIVATE` account)
  - `422 ARCHIVED_ACCOUNT`

#### 4.2.3 `POST /api/v1/buckets/preview-split`
- **Request:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "total_cents": 800000,
  "currency": "BRL",
  "visibility": "PRIVATE"
}
```
  *(Notes: `currency` and `visibility` optional; `total_cents` required safe integer in `[1, 10_000_000_000_000]`.)*
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "currency": "BRL",
  "visibility": "PRIVATE",
  "total_cents": 800000,
  "allocations": [
    {
      "bucket_id": "b1111111-1111-4111-8111-111111111111",
      "name": "Reserva de Emergência",
      "target_bps": 5000,
      "allocated_cents": 400000,
      "linked_account_id": "33333333-3333-4333-8333-333333333333",
      "linked_account_name": "CDB Liquidez Diária"
    },
    {
      "bucket_id": "b2222222-2222-4222-8222-222222222222",
      "name": "Renda Fixa",
      "target_bps": 3000,
      "allocated_cents": 240000,
      "linked_account_id": "34444444-4444-4444-8444-444444444444",
      "linked_account_name": "Tesouro IPCA+"
    },
    {
      "bucket_id": "b3333333-3333-4333-8333-333333333333",
      "name": "Renda Variável",
      "target_bps": 2000,
      "allocated_cents": 160000,
      "linked_account_id": "35555555-5555-4555-8555-555555555555",
      "linked_account_name": "Corretora Ações & ETFs"
    }
  ]
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND`, `422 BUCKETS_NOT_CONFIGURED`.

#### 4.2.4 `POST /api/v1/buckets/apply-split`
- **Headers:**
  - `Authorization: Bearer <access_token>`
  - `Idempotency-Key: <1..128 printable ASCII chars, no whitespace>` (**required**)
- **Request:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "source_account_id": "30000000-0000-4000-8000-000000000000",
  "total_cents": 800000,
  "effective_date": "2026-03-05",
  "description": "Distribuição salário Março/2026",
  "currency": "BRL",
  "visibility": "PRIVATE"
}
```
  *(Notes: `effective_date` strict `'YYYY-MM-DD'` in `1970-01-01..2100-12-31`; `description` optional, defaults to `'Alocação por baldes (' + effective_date + ')'`; `currency` and `visibility` optional.)*
- **Response `201 Created`** (or `200 OK` + header `Idempotency-Replayed: true` on identical replay):
```json
{
  "execution_id": "c1111111-1111-4111-8111-111111111111",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "source_account_id": "30000000-0000-4000-8000-000000000000",
  "ledger_transaction_id": "57777777-7777-4777-8777-777777777777",
  "idempotency_key": "split-key-2026-03",
  "currency": "BRL",
  "visibility": "PRIVATE",
  "effective_date": "2026-03-05",
  "description": "Distribuição salário Março/2026",
  "total_cents": 800000,
  "net_transferred_cents": 800000,
  "retained_in_source_cents": 0,
  "allocations": [
    {
      "bucket_id": "b1111111-1111-4111-8111-111111111111",
      "name": "Reserva de Emergência",
      "target_bps": 5000,
      "allocated_cents": 400000,
      "transferred_cents": 400000,
      "retained_in_source": false,
      "target_account_id": "33333333-3333-4333-8333-333333333333"
    },
    {
      "bucket_id": "b2222222-2222-4222-8222-222222222222",
      "name": "Renda Fixa",
      "target_bps": 3000,
      "allocated_cents": 240000,
      "transferred_cents": 240000,
      "retained_in_source": false,
      "target_account_id": "34444444-4444-4444-8444-444444444444"
    },
    {
      "bucket_id": "b3333333-3333-4333-8333-333333333333",
      "name": "Renda Variável",
      "target_bps": 2000,
      "allocated_cents": 160000,
      "transferred_cents": 160000,
      "retained_in_source": false,
      "target_account_id": "35555555-5555-4555-8555-555555555555"
    }
  ],
  "created_at": "2026-03-05T12:00:00.000Z"
}
```
- **Errors:**
  - `400 VALIDATION_ERROR` (missing `Idempotency-Key`, invalid `total_cents`, invalid `effective_date`)
  - `401 UNAUTHORIZED`
  - `403 INSUFFICIENT_ROLE` (`VIEWER`)
  - `404 WORKSPACE_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND`
  - `409 IDEMPOTENCY_KEY_CONFLICT`
  - `422 BUCKETS_NOT_CONFIGURED`
  - `422 BUCKET_ACCOUNT_UNLINKED` (an active bucket with `allocated_cents > 0` has `linked_account_id === null`)
  - `422 NO_EXTERNAL_TRANSFER_REQUIRED` (all funded buckets link to `source_account_id` itself)
  - `422 INVALID_ACCOUNT_TYPE` (`source_account` is not `'ASSET'`)
  - `422 CURRENCY_MISMATCH`
  - `422 ARCHIVED_ACCOUNT`

#### 4.2.5 `GET /api/v1/goals`
- **Query Parameters:**
  - `workspace_id` (**required** UUID)
  - `currency` (optional ISO-4217 uppercase 3-letter code)
  - `include_inactive` (optional `'true' | 'false'`, default `'false'`)
- **Visibility Rule:** Strictly filters to `(visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = auth.userId))`. Ordered by `target_date ASC NULLS LAST, created_at ASC, id ASC`.
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "current_month": "2026-03",
  "goals": [
    {
      "id": "g1111111-1111-4111-8111-111111111111",
      "workspace_id": "22222222-2222-4222-8222-222222222222",
      "owner_user_id": "11111111-1111-4111-8111-111111111111",
      "name": "Reserva de Emergência (6 meses)",
      "currency": "BRL",
      "target_cents": 3000000,
      "current_cents": 1500000,
      "manual_current_cents": 0,
      "remaining_cents": 1500000,
      "progress_bps": 5000,
      "target_date": "2026-12-31",
      "monthly_contribution_cents": 200000,
      "required_monthly_cents": 166667,
      "months_to_completion": 8,
      "estimated_completion_month": "2026-11",
      "projection_status": "ON_TRACK",
      "allocation_bucket_id": "b1111111-1111-4111-8111-111111111111",
      "linked_account_id": "33333333-3333-4333-8333-333333333333",
      "linked_account_name": "CDB Liquidez Diária",
      "visibility": "PRIVATE",
      "status": "ACTIVE",
      "is_active": true,
      "created_at": "2026-03-01T12:00:00.000Z"
    }
  ],
  "summary": {
    "total_target_cents": 3000000,
    "total_current_cents": 1500000,
    "total_remaining_cents": 1500000,
    "completed_count": 0,
    "active_count": 1
  },
  "count": 1
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND`.

#### 4.2.6 `POST /api/v1/goals`
- **Request:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "name": "Reserva de Emergência (6 meses)",
  "currency": "BRL",
  "target_cents": 3000000,
  "target_date": "2026-12-31",
  "monthly_contribution_cents": 200000,
  "manual_current_cents": 0,
  "allocation_bucket_id": "b1111111-1111-4111-8111-111111111111",
  "linked_account_id": "33333333-3333-4333-8333-333333333333",
  "visibility": "PRIVATE"
}
```
- **Response `201 Created`:** returns the full computed goal object (exact shape as `goals[]` element in `GET /api/v1/goals`).
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND` / `404 BUCKET_NOT_FOUND`, `422 INVALID_ACCOUNT_TYPE` / `422 CURRENCY_MISMATCH` / `422 VISIBILITY_MISMATCH` / `422 ARCHIVED_ACCOUNT`.

#### 4.2.7 `PATCH /api/v1/goals/:goalId`
- **Request** (`.strict()`, at least 1 field required):
```json
{
  "name": "Reserva de Emergência (8 meses)",
  "target_cents": 4000000,
  "target_date": "2027-06-30",
  "monthly_contribution_cents": 250000,
  "manual_current_cents": 0,
  "allocation_bucket_id": "b1111111-1111-4111-8111-111111111111",
  "linked_account_id": "33333333-3333-4333-8333-333333333333",
  "status": "ACTIVE"
}
```
  *(Note: `status` patch allows `'ACTIVE' | 'PAUSED'`; `'ARCHIVED'` is handled by `DELETE /api/v1/goals/:goalId`.)*
- **Response `200 OK`:** returns the updated full computed goal object.
- **Errors:** `400 VALIDATION_ERROR` (empty body or invalid fields), `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 GOAL_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND` / `404 BUCKET_NOT_FOUND`, `422 INVALID_ACCOUNT_TYPE` / `422 CURRENCY_MISMATCH` / `422 VISIBILITY_MISMATCH` / `422 ARCHIVED_ACCOUNT`.

#### 4.2.8 `DELETE /api/v1/goals/:goalId`
- **Behavior:** Soft-deactivates (`is_active = false, status = 'ARCHIVED'`) after verifying active membership (`OWNER` or `PARTNER`) and visibility (`PRIVATE` goals deletable only by `owner_user_id`).
- **Response `200 OK`:**
```json
{
  "id": "g1111111-1111-4111-8111-111111111111",
  "is_active": false
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 GOAL_NOT_FOUND` (unknown, already inactive, cross-workspace, or foreign `PRIVATE`).

---

### 4.3 Auth / RBAC / BOLA Trust Boundaries (M3)

| Scenario | Enforcement Rule | Status |
| :--- | :--- | :--- |
| Cross-workspace `workspace_id`, `:goalId`, `linked_account_id`, `source_account_id`, `allocation_bucket_id` | Verify active `workspace_members` row + same `workspace_id` in PostgreSQL | `404 *_NOT_FOUND` |
| Foreign `PRIVATE` bucket, goal, or linked account inside a `FAMILY` workspace (even by `OWNER`) | `visibility = 'PRIVATE' => owner_user_id === auth.userId` | `404 *_NOT_FOUND` (excluded from reads) |
| `VIEWER` calling `PUT /buckets`, `POST /buckets/apply-split`, `POST /goals`, `PATCH /goals/:id`, `DELETE /goals/:id` | Live DB role check (`workspace_members.role`) | `403 INSUFFICIENT_ROLE` |
| `SHARED` bucket or `SHARED` goal referencing a `PRIVATE` account/bucket | Checked in both service & DB triggers (`trg_allocation_buckets_validate_account`, `trg_savings_goals_validate_links`) | `422 VISIBILITY_MISMATCH` |

---

### 4.4 Banking Web UI Screen-to-API Contract (Tab 5 + Overview Card — Parallel `ui-builder`)

| UI Surface (`frontend/src/`) | Primary APIs Consumed | Key Banking UX & Privacy Mask Requirements |
| :--- | :--- | :--- |
| **Tab 5 — Buckets & Goals (`activeTab === 'buckets'`, `BucketsGoalsView.tsx`)** | `GET/PUT /api/v1/buckets`, `POST /api/v1/buckets/preview-split`, `POST /api/v1/buckets/apply-split`, `GET/POST/PATCH/DELETE /api/v1/goals`, `GET /api/v1/accounts` (`type=ASSET`) | **Section A (Allocation Buckets & Drift):** Live basis-point editor (`50,00%` ↔ `5000 bps` integer math, live green/red `100,00%` sum validator blocking save unless `=== 10_000`), linked `ASSET` dropdown (disabling already-picked accounts), visual Target vs Actual bar + `drift_bps` & `rebalance_delta_cents` badges (`+R$ ...` underweight vs `-R$ ...` overweight). **Section B (Income Split Drawer/Panel):** Enter income amount (`MoneyInput` with `masked={isPrivate}`), click Preview Split (`preview-split`) to inspect exact cent breakdown, pick `source_account_id` + `effective_date`, and Execute Split (`apply-split` with fresh UUID v4 `Idempotency-Key` retained across retries). **Section C (Savings Goals):** Progress cards (`progress_bps / 100`% bar), status pills (`COMPLETED` emerald, `ON_TRACK` sky, `BEHIND` amber, `NO_CONTRIBUTION` slate), ETA month (`estimated_completion_month`) & `required_monthly_cents`, plus Create/Edit modal & soft-archive confirm. |
| **Overview Allocation Health Card (`OverviewView.tsx`)** | `GET /api/v1/buckets?workspace_id=...`, `GET /api/v1/goals?workspace_id=...` | Compact executive card in `OverviewView` showing: Configured status (`is_configured`), Max Drift badge (`max_abs_drift_bps` — emerald `<= 300 bps`, amber `301..1000 bps`, rose `> 1000 bps`), top 3 bucket target-vs-actual mini bars, active goals aggregate progress (`total_current_cents / total_target_cents`), and one-click button navigating to Tab 5 (`onNavigate('buckets')`). |
| **Global Privacy Mask Parity (`PrivacyContext` + `MoneyInput`, `QG-SEC-030`)** | All M3 views & modals | When Privacy Mask is active, mask **every** monetary display (`actual_cents`, `rebalance_delta_cents`, `allocated_cents`, `target_cents`, `current_cents`, `remaining_cents`, `monthly_contribution_cents`, `required_monthly_cents`) AND pre-populated `MoneyInput` fields in Edit Goal and Split panels (`•••••`), while keeping percentage basis-point targets (`50,00%`) readable. |

---

## 5. Edge Cases, Failure Modes & MVP v1 Production Hardening Checklist

### 5.1 Backend (`backend-engineer`)
- [ ] **Pure Domain Module (`src/domain/buckets-and-goals.ts`):** Implement `computeBucketDrift` and `computeGoalProjection` with BigInt intermediate arithmetic, zero external dependencies, and exact `BucketsGoalsError` codes.
- [ ] **Migration `004_m3_buckets_and_goals.sql`:** Rename `display_order` → `sort_order` idempotently, default `category = 'CUSTOM'`, add `currency`, `linked_account_id`, `bucket_split_executions`, and `savings_goals` M3 columns; pin `SET search_path = pg_catalog, public` on all new triggers (`QG-SEC-017`); grant `SELECT, INSERT` only on `bucket_split_executions` to `qg_app`.
- [ ] **Global Lock Order & `42501` Safety:** Lock `accounts (ORDER BY id ASC FOR UPDATE)` → `allocation_buckets (ORDER BY id ASC FOR UPDATE)` → `savings_goals (FOR UPDATE)`. NEVER lock append-only `ledger_transactions`, `ledger_entries`, `statement_payments`, or `bucket_split_executions`.
- [ ] **Self-Account Folding & `QG-SEC-029` Internal Key:** Fold `linked_account_id === source_account_id` cleanly in `apply-split` (`422 NO_EXTERNAL_TRANSFER_REQUIRED` when `net_transferred_cents === 0`); use `` `internal bs:${sha256(...)}` `` for the generated ledger transaction; handle concurrent `Idempotency-Key` collisions via post-lock re-check + `ON CONFLICT DO NOTHING` (`25P02`-safe).
- [ ] **Demo / In-Memory Parity:** Keep `in-memory-m3-repository.ts` (excluded from `tsconfig.build.json` + CI prod-dist check just like `in-memory-{m1,m2}-repository.ts` per `QG-SEC-027`!) strictly matching `pg-m3-repository.ts` behavior for offline API Jest tests and `dev:demo`.
- [ ] **MVP v1 Production Hardening Carry-Forwards (`SEC-04`):**
  - `QG-SEC-015`: Add `.nvmrc` (`22`) and SHA-pin GitHub Actions in `.github/workflows/ci.yml`.
  - `QG-SEC-016`: Add structured JSON logger with automatic redaction (`password`, `authorization`, `access_token`, `password_hash`, `jwt`) + document encrypted `pg_dump` (`age`/`gpg`, `chmod 600`) backup & restore verification runbook.
  - `QG-SEC-014`: Pin `Dockerfile` and `docker-compose.yml` base images cleanly (or verify reproducible release pinning).

### 5.2 UI (`ui-builder`)
- [ ] **Basis-Points Exact Input:** Edit percentages with 2 decimal places (`33,33%` → `3333` integer bps via string digit parsing, zero float `* 100` bugs) and show live remaining bps to reach `100,00%` (`10_000 bps`).
- [ ] **Apply-Split Idempotency & Error Handling:** Generate fresh UUID v4 `Idempotency-Key` on split submission, disable submit while in-flight, and surface `422 BUCKET_ACCOUNT_UNLINKED` (with prompt to link accounts) and `422 NO_EXTERNAL_TRANSFER_REQUIRED` cleanly.
- [ ] **Privacy Mask Completeness (`QG-SEC-030`):** Wire `usePrivacy()` into `BucketsGoalsView`, `OverviewView` Allocation Health Card, and all M3 modals (`MoneyInput masked={isPrivate}` on pre-populated Goal/Split inputs).
- [ ] **Zero Demo Leaks (`QG-SEC-028`):** Keep `frontend/dist/` free of any demo credentials, `dangerouslySetInnerHTML`, or `localStorage` token storage.

### 5.3 QA (`qa-tester`)
- [ ] **Domain Math Tests (`buckets-and-goals.ts`):** Verify `computeBucketDrift` across exact splits, indivisible 3-way actuals (`33_333 / 33_333 / 33_333` → `[3334, 3333, 3333]`), zero total assets, overdrawn negative bucket balances, `0 bps` buckets, large `5_000_000_000_000` cent BigInt precision, and error codes (`> 20` buckets, `sum !== 10_000`, duplicate `bucketId`). Verify `computeGoalProjection` for `COMPLETED`, `ON_TRACK`, `BEHIND`, `NO_CONTRIBUTION`, `99_999 / 100_000 -> 9_999 bps`, `Dec -> Jan` rollover, past `targetDate`, and huge horizon (`year > 9999 -> null`).
- [ ] **Buckets API & Ledger Integration Tests:** `PUT /buckets` rejects `9999`/`10001` bps (`422`), duplicate names (`422`), duplicate `linked_account_id` (`422`), non-`ASSET` account (`422`); soft-deactivates removed buckets while preserving kept IDs; `preview-split` matches `allocateByBasisPoints`; `apply-split` posts balanced multi-leg ledger tx, folds self-linked source bucket cleanly (`net_transferred_cents < total_cents`), rejects unlinked funded buckets (`422 BUCKET_ACCOUNT_UNLINKED`) and all-self splits (`422 NO_EXTERNAL_TRANSFER_REQUIRED`), and handles concurrent idempotency replays (`201` + `200 Idempotency-Replayed: true`, mismatch `409`).
- [ ] **Goals API & Live Balance Tests:** Linked goal tracks live `ASSET` ledger balance immediately after deposit; manual goal tracks `manual_current_cents`; `PATCH` updates fields; `DELETE` soft-deactivates (`200 { id, is_active: false }`) and hides from `GET /goals`; second `DELETE` returns `404`.
- [ ] **Family RBAC & Privacy Tests:** `VIEWER` gets `403` on all M3 writes; Partner B cannot view, link, or split against Partner A's `PRIVATE` buckets, goals, or accounts (`404`); `SHARED` bucket/goal linking to `PRIVATE` account fails with `422`.

### 5.4 AppSec (`appsec-auditor`)
- [ ] **Concurrent Apply-Split & Bucket Edit Races:** Fire parallel identical `apply-split` calls (verify single ledger tx, zero `25P02`/`42501`/`500`) and concurrent `PUT /buckets` + `apply-split` calls (verify lock ordering prevents deadlocks).
- [ ] **Cross-Tenant & Family BOLA on Linked Entities:** Attempt `PUT /buckets` or `POST /goals` with another user's `PRIVATE` `linked_account_id` or `allocation_bucket_id`, and attempt `PATCH`/`DELETE` on another user's `PRIVATE` goal — all MUST return stealth `404`.
- [ ] **Database Privilege & Trigger Audit (`004`):** Confirm `qg_app` cannot `UPDATE`/`DELETE` `bucket_split_executions`, cannot `DELETE` `allocation_buckets` or `savings_goals`, and both new trigger functions (`fn_validate_allocation_bucket_account`, `fn_validate_savings_goal_links`) set `SET search_path = pg_catalog, public`.
- [ ] **MVP v1 Final Release Gate:** Verify `0` vulnerabilities in both backend & frontend `npm audit`, production `dist/` excludes all demo/in-memory files, `frontend/dist/` excludes demo strings, PII redaction works in auth/error logs, and CI uses SHA-pinned actions.
