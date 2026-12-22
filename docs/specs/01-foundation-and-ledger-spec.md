# QG Financeiro — Specification 01: Foundation, Double-Entry Ledger & Core Financial Math

- **Status:** Canonical (M0 Sign-Off `PASS` / M1 Kickoff Locked — Hardened per AppSec Audits `SEC-01` & `SEC-02`)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer` — `src/`, `db/migrations/`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Scope:**
  - **Milestone 0 (M0):** Liveness/readiness checks (`GET /health`, `GET /health/ready`) and pure domain math contracts (`src/domain/money.ts`, `src/domain/billing-cycle.ts`).
  - **Milestone 1 (M1):** Authentication, Personal Workspace bootstrap (with Day-1 `FAMILY` extensibility), Chart of Accounts, Immutable Double-Entry Ledger, and Ledger-Derived Account Balances.
  - **Milestone 2 Readiness (Schema & Pure Math):** Credit cards, billing cycles, installment plans (*parcelas*), allocation buckets (basis points), and savings goals schemas and math invariants.

---

## Non-Negotiable Engineering Axioms

1. **Integer Cents Only (`amount_cents`):** Floating-point numbers (`FLOAT`, `DOUBLE PRECISION`, JS decimal arithmetic) are strictly forbidden for monetary quantities. All money is stored as signed 64-bit integers (`BIGINT` in PostgreSQL) paired with an ISO-4217 currency code (`BRL` default).
2. **Basis Points Only (`target_bps`):** Allocation percentages use non-negative integers in basis points where `10_000 bps = 100.00%` (`1 bps = 0.01%`).
3. **Double-Entry Integrity:** Every balance-changing financial event MUST be recorded as an immutable `ledger_transactions` header with `>= 2` non-zero `ledger_entries` rows summing to **exactly zero** (`SUM(amount_cents) = 0`). Corrections are performed via explicit compensating reversal transactions, never `UPDATE`/`DELETE`.
4. **Day-1 Family Extensibility:** All core financial entities are scoped by `workspace_id` (`PERSONAL` | `FAMILY`), governed by `workspace_members.role` (`OWNER` | `PARTNER` | `VIEWER`), and tagged with `visibility` (`PRIVATE` | `SHARED`) plus `owner_user_id`.
5. **Single Source of Truth:** Account balances are computed from immutable `ledger_entries`, never mutated via cached balance columns.

---

## 1. User Stories & Business Rules

### 1.1 M0 — Service Health & Database Readiness

- **US-001 (Liveness Probe):** As an operator or orchestration layer, I can call `GET /health` without authentication to verify the HTTP server process is responsive.
- **US-002 (Readiness Probe):** As an operator or load balancer, I can call `GET /health/ready` without authentication to verify the service can execute a round-trip query against PostgreSQL before receiving application traffic.

**Business Rules:**
- **BR-001:** `GET /health` MUST NOT depend on PostgreSQL connectivity and MUST return `200 OK` with `{ status: "ok", service: "qg-financeiro", timestamp }`.
- **BR-002:** `GET /health/ready` MUST call `checkDatabaseHealth()` (from `src/db/pool.ts`), which executes `SELECT 1` with a bounded timeout (recommended `<= 2000ms`).
- **BR-003:** If PostgreSQL responds cleanly, `GET /health/ready` returns `200 OK` (`status: "ready"`, `checks.database: "up"`). If the database query fails or times out, it returns `503 Service Unavailable` (`status: "not_ready"`, `checks.database: "down"`).
- **BR-004:** Neither health endpoint may leak database connection strings, hostnames, credentials, SQL error details, or stack traces.

---

### 1.2 M1 — Authentication & Personal Workspace Bootstrap (Day-1 Family Extensible)

- **US-101 (User Registration & Workspace Bootstrap):** As a new user, I can register with my email, password, and display name so that my account and default `PERSONAL` workspace are atomically created and I immediately receive an access token.
- **US-102 (User Login):** As a registered user, I can authenticate with email and password to receive a short-lived Bearer JWT access token.
- **US-103 (Workspace Discovery):** As an authenticated user, I can call `GET /api/v1/workspaces/me` to retrieve all active workspaces I belong to (`PERSONAL` and future `FAMILY` workspaces) along with my role in each workspace.

**Business Rules:**
- **BR-101 (Email Normalization & Uniqueness):** `email` MUST be trimmed and lowercased before storage and lookup. Case-insensitive uniqueness is enforced at the database level.
- **BR-102 (Password Hashing & Constant-Time Login Verification — `QG-SEC-008`):** Passwords MUST be at least **12 characters** and at most **128 characters**. Store only a memory-hard password hash using Node.js built-in **`crypto.scrypt`** with exact baseline parameters **`N = 65536, r = 8, p = 1, keylen = 64`**, **`maxmem = 128 * 1024 * 1024`** (128 MiB), and a per-user 16-byte cryptographic salt (`crypto.randomBytes(16)`), stored in a self-describing parameter format (e.g., `scrypt$N=65536$r=8$p=1$<salt_hex>$<hash_hex>`). Verify using **`crypto.timingSafeEqual`**. Plaintext passwords MUST never be logged or returned.
- **BR-103 (Atomic Bootstrap & Self-Hosted Signup Gate — `QG-SEC-005`):**
  - Controlled by boolean environment variable **`ALLOW_PUBLIC_REGISTRATION`** (default `true` in `development` and `test`; default **`false`** in `production`).
  - When `ALLOW_PUBLIC_REGISTRATION = false`: registration runs under a transaction-scoped advisory lock (`pg_advisory_xact_lock`) and allows **ONLY the very first bootstrap user** when `users` is empty. Once at least one user exists, `POST /api/v1/auth/register` MUST immediately return **`403 REGISTRATION_DISABLED`** *before* checking email existence (zero user enumeration in self-hosted production mode).
  - When registration is allowed, run inside a single ACID transaction (`withTransaction`):
    1. Create `users` record (`token_version = 1`).
    2. Create default `workspaces` record (`type = 'PERSONAL'`, `default_currency = 'BRL'`, `name = 'Personal HQ'`).
    3. Create `workspace_members` record (`role = 'OWNER'`, `status = 'ACTIVE'`).
- **BR-104 (Anti-Enumeration on Login):** Failed login due to unknown email OR wrong password MUST return the exact same `401 Unauthorized` response (`error: "INVALID_CREDENTIALS"`). When the email is not found, the handler MUST still run `scrypt` (`N=65536, r=8, p=1, keylen=64`) against a precomputed dummy hash before returning `401` to neutralize timing side-channels.
- **BR-105 (Live RBAC, `token_version` & JWT Pinning — `QG-SEC-008`):** JWT tokens authenticate identity with claims `{ sub: user_id, ver: token_version, iss: 'qg-financeiro', aud: 'qg-financeiro-api', iat, exp, jti }`, MUST pin verification strictly to **`algorithms: ['HS256']`** (rejecting `alg: none` or mismatched algorithms), and use short TTL (`JWT_ACCESS_TTL`, default `15m` / `900` seconds). Every authenticated request MUST verify live `users.token_version === jwt.ver` in PostgreSQL (`401 UNAUTHORIZED` on mismatch), and every workspace-scoped request MUST verify live `workspace_members` (`status = 'ACTIVE'` and `role`) in PostgreSQL so revocations, password rotations, and role changes take effect immediately.
- **BR-106 (Family Extensibility Roles):**
  - `OWNER`: Full read/write access to workspace settings, member management (Phase 2), all `SHARED` records, and their own `PRIVATE` records.
  - `PARTNER`: Read/write access to all `SHARED` financial records and their own `PRIVATE` records. Cannot delete the workspace or demote/remove an `OWNER`.
  - `VIEWER`: Read-only access to `SHARED` records (and their own `PRIVATE` records, if any exist). Forbidden (`403`) from creating accounts or posting transactions.
- **BR-107 (Visibility Model):**
  - `PRIVATE` records are strictly visible and usable ONLY by `owner_user_id` (even an `OWNER` of a `FAMILY` workspace cannot read another member's `PRIVATE` account or transactions).
  - `SHARED` records are visible to all `ACTIVE` members of the workspace according to their role permissions.

---

### 1.3 M1 — Chart of Accounts & Immutable Double-Entry Ledger

- **US-104 (Create Account):** As an `OWNER` or `PARTNER`, I can create typed accounts (`ASSET`, `LIABILITY`, `INCOME`, `EXPENSE`, `EQUITY`) inside a workspace with explicit ISO-4217 currency and visibility (`PRIVATE` | `SHARED`).
- **US-105 (Post Balanced Transaction):** As an `OWNER` or `PARTNER`, I can post a balanced double-entry transaction with an `Idempotency-Key` so that transfers, income receipts, expenses, credit card charges, and statement payments are atomically recorded with zero-sum integrity.
- **US-106 (Reverse a Transaction):** As an `OWNER` or `PARTNER`, I can correct a previously posted transaction by posting an explicit reversal transaction referencing `reversal_of_transaction_id`, preserving full auditability.
- **US-107 (Query Account Balance):** As an authorized workspace member, I can query an account's current (or historical `as_of`) balance computed directly from `ledger_entries`.
- **US-108 (List Visible Accounts):** As an authorized workspace member (`OWNER`, `PARTNER`, `VIEWER`), I can list accounts in a workspace filtered by optional `type`, `visibility`, or archive status, seeing only `SHARED` accounts and my own `PRIVATE` accounts.
- **US-109 (List Visible Transactions):** As an authorized workspace member (`OWNER`, `PARTNER`, `VIEWER`), I can retrieve a paginated list of posted ledger transactions (with nested entries) in a workspace filtered by optional `account_id`, date range, or `visibility`, seeing only `SHARED` transactions and my own `PRIVATE` transactions.

**Business Rules:**
- **BR-108 (Signed Double-Entry Sign Convention):** `ledger_entries.amount_cents` is signed:
  - **`amount_cents > 0` (Debit):** Increases `ASSET` and `EXPENSE`; decreases `LIABILITY`, `INCOME`, and `EQUITY`.
  - **`amount_cents < 0` (Credit):** Decreases `ASSET` and `EXPENSE`; increases `LIABILITY`, `INCOME`, and `EQUITY`.
- **BR-109 (Normal-Side Balance Presentation):**
  - `signed_balance_cents = SUM(ledger_entries.amount_cents)` (raw debit-positive sum).
  - `balance_cents`:
    - Debit-normal (`ASSET`, `EXPENSE`): `balance_cents = signed_balance_cents`
    - Credit-normal (`LIABILITY`, `INCOME`, `EQUITY`): `balance_cents = -signed_balance_cents`
  - Example: R$ 1.000,00 charged on a `LIABILITY` credit card yields `signed_balance_cents = -100000` and `balance_cents = 100000` (R$ 1.000,00 owed).
- **BR-110 (Single-Workspace, Single-Currency & Bounded Entries Rule):** Every account referenced by a `ledger_transaction` MUST belong to the exact same `workspace_id`, MUST NOT be archived (`is_archived = false`), and MUST share the exact same `currency` (enforced at both API and PostgreSQL composite-FK layers; M1 single-currency scope). Every `POST /api/v1/transactions` request MUST contain between **2 and 50** entries (`2 <= entries.length <= 50`).
- **BR-111 (Visibility Consistency Rule):** If ANY entry in a transaction references a `PRIVATE` account:
  1. That account's `owner_user_id` MUST equal the authenticated caller's `user_id` (otherwise return `404 ACCOUNT_NOT_FOUND`).
  2. The transaction's `visibility` MUST be `'PRIVATE'` (attempting to post a `SHARED` transaction touching a `PRIVATE` account returns `422 VISIBILITY_MISMATCH`).
  Both rules are doubly enforced at the PostgreSQL trigger layer (`fn_validate_ledger_entry_insert`).
- **BR-112 (Idempotency Key Semantics — User-Scoped for Family Privacy):** `POST /api/v1/transactions` REQUIRES an `Idempotency-Key` HTTP header (1–128 printable ASCII chars, no whitespace). Uniqueness and replay lookups are strictly scoped to **`(workspace_id, owner_user_id, idempotency_key)`** (`QG-SEC-004`), ensuring members of a `FAMILY` workspace can never collide on or replay another member's `PRIVATE` transactions.
  - Compute `request_hash` = SHA-256 hex digest of the canonicalized request payload (`workspace_id`, `effective_date`, `description`, `visibility`, `reversal_of_transaction_id`, ordered `entries`).
  - First request with `(workspace_id, owner_user_id, idempotency_key)`: persist transaction and return `201 Created`.
  - Replay with same `(workspace_id, owner_user_id, idempotency_key)` and identical `request_hash`: return `200 OK` with header `Idempotency-Replayed: true` and the exact originally persisted transaction payload.
  - Replay with same `(workspace_id, owner_user_id, idempotency_key)` and different `request_hash`: return `409 Conflict` (`IDEMPOTENCY_KEY_CONFLICT`).
- **BR-113 (Explicit Reversals Only — Exact Visibility Parity & No Reversal Chains):**
  - Posted `ledger_transactions` and `ledger_entries` MUST NEVER be modified or deleted.
  - When `reversal_of_transaction_id` is supplied:
    1. Target transaction must exist in the same `workspace_id` and be accessible to the caller.
    2. **Exact Visibility Parity (`QG-SEC-018`):** `NEW.visibility` MUST equal `target.visibility` (a `SHARED` transaction MUST be reversed as `SHARED`, never hidden as `PRIVATE`; a `PRIVATE` transaction MUST be reversed as `PRIVATE` by the same `owner_user_id`), enforced at both API (`422 VISIBILITY_MISMATCH`) and PostgreSQL trigger layers.
    3. Target transaction must NOT already have a reversal (enforced by a unique partial index; duplicate reversal returns `409 TRANSACTION_ALREADY_REVERSED`).
    4. Submitted `entries` MUST exactly negate the target transaction's entries (same multiset of `(account_id, -amount_cents)`), otherwise return `422 INVALID_REVERSAL_ENTRIES`.
    5. Target transaction MUST NOT itself be a reversal (`target.reversal_of_transaction_id IS NULL`); reversal-of-reversal chains are rejected at both API (`422 REVERSAL_OF_REVERSAL_FORBIDDEN`) and PostgreSQL trigger layers (`QG-SEC-006`).

---

### 1.4 Core Pure Domain Math Contracts (M0/M1 Shared Contract)

> **Contract Lock:** The exact module paths, exported symbols, parameter signatures, return shapes, error classes, and deterministic tie-breaking rules below are binding for both **Agent 2 (`backend-engineer` in `src/domain/`)** and **Agent 4 (`qa-tester` in `tests/`)**. Pure domain modules MUST have zero database, Express, or system-clock dependencies.

#### 1.4.1 `src/domain/money.ts`

```ts
export const BASIS_POINTS_TOTAL = 10_000 as const;

/** Signed safe integer representing minor currency units (e.g., 10000 = R$ 100.00). */
export type Cents = number;

/** Non-negative safe integer in [0, 10_000] where 10_000 = 100.00%. */
export type BasisPoints = number;

/** ISO-4217 3-letter uppercase currency code (default 'BRL'). */
export type CurrencyCode = 'BRL' | 'USD' | 'EUR' | (string & {});

/** Controls where indivisible remainder cents are placed when splitting installments. */
export type RemainderStrategy = 'FIRST' | 'LAST';

export interface LedgerEntryInput {
  accountId: string;
  amountCents: Cents;
}

export interface AllocationBucketInput {
  bucketId: string;
  targetBps: BasisPoints;
}

export interface AllocationBucketResult {
  bucketId: string;
  targetBps: BasisPoints;
  allocatedCents: Cents;
}

export type DomainMathErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_TOTAL_AMOUNT'
  | 'INVALID_INSTALLMENT_COUNT'
  | 'INVALID_BASIS_POINTS'
  | 'BASIS_POINTS_SUM_MISMATCH'
  | 'EMPTY_ALLOCATION_BUCKETS'
  | 'DUPLICATE_BUCKET_ID'
  | 'INVALID_BUCKET_ID'
  | 'INSUFFICIENT_LEDGER_ENTRIES'
  | 'ZERO_AMOUNT_ENTRY'
  | 'UNBALANCED_LEDGER_ENTRIES';

export class DomainMathError extends Error {
  public readonly code: DomainMathErrorCode;

  constructor(code: DomainMathErrorCode, message: string) {
    super(message);
    this.name = 'DomainMathError';
    this.code = code;
  }
}

/**
 * Splits a positive integer cent amount into `installmentCount` exact integer installments
 * using the penny-spread algorithm so that:
 *   1. SUM(result) === totalCents
 *   2. result.length === installmentCount
 *   3. max(result) - min(result) <= 1 cent
 *
 * Remainder distribution:
 *   - strategy === 'FIRST' (default): first `remainder` installments receive `base + 1`, rest receive `base`.
 *   - strategy === 'LAST': last `remainder` installments receive `base + 1`, earlier ones receive `base`.
 *
 * Validation errors (throws DomainMathError):
 *   - !Number.isSafeInteger(totalCents)                         -> 'INVALID_INTEGER_CENTS'
 *   - totalCents <= 0                                           -> 'INVALID_TOTAL_AMOUNT'
 *   - !Number.isSafeInteger(installmentCount) || installmentCount < 1 -> 'INVALID_INSTALLMENT_COUNT'
 */
export function splitInstallments(
  totalCents: Cents,
  installmentCount: number,
  strategy?: RemainderStrategy,
): Cents[];

/**
 * Allocates a non-negative integer cent amount across buckets whose `targetBps` sum to 10_000
 * using Hamilton's Largest Remainder Method with BigInt intermediate arithmetic (overflow-safe).
 *
 * Algorithm:
 *   1. For each bucket i:
 *        numerator   = BigInt(totalCents) * BigInt(bucket.targetBps)
 *        floorCents  = Number(numerator / 10_000n)
 *        remFraction = numerator % 10_000n
 *   2. remainingCents = totalCents - SUM(floorCents)
 *   3. Sort bucket indices by:
 *        (a) remFraction DESC
 *        (b) targetBps DESC
 *        (c) original input index ASC (100% deterministic tie-break)
 *   4. Add +1 cent to the top `remainingCents` buckets.
 *   5. Return results in the ORIGINAL input order of `buckets`.
 *
 * Validation errors (throws DomainMathError):
 *   - !Number.isSafeInteger(totalCents)                                -> 'INVALID_INTEGER_CENTS'
 *   - totalCents < 0                                                   -> 'INVALID_TOTAL_AMOUNT'
 *   - buckets.length === 0                                             -> 'EMPTY_ALLOCATION_BUCKETS'
 *   - bucket.bucketId.trim().length === 0                              -> 'INVALID_BUCKET_ID'
 *   - duplicate bucket.bucketId                                        -> 'DUPLICATE_BUCKET_ID'
 *   - !Number.isSafeInteger(bucket.targetBps) || targetBps < 0 || targetBps > 10_000 -> 'INVALID_BASIS_POINTS'
 *   - SUM(bucket.targetBps) !== 10_000                                 -> 'BASIS_POINTS_SUM_MISMATCH'
 */
export function allocateByBasisPoints(
  totalCents: Cents,
  buckets: readonly AllocationBucketInput[],
): AllocationBucketResult[];

/**
 * Asserts double-entry balance invariants for a set of ledger entry inputs.
 * Uses BigInt summation internally so large entries cannot overflow intermediate addition.
 *
 * Validation errors (throws DomainMathError):
 *   - entries.length < 2                      -> 'INSUFFICIENT_LEDGER_ENTRIES'
 *   - !Number.isSafeInteger(e.amountCents)    -> 'INVALID_INTEGER_CENTS'
 *   - e.amountCents === 0                     -> 'ZERO_AMOUNT_ENTRY'
 *   - BigInt SUM(e.amountCents) !== 0n        -> 'UNBALANCED_LEDGER_ENTRIES'
 */
export function assertBalancedEntries(entries: readonly LedgerEntryInput[]): void;
```

**Worked Reference Vectors (`src/domain/money.ts`):**
- `splitInstallments(10000, 3)` → `[3334, 3333, 3333]`
- `splitInstallments(10000, 3, 'LAST')` → `[3333, 3333, 3334]`
- `splitInstallments(10000, 6, 'FIRST')` → `[1667, 1667, 1667, 1667, 1666, 1666]`
- `splitInstallments(10000, 6, 'LAST')` → `[1666, 1666, 1667, 1667, 1667, 1667]`
- `splitInstallments(10000, 1)` → `[10000]`
- `allocateByBasisPoints(100, [{ bucketId: 'a', targetBps: 3333 }, { bucketId: 'b', targetBps: 3333 }, { bucketId: 'c', targetBps: 3334 }])` → `a: 33, b: 33, c: 34`
- `allocateByBasisPoints(1, [{ bucketId: 'a', targetBps: 5000 }, { bucketId: 'b', targetBps: 5000 }])` → `a: 1, b: 0` (tie-break: original index ASC)
- `allocateByBasisPoints(1, [{ bucketId: 'z', targetBps: 0 }, { bucketId: 'a', targetBps: 5000 }, { bucketId: 'b', targetBps: 5000 }])` → `z: 0, a: 1, b: 0` (0-bps bucket never receives remainder)
- `allocateByBasisPoints(0, [{ bucketId: 'a', targetBps: 6000 }, { bucketId: 'b', targetBps: 4000 }])` → `a: 0, b: 0`

---

#### 1.4.2 `src/domain/billing-cycle.ts`

```ts
import type { Cents, RemainderStrategy } from './money';

/** Strict calendar date string 'YYYY-MM-DD' (timezone-independent). */
export type IsoDateString = string;

/** Strict calendar year-month string 'YYYY-MM' (e.g., '2026-04'). */
export type BillingYearMonth = string;

export interface BillingCycleConfig {
  /** Statement closing day of month (safe integer in 1..31). Clamped to month length when shorter. */
  closingDay: number;
  /** Statement payment due day of month (safe integer in 1..31). Clamped to month length when shorter. */
  dueDay: number;
}

export interface ResolvedBillingCycle {
  /**
   * Reference billing month in 'YYYY-MM', ALWAYS equal to `dueDate.slice(0, 7)`
   * (cash-flow payment month / Brazilian "Mês de Referência da Fatura").
   */
  statementMonth: BillingYearMonth;
  /** Inclusive start date of the billing period (previous cycle's clamped closingDate). */
  periodStartDate: IsoDateString;
  /**
   * Clamped closing date of this cycle (exclusive upper bound for purchases).
   * Purchases ON or AFTER `closingDate` belong to the NEXT cycle ("melhor dia de compra").
   */
  closingDate: IsoDateString;
  /** Clamped payment due date for this cycle. Always satisfies `dueDate >= closingDate`. */
  dueDate: IsoDateString;
}

export interface InstallmentScheduleInput {
  /** Purchase calendar date in strict 'YYYY-MM-DD'. */
  purchaseDate: IsoDateString;
  /** Total purchase amount in positive safe-integer cents. */
  totalCents: Cents;
  /** Number of installments (safe integer >= 1). */
  installmentCount: number;
  /** Credit card closing and due day configuration. */
  billingCycle: BillingCycleConfig;
  /** Optional remainder distribution strategy (default: 'FIRST'). */
  remainderStrategy?: RemainderStrategy;
}

export interface ScheduledInstallmentItem {
  /** 1-based installment index (1..installmentCount). */
  installmentNumber: number;
  /** Total number of installments in the plan. */
  installmentCount: number;
  /** Exact integer cents for this installment. */
  amountCents: Cents;
  /** Reference billing / cash-flow month ('YYYY-MM' of `dueDate`). */
  statementMonth: BillingYearMonth;
  /** Clamped closing date ('YYYY-MM-DD') for this installment's statement. */
  closingDate: IsoDateString;
  /** Clamped due date ('YYYY-MM-DD') for this installment's statement. */
  dueDate: IsoDateString;
}

export type BillingCycleErrorCode =
  | 'INVALID_DATE_FORMAT'
  | 'INVALID_CALENDAR_DATE'
  | 'INVALID_CLOSING_DAY'
  | 'INVALID_DUE_DAY';

export class BillingCycleError extends Error {
  public readonly code: BillingCycleErrorCode;

  constructor(code: BillingCycleErrorCode, message: string) {
    super(message);
    this.name = 'BillingCycleError';
    this.code = code;
  }
}

/**
 * Resolves the exact credit card billing cycle to which a purchase on `purchaseDate` belongs.
 *
 * Rules:
 *   1. Validate `purchaseDate` matches /^\d{4}-\d{2}-\d{2}$/ AND represents a real Gregorian date
 *      (e.g., rejects '2026-02-29', '2026-04-31', '2026-13-01'; accepts '2028-02-29').
 *   2. Validate `closingDay` and `dueDay` are safe integers in [1, 31].
 *   3. Month-end clamping: clampDay(year, month, day) = Math.min(day, daysInMonth(year, month)).
 *   4. Cutoff rule ("melhor dia de compra"):
 *        Let currentMonthClosing = clampDate(purchaseYear, purchaseMonth, closingDay).
 *        - If purchaseDate < currentMonthClosing: closingMonth = (purchaseYear, purchaseMonth)
 *        - If purchaseDate >= currentMonthClosing: closingMonth = addMonths(purchaseYear, purchaseMonth, 1)
 *   5. Period start:
 *        periodStartDate = clampDate(addMonths(closingYear, closingMonth, -1), closingDay)
 *      (So consecutive cycles partition the calendar into half-open intervals [periodStartDate, closingDate)
 *      with zero gaps and zero overlaps.)
 *   6. Due date month rollover:
 *        - If dueDay > closingDay: dueYearMonth = (closingYear, closingMonth)
 *        - If dueDay <= closingDay: dueYearMonth = addMonths(closingYear, closingMonth, 1)
 *        dueDate = clampDate(dueYearMonth, dueDay)
 *   7. statementMonth = dueDate.slice(0, 7) ('YYYY-MM').
 */
export function resolveBillingCycle(
  purchaseDate: IsoDateString,
  config: BillingCycleConfig,
): ResolvedBillingCycle;

/**
 * Generates the complete month-by-month installment schedule (*parcelas*) for a credit card purchase.
 *
 * Rules:
 *   1. Validates `purchaseDate` and `billingCycle` via `resolveBillingCycle` (throws BillingCycleError).
 *   2. Splits `totalCents` across `installmentCount` via `splitInstallments` (throws DomainMathError).
 *   3. Installment 1 uses the closing (year, month) from `resolveBillingCycle(purchaseDate, billingCycle)`.
 *   4. Installment k (1 <= k <= installmentCount) advances the CLOSING month by +(k - 1) months
 *      from Installment 1's closing month, ALWAYS clamping from the original `billingCycle.closingDay`
 *      and `billingCycle.dueDay` (so months after February snap back to day 30/31 rather than sticking at 28/29).
 */
export function generateInstallmentSchedule(
  input: InstallmentScheduleInput,
): ScheduledInstallmentItem[];
```

**Worked Reference Vectors (`src/domain/billing-cycle.ts`):**

| Scenario | Input | Expected Output |
| :--- | :--- | :--- |
| Before closing day | `purchaseDate: '2026-03-09'`, `{ closingDay: 10, dueDay: 17 }` | `statementMonth: '2026-03'`, `periodStartDate: '2026-02-10'`, `closingDate: '2026-03-10'`, `dueDate: '2026-03-17'` |
| On closing day (*melhor dia*) | `purchaseDate: '2026-03-10'`, `{ closingDay: 10, dueDay: 17 }` | `statementMonth: '2026-04'`, `periodStartDate: '2026-03-10'`, `closingDate: '2026-04-10'`, `dueDate: '2026-04-17'` |
| Due day in next month | `purchaseDate: '2026-03-10'`, `{ closingDay: 25, dueDay: 5 }` | `statementMonth: '2026-04'`, `periodStartDate: '2026-02-25'`, `closingDate: '2026-03-25'`, `dueDate: '2026-04-05'` |
| Year-end rollover | `purchaseDate: '2026-12-26'`, `{ closingDay: 25, dueDay: 5 }` | `statementMonth: '2027-02'`, `periodStartDate: '2026-12-25'`, `closingDate: '2027-01-25'`, `dueDate: '2027-02-05'` |
| Non-leap Feb clamp (`closingDay = 31`) | `purchaseDate: '2026-02-28'`, `{ closingDay: 31, dueDay: 10 }` | `2026-02-28 >= clamped 2026-02-28` → `statementMonth: '2026-04'`, `periodStartDate: '2026-02-28'`, `closingDate: '2026-03-31'`, `dueDate: '2026-04-10'` |
| Leap Feb clamp (`closingDay = 31`) | `purchaseDate: '2028-02-28'`, `{ closingDay: 31, dueDay: 10 }` | `2028-02-28 < clamped 2028-02-29` → `statementMonth: '2028-03'`, `periodStartDate: '2028-01-31'`, `closingDate: '2028-02-29'`, `dueDate: '2028-03-10'` |
| 3x schedule across Feb/Mar/Apr (`closingDay = 31, dueDay = 10`) | `purchaseDate: '2026-01-15'`, `totalCents: 10000`, `count: 3` | #1: `3334`, close `2026-01-31`, due `2026-02-10` (`2026-02`); #2: `3333`, close `2026-02-28`, due `2026-03-10` (`2026-03`); #3: `3333`, close `2026-03-31`, due `2026-04-10` (`2026-04`) |

---

## 2. Financial Invariants (Executable Assertions for `qa-tester`)

Every invariant below MUST have automated Jest tests (unit, property-based / edge vectors, and PostgreSQL integration tests once M1 routes exist).

| ID | Domain | Mathematical / System Assertion |
| :--- | :--- | :--- |
| **INV-01** | Money Representation | All monetary inputs and outputs satisfy `Number.isSafeInteger(x)`. Floats (`10.5`, `0.1 + 0.2`), `NaN`, `Infinity`, and unsafe integers (`> Number.MAX_SAFE_INTEGER`) are strictly rejected with `DomainMathError('INVALID_INTEGER_CENTS')`. |
| **INV-02** | Ledger Entry Count & Bounds | Every committed `ledger_transaction` has `2 <= COUNT(entries) <= 50`, every entry satisfies `amount_cents !== 0`, and zero-entry orphan transactions are rejected at `COMMIT` by PostgreSQL (`QG-SEC-006`, `QG-SEC-009`). |
| **INV-03** | Single-Currency Double-Entry Zero-Sum | For every `ledger_transaction` $T$: all entries share one `currency` (enforced via composite FK) and $\sum_{e \in T} e.\text{amount\_cents} = 0$ (verified in `assertBalancedEntries` and non-quadratic per-transaction deferred PostgreSQL trigger). |
| **INV-04** | Workspace Trial Balance | Across all posted entries in any workspace $W$ and currency $C$ at any point in time $t$: $\sum_{a \in W_C} \text{signed\_balance\_cents}(a, t) = 0$. |
| **INV-05** | Ledger Immutability & Sealing | `UPDATE` and `DELETE` on `ledger_entries` and `ledger_transactions` MUST fail at both API and database trigger layers, `fn_validate_ledger_transaction_insert` unconditionally stamps `NEW.created_xid := pg_current_xact_id()` (`QG-SEC-018`), and no new `ledger_entries` may be appended to an already-committed transaction (`created_xid <> pg_current_xact_id()`). |
| **INV-06** | Exact Reversal Cancellation (Visibility Parity & No Chains) | If $T_{\text{rev}}$ reverses $T$, then for every account $a$: $\Delta(a, T) + \Delta(a, T_{\text{rev}}) = 0$, $T_{\text{rev}}.\text{visibility} = T.\text{visibility}$ (`QG-SEC-018`, plus matching `owner_user_id` if `PRIVATE`), no second transaction may set `reversal_of_transaction_id = T.id`, and no transaction may reverse $T_{\text{rev}}$ (enforced at both API and DB trigger layers). |
| **INV-07** | User-Scoped Idempotency Atomicity | Replaying `POST /api/v1/transactions` with the same `(workspace_id, owner_user_id, Idempotency-Key)` and identical canonical payload creates **0 additional rows** and returns the original transaction (`200 OK`, `Idempotency-Replayed: true`). Reusing the key with a modified payload fails with `409 Conflict`. Distinct members in a `FAMILY` workspace using the same `Idempotency-Key` NEVER collide or leak `PRIVATE` transactions (`QG-SEC-004`). |
| **INV-08** | Installment Exact Sum | For all valid `(totalCents, n, strategy)`: $\sum_{i=0}^{n-1} \text{splitInstallments}(\text{totalCents}, n, \text{strategy})[i] = \text{totalCents}$ and `length === n`. |
| **INV-09** | Installment Penny Fairness | For all valid `(totalCents, n, strategy)`: $\max(P) - \min(P) \le 1$ cent, and all elements are non-negative safe integers. |
| **INV-10** | Basis-Points Sum Conservation | `allocateByBasisPoints` succeeds if and only if $\sum_{b} b.\text{targetBps} = 10\_000$ and $\forall b: 0 \le b.\text{targetBps} \le 10\_000$. |
| **INV-11** | Allocation Exact Sum & Overflow Safety | For all valid `totalCents >= 0` (including values where `totalCents * targetBps > Number.MAX_SAFE_INTEGER`): $\sum_{r} r.\text{allocatedCents} = \text{totalCents}$ and $\forall r: r.\text{allocatedCents} \ge 0$. |
| **INV-12** | Zero-BPS Non-Allocation | Any bucket with `targetBps === 0` MUST receive `allocatedCents === 0` for all `totalCents >= 0` (never receives a remainder cent). |
| **INV-13** | Allocation Determinism | `allocateByBasisPoints` preserves original bucket ordering in its output and breaks remainder ties deterministically (`remFraction DESC`, `targetBps DESC`, `inputIndex ASC`). |
| **INV-14** | Billing Cycle Calendar Partition | For any fixed `(closingDay, dueDay)` in `[1..31] x [1..31]`, consecutive cycles satisfy `cycle[k].closingDate === cycle[k+1].periodStartDate` and `cycle[k].periodStartDate <= purchaseDate < cycle[k].closingDate`, partitioning all calendar dates with zero gaps and zero overlaps. |
| **INV-15** | Due Date Ordering & Snap-Back | For every resolved cycle and scheduled installment: `dueDate >= closingDate`, `statementMonth === dueDate.slice(0, 7)`, and installment schedules across short months (Feb 28/29, Apr 30) snap back to the configured `closingDay`/`dueDay` in subsequent 31-day months. |
| **INV-16** | Schedule Conservation | For `generateInstallmentSchedule(input)`: $\sum_{item} item.\text{amountCents} = input.\text{totalCents}$, `items.length === input.installmentCount`, and `statementMonth` strictly increases by 1 calendar month per installment. |
| **INV-17** | Tenant, Visibility & Account-Type Isolation | No ledger transaction may mix `workspace_id` or `currency` across accounts (composite FK). A `SHARED` transaction may never reference a `PRIVATE` account, and no user may post entries against another member's `PRIVATE` account (API + DB trigger). Every `credit_cards.liability_account_id` MUST reference an account with `type = 'LIABILITY'` (DB trigger). |

---

## 3. Data Model (ER Diagram + PostgreSQL 16 DDL Sketch)

### 3.1 Entity-Relationship Diagram

```mermaid
erDiagram
    users {
        uuid id PK
        text email UK
        text password_hash
        text display_name
        integer token_version
        timestamptz created_at
    }

    workspaces {
        uuid id PK
        text name
        text type
        char3 default_currency
        uuid created_by_user_id FK
        timestamptz created_at
    }

    workspace_members {
        uuid workspace_id PK,FK
        uuid user_id PK,FK
        text role
        text status
        timestamptz joined_at
    }

    accounts {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        text name
        text type
        text subtype
        char3 currency
        text visibility
        boolean is_archived
        timestamptz created_at
    }

    ledger_transactions {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        text idempotency_key UK
        char64 request_hash
        char3 currency
        date effective_date
        text description
        text visibility
        uuid reversal_of_transaction_id FK
        timestamptz created_at
    }

    ledger_entries {
        uuid id PK
        uuid workspace_id FK
        uuid transaction_id FK
        uuid account_id FK
        char3 currency
        bigint amount_cents
        text memo
        timestamptz created_at
    }

    credit_cards {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        uuid liability_account_id FK
        text name
        char4 last_four
        char3 currency
        bigint credit_limit_cents
        smallint closing_day
        smallint due_day
        text visibility
        boolean is_archived
    }

    card_statements {
        uuid id PK
        uuid workspace_id FK
        uuid credit_card_id FK
        char7 statement_month
        date period_start_date
        date closing_date
        date due_date
        text status
        bigint total_cents
        bigint paid_cents
    }

    installment_plans {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        uuid credit_card_id FK
        text idempotency_key UK
        text description
        date purchase_date
        bigint total_cents
        smallint installment_count
        text remainder_strategy
        text visibility
        text status
    }

    installment_items {
        uuid id PK
        uuid workspace_id FK
        uuid installment_plan_id FK
        uuid card_statement_id FK
        uuid ledger_transaction_id FK
        smallint installment_number
        bigint amount_cents
        char7 statement_month
        date closing_date
        date due_date
        text status
    }

    allocation_buckets {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        text name
        text category
        integer target_bps
        text visibility
        boolean is_active
        smallint display_order
    }

    savings_goals {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        uuid allocation_bucket_id FK
        uuid linked_account_id FK
        text name
        char3 currency
        bigint target_cents
        date target_date
        text visibility
        text status
    }

    users ||--o{ workspaces : creates
    users ||--o{ workspace_members : joins
    workspaces ||--o{ workspace_members : has
    workspaces ||--o{ accounts : scopes
    users ||--o{ accounts : owns
    workspaces ||--o{ ledger_transactions : scopes
    users ||--o{ ledger_transactions : posts
    ledger_transactions ||--o| ledger_transactions : reverses
    ledger_transactions ||--|{ ledger_entries : contains
    accounts ||--o{ ledger_entries : records
    workspaces ||--o{ credit_cards : scopes
    accounts ||--o| credit_cards : backs_liability
    credit_cards ||--o{ card_statements : generates
    credit_cards ||--o{ installment_plans : finances
    installment_plans ||--|{ installment_items : splits_into
    card_statements ||--o{ installment_items : bills
    ledger_transactions ||--o| installment_items : posts_entry
    workspaces ||--o{ allocation_buckets : configures
    workspaces ||--o{ savings_goals : tracks
    allocation_buckets ||--o{ savings_goals : funds
    accounts ||--o{ savings_goals : holds_balance
```

### 3.2 PostgreSQL 16 DDL Sketch

> **Implementation Notes for Agent 2 (`backend-engineer` — `db/migrations/`):**
> - **Baseline Migration (`001_initial_schema.sql`):** Already applied in M0 with all 12 tables, `users.token_version INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1)` (no duplicate `ADD COLUMN` needed in M1), least-privilege `qg_app` grants (`QG-SEC-003`), and column-scoped `ON DELETE SET NULL (column)` on `savings_goals`.
> - **Mandatory M1 Hardening Migration (`002_m1_security_hardening.sql`):** Before M1 exit, apply a forward SQL migration covering:
>   1. **`QG-SEC-017` (`SET search_path`):** Replace all 6 PL/pgSQL trigger functions (`fn_prevent_ledger_mutation`, `fn_validate_ledger_transaction_insert`, `fn_validate_ledger_entry_insert`, `fn_assert_ledger_transaction_balanced`, `fn_validate_credit_card_account`, `fn_guard_account_type_for_credit_cards`) adding `SET search_path = pg_catalog, public` and explicit `public.` table qualification.
>   2. **`QG-SEC-018` (Reversal Visibility Parity & Forced `created_xid`):** In `fn_validate_ledger_transaction_insert()`, unconditionally assign `NEW.created_xid := pg_current_xact_id();` and enforce `NEW.visibility = v_target.visibility` (rejecting both `PRIVATE` reversals of `SHARED` transactions and `SHARED` reversals of `PRIVATE` transactions; if `PRIVATE`, also require `NEW.owner_user_id = v_target.owner_user_id`).
>   3. **`QG-SEC-020` (`installment_plans.purchase_date` & Account Visibility/Owner Guard):** Add `CHECK (purchase_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31')` on `installment_plans`, and extend `fn_guard_account_type_for_credit_cards()` (trigger on `BEFORE UPDATE OF type, visibility, owner_user_id ON public.accounts`) so `visibility` and `owner_user_id` cannot drift out of sync with linked `credit_cards` or mutate once `ledger_entries` reference the account.
> - **Least-Privilege Runtime Role (`QG-SEC-003`):** Run migrations with `qg_migrator`, while the Node.js API connects via `qg_app` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) granted **only `SELECT, INSERT`** on `ledger_transactions` and `ledger_entries` (revoking `UPDATE`, `DELETE`, `TRUNCATE`, and `schema_migrations`).
> - PostgreSQL 16 includes `gen_random_uuid()` and `pg_current_xact_id()` (`xid8`) natively (no extensions required).
> - **`pg` Driver `BIGINT` Boundary Rule:** Node `pg` returns `BIGINT` columns as strings by default to prevent precision loss. Parse monetary `BIGINT` strings via `BigInt(raw)` and verify `val >= BigInt(Number.MIN_SAFE_INTEGER) && val <= BigInt(Number.MAX_SAFE_INTEGER)` before converting to JS `number`.

```sql
-- ============================================================================
-- 1. USERS & WORKSPACES (M1 — Day-1 Family Extensible)
-- ============================================================================

CREATE TABLE users (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email          TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  display_name   TEXT NOT NULL CHECK (char_length(trim(display_name)) BETWEEN 1 AND 100),
  token_version  INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_email_normalized_chk CHECK (email = lower(trim(email)) AND char_length(email) BETWEEN 3 AND 254)
);

CREATE UNIQUE INDEX uq_users_email_lower ON users (lower(email));

CREATE TABLE workspaces (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  type                TEXT NOT NULL CHECK (type IN ('PERSONAL', 'FAMILY')),
  default_currency    CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (default_currency ~ '^[A-Z]{3}$'),
  created_by_user_id  UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id  UUID NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('OWNER', 'PARTNER', 'VIEWER')),
  status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INVITED', 'REVOKED')),
  joined_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE INDEX idx_workspace_members_user_active
  ON workspace_members (user_id, workspace_id)
  WHERE status = 'ACTIVE';

-- ============================================================================
-- 2. ACCOUNTS & IMMUTABLE DOUBLE-ENTRY LEDGER (M1)
-- ============================================================================

CREATE TABLE accounts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id  UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  name           TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  type           TEXT NOT NULL CHECK (type IN ('ASSET', 'LIABILITY', 'INCOME', 'EXPENSE', 'EQUITY')),
  subtype        TEXT NOT NULL DEFAULT 'OTHER' CHECK (
                   subtype IN (
                     'CHECKING', 'SAVINGS', 'CASH', 'INVESTMENT',
                     'CREDIT_CARD', 'LOAN',
                     'SALARY', 'OPERATING_EXPENSE', 'OPENING_BALANCE', 'OTHER'
                   )
                 ),
  currency       CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  visibility     TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  is_archived    BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Composite unique keys enable cross-workspace AND single-currency FK enforcement in child tables
  CONSTRAINT uq_accounts_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_accounts_id_workspace_currency UNIQUE (id, workspace_id, currency)
);

CREATE UNIQUE INDEX uq_accounts_workspace_owner_name_active
  ON accounts (workspace_id, owner_user_id, lower(trim(name)))
  WHERE is_archived = false AND visibility = 'PRIVATE';

CREATE UNIQUE INDEX uq_accounts_workspace_shared_name_active
  ON accounts (workspace_id, lower(trim(name)))
  WHERE is_archived = false AND visibility = 'SHARED';

CREATE INDEX idx_accounts_workspace_visibility ON accounts (workspace_id, visibility, owner_user_id);

CREATE TABLE ledger_transactions (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id                UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id               UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  idempotency_key             TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash                CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  currency                    CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  effective_date              DATE NOT NULL CHECK (effective_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  description                 TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 255),
  visibility                  TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  reversal_of_transaction_id  UUID NULL,
  -- Seals committed transactions so late entries cannot be appended in a later DB transaction
  created_xid                 XID8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_ledger_transactions_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_ledger_transactions_id_workspace_currency UNIQUE (id, workspace_id, currency),
  -- User-scoped idempotency prevents FAMILY members colliding on or replaying another member's PRIVATE tx (QG-SEC-004)
  CONSTRAINT uq_ledger_transactions_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_ledger_transactions_reversal
    FOREIGN KEY (reversal_of_transaction_id, workspace_id)
    REFERENCES ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_ledger_transactions_not_self_reversal
    CHECK (reversal_of_transaction_id IS NULL OR reversal_of_transaction_id <> id)
);

-- A transaction can be reversed at most once
CREATE UNIQUE INDEX uq_ledger_transactions_single_reversal
  ON ledger_transactions (reversal_of_transaction_id)
  WHERE reversal_of_transaction_id IS NOT NULL;

CREATE INDEX idx_ledger_transactions_workspace_date
  ON ledger_transactions (workspace_id, effective_date DESC, created_at DESC);

CREATE TABLE ledger_entries (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  transaction_id  UUID NOT NULL,
  account_id      UUID NOT NULL,
  currency        CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_cents    BIGINT NOT NULL CHECK (amount_cents <> 0),
  memo            TEXT NULL CHECK (memo IS NULL OR char_length(memo) <= 255),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Defense-in-depth (QG-SEC-006): impossible to mix workspace_ids OR currencies within a transaction
  CONSTRAINT fk_ledger_entries_tx_workspace_currency
    FOREIGN KEY (transaction_id, workspace_id, currency)
    REFERENCES ledger_transactions (id, workspace_id, currency)
    ON DELETE RESTRICT,
  CONSTRAINT fk_ledger_entries_account_workspace_currency
    FOREIGN KEY (account_id, workspace_id, currency)
    REFERENCES accounts (id, workspace_id, currency)
    ON DELETE RESTRICT
);

CREATE INDEX idx_ledger_entries_account_tx ON ledger_entries (account_id, transaction_id);
CREATE INDEX idx_ledger_entries_tx ON ledger_entries (transaction_id);

-- Immutability guards: ledger_transactions and ledger_entries are strictly append-only (QG-SEC-017)
CREATE OR REPLACE FUNCTION public.fn_prevent_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; post a reversal transaction instead', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER trg_ledger_transactions_immutable
  BEFORE UPDATE OR DELETE ON public.ledger_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

CREATE TRIGGER trg_ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON public.ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- Guard transaction sealing & reversal integrity at INSERT time (QG-SEC-006, QG-SEC-017, QG-SEC-018):
-- unconditionally stamps created_xid, blocks reversal-of-reversal chains, currency mismatches,
-- PRIVATE reversals of SHARED transactions, and cross-user PRIVATE reversals
CREATE OR REPLACE FUNCTION public.fn_validate_ledger_transaction_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_target RECORD;
BEGIN
  -- Always enforce server-assigned transaction ID; caller cannot spoof created_xid (QG-SEC-018)
  NEW.created_xid := pg_current_xact_id();

  IF NEW.reversal_of_transaction_id IS NOT NULL THEN
    SELECT id, reversal_of_transaction_id, currency, visibility, owner_user_id
      INTO v_target
      FROM public.ledger_transactions
     WHERE id = NEW.reversal_of_transaction_id
       AND workspace_id = NEW.workspace_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'reversal target transaction % not found in workspace %',
        NEW.reversal_of_transaction_id, NEW.workspace_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF v_target.reversal_of_transaction_id IS NOT NULL THEN
      RAISE EXCEPTION 'cannot reverse transaction % because it is already a reversal',
        NEW.reversal_of_transaction_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_target.currency <> NEW.currency THEN
      RAISE EXCEPTION 'reversal currency (%) must match target transaction currency (%)',
        NEW.currency, v_target.currency
        USING ERRCODE = 'check_violation';
    END IF;

    -- Exact visibility parity: blocks PRIVATE reversal of SHARED tx AND SHARED reversal of PRIVATE tx (QG-SEC-018)
    IF NEW.visibility <> v_target.visibility THEN
      RAISE EXCEPTION 'reversal visibility (%) must match target transaction visibility (%)',
        NEW.visibility, v_target.visibility
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_target.visibility = 'PRIVATE' AND NEW.owner_user_id <> v_target.owner_user_id THEN
      RAISE EXCEPTION 'reversal of PRIVATE transaction % must be owned by the same user',
        NEW.reversal_of_transaction_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_ledger_transactions_validate
  BEFORE INSERT ON public.ledger_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_ledger_transaction_insert();

-- Guard entry visibility, owner isolation, non-archived accounts, and transaction sealing (QG-SEC-006, QG-SEC-017)
CREATE OR REPLACE FUNCTION public.fn_validate_ledger_entry_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tx   RECORD;
  v_acct RECORD;
BEGIN
  SELECT workspace_id, owner_user_id, visibility, currency, created_xid
    INTO v_tx
    FROM public.ledger_transactions
   WHERE id = NEW.transaction_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger transaction % not found', NEW.transaction_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- Prevent appending stray entries to an already-committed ledger transaction
  IF v_tx.created_xid <> pg_current_xact_id() THEN
    RAISE EXCEPTION 'cannot append entries to an already-committed ledger transaction %', NEW.transaction_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT workspace_id, owner_user_id, visibility, currency, is_archived
    INTO v_acct
    FROM public.accounts
   WHERE id = NEW.account_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'account % not found', NEW.account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_acct.is_archived THEN
    RAISE EXCEPTION 'cannot post ledger entry to archived account %', NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_tx.visibility = 'SHARED' AND v_acct.visibility = 'PRIVATE' THEN
    RAISE EXCEPTION 'SHARED transaction % cannot reference PRIVATE account %',
      NEW.transaction_id, NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_acct.visibility = 'PRIVATE' AND v_acct.owner_user_id <> v_tx.owner_user_id THEN
    RAISE EXCEPTION 'cannot post entry to another user''s PRIVATE account %', NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_ledger_entries_validate
  BEFORE INSERT ON public.ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_ledger_entry_insert();

-- Non-quadratic O(N) deferred double-entry check (QG-SEC-006, QG-SEC-009, QG-SEC-017):
-- Placed on ledger_transactions (1 row per transaction) so it runs ONCE per transaction at COMMIT,
-- preventing BOTH O(N^2) per-entry scans AND 0-entry orphan transactions.
-- Paired with forced created_xid sealing above, committed transactions remain permanently balanced.
CREATE OR REPLACE FUNCTION public.fn_assert_ledger_transaction_balanced()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count INTEGER;
  v_sum   BIGINT;
BEGIN
  SELECT COUNT(*), COALESCE(SUM(amount_cents), 0)
    INTO v_count, v_sum
    FROM public.ledger_entries
   WHERE transaction_id = NEW.id;

  IF v_count < 2 OR v_count > 50 THEN
    RAISE EXCEPTION 'ledger transaction % must have between 2 and 50 entries (found %)',
      NEW.id, v_count
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced (sum = % cents)',
      NEW.id, v_sum
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_ledger_transactions_balanced
  AFTER INSERT ON public.ledger_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_assert_ledger_transaction_balanced();

-- ============================================================================
-- 3. CREDIT CARDS, STATEMENTS & INSTALLMENTS (M2-Ready Schema)
-- ============================================================================

CREATE TABLE credit_cards (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id         UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  liability_account_id  UUID NOT NULL,
  name                  TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  last_four             CHAR(4) NULL CHECK (last_four IS NULL OR last_four ~ '^[0-9]{4}$'),
  currency              CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  credit_limit_cents    BIGINT NOT NULL CHECK (credit_limit_cents > 0),
  closing_day           SMALLINT NOT NULL CHECK (closing_day BETWEEN 1 AND 31),
  due_day               SMALLINT NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  visibility            TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  is_archived           BOOLEAN NOT NULL DEFAULT false,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_credit_cards_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_credit_cards_liability_account UNIQUE (liability_account_id),
  CONSTRAINT fk_credit_cards_account_workspace_currency
    FOREIGN KEY (liability_account_id, workspace_id, currency)
    REFERENCES accounts (id, workspace_id, currency)
    ON DELETE RESTRICT
);

-- Enforce that credit_cards.liability_account_id ALWAYS references a LIABILITY account (QG-SEC-006, QG-SEC-017)
-- and respects PRIVATE account ownership/visibility boundaries
CREATE OR REPLACE FUNCTION public.fn_validate_credit_card_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_acct RECORD;
BEGIN
  SELECT type, visibility, owner_user_id, is_archived
    INTO v_acct
    FROM public.accounts
   WHERE id = NEW.liability_account_id
     AND workspace_id = NEW.workspace_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'liability account % not found in workspace %',
      NEW.liability_account_id, NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_acct.type <> 'LIABILITY' THEN
    RAISE EXCEPTION 'credit_cards.liability_account_id % must reference a LIABILITY account (found %)',
      NEW.liability_account_id, v_acct.type
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_acct.visibility = 'PRIVATE'
     AND (NEW.visibility <> 'PRIVATE' OR NEW.owner_user_id <> v_acct.owner_user_id) THEN
    RAISE EXCEPTION 'credit card backed by PRIVATE liability account % must be PRIVATE and owned by the same user',
      NEW.liability_account_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_credit_cards_validate_account
  BEFORE INSERT OR UPDATE OF liability_account_id, workspace_id, currency, visibility, owner_user_id
  ON public.credit_cards
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_credit_card_account();

-- Prevent mutating accounts.type, visibility, or owner_user_id in ways that break
-- linked credit_cards or historical ledger visibility integrity (QG-SEC-006, QG-SEC-017, QG-SEC-020)
CREATE OR REPLACE FUNCTION public.fn_guard_account_type_for_credit_cards()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.type = 'LIABILITY' AND NEW.type <> 'LIABILITY' THEN
    IF EXISTS (SELECT 1 FROM public.credit_cards WHERE liability_account_id = OLD.id) THEN
      RAISE EXCEPTION 'cannot change account % type from LIABILITY while linked to a credit card', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.visibility <> OLD.visibility OR NEW.owner_user_id <> OLD.owner_user_id THEN
    IF EXISTS (
      SELECT 1
        FROM public.credit_cards cc
       WHERE cc.liability_account_id = OLD.id
         AND NEW.visibility = 'PRIVATE'
         AND (cc.visibility <> 'PRIVATE' OR cc.owner_user_id <> NEW.owner_user_id)
    ) THEN
      RAISE EXCEPTION 'cannot change account % visibility/owner in conflict with linked credit card', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;

    IF EXISTS (SELECT 1 FROM public.ledger_entries WHERE account_id = OLD.id) THEN
      RAISE EXCEPTION 'cannot mutate visibility or owner_user_id on account % once ledger entries exist', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_accounts_guard_credit_card_type
  BEFORE UPDATE OF type, visibility, owner_user_id ON public.accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_account_type_for_credit_cards();

CREATE TABLE card_statements (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  credit_card_id     UUID NOT NULL,
  statement_month    CHAR(7) NOT NULL CHECK (statement_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  period_start_date  DATE NOT NULL,
  closing_date       DATE NOT NULL,
  due_date           DATE NOT NULL,
  status             TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'PAID', 'OVERDUE')),
  total_cents        BIGINT NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  paid_cents         BIGINT NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_card_statements_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_card_statements_card_month UNIQUE (credit_card_id, statement_month),
  CONSTRAINT chk_card_statements_dates CHECK (period_start_date < closing_date AND due_date >= closing_date),
  CONSTRAINT fk_card_statements_card_workspace
    FOREIGN KEY (credit_card_id, workspace_id)
    REFERENCES credit_cards (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_card_statements_workspace_due ON card_statements (workspace_id, due_date, status);

CREATE TABLE installment_plans (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id       UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  credit_card_id      UUID NOT NULL,
  idempotency_key     TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  description         TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 255),
  purchase_date       DATE NOT NULL CHECK (purchase_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  total_cents         BIGINT NOT NULL CHECK (total_cents > 0),
  installment_count   SMALLINT NOT NULL CHECK (installment_count BETWEEN 1 AND 120),
  remainder_strategy  TEXT NOT NULL DEFAULT 'FIRST' CHECK (remainder_strategy IN ('FIRST', 'LAST')),
  visibility          TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  status              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_installment_plans_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_installment_plans_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_installment_plans_card_workspace
    FOREIGN KEY (credit_card_id, workspace_id)
    REFERENCES credit_cards (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE TABLE installment_items (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  installment_plan_id    UUID NOT NULL,
  card_statement_id      UUID NULL,
  ledger_transaction_id  UUID NULL,
  installment_number     SMALLINT NOT NULL CHECK (installment_number >= 1),
  amount_cents           BIGINT NOT NULL CHECK (amount_cents >= 0),
  statement_month        CHAR(7) NOT NULL CHECK (statement_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  closing_date           DATE NOT NULL,
  due_date               DATE NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'BILLED', 'PAID', 'CANCELLED')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_installment_items_plan_number UNIQUE (installment_plan_id, installment_number),
  CONSTRAINT chk_installment_items_dates CHECK (due_date >= closing_date),
  CONSTRAINT fk_installment_items_plan_workspace
    FOREIGN KEY (installment_plan_id, workspace_id)
    REFERENCES installment_plans (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_installment_items_statement_workspace
    FOREIGN KEY (card_statement_id, workspace_id)
    REFERENCES card_statements (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_installment_items_tx_workspace
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_installment_items_forecast
  ON installment_items (workspace_id, statement_month, status);

-- ============================================================================
-- 4. ALLOCATION BUCKETS (BASIS POINTS) & SAVINGS GOALS (M2-Ready Schema)
-- ============================================================================

CREATE TABLE allocation_buckets (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id  UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  name           TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  category       TEXT NOT NULL CHECK (
                   category IN ('EMERGENCY_RESERVE', 'FIXED_INCOME', 'VARIABLE_INCOME', 'ESSENTIALS', 'GOALS', 'CUSTOM')
                 ),
  target_bps     INTEGER NOT NULL CHECK (target_bps BETWEEN 0 AND 10000),
  visibility     TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  is_active      BOOLEAN NOT NULL DEFAULT true,
  display_order  SMALLINT NOT NULL DEFAULT 0 CHECK (display_order >= 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_allocation_buckets_id_workspace UNIQUE (id, workspace_id)
);

-- Application transaction (and optional deferred trigger on batch save) enforces:
-- SUM(target_bps) = 10000 per active scope:
--   * SHARED scope: (workspace_id) WHERE visibility = 'SHARED' AND is_active = true
--   * PRIVATE scope: (workspace_id, owner_user_id) WHERE visibility = 'PRIVATE' AND is_active = true
CREATE INDEX idx_allocation_buckets_scope_active
  ON allocation_buckets (workspace_id, visibility, owner_user_id, display_order)
  WHERE is_active = true;

CREATE TABLE savings_goals (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          UUID NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  owner_user_id         UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  allocation_bucket_id  UUID NULL,
  linked_account_id     UUID NULL,
  name                  TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 120),
  currency              CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  target_cents          BIGINT NOT NULL CHECK (target_cents > 0),
  target_date           DATE NULL,
  visibility            TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  status                TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ACHIEVED', 'PAUSED', 'ARCHIVED')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- PostgreSQL 15+ column-scoped ON DELETE SET NULL preserves NOT NULL workspace_id (synced with 001_initial_schema.sql / QG-SEC-020)
  CONSTRAINT fk_savings_goals_bucket_workspace
    FOREIGN KEY (allocation_bucket_id, workspace_id)
    REFERENCES allocation_buckets (id, workspace_id)
    ON DELETE SET NULL (allocation_bucket_id),
  CONSTRAINT fk_savings_goals_account_workspace
    FOREIGN KEY (linked_account_id, workspace_id)
    REFERENCES accounts (id, workspace_id)
    ON DELETE SET NULL (linked_account_id)
);

CREATE INDEX idx_savings_goals_workspace_status ON savings_goals (workspace_id, visibility, status);
```

---

## 4. API Contract (M0 & M1)

### 4.1 Global Conventions & Standard Error Envelope

- **Base URL:** `/` (health probes) and `/api/v1` (versioned business API).
- **Content-Type:** `application/json; charset=utf-8` (JSON body limit: `100kb` per `src/app.ts`).
- **Response Security Headers:** All `/api/v1/*` routes MUST return `Cache-Control: no-store` and `Pragma: no-cache` so browsers and proxies never cache financial PII or balances.
- **Rate Limiting (`QG-SEC-005`):** Rate limiters MUST execute *before* password KDF (`scrypt`) verification and return **`429 Too Many Requests`** with header **`Retry-After: <seconds>`** (integer `>= 1`) and envelope `{ "error": "RATE_LIMIT_EXCEEDED", "message": "Too many requests; please try again later" }`:
  - `POST /api/v1/auth/register`: **5 requests / 15 minutes** per client IP (`req.ip`, respecting `TRUST_PROXY_HOPS`).
  - `POST /api/v1/auth/login`: **10 requests / 15 minutes** per client IP AND **10 requests / 15 minutes** per normalized `(ip, email)` or `email` bucket.
  - Authenticated `/api/v1/*` routes: **120 requests / 1 minute** per authenticated user (IP fallback).
  - Limits MAY be overridden via env in `test` for deterministic rate-limit integration tests.
- **Money in JSON:** Integer numbers only (`amount_cents`, `balance_cents`, `signed_balance_cents`). Clients MUST NEVER transmit formatted strings or decimals for cents.
- **Dates in JSON:**
  - Calendar dates (`effective_date`, `as_of`): ISO-8601 date `'YYYY-MM-DD'`.
  - Timestamps (`created_at`, `computed_at`, `timestamp`): ISO-8601 UTC `'YYYY-MM-DDTHH:mm:ss.sssZ'`.
- **Standard Error Envelope (aligned with `src/app.ts`):**
  ```json
  {
    "error": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [
      { "path": "entries.0.amount_cents", "message": "Expected integer, received float" }
    ]
  }
  ```
  - `details` is optional and omitted on `401`, `403`, `404`, and production `500` responses.

### 4.2 Endpoint Matrix

| Method | Path | Milestone | Auth | Workspace Role | Idempotency | Success Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | `/health` | M0 | Public | N/A | Safe / Read | `200 OK` |
| `GET` | `/health/ready` | M0 | Public | N/A | Safe / Read | `200 OK` / `503` |
| `POST` | `/api/v1/auth/register` | M1 | Public | N/A | Unique email | `201 Created` |
| `POST` | `/api/v1/auth/login` | M1 | Public | N/A | Stateless | `200 OK` |
| `GET` | `/api/v1/workspaces/me` | M1 | Bearer JWT | Any active member | Safe / Read | `200 OK` |
| `GET` | `/api/v1/accounts` | M1 | Bearer JWT | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Safe / Read | `200 OK` |
| `POST` | `/api/v1/accounts` | M1 | Bearer JWT | `OWNER`, `PARTNER` | Unique name/scope | `201 Created` |
| `GET` | `/api/v1/accounts/:accountId/balance` | M1 | Bearer JWT | `OWNER`, `PARTNER`, `VIEWER` (+ visibility check) | Safe / Read | `200 OK` |
| `GET` | `/api/v1/transactions` | M1 | Bearer JWT | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Safe / Read | `200 OK` |
| `POST` | `/api/v1/transactions` | M1 | Bearer JWT | `OWNER`, `PARTNER` | **Required `Idempotency-Key` header** | `201 Created` / `200 OK` (replay) |

---

### 4.3 Detailed Endpoint Contracts & JSON Examples

#### 4.3.1 `GET /health`
- **Response `200 OK`:**
```json
{
  "status": "ok",
  "service": "qg-financeiro",
  "timestamp": "2026-03-15T12:00:00.000Z"
}
```

#### 4.3.2 `GET /health/ready`
- **Response `200 OK`:**
```json
{
  "status": "ready",
  "service": "qg-financeiro",
  "checks": {
    "database": "up"
  },
  "timestamp": "2026-03-15T12:00:00.000Z"
}
```
- **Response `503 Service Unavailable`:**
```json
{
  "status": "not_ready",
  "service": "qg-financeiro",
  "checks": {
    "database": "down"
  },
  "timestamp": "2026-03-15T12:00:00.000Z"
}
```

#### 4.3.3 `POST /api/v1/auth/register`
- **Self-Hosted Signup Gate (`ALLOW_PUBLIC_REGISTRATION` — `QG-SEC-005`):**
  - Default `true` in `development`/`test`; default **`false`** in `production`.
  - When `ALLOW_PUBLIC_REGISTRATION = false`: permits **ONLY** the very first bootstrap user when `users` is empty (guarded by `pg_advisory_xact_lock` inside `withTransaction`). For every subsequent call, MUST return **`403 REGISTRATION_DISABLED`** *before* inspecting whether `email` already exists (strict zero email enumeration on self-hosted instances).
  - When `ALLOW_PUBLIC_REGISTRATION = true` (dev/test/open-signup mode): duplicate normalized email returns **`409 EMAIL_ALREADY_REGISTERED`**.
- **Rate Limit:** 5 requests / 15 minutes per client IP (`429 RATE_LIMIT_EXCEEDED` + `Retry-After` header).
- **Request:**
```json
{
  "email": "user@example.com",
  "password": "StrongBankingPassword#2026",
  "display_name": "Primary User"
}
```
- **Response `201 Created`:**
```json
{
  "access_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "token_type": "Bearer",
  "expires_in": 900,
  "user": {
    "id": "11111111-1111-4111-8111-111111111111",
    "email": "user@example.com",
    "display_name": "Primary User",
    "created_at": "2026-03-15T12:00:00.000Z"
  },
  "default_workspace": {
    "id": "22222222-2222-4222-8222-222222222222",
    "name": "Personal HQ",
    "type": "PERSONAL",
    "default_currency": "BRL",
    "role": "OWNER"
  }
}
```
- **Error Responses:**
  - `400 VALIDATION_ERROR` (weak password `< 12` or `> 128` chars, invalid email, invalid display name)
  - `403 REGISTRATION_DISABLED` (`ALLOW_PUBLIC_REGISTRATION=false` and initial bootstrap user already exists — returned without checking email existence)
  - `409 EMAIL_ALREADY_REGISTERED` (only when `ALLOW_PUBLIC_REGISTRATION=true` and email already exists)
  - `429 RATE_LIMIT_EXCEEDED` (includes `Retry-After` header)

#### 4.3.4 `POST /api/v1/auth/login`
- **Rate Limit (`QG-SEC-005`):** 10 requests / 15 minutes per client IP AND per normalized email bucket (`429 RATE_LIMIT_EXCEEDED` + `Retry-After` header), evaluated before `scrypt` verification.
- **Constant-Time Verification (`QG-SEC-008`):** Executes `crypto.scrypt` (`N=65536, r=8, p=1, keylen=64, maxmem=128 MiB`) + `crypto.timingSafeEqual`; when `email` is unknown, runs `scrypt` against a precomputed dummy hash before returning `401`.
- **Request:**
```json
{
  "email": "user@example.com",
  "password": "StrongBankingPassword#2026"
}
```
- **Response `200 OK`:**
```json
{
  "access_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "token_type": "Bearer",
  "expires_in": 900,
  "user": {
    "id": "11111111-1111-4111-8111-111111111111",
    "email": "user@example.com",
    "display_name": "Primary User"
  }
}
```
- **Error Responses:** `400 VALIDATION_ERROR`, `401 INVALID_CREDENTIALS`, `429 RATE_LIMIT_EXCEEDED` (with `Retry-After` header).

#### 4.3.5 `GET /api/v1/workspaces/me`
- **Headers:** `Authorization: Bearer <access_token>`
- **Response `200 OK`:**
```json
{
  "default_workspace_id": "22222222-2222-4222-8222-222222222222",
  "workspaces": [
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "name": "Personal HQ",
      "type": "PERSONAL",
      "default_currency": "BRL",
      "role": "OWNER",
      "joined_at": "2026-03-15T12:00:00.000Z"
    }
  ]
}
```
- **Error Responses:** `401 UNAUTHORIZED` (missing/expired/invalid JWT).

#### 4.3.6 `GET /api/v1/accounts`
- **Headers:** `Authorization: Bearer <access_token>`
- **Query Parameters:**
  - `workspace_id` (**required** UUID): target workspace (`404 WORKSPACE_NOT_FOUND` if caller is not an `ACTIVE` member).
  - `type` (optional): `'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY'`.
  - `visibility` (optional): `'PRIVATE' | 'SHARED'`.
  - `include_archived` (optional `'true' | 'false'`, default `'false'`).
- **Visibility Rule:** Strictly filters to `(visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = auth.userId))`. Never leaks another member's `PRIVATE` accounts (even to a `FAMILY` `OWNER`). Ordered deterministically by `type ASC, name ASC, id ASC`.
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "accounts": [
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
      "created_at": "2026-03-15T12:01:00.000Z"
    }
  ],
  "count": 1
}
```
- **Error Responses:** `400 VALIDATION_ERROR` (missing/invalid `workspace_id` or filter enum), `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND`.

#### 4.3.7 `POST /api/v1/accounts`
- **Headers:** `Authorization: Bearer <access_token>`
- **Request:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "name": "Conta Corrente Principal",
  "type": "ASSET",
  "subtype": "CHECKING",
  "currency": "BRL",
  "visibility": "PRIVATE"
}
```
- **Response `201 Created`:**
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
  "created_at": "2026-03-15T12:01:00.000Z"
}
```
- **Error Responses:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE` (e.g., `VIEWER`), `404 WORKSPACE_NOT_FOUND` (non-member or unknown workspace), `409 ACCOUNT_NAME_CONFLICT`.

#### 4.3.8 `GET /api/v1/accounts/:accountId/balance`
- **Headers:** `Authorization: Bearer <access_token>`
- **Query Parameters:**
  - `as_of` (optional): strict `YYYY-MM-DD` (includes posted transactions with `effective_date <= as_of`).
- **Response `200 OK`:**
```json
{
  "account_id": "33333333-3333-4333-8333-333333333333",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "name": "Conta Corrente Principal",
  "type": "ASSET",
  "currency": "BRL",
  "normal_side": "DEBIT",
  "balance_cents": 465000,
  "signed_balance_cents": 465000,
  "entry_count": 2,
  "as_of": null,
  "computed_at": "2026-03-15T12:05:00.000Z"
}
```
- **Error Responses:** `400 VALIDATION_ERROR` (invalid UUID or invalid `as_of` date), `401 UNAUTHORIZED`, `404 ACCOUNT_NOT_FOUND` (unknown, cross-workspace, or another member's `PRIVATE` account).

#### 4.3.9 `GET /api/v1/transactions`
- **Headers:** `Authorization: Bearer <access_token>`
- **Query Parameters:**
  - `workspace_id` (**required** UUID): target workspace (`404 WORKSPACE_NOT_FOUND` if caller is not an `ACTIVE` member).
  - `account_id` (optional UUID): filters to transactions touching `account_id`. If `account_id` does not exist in `workspace_id` or belongs to another member as `PRIVATE`, returns `404 ACCOUNT_NOT_FOUND` (zero BOLA oracle).
  - `from_date` (optional strict `YYYY-MM-DD`): inclusive `effective_date >= from_date`.
  - `to_date` (optional strict `YYYY-MM-DD`): inclusive `effective_date <= to_date` (returns `400 VALIDATION_ERROR` if `from_date > to_date`).
  - `visibility` (optional): `'PRIVATE' | 'SHARED'`.
  - `limit` (optional integer, default `20`, range `1..100`).
  - `offset` (optional integer, default `0`, min `0`).
- **Visibility & Ordering Rule:** Strictly filters to `(visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = auth.userId))`. Ordered deterministically by `effective_date DESC, created_at DESC, id DESC`, with each transaction's nested `entries` ordered by `id ASC`.
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "transactions": [
    {
      "id": "55555555-5555-4555-8555-555555555555",
      "workspace_id": "22222222-2222-4222-8222-222222222222",
      "owner_user_id": "11111111-1111-4111-8111-111111111111",
      "idempotency_key": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
      "currency": "BRL",
      "effective_date": "2026-03-15",
      "description": "Supermercado mensal",
      "visibility": "PRIVATE",
      "reversal_of_transaction_id": null,
      "created_at": "2026-03-15T12:02:00.000Z",
      "entries": [
        {
          "id": "66666666-6666-4666-8666-666666666666",
          "account_id": "44444444-4444-4444-8444-444444444444",
          "amount_cents": 35000,
          "memo": "Alimentação"
        },
        {
          "id": "77777777-7777-4777-8777-777777777777",
          "account_id": "33333333-3333-4333-8333-333333333333",
          "amount_cents": -35000,
          "memo": "Pix débito"
        }
      ]
    }
  ],
  "pagination": {
    "limit": 20,
    "offset": 0,
    "total": 1,
    "has_more": false
  }
}
```
- **Error Responses:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND`, `404 ACCOUNT_NOT_FOUND`.

#### 4.3.10 `POST /api/v1/transactions`
- **Headers:**
  - `Authorization: Bearer <access_token>`
  - `Idempotency-Key: 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d` (required; unique per `(workspace_id, owner_user_id, Idempotency-Key)`)
- **Payload Bounds (`QG-SEC-009`):**
  - `entries`: required array of length **`2 <= entries.length <= 50`** (rejects `< 2` or `> 50` with `400 VALIDATION_ERROR`).
  - `entries[].amount_cents`: non-zero safe integer with operational single-entry cap `Math.abs(amount_cents) <= 10_000_000_000_000` (R$ 100 billion) so cumulative household ledger balances stay safely within JS `Number.MAX_SAFE_INTEGER`.
  - `effective_date`: strict `'YYYY-MM-DD'` within `1970-01-01`..`2100-12-31`.
- **Request:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "effective_date": "2026-03-15",
  "description": "Supermercado mensal",
  "visibility": "PRIVATE",
  "reversal_of_transaction_id": null,
  "entries": [
    {
      "account_id": "44444444-4444-4444-8444-444444444444",
      "amount_cents": 35000,
      "memo": "Alimentação"
    },
    {
      "account_id": "33333333-3333-4333-8333-333333333333",
      "amount_cents": -35000,
      "memo": "Pix débito"
    }
  ]
}
```
- **Response `201 Created`** (or `200 OK` with header `Idempotency-Replayed: true` on identical replay):
```json
{
  "id": "55555555-5555-4555-8555-555555555555",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "owner_user_id": "11111111-1111-4111-8111-111111111111",
  "idempotency_key": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "currency": "BRL",
  "effective_date": "2026-03-15",
  "description": "Supermercado mensal",
  "visibility": "PRIVATE",
  "reversal_of_transaction_id": null,
  "created_at": "2026-03-15T12:02:00.000Z",
  "entries": [
    {
      "id": "66666666-6666-4666-8666-666666666666",
      "account_id": "44444444-4444-4444-8444-444444444444",
      "amount_cents": 35000,
      "memo": "Alimentação"
    },
    {
      "id": "77777777-7777-4777-8777-777777777777",
      "account_id": "33333333-3333-4333-8333-333333333333",
      "amount_cents": -35000,
      "memo": "Pix débito"
    }
  ]
}
```
- **Error Responses:**
  - `400 VALIDATION_ERROR` (missing `Idempotency-Key`, non-integer cents, `|amount_cents|` over cap, invalid `YYYY-MM-DD`, `entries.length < 2` or `> 50`, `0` cent entry)
  - `401 UNAUTHORIZED`
  - `403 INSUFFICIENT_ROLE` (`VIEWER`)
  - `404 WORKSPACE_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND` / `404 TRANSACTION_NOT_FOUND` (unknown, cross-workspace, or another user's `PRIVATE` resource)
  - `409 IDEMPOTENCY_KEY_CONFLICT` (same `(workspace_id, owner_user_id, Idempotency-Key)`, different payload hash)
  - `409 TRANSACTION_ALREADY_REVERSED`
  - `422 UNBALANCED_LEDGER_ENTRIES` (`SUM(entries) !== 0`)
  - `422 CURRENCY_MISMATCH`
  - `422 VISIBILITY_MISMATCH` (`SHARED` transaction referencing a `PRIVATE` account, OR reversal visibility not matching target visibility — including `PRIVATE` reversal of `SHARED` transaction per `QG-SEC-018`)
  - `422 ARCHIVED_ACCOUNT`
  - `422 INVALID_REVERSAL_ENTRIES`
  - `422 REVERSAL_OF_REVERSAL_FORBIDDEN` (attempt to reverse a transaction whose `reversal_of_transaction_id IS NOT NULL`)

---

### 4.4 Auth / RBAC & Trust Boundaries

| Trust Boundary | Enforcement Rule | Failure Status |
| :--- | :--- | :--- |
| **Unauthenticated → Protected API** | Require valid `Authorization: Bearer <jwt>` verified strictly with `algorithms: ['HS256']`, valid `exp`, `iss`, `aud`, existing user `sub`, and live DB match `users.token_version === jwt.ver`. | `401 UNAUTHORIZED` |
| **Cross-Workspace (BOLA / IDOR)** | Every workspace-scoped query filters by `workspace_id` AND confirms `workspace_members (workspace_id, user_id, status = 'ACTIVE')`. Never reveal whether a resource exists in another workspace. | `404 *_NOT_FOUND` |
| **Intra-Workspace `PRIVATE` Isolation** | Any resource with `visibility = 'PRIVATE'` MUST satisfy `owner_user_id === auth.userId`. Even a `FAMILY` workspace `OWNER` cannot inspect or mutate a `PARTNER`'s `PRIVATE` account. | `404 *_NOT_FOUND` |
| **Role-Based Write Guard** | `VIEWER` members may read `SHARED` resources (and their own `PRIVATE` resources) but are blocked from all mutating endpoints (`POST /accounts`, `POST /transactions`). | `403 INSUFFICIENT_ROLE` |
| **Client-Supplied Identity Fields** | `owner_user_id` is ALWAYS derived server-side from JWT `sub`, NEVER accepted from request JSON (prevents mass assignment). | Ignored / rejected via strict Zod schema |

---

## 5. Edge Cases & Failure Modes Checklist

### 5.1 Backend (`backend-engineer`)
- [ ] **`withTransaction(fn)` Safety:** Always `ROLLBACK` on thrown errors and `client.release()` in `finally` — never leak pooled connections.
- [ ] **Least-Privilege Runtime DB Role (`QG-SEC-003`):** API connects as non-superuser `qg_app` (`SELECT, INSERT` only on ledger tables), never the migration/superuser role.
- [ ] **`pg` `BIGINT` String Parsing:** Never rely on implicit numeric coercion for `BIGINT` sums; parse via `BigInt` with explicit safe-integer bounds check.
- [ ] **Deadlock-Free Locking & `25P02`-Safe Idempotency Race (`QG-SEC-004`, `QG-SEC-007`):** Lock referenced `accounts` rows inside `withTransaction` in deterministic `ORDER BY id` sequence (`FOR SHARE` / `FOR UPDATE`) to prevent TOCTOU races against account archival/visibility changes and deadlocks. For concurrent `(workspace_id, owner_user_id, Idempotency-Key)` collisions, use `INSERT ... ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING` or rollback cleanly before querying the committed row (never execute a recovery `SELECT` inside an aborted PG transaction, which throws `25P02`), then compare `request_hash` to return `200 OK` (`Idempotency-Replayed: true`) or `409 IDEMPOTENCY_KEY_CONFLICT`.
- [ ] **Trigger & Constraint Error Mapping (`QG-SEC-006`, `QG-SEC-009`, `QG-SEC-017`, `QG-SEC-018`):** Ship `db/migrations/002_m1_security_hardening.sql` (`SET search_path = pg_catalog, public` on all 6 trigger functions, forced `NEW.created_xid := pg_current_xact_id()`, exact reversal visibility parity, `installment_plans.purchase_date` check, account visibility/owner update guard) and map PostgreSQL `check_violation` errors cleanly to `422` (never raw `500` SQL text).
- [ ] **Express 4 Async Route Safety (`QG-SEC-011`):** Wrap all async route handlers with a shared `asyncHandler` helper forwarding rejected promises to `next(err)`.
- [ ] **Auth Gate, Rate Limiting & KDF (`QG-SEC-005`, `QG-SEC-008`):** Implement `ALLOW_PUBLIC_REGISTRATION` (default `true` in dev/test, `false` in production; first-bootstrap-user advisory lock; `403 REGISTRATION_DISABLED` thereafter), rate limits with `429 RATE_LIMIT_EXCEEDED` + `Retry-After` *before* `scrypt`, and `crypto.scrypt` (`N=65536, r=8, p=1, keylen=64, maxmem=128 MiB`) + dummy-hash login verification + `HS256`-pinned JWT with live `users.token_version` lookup.
- [ ] **Calendar Math Without `Date` Timezone Drift:** Implement `src/domain/billing-cycle.ts` using pure integer `(year, month, day)` arithmetic, never local `new Date(year, month, day)` conversions.
- [ ] **Strict Zod Schemas:** Use `.strict()` (or explicit field picking) on request schemas so extraneous fields like `owner_user_id` or `role` cannot be injected, and enforce `2 <= entries.length <= 50` and per-entry amount ceilings.
- [ ] **JWT & Env Hardening:** Fail fast on startup in `production` if `DATABASE_URL` or `JWT_SECRET` is missing, weak (`< 32` bytes), or equals `.env.example` placeholders; pin JWT verification to `algorithms: ['HS256']` and validate `users.token_version`.

### 5.2 UI (`ui-builder`)
- [ ] **Cents-First Input Parsing:** Convert user currency input (e.g., Brazilian `1.234,56`) strictly via string/integer parsing into `amount_cents` (`123456`), never `Math.round(parseFloat(str) * 100)` without decimal-string parsing.
- [ ] **Idempotency Key Generation per User Action:** Generate a fresh UUID v4 `Idempotency-Key` when a transaction form is opened/submitted, preserve that key across automatic network retries, and rotate it only after a confirmed response or explicit form reset.
- [ ] **Liability & Normal-Side Display:** Display `balance_cents` clearly labeled by account type (e.g., `LIABILITY` `balance_cents = 100000` means "R$ 1.000,00 em aberto", negative `balance_cents` means "crédito a favor").
- [ ] **Basis-Points UX:** Render `target_bps` as percentages with 2 decimal places (`3333` → `33,33%`) and block submission unless the live sum equals exactly `100,00%` (`10000 bps`).
- [ ] **Billing Cycle Visual Clarity:** Distinguish **closing date** (*fechamento / melhor dia de compra*) from **due date** (*vencimento*) and label statements by `statementMonth` (*Fatura de Abril/2026*).
- [ ] **Workspace & Visibility Badges:** Clearly badge `PERSONAL` vs `FAMILY` workspaces and `PRIVATE` vs `SHARED` accounts so users never accidentally post private entries into shared views.

### 5.3 QA (`qa-tester`)
- [ ] **Pure Math Boundary Vectors (`money.ts`):** Test `splitInstallments` for `10000/3`, `10000/6`, `10000/7`, `10000/12`, `1/1`, `2/3`, both `'FIRST'` and `'LAST'`, plus rejects for `0`, negative, float (`100.5`), `NaN`, `Infinity`, `Number.MAX_SAFE_INTEGER + 1`.
- [ ] **Overflow-Safe Allocation (`money.ts`):** Test `allocateByBasisPoints` with `totalCents = 5_000_000_000_000` (where `totalCents * targetBps > Number.MAX_SAFE_INTEGER`), `totalCents = 0`, `totalCents = 1`, `0 bps` buckets, equal-remainder tie-breaking, duplicate `bucketId`, and `sum !== 10000` (`9999` and `10001`).
- [ ] **Calendar Edge Matrix (`billing-cycle.ts`):** Test Feb 28 (non-leap `2026`), Feb 29 (leap `2028`), rejected `'2026-02-29'` & `'2026-04-31'`, `closingDay = 31` across Jan→Feb→Mar→Apr (verifying Mar snaps back to 31 and Apr clamps to 30), purchase strictly before vs ON vs after `closingDate`, `dueDay > closingDay` vs `dueDay <= closingDay`, and Dec→Jan year rollover.
- [ ] **Ledger & Transaction Integration Tests (PG test DB):** Verify `SUM(entries) !== 0` rolls back cleanly, `0`-entry orphan transactions fail at `COMMIT`, `> 50` entries return `400`, mixed-currency entries (`+10000 USD` / `-10000 BRL`) fail at DB FK layer, `UPDATE`/`DELETE` on `ledger_entries`/`ledger_transactions` and late appends to committed transactions fail at DB level, reversal cancels balance to `0`, second reversal returns `409`, reversal-of-reversal fails at both API and DB layers, identical `(workspace_id, owner_user_id, Idempotency-Key)` replay returns `200` without duplicating rows, mismatched payload returns `409`, distinct `FAMILY` members reusing the same `Idempotency-Key` do NOT collide or leak `PRIVATE` payloads, `credit_cards.liability_account_id` rejects non-`LIABILITY` accounts, and historical `as_of` balances exclude later `effective_date` transactions.
- [ ] **Auth Gate, Rate Limits & Token Revocation (`QG-SEC-005`, `QG-SEC-008`):** Verify `ALLOW_PUBLIC_REGISTRATION=false` allows the first bootstrap user and returns `403 REGISTRATION_DISABLED` for all subsequent signups (even for an existing email), auth endpoints return `429 RATE_LIMIT_EXCEEDED` with `Retry-After`, `alg: none` and revoked `token_version` JWTs return `401`, and login dummy-hash returns generic `401 INVALID_CREDENTIALS`.
- [ ] **Multi-Tenant, Read Lists & Visibility Matrix:** Verify User B cannot read User A's account balance (`404`), `GET /api/v1/accounts` and `GET /api/v1/transactions` exclude foreign `PRIVATE` accounts/transactions even for a `FAMILY` `OWNER`, `GET /api/v1/transactions?account_id=<foreign_private>` returns `404`, `VIEWER` receives `403` on writes, `SHARED` transaction touching a `PRIVATE` account fails with `422`, and `PRIVATE` reversal of a `SHARED` transaction fails at both API and DB layers (`QG-SEC-018`).

### 5.4 AppSec (`appsec-auditor`)
- [ ] **BOLA / IDOR Across Workspaces & Private Records:** Attempt cross-workspace `accountId` balance lookups, cross-workspace ledger entries inside one transaction, and `FAMILY` `OWNER` accessing a `PARTNER`'s `PRIVATE` account — all must return `404` with zero data leakage.
- [ ] **Auth Hardening:** Verify password hashing uses memory-hard KDF + `timingSafeEqual`, login timing/responses do not enumerate accounts, JWT rejects `alg: none` and expired tokens, and auth endpoints have rate-limiting planned/applied before production exposure.
- [ ] **Race Conditions & Double-Spend / Duplicate Posting:** Fire concurrent requests with identical `Idempotency-Key` and concurrent reversal requests against the same `transaction_id` to verify PostgreSQL unique constraints prevent duplicate ledger postings.
- [ ] **SQL Injection & Mass Assignment:** Fuzz `accountId`, `as_of`, `Idempotency-Key`, and JSON bodies with SQL payloads and privileged fields (`owner_user_id`, `role`, `workspace_id` overrides); verify parameterized queries and strict Zod validation hold.
- [ ] **Information Disclosure:** Confirm `/health/ready` returns generic `"down"` on DB outage (no credentials/IPs/stack traces) and production `500` responses never expose internal error details.
