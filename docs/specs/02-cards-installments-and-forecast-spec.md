# QG Financeiro — Specification 02: Credit Cards, Installments (*Parcelas*), 6–12 Month Cash-Flow Forecast & Banking UI

- **Status:** Canonical (Stage M2 Kickoff — Parallel Execution Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` (M0/M1 Auth, Workspaces, Chart of Accounts, Immutable Double-Entry Ledger, `money.ts`, `billing-cycle.ts`)
  - `db/migrations/001_initial_schema.sql` and `db/migrations/002_m1_security_hardening.sql`
- **Scope:**
  - Credit Card registry linked 1-to-1 to `LIABILITY` accounts (with optional atomic auto-provisioning).
  - Credit Card purchases with exact cent-remainder *parcelas* splitting (`generateInstallmentSchedule`), credit-limit enforcement, automatic `card_statements` upsert, and balanced double-entry ledger posting.
  - Statement listing, active installment tracking, and partial/full statement payments with double-entry settlement.
  - Persisted recurring monthly cash-flows (`INCOME` / `EXPENSE`) and 6–12 month committed cash-flow projection with deficit detection.
  - Complete Banking Web UI screen-to-API contract so `backend-engineer`, `ui-builder`, and `qa-tester` can execute in parallel with zero ambiguity.

---

## Non-Negotiable M2 Financial Axioms

1. **Integer Cents Only (`*_cents`):** All limits, purchases, installment amounts, statement totals/payments, recurring cash-flows, and forecast projections use signed safe integers (`BIGINT` in PostgreSQL). Zero floats anywhere in backend, domain, or frontend math.
2. **Full Accrual Liability + Monthly Cash-Flow Schedule:** Logging a credit card purchase of `total_cents` in `N` installments immediately posts ONE balanced double-entry ledger transaction (`Debit EXPENSE +total_cents`, `Credit card LIABILITY -total_cents`) so net worth, credit limit utilization (*limite comprometido*), and Workspace Trial Balance (`SUM = 0`) remain 100% exact on Day 1, while `installment_items` & `card_statements` schedule the exact monthly billing outflow across `N` billing cycles.
3. **Zero Double-Counting on Statement Payment:** Paying a statement posts ONE balanced double-entry transaction (`Debit card LIABILITY +amount_cents`, `Credit source ASSET -amount_cents`) and increments `card_statements.paid_cents`. Cash-flow forecasts sum only **remaining unpaid** statement amounts (`total_cents - paid_cents`), never double-counting already-paid bills.
4. **Day-1 Family Privacy (`workspace_id` + `visibility` + `owner_user_id`):** Every card, statement, installment plan, statement payment, and recurring cash-flow respects `OWNER` | `PARTNER` | `VIEWER` RBAC and `PRIVATE` | `SHARED` isolation (stealth `404` for foreign `PRIVATE` or cross-workspace resources; `403 INSUFFICIENT_ROLE` for `VIEWER` writes).
5. **User-Scoped Idempotency:** Both `POST /api/v1/cards/:cardId/purchases` and `POST /api/v1/cards/:cardId/statements/:statementId/pay` REQUIRE `Idempotency-Key` scoped to `(workspace_id, owner_user_id, idempotency_key)` with SHA-256 `request_hash` verification (`201` first write, `200` + `Idempotency-Replayed: true` identical replay, `409 IDEMPOTENCY_KEY_CONFLICT` payload mismatch).

---

## 1. User Stories, Business Rules & Pure Domain Contracts

### 1.1 Credit Cards & Linked Liability Accounts

- **US-201 (Register Credit Card):** As an `OWNER` or `PARTNER`, I can register a credit card with its credit limit, `closing_day`, `due_day`, currency, and visibility, either linking to an existing `LIABILITY` account or atomically auto-provisioning a dedicated `LIABILITY` account (`subtype = 'CREDIT_CARD'`).
- **US-202 (List Credit Cards with Live Utilization):** As an authorized workspace member (`OWNER`, `PARTNER`, `VIEWER`), I can list visible credit cards in a workspace and see each card's real-time `used_limit_cents`, `available_limit_cents`, next unpaid statement summary, and active installment plans count.

**Business Rules:**
- **BR-201 (Account Provisioning Mode):** `POST /api/v1/cards` supports two mutually exclusive modes (enforced by Zod refinement):
  1. **Link existing account (`liability_account_id` provided, `auto_create_account` omitted/`false`):** Target account MUST exist in `workspace_id`, be non-archived, have `type = 'LIABILITY'`, match `currency`, and be accessible to the caller. If target account is `PRIVATE`, `card.visibility` MUST be `'PRIVATE'` and caller MUST equal `account.owner_user_id`. An account already linked to another card fails with `409 LIABILITY_ACCOUNT_ALREADY_LINKED`.
  2. **Auto-provision account (`auto_create_account: true`, `liability_account_id` omitted):** Inside the same `withTransaction`, automatically creates an `accounts` row (`workspace_id`, `owner_user_id = auth.userId`, `name = card.name`, `type = 'LIABILITY'`, `subtype = 'CREDIT_CARD'`, `currency = card.currency`, `visibility = card.visibility`) and links `credit_cards.liability_account_id` to it. (If an active account with the same name/scope already exists, returns `409 ACCOUNT_NAME_CONFLICT`.)
- **BR-202 (Card Parameters):**
  - `credit_limit_cents`: safe integer in `[1, 10_000_000_000_000]` (R$ 0,01 to R$ 100 billion).
  - `closing_day` and `due_day`: integers in `[1, 31]`.
  - `last_four`: optional 4-digit numeric string (`/^\d{4}$/`). Never store full PAN, CVV, or expiry dates.
- **BR-203 (Limit & Utilization Formula — Ledger Single Source of Truth):**
  - Let `signed_balance_cents = COALESCE(SUM(ledger_entries.amount_cents), 0)` for `card.liability_account_id`.
  - Credit-normal debt: `outstanding_balance_cents = -signed_balance_cents` (positive = debt owed; negative = credit balance in cardholder's favor).
  - `used_limit_cents = Math.max(0, outstanding_balance_cents)`
  - `available_limit_cents = credit_limit_cents - outstanding_balance_cents` (note: negative when over-limit; exceeds `credit_limit_cents` only if card has an overpayment/refund credit balance).
- **BR-204 (Next Statement Summary):** For `GET /api/v1/cards`, a card's "next statement" is the earliest unpaid `card_statements` row (`total_cents > paid_cents`, i.e., `status IN ('OPEN', 'CLOSED', 'PARTIAL', 'OVERDUE')`) ordered by `due_date ASC, statement_month ASC`. When no unpaid statement exists, `next_statement_month = null`, `next_statement_due_date = null`, `next_statement_total_cents = 0`, `next_statement_remaining_cents = 0`.

---

### 1.2 Credit Card Purchases & Installments (*Parcelas*)

- **US-203 (Log Credit Card Purchase with Installments):** As an `OWNER` or `PARTNER`, I can record a single-shot (`1x`) or installment (`2x..120x`) purchase on a credit card so that its double-entry ledger transaction, installment schedule, and target monthly statements are created atomically.
- **US-204 (Inspect Card Statements & Installments):** As an authorized workspace member, I can list a card's monthly statements (`GET /api/v1/cards/:cardId/statements`) and installment plans with nested installment items (`GET /api/v1/cards/:cardId/installments`).

**Business Rules:**
- **BR-205 (Purchase Validation & Bounds — Closes `QG-SEC-009`):**
  - `total_cents`: positive safe integer in `[1, 10_000_000_000_000]`.
  - `installment_count`: integer in **`[1, 120]`** (enforced in Zod, `src/domain/money.ts` `MAX_INSTALLMENT_COUNT = 120`, and PostgreSQL `CHECK`).
  - `purchase_date`: strict `'YYYY-MM-DD'` within `1970-01-01..2100-12-31`.
  - `remainder_strategy`: `'FIRST' | 'LAST'` (default `'FIRST'`).
  - `expense_account_id`: MUST exist in `card.workspace_id`, be non-archived (`is_archived = false`), have `type = 'EXPENSE'`, match `card.currency`, and be accessible to the caller (foreign `PRIVATE` or cross-workspace → `404 ACCOUNT_NOT_FOUND`; wrong type → `422 INVALID_ACCOUNT_TYPE`; wrong currency → `422 CURRENCY_MISMATCH`).
- **BR-206 (Card & Expense Visibility Alignment):**
  - If `card.visibility === 'SHARED'` and `expense_account.visibility === 'PRIVATE'`, reject with `422 VISIBILITY_MISMATCH` (a shared card statement cannot hide a private expense).
  - The persisted `installment_plans.visibility` and purchase `ledger_transactions.visibility` equal `card.visibility` (and when `card.visibility === 'PRIVATE'`, caller MUST be `card.owner_user_id`, otherwise `404 CARD_NOT_FOUND`).
- **BR-207 (Credit Limit Check & `allow_over_limit`):**
  - `allow_over_limit` is an optional boolean defaulting to **`false`**.
  - Inside `withTransaction`, after locking `credit_cards` (`FOR UPDATE`) and the card's `liability_account_id` + `expense_account_id` (`ORDER BY id FOR UPDATE`) to eliminate concurrent double-spend races (`QG-SEC-007`), compute live `available_limit_cents = card.credit_limit_cents - outstanding_balance_cents`.
  - When `allow_over_limit === false` and `available_limit_cents < total_cents`: abort transaction and return **`422 CREDIT_LIMIT_EXCEEDED`**.
  - When `allow_over_limit === true`: permit the purchase even if `available_limit_cents < total_cents`.
- **BR-208 (Atomic Double-Entry Purchase Posting + Statement Upsert):**
  Inside the same `withTransaction`:
  1. Generate exact schedule via `generateInstallmentSchedule({ purchaseDate, totalCents, installmentCount, billingCycle: { closingDay, dueDay }, remainderStrategy })`.
  2. Insert **one balanced `ledger_transactions` row** (`effective_date = purchase_date`, `currency = card.currency`, `visibility = card.visibility`, internal deterministic `idempotency_key = 'cp:' + sha256(cardId + ':' + reqIdempotencyKey)`) with 2 `ledger_entries`:
     - `expense_account_id`: **`+total_cents`** (Debit `EXPENSE`)
     - `card.liability_account_id`: **`-total_cents`** (Credit `LIABILITY`)
  3. Insert `installment_plans` row storing `(workspace_id, owner_user_id, credit_card_id, expense_account_id, ledger_transaction_id, idempotency_key, request_hash, description, purchase_date, total_cents, installment_count, remainder_strategy, visibility, status = 'ACTIVE')`.
  4. For each scheduled installment item `k = 1..N`:
     - Compute the cycle's `period_start_date`, `closing_date`, `due_date`, and `statement_month` (matching `resolveBillingCycle` / `generateInstallmentSchedule`).
     - **Upsert `card_statements`** on `(credit_card_id, statement_month)`:
       - Insert if absent: `total_cents = item.amountCents`, `paid_cents = 0`, `status = 'OPEN'`.
       - Update if present: `total_cents = card_statements.total_cents + item.amountCents`, `updated_at = now()`; if previous `status === 'PAID'` and `paid_cents < new_total_cents`, set `status = CASE WHEN paid_cents > 0 THEN 'PARTIAL' ELSE 'OPEN' END`.
     - Insert `installment_items` row (`installment_plan_id`, `card_statement_id`, `ledger_transaction_id`, `installment_number = k`, `amount_cents = item.amountCents`, `statement_month`, `closing_date`, `due_date`, `status = 'SCHEDULED'`).
- **BR-209 (Purchase Idempotency):** `POST /api/v1/cards/:cardId/purchases` requires `Idempotency-Key` header (1–128 printable ASCII chars, no whitespace). Uniqueness is scoped to `(workspace_id, owner_user_id, idempotency_key)` on `installment_plans`. Identical canonical `request_hash` replay returns `200 OK` + `Idempotency-Replayed: true` with the full created plan + nested items + `ledger_transaction_id`; differing `request_hash` returns `409 IDEMPOTENCY_KEY_CONFLICT`.

---

### 1.3 Statement Payments (Partial & Full Settlement)

- **US-205 (Pay Credit Card Statement):** As an `OWNER` or `PARTNER`, I can make a full or partial payment against an unpaid statement from a visible `ASSET` account so that my bank balance decreases, my card liability decreases, my available credit limit increases, and my statement status updates atomically.

**Business Rules:**
- **BR-210 (Source Account Validation):** `source_account_id` MUST exist in `card.workspace_id`, be non-archived, have `type = 'ASSET'`, match `card.currency`, and be accessible to the caller (foreign `PRIVATE` or cross-workspace → `404 ACCOUNT_NOT_FOUND`; non-`ASSET` → `422 INVALID_ACCOUNT_TYPE`; wrong currency → `422 CURRENCY_MISMATCH`).
- **BR-211 (Payment Amount & Overpayment Guard):**
  - Lock `card_statements` row (`FOR UPDATE`) and lock `source_account_id` + `card.liability_account_id` (`ORDER BY id FOR UPDATE`) inside `withTransaction` (`QG-SEC-007`).
  - Compute `remaining_due_cents = statement.total_cents - statement.paid_cents`.
  - If `statement.total_cents === 0` → `422 STATEMENT_NOTHING_DUE`.
  - If `remaining_due_cents === 0` (or `statement.status === 'PAID'`) → `409 STATEMENT_ALREADY_PAID`.
  - Resolve `pay_amount = body.amount_cents ?? remaining_due_cents`.
  - If `pay_amount <= 0` → `400 VALIDATION_ERROR`.
  - If `pay_amount > remaining_due_cents` → **`422 PAYMENT_EXCEEDS_STATEMENT_DUE`**.
- **BR-212 (Payment Visibility Rule):**
  - `payment_tx_visibility = (card.visibility === 'PRIVATE' || source_account.visibility === 'PRIVATE') ? 'PRIVATE' : 'SHARED'`.
  - This permits a household member to pay a `SHARED` household credit card from either a `SHARED` joint checking account (yielding a `SHARED` ledger transaction) OR from their own `PRIVATE` checking account (yielding a `PRIVATE` ledger transaction), while never leaking private bank account details.
- **BR-213 (Atomic Settlement & Plan Completion):**
  Inside the same `withTransaction`:
  1. Insert **one balanced `ledger_transactions` row** (`effective_date = body.effective_date ?? currentUtcDate`, `currency = card.currency`, `visibility = payment_tx_visibility`, `description = 'Pagamento fatura ' + card.name + ' (' + statement.statement_month + ')'`, internal deterministic `idempotency_key = 'sp:' + sha256(statementId + ':' + reqIdempotencyKey)`) with 2 `ledger_entries`:
     - `card.liability_account_id`: **`+pay_amount`** (Debit `LIABILITY` — reduces owed balance & frees credit limit)
     - `source_account_id`: **`-pay_amount`** (Credit `ASSET` — reduces cash balance)
  2. Insert append-only `statement_payments` row storing `(workspace_id, owner_user_id, credit_card_id, card_statement_id, source_account_id, ledger_transaction_id, idempotency_key, request_hash, amount_cents = pay_amount, effective_date)`.
  3. Update `card_statements`:
     - `paid_cents = paid_cents + pay_amount`
     - `status = (paid_cents + pay_amount === total_cents) ? 'PAID' : 'PARTIAL'`
     - `updated_at = now()`
  4. When `status` transitions to `'PAID'`:
     - Mark all `installment_items` for `card_statement_id` with `status IN ('SCHEDULED', 'BILLED')` as `status = 'PAID'`.
     - For each affected `installment_plan_id`, if zero remaining items have `status IN ('SCHEDULED', 'BILLED')`, mark `installment_plans.status = 'COMPLETED'`.
- **BR-214 (Statement Payment Idempotency):** `POST /api/v1/cards/:cardId/statements/:statementId/pay` requires `Idempotency-Key` scoped to `(workspace_id, owner_user_id, idempotency_key)` on `statement_payments`. Identical `request_hash` replay returns `200 OK` + `Idempotency-Replayed: true`; mismatched `request_hash` returns `409 IDEMPOTENCY_KEY_CONFLICT`.

---

### 1.4 Recurring Cash-Flows & 6–12 Month Cash-Flow Forecast

- **US-206 (Manage Recurring Monthly Cash-Flows):** As an `OWNER` or `PARTNER`, I can save, list, and deactivate recurring monthly income (e.g., salary) and fixed expenses (e.g., rent, utilities) scoped by workspace and visibility so the cash-flow forecast reflects my baseline monthly budget automatically.
- **US-207 (View 6–12 Month Cash-Flow Forecast):** As an authorized workspace member (`OWNER`, `PARTNER`, `VIEWER`), I can request a 1–12 month projection (default `6` months) combining my live liquid `ASSET` balance, recurring (or simulated override) income and fixed expenses, and all committed unpaid credit card statements due each month, with explicit deficit warnings.

**Business Rules:**
- **BR-215 (Recurring Cash-Flows Soft-Delete):** `DELETE /api/v1/forecast/recurring/:recurringId` MUST execute `UPDATE public.recurring_cashflows SET is_active = false, updated_at = now()` (compatible with `qg_app`'s no-`DELETE` privilege model) and return `200 OK`.
- **BR-216 (Forecast Inputs & What-If Overrides):**
  - `months`: integer `1..12` (default `6`).
  - `from_month`: strict `'YYYY-MM'` within `1970-01..2100-12` (default current UTC month).
  - `currency`: optional ISO-4217 3-letter uppercase code (default workspace's `default_currency`).
  - `expected_monthly_income_cents`: optional integer `[0, 10_000_000_000_000]`. When provided, overrides the sum of active visible `INCOME` `recurring_cashflows`; when omitted, uses that sum (`0` if none).
  - `expected_monthly_fixed_expenses_cents`: optional integer `[0, 10_000_000_000_000]`. When provided, overrides the sum of active visible `EXPENSE` `recurring_cashflows`; when omitted, uses that sum (`0` if none).
- **BR-217 (Starting Liquid Balance):** Computed from `ledger_entries` as `SUM(amount_cents)` across all visible, non-archived `ASSET` accounts in `workspace_id` with `currency = target_currency`.
- **BR-218 (Committed Card Outflows & Deficit Projection):**
  - For each projected month `month_str` in `[from_month .. from_month + months - 1]`:
    - Collect all visible, non-archived `credit_cards` (matching `workspace_id` and `currency`) with a `card_statements` row for `statement_month = month_str` having `remaining_cents = total_cents - paid_cents > 0`.
    - `card_statements_due_cents = SUM(remaining_cents)` across those cards.
    - `net_cashflow_cents = expected_income_cents - fixed_expenses_cents - card_statements_due_cents`.
    - `projected_ending_balance_cents = previous_ending_balance_cents + net_cashflow_cents` (starting from `starting_liquid_balance_cents`).
    - `is_deficit = projected_ending_balance_cents < 0`.

---

### 1.5 Pure Domain Math Contracts (M2 Additions)

> **Contract Lock:** Binding for **Agent 2 (`backend-engineer`)** and **Agent 4 (`qa-tester`)**. Pure modules MUST have zero database, Express, or system-clock dependencies.

#### 1.5.1 `src/domain/money.ts` — Backward-Compatible M2 Guard (`QG-SEC-009`)

Add one constant and upper-bound guard to `splitInstallments` (all existing 117 M0/M1 tests use `installmentCount <= 36`, guaranteeing 100% backward compatibility):

```ts
/** Maximum installments allowed per credit card plan (matches DB CHECK 1..120; closes QG-SEC-009). */
export const MAX_INSTALLMENT_COUNT = 120 as const;

/**
 * Existing signature unchanged:
 *   splitInstallments(totalCents: Cents, installmentCount: number, strategy?: RemainderStrategy): Cents[]
 *
 * Additional guard:
 *   - installmentCount > MAX_INSTALLMENT_COUNT -> throws DomainMathError('INVALID_INSTALLMENT_COUNT', ...)
 */
```

#### 1.5.2 `src/domain/forecast.ts` — Pure Cash-Flow Projection Engine

```ts
import type { BillingYearMonth, IsoDateString } from './billing-cycle';
import type { Cents } from './money';

export const MIN_FORECAST_MONTHS = 1 as const;
export const MAX_FORECAST_MONTHS = 12 as const;

export interface ForecastCardCommitmentInput {
  cardId: string;
  cardName: string;
  statementId: string;
  statementMonth: BillingYearMonth;
  dueDate: IsoDateString;
  /** Unpaid remaining amount due on this statement (total_cents - paid_cents > 0). */
  remainingDueCents: Cents;
  /** Count of unpaid installment items attached to this statement (>= 0). */
  installmentCount: number;
}

export interface CashflowForecastInput {
  /** Starting calendar month in strict 'YYYY-MM' (1970-01..2100-12). */
  fromMonth: BillingYearMonth;
  /** Projection horizon in months (safe integer in 1..12). */
  months: number;
  /** Current liquid ASSET balance in signed safe-integer cents (may be negative if overdrawn). */
  startingLiquidBalanceCents: Cents;
  /** Monthly recurring/expected income in non-negative safe-integer cents. */
  expectedMonthlyIncomeCents: Cents;
  /** Monthly recurring/expected fixed expenses in non-negative safe-integer cents. */
  expectedMonthlyFixedExpensesCents: Cents;
  /** Unpaid card statement commitments across the horizon (items outside horizon are ignored). */
  cardCommitments: readonly ForecastCardCommitmentInput[];
}

export interface ForecastCardBreakdownItem {
  cardId: string;
  cardName: string;
  statementId: string;
  dueDate: IsoDateString;
  amountCents: Cents;
  installmentCount: number;
}

export interface ForecastMonthProjection {
  month: BillingYearMonth;
  expectedIncomeCents: Cents;
  fixedExpensesCents: Cents;
  cardStatementsDueCents: Cents;
  netCashflowCents: Cents;
  projectedEndingBalanceCents: Cents;
  isDeficit: boolean;
  cardBreakdown: ForecastCardBreakdownItem[];
}

export interface CashflowForecastSummary {
  totalCommittedCardCents: Cents;
  minProjectedBalanceCents: Cents;
  deficitMonthsCount: number;
  firstDeficitMonth: BillingYearMonth | null;
}

export interface CashflowForecastResult {
  fromMonth: BillingYearMonth;
  monthsCount: number;
  startingLiquidBalanceCents: Cents;
  months: ForecastMonthProjection[];
  summary: CashflowForecastSummary;
}

export type ForecastErrorCode =
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_FORECAST_MONTHS'
  | 'INVALID_INTEGER_CENTS'
  | 'NEGATIVE_RECURRING_AMOUNT'
  | 'INVALID_COMMITMENT_AMOUNT';

export class ForecastError extends Error {
  public readonly code: ForecastErrorCode;

  constructor(code: ForecastErrorCode, message: string) {
    super(message);
    this.name = 'ForecastError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Pure deterministic 1..12 month cash-flow projection engine using BigInt intermediate sums.
 *
 * Rules:
 *   1. Validates `fromMonth` (/^\d{4}-(0[1-9]|1[0-2])$/, year 1970..2100), `months` (1..12),
 *      all cents fields as safe integers, income/fixed expenses >= 0, commitments > 0.
 *   2. Generates consecutive calendar months `[fromMonth, ..., fromMonth + months - 1]`
 *      handling Dec -> Jan year boundaries cleanly.
 *   3. Groups `cardCommitments` matching each month, sorted deterministically by
 *      `dueDate ASC, cardName ASC, cardId ASC`.
 *   4. Computes running balance using BigInt intermediate arithmetic and asserts every
 *      output remains a safe integer.
 *   5. `isDeficit = projectedEndingBalanceCents < 0`.
 */
export function computeCashflowForecast(input: CashflowForecastInput): CashflowForecastResult;
```

---

## 2. Financial Invariants (Executable Assertions for `qa-tester`)

| ID | Domain | Mathematical / System Assertion |
| :--- | :--- | :--- |
| **INV-201** | Installment Count Bound (`QG-SEC-009`) | `splitInstallments(total, count)` rejects `count > 120` with `DomainMathError('INVALID_INSTALLMENT_COUNT')`, and `POST /api/v1/cards/:cardId/purchases` rejects `installment_count` outside `1..120` with `400 VALIDATION_ERROR`. |
| **INV-202** | Purchase Accounting Conservation | Every `POST /api/v1/cards/:cardId/purchases` increases `expense_account` balance by `+total_cents`, increases `card.liability_account` credit-normal balance by `+total_cents`, preserves Workspace Trial Balance (`SUM(signed_balance_cents) === 0`), and satisfies $\sum_{k=1}^{N} \text{installment\_items}[k].\text{amount\_cents} = \text{total\_cents}$. |
| **INV-203** | Statement Sum Parity | For every `card_statements` row $S$ on card $C$: $S.\text{total\_cents} = \sum_{item \in S} item.\text{amount\_cents}$ (across non-cancelled items) and $0 \le S.\text{paid\_cents} \le S.\text{total\_cents}$. |
| **INV-204** | Credit Limit Integrity | Whenever `allow_over_limit` is `false`/omitted, a purchase succeeds if and only if `credit_limit_cents - outstanding_balance_cents >= total_cents`. Concurrent purchases racing on the last available cents MUST serialize via row locking so total committed debt never silently exceeds `credit_limit_cents`. |
| **INV-205** | Payment Settlement & Non-Overpayment | Every `POST /api/v1/cards/:cardId/statements/:statementId/pay` reduces `source_account` (`ASSET`) by `amount_cents`, reduces `card.liability_account` owed balance by `amount_cents`, increases `available_limit_cents` by `amount_cents`, increments `card_statements.paid_cents` by `amount_cents`, rejects `amount_cents > total_cents - paid_cents` (`422`), and rejects paying an already-`PAID` statement (`409`). |
| **INV-206** | Statement & Plan Completion Lifecycle | Paying a partial amount (`0 < paid_cents < total_cents`) transitions `card_statements.status` to `'PARTIAL'`. Paying the exact remaining balance (`paid_cents === total_cents`) transitions `card_statements.status` to `'PAID'`, transitions all attached `installment_items` to `'PAID'`, and transitions any `installment_plans` with zero remaining unpaid items to `'COMPLETED'`. |
| **INV-207** | Forecast Running-Balance Telescope | For every `computeCashflowForecast` result over $M$ months: $\text{months}[M-1].\text{projectedEndingBalanceCents} = \text{startingLiquidBalanceCents} + M \cdot (\text{income} - \text{fixedExpenses}) - \text{summary.totalCommittedCardCents}$. |
| **INV-208** | Forecast Zero Double-Counting | Paying `P` cents on a statement within the forecast horizon reduces `starting_liquid_balance_cents` by `P` AND reduces that month's `card_statements_due_cents` by `P`, leaving that month's (and all subsequent months') `projected_ending_balance_cents` **invariant** (exact net `0` change!). |
| **INV-209** | Deficit Detection Accuracy | `summary.deficitMonthsCount` equals the exact count of months where `projectedEndingBalanceCents < 0`, `summary.minProjectedBalanceCents` equals the minimum ending balance across all `months`, and `summary.firstDeficitMonth` equals the earliest deficit month (`null` when `deficitMonthsCount === 0`). |
| **INV-210** | User-Scoped M2 Idempotency | Replaying `POST /api/v1/cards/:cardId/purchases` or `POST /api/v1/cards/:cardId/statements/:statementId/pay` with the same `(workspace_id, owner_user_id, Idempotency-Key)` and identical canonical payload creates **0** additional ledger/plan/payment rows and returns `200 OK` (`Idempotency-Replayed: true`); differing payload returns `409 IDEMPOTENCY_KEY_CONFLICT`; distinct `FAMILY` members never collide. |
| **INV-211** | M2 Tenant, Role & Privacy Isolation | `VIEWER` receives `403 INSUFFICIENT_ROLE` on all M2 `POST`/`DELETE` endpoints. Foreign `PRIVATE` cards, statements, purchases, and recurring items are invisible in `GET` lists and forecast calculations, and return stealth `404` on direct ID access. |
| **INV-212** | Calendar Horizon Continuity | Forecast months strictly advance by `+1` Gregorian calendar month across Dec → Jan year boundaries (`2026-12` → `2027-01`) with `months.length === requestedMonths`. |

---

## 3. Data Model Delta (`db/migrations/003_m2_cards_forecast.sql`)

### 3.1 Already Provisioned in `001` & `002` (Do NOT Duplicate)

- `public.credit_cards` (1-to-1 `liability_account_id`, `closing_day`, `due_day`, `credit_limit_cents`, `visibility`, `trg_credit_cards_validate_account`)
- `public.card_statements` (`statement_month`, `period_start_date`, `closing_date`, `due_date`, `total_cents`, `paid_cents`)
- `public.installment_plans` (`idempotency_key` scoped to `(workspace_id, owner_user_id, idempotency_key)`, `purchase_date` bounded `1970..2100`, `installment_count` `1..120`)
- `public.installment_items` (`card_statement_id`, `ledger_transaction_id`, `installment_number`, `amount_cents`, `statement_month`, `closing_date`, `due_date`, `status`)

### 3.2 M2 Delta ER Additions

```mermaid
erDiagram
    credit_cards ||--o{ card_statements : bills
    credit_cards ||--o{ installment_plans : finances
    accounts ||--o{ installment_plans : expense_category
    ledger_transactions ||--o| installment_plans : records_purchase
    card_statements ||--o{ statement_payments : settled_by
    accounts ||--o{ statement_payments : paid_from_asset
    ledger_transactions ||--o| statement_payments : records_payment
    workspaces ||--o{ recurring_cashflows : budgets
    users ||--o{ recurring_cashflows : owns

    statement_payments {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        uuid credit_card_id FK
        uuid card_statement_id FK
        uuid source_account_id FK
        uuid ledger_transaction_id UK,FK
        text idempotency_key UK
        char64 request_hash
        bigint amount_cents
        date effective_date
        timestamptz created_at
    }

    recurring_cashflows {
        uuid id PK
        uuid workspace_id FK
        uuid owner_user_id FK
        text visibility
        text name
        text direction
        bigint amount_cents
        char3 currency
        smallint day_of_month
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
    }
```

### 3.3 Exact PostgreSQL 16 Migration Blueprint (`db/migrations/003_m2_cards_forecast.sql`)

```sql
-- QG Financeiro — Stage M2 Delta Migration (Credit Cards, Statement Payments & Cash-Flow Forecast)
-- Depends on: 001_initial_schema.sql, 002_m1_security_hardening.sql

-- ============================================================================
-- 1. CARD STATEMENTS: ADD 'PARTIAL' STATUS & paid_cents <= total_cents GUARD
-- ============================================================================

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  -- Safely replace the inline status CHECK created in 001_initial_schema.sql
  SELECT c.conname
    INTO v_conname
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.card_statements'::regclass
     AND c.contype = 'c'
     AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%status IN (%'
   LIMIT 1;

  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.card_statements DROP CONSTRAINT %I', v_conname);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_card_statements_status'
       AND conrelid = 'public.card_statements'::regclass
  ) THEN
    ALTER TABLE public.card_statements
      ADD CONSTRAINT chk_card_statements_status
      CHECK (status IN ('OPEN', 'CLOSED', 'PARTIAL', 'PAID', 'OVERDUE'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_card_statements_paid_lte_total'
       AND conrelid = 'public.card_statements'::regclass
  ) THEN
    ALTER TABLE public.card_statements
      ADD CONSTRAINT chk_card_statements_paid_lte_total
      CHECK (paid_cents <= total_cents);
  END IF;
END
$$;

-- ============================================================================
-- 2. INSTALLMENT PLANS: ADD request_hash, expense_account_id & ledger_transaction_id
-- ============================================================================

ALTER TABLE public.installment_plans
  ADD COLUMN IF NOT EXISTS request_hash CHAR(64) NOT NULL DEFAULT repeat('0', 64),
  ADD COLUMN IF NOT EXISTS expense_account_id UUID NULL,
  ADD COLUMN IF NOT EXISTS ledger_transaction_id UUID NULL;

ALTER TABLE public.installment_plans
  ALTER COLUMN request_hash DROP DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_installment_plans_request_hash'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT chk_installment_plans_request_hash
      CHECK (request_hash ~ '^[0-9a-f]{64}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'fk_installment_plans_expense_account_workspace'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT fk_installment_plans_expense_account_workspace
      FOREIGN KEY (expense_account_id, workspace_id)
      REFERENCES public.accounts (id, workspace_id)
      ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'uq_installment_plans_ledger_transaction'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT uq_installment_plans_ledger_transaction
      UNIQUE (ledger_transaction_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'fk_installment_plans_tx_workspace'
       AND conrelid = 'public.installment_plans'::regclass
  ) THEN
    ALTER TABLE public.installment_plans
      ADD CONSTRAINT fk_installment_plans_tx_workspace
      FOREIGN KEY (ledger_transaction_id, workspace_id)
      REFERENCES public.ledger_transactions (id, workspace_id)
      ON DELETE RESTRICT;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_installment_plans_card_status
  ON public.installment_plans (credit_card_id, status, purchase_date DESC, created_at DESC);

-- ============================================================================
-- 3. STATEMENT PAYMENTS (APPEND-ONLY + USER-SCOPED IDEMPOTENCY)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.statement_payments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  owner_user_id          UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  credit_card_id         UUID NOT NULL,
  card_statement_id      UUID NOT NULL,
  source_account_id      UUID NOT NULL,
  ledger_transaction_id  UUID NOT NULL,
  idempotency_key        TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash           CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  amount_cents           BIGINT NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 10000000000000),
  effective_date         DATE NOT NULL CHECK (effective_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31'),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_statement_payments_ledger_tx UNIQUE (ledger_transaction_id),
  CONSTRAINT uq_statement_payments_idempotency UNIQUE (workspace_id, owner_user_id, idempotency_key),
  CONSTRAINT fk_statement_payments_card_workspace
    FOREIGN KEY (credit_card_id, workspace_id)
    REFERENCES public.credit_cards (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_statement_payments_statement_workspace
    FOREIGN KEY (card_statement_id, workspace_id)
    REFERENCES public.card_statements (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_statement_payments_source_account_workspace
    FOREIGN KEY (source_account_id, workspace_id)
    REFERENCES public.accounts (id, workspace_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_statement_payments_tx_workspace
    FOREIGN KEY (ledger_transaction_id, workspace_id)
    REFERENCES public.ledger_transactions (id, workspace_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_statement_payments_statement
  ON public.statement_payments (card_statement_id, created_at DESC);

-- Append-only immutability trigger on statement_payments (reuses hardened fn_prevent_ledger_mutation)
DROP TRIGGER IF EXISTS trg_statement_payments_immutable ON public.statement_payments;

CREATE TRIGGER trg_statement_payments_immutable
  BEFORE UPDATE OR DELETE ON public.statement_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- Validate source_account is ASSET and statement belongs to credit_card_id (QG-SEC-017 search_path pinned)
CREATE OR REPLACE FUNCTION public.fn_validate_statement_payment_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_stmt RECORD;
  v_acct RECORD;
BEGIN
  SELECT credit_card_id
    INTO v_stmt
    FROM public.card_statements
   WHERE id = NEW.card_statement_id
     AND workspace_id = NEW.workspace_id;

  IF NOT FOUND OR v_stmt.credit_card_id <> NEW.credit_card_id THEN
    RAISE EXCEPTION 'card_statement % does not belong to credit_card %',
      NEW.card_statement_id, NEW.credit_card_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT type, is_archived
    INTO v_acct
    FROM public.accounts
   WHERE id = NEW.source_account_id
     AND workspace_id = NEW.workspace_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'source account % not found in workspace %',
      NEW.source_account_id, NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_acct.type <> 'ASSET' THEN
    RAISE EXCEPTION 'statement payment source account % must be of type ASSET (found %)',
      NEW.source_account_id, v_acct.type
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_acct.is_archived THEN
    RAISE EXCEPTION 'cannot pay statement from archived account %', NEW.source_account_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_statement_payments_validate ON public.statement_payments;

CREATE TRIGGER trg_statement_payments_validate
  BEFORE INSERT ON public.statement_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_statement_payment_insert();

-- ============================================================================
-- 4. RECURRING CASH-FLOWS (PERSISTED FORECAST BASELINE — SOFT DELETE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.recurring_cashflows (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE RESTRICT,
  owner_user_id  UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  visibility     TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED')),
  name           TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100),
  direction      TEXT NOT NULL CHECK (direction IN ('INCOME', 'EXPENSE')),
  amount_cents   BIGINT NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 10000000000000),
  currency       CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  day_of_month   SMALLINT NOT NULL CHECK (day_of_month BETWEEN 1 AND 28),
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_recurring_cashflows_workspace_active
  ON public.recurring_cashflows (workspace_id, visibility, owner_user_id, currency)
  WHERE is_active = true;

-- ============================================================================
-- 5. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    -- Append-only statement payments: SELECT & INSERT ONLY
    GRANT SELECT, INSERT ON TABLE public.statement_payments TO qg_app;
    -- Soft-deletable recurring cash-flows: SELECT, INSERT, UPDATE ONLY (no DELETE)
    GRANT SELECT, INSERT, UPDATE ON TABLE public.recurring_cashflows TO qg_app;
  END IF;
END
$$;
```

---

## 4. API Contract (M2 Endpoints + Banking Web UI Mapping)

All endpoints below require `Authorization: Bearer <access_token>` (live `users.token_version` + `workspace_members` RBAC check), return `Cache-Control: no-store` and `Pragma: no-cache`, use `snake_case` JSON matching M1, and obey the standard `{ error, message, details? }` error envelope.

### 4.1 Endpoint Matrix

| Method | Path | Role (`workspace_members`) | Idempotency | Success Status |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/cards` | `OWNER`, `PARTNER` | Unique `liability_account_id` | `201 Created` |
| `GET` | `/api/v1/cards` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Safe / Read | `200 OK` |
| `POST` | `/api/v1/cards/:cardId/purchases` | `OWNER`, `PARTNER` | **Required `Idempotency-Key` header** | `201 Created` / `200 OK` (replay) |
| `GET` | `/api/v1/cards/:cardId/statements` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility check) | Safe / Read | `200 OK` |
| `POST` | `/api/v1/cards/:cardId/statements/:statementId/pay` | `OWNER`, `PARTNER` | **Required `Idempotency-Key` header** | `201 Created` / `200 OK` (replay) |
| `GET` | `/api/v1/cards/:cardId/installments` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility check) | Safe / Read | `200 OK` |
| `GET` | `/api/v1/forecast/cashflow` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Safe / Read | `200 OK` |
| `GET` | `/api/v1/forecast/recurring` | `OWNER`, `PARTNER`, `VIEWER` (+ visibility filter) | Safe / Read | `200 OK` |
| `POST` | `/api/v1/forecast/recurring` | `OWNER`, `PARTNER` | N/A | `201 Created` |
| `DELETE` | `/api/v1/forecast/recurring/:recurringId` | `OWNER`, `PARTNER` (soft-delete) | Idempotent soft-delete | `200 OK` |

---

### 4.2 Detailed Endpoint Contracts & JSON Examples

#### 4.2.1 `POST /api/v1/cards`
- **Request (Auto-Provision Liability Account):**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "name": "Cartão Principal Black",
  "last_four": "4821",
  "currency": "BRL",
  "credit_limit_cents": 500000,
  "closing_day": 10,
  "due_day": 17,
  "visibility": "PRIVATE",
  "auto_create_account": true
}
```
- **Request (Link Existing `LIABILITY` Account):** omit `auto_create_account` (or set `false`) and pass `"liability_account_id": "<uuid>"`. Passing BOTH `auto_create_account: true` AND `liability_account_id`, or NEITHER, returns `400 VALIDATION_ERROR`.
- **Response `201 Created`:**
```json
{
  "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "owner_user_id": "11111111-1111-4111-8111-111111111111",
  "liability_account_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "name": "Cartão Principal Black",
  "last_four": "4821",
  "currency": "BRL",
  "credit_limit_cents": 500000,
  "closing_day": 10,
  "due_day": 17,
  "visibility": "PRIVATE",
  "is_archived": false,
  "used_limit_cents": 0,
  "available_limit_cents": 500000,
  "created_at": "2026-03-01T12:00:00.000Z"
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND`, `409 LIABILITY_ACCOUNT_ALREADY_LINKED` / `409 ACCOUNT_NAME_CONFLICT`, `422 INVALID_ACCOUNT_TYPE` / `422 CURRENCY_MISMATCH` / `422 VISIBILITY_MISMATCH` / `422 ARCHIVED_ACCOUNT`.

#### 4.2.2 `GET /api/v1/cards`
- **Query Parameters:**
  - `workspace_id` (**required** UUID)
  - `include_archived` (optional `'true' | 'false'`, default `'false'`)
- **Visibility Rule:** Returns only cards in `workspace_id` where `visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = auth.userId)`. Ordered by `name ASC, id ASC`.
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "cards": [
    {
      "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "workspace_id": "22222222-2222-4222-8222-222222222222",
      "owner_user_id": "11111111-1111-4111-8111-111111111111",
      "liability_account_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "name": "Cartão Principal Black",
      "last_four": "4821",
      "currency": "BRL",
      "credit_limit_cents": 500000,
      "closing_day": 10,
      "due_day": 17,
      "visibility": "PRIVATE",
      "is_archived": false,
      "used_limit_cents": 300000,
      "available_limit_cents": 200000,
      "next_statement_month": "2026-03",
      "next_statement_due_date": "2026-03-17",
      "next_statement_total_cents": 100000,
      "next_statement_remaining_cents": 100000,
      "active_installment_plans_count": 1,
      "created_at": "2026-03-01T12:00:00.000Z"
    }
  ],
  "count": 1
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND`.

#### 4.2.3 `POST /api/v1/cards/:cardId/purchases`
- **Headers:**
  - `Authorization: Bearer <access_token>`
  - `Idempotency-Key: <1..128 ASCII chars, no whitespace>` (**required**)
- **Request:**
```json
{
  "description": "Notebook Workstation",
  "purchase_date": "2026-03-09",
  "total_cents": 300000,
  "installment_count": 3,
  "expense_account_id": "44444444-4444-4444-8444-444444444444",
  "remainder_strategy": "FIRST",
  "allow_over_limit": false
}
```
- **Response `201 Created`** (or `200 OK` + header `Idempotency-Replayed: true` on identical replay):
```json
{
  "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "owner_user_id": "11111111-1111-4111-8111-111111111111",
  "credit_card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "expense_account_id": "44444444-4444-4444-8444-444444444444",
  "ledger_transaction_id": "55555555-5555-4555-8555-555555555555",
  "idempotency_key": "purchase-key-001",
  "description": "Notebook Workstation",
  "purchase_date": "2026-03-09",
  "total_cents": 300000,
  "installment_count": 3,
  "remainder_strategy": "FIRST",
  "visibility": "PRIVATE",
  "status": "ACTIVE",
  "created_at": "2026-03-09T14:30:00.000Z",
  "items": [
    {
      "id": "d1111111-1111-4111-8111-111111111111",
      "card_statement_id": "e1111111-1111-4111-8111-111111111111",
      "installment_number": 1,
      "total_installments": 3,
      "amount_cents": 100000,
      "statement_month": "2026-03",
      "closing_date": "2026-03-10",
      "due_date": "2026-03-17",
      "status": "SCHEDULED"
    },
    {
      "id": "d2222222-2222-4222-8222-222222222222",
      "card_statement_id": "e2222222-2222-4222-8222-222222222222",
      "installment_number": 2,
      "total_installments": 3,
      "amount_cents": 100000,
      "statement_month": "2026-04",
      "closing_date": "2026-04-10",
      "due_date": "2026-04-17",
      "status": "SCHEDULED"
    },
    {
      "id": "d3333333-3333-4333-8333-333333333333",
      "card_statement_id": "e3333333-3333-4333-8333-333333333333",
      "installment_number": 3,
      "total_installments": 3,
      "amount_cents": 100000,
      "statement_month": "2026-05",
      "closing_date": "2026-05-10",
      "due_date": "2026-05-17",
      "status": "SCHEDULED"
    }
  ]
}
```
- **Errors:**
  - `400 VALIDATION_ERROR` (missing `Idempotency-Key`, `total_cents <= 0` or `> 10^13`, `installment_count` outside `1..120`, invalid `purchase_date`)
  - `401 UNAUTHORIZED`
  - `403 INSUFFICIENT_ROLE` (`VIEWER`)
  - `404 CARD_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND` (unknown, cross-workspace, or foreign `PRIVATE`)
  - `409 IDEMPOTENCY_KEY_CONFLICT`
  - `422 CREDIT_LIMIT_EXCEEDED` (`allow_over_limit === false` and `available_limit_cents < total_cents`)
  - `422 INVALID_ACCOUNT_TYPE` (`expense_account` is not `'EXPENSE'`)
  - `422 CURRENCY_MISMATCH`
  - `422 VISIBILITY_MISMATCH` (`SHARED` card with `PRIVATE` expense account)
  - `422 ARCHIVED_CARD` / `422 ARCHIVED_ACCOUNT`

#### 4.2.4 `GET /api/v1/cards/:cardId/statements`
- **Query Parameters:**
  - `status` (optional: `'OPEN' | 'CLOSED' | 'PARTIAL' | 'PAID' | 'OVERDUE'`)
  - `from_month` (optional `'YYYY-MM'`), `to_month` (optional `'YYYY-MM'`)
- **Ordering:** `statement_month ASC` (chronological cash-flow order).
- **Response `200 OK`:**
```json
{
  "credit_card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "currency": "BRL",
  "statements": [
    {
      "id": "e1111111-1111-4111-8111-111111111111",
      "statement_month": "2026-03",
      "period_start_date": "2026-02-10",
      "closing_date": "2026-03-10",
      "due_date": "2026-03-17",
      "status": "OPEN",
      "total_cents": 100000,
      "paid_cents": 0,
      "remaining_cents": 100000,
      "installment_count": 1
    }
  ],
  "count": 1
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 CARD_NOT_FOUND`.

#### 4.2.5 `POST /api/v1/cards/:cardId/statements/:statementId/pay`
- **Headers:**
  - `Authorization: Bearer <access_token>`
  - `Idempotency-Key: <1..128 ASCII chars, no whitespace>` (**required**)
- **Request:**
```json
{
  "source_account_id": "33333333-3333-4333-8333-333333333333",
  "amount_cents": 100000,
  "effective_date": "2026-03-17",
  "memo": "Pagamento integral fatura Março"
}
```
  *(Note: `amount_cents` is optional — omitting it pays the exact `remaining_cents = total_cents - paid_cents`; `effective_date` is optional — omitting it defaults to today's UTC `'YYYY-MM-DD'`.)*
- **Response `201 Created`** (or `200 OK` + header `Idempotency-Replayed: true` on identical replay):
```json
{
  "payment_id": "f1111111-1111-4111-8111-111111111111",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "credit_card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "card_statement_id": "e1111111-1111-4111-8111-111111111111",
  "source_account_id": "33333333-3333-4333-8333-333333333333",
  "ledger_transaction_id": "56666666-6666-4666-8666-666666666666",
  "idempotency_key": "pay-key-001",
  "amount_cents": 100000,
  "effective_date": "2026-03-17",
  "statement": {
    "id": "e1111111-1111-4111-8111-111111111111",
    "statement_month": "2026-03",
    "status": "PAID",
    "total_cents": 100000,
    "paid_cents": 100000,
    "remaining_cents": 0
  },
  "created_at": "2026-03-17T10:00:00.000Z"
}
```
- **Errors:**
  - `400 VALIDATION_ERROR` (missing `Idempotency-Key`, `amount_cents <= 0`, invalid `effective_date`)
  - `401 UNAUTHORIZED`
  - `403 INSUFFICIENT_ROLE` (`VIEWER`)
  - `404 CARD_NOT_FOUND` / `404 STATEMENT_NOT_FOUND` / `404 ACCOUNT_NOT_FOUND`
  - `409 IDEMPOTENCY_KEY_CONFLICT`
  - `409 STATEMENT_ALREADY_PAID`
  - `422 STATEMENT_NOTHING_DUE`
  - `422 PAYMENT_EXCEEDS_STATEMENT_DUE`
  - `422 INVALID_ACCOUNT_TYPE` (`source_account` is not `'ASSET'`)
  - `422 CURRENCY_MISMATCH`
  - `422 ARCHIVED_ACCOUNT`

#### 4.2.6 `GET /api/v1/cards/:cardId/installments`
- **Query Parameters:**
  - `status` (optional: `'ACTIVE' | 'COMPLETED' | 'CANCELLED'`, default `'ACTIVE'`; pass `'ALL'` to return all statuses)
- **Ordering:** Plans ordered by `purchase_date DESC, created_at DESC, id DESC`; nested `items` ordered by `installment_number ASC`.
- **Response `200 OK`:**
```json
{
  "credit_card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "currency": "BRL",
  "installment_plans": [
    {
      "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      "description": "Notebook Workstation",
      "purchase_date": "2026-03-09",
      "total_cents": 300000,
      "installment_count": 3,
      "remainder_strategy": "FIRST",
      "expense_account_id": "44444444-4444-4444-8444-444444444444",
      "ledger_transaction_id": "55555555-5555-4555-8555-555555555555",
      "status": "ACTIVE",
      "paid_installments_count": 1,
      "remaining_cents": 200000,
      "items": [
        {
          "id": "d1111111-1111-4111-8111-111111111111",
          "installment_number": 1,
          "total_installments": 3,
          "statement_month": "2026-03",
          "due_date": "2026-03-17",
          "amount_cents": 100000,
          "status": "PAID"
        },
        {
          "id": "d2222222-2222-4222-8222-222222222222",
          "installment_number": 2,
          "total_installments": 3,
          "statement_month": "2026-04",
          "due_date": "2026-04-17",
          "amount_cents": 100000,
          "status": "SCHEDULED"
        },
        {
          "id": "d3333333-3333-4333-8333-333333333333",
          "installment_number": 3,
          "total_installments": 3,
          "statement_month": "2026-05",
          "due_date": "2026-05-17",
          "amount_cents": 100000,
          "status": "SCHEDULED"
        }
      ]
    }
  ],
  "count": 1
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 CARD_NOT_FOUND`.

#### 4.2.7 `GET /api/v1/forecast/cashflow`
- **Query Parameters:**
  - `workspace_id` (**required** UUID)
  - `months` (optional integer `1..12`, default `6`)
  - `from_month` (optional strict `'YYYY-MM'`, `1970-01..2100-12`; default current UTC `'YYYY-MM'`)
  - `currency` (optional ISO-4217 uppercase 3-letter code; default workspace's `default_currency`)
  - `expected_monthly_income_cents` (optional integer `>= 0`, `<= 10^13`; overrides persisted recurring `INCOME` sum when present)
  - `expected_monthly_fixed_expenses_cents` (optional integer `>= 0`, `<= 10^13`; overrides persisted recurring `EXPENSE` sum when present)
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "currency": "BRL",
  "from_month": "2026-03",
  "months_count": 6,
  "starting_liquid_balance_cents": 400000,
  "baseline_source": {
    "income_override_applied": false,
    "fixed_expenses_override_applied": false,
    "expected_monthly_income_cents": 800000,
    "expected_monthly_fixed_expenses_cents": 500000
  },
  "months": [
    {
      "month": "2026-03",
      "expected_income_cents": 800000,
      "fixed_expenses_cents": 500000,
      "card_statements_due_cents": 100000,
      "net_cashflow_cents": 200000,
      "projected_ending_balance_cents": 600000,
      "is_deficit": false,
      "card_breakdown": [
        {
          "card_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "card_name": "Cartão Principal Black",
          "statement_id": "e1111111-1111-4111-8111-111111111111",
          "due_date": "2026-03-17",
          "amount_cents": 100000,
          "installment_count": 1
        }
      ]
    }
  ],
  "summary": {
    "total_committed_card_cents": 300000,
    "min_projected_balance_cents": 600000,
    "deficit_months_count": 0,
    "first_deficit_month": null
  }
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND`.

#### 4.2.8 `GET /api/v1/forecast/recurring`
- **Query Parameters:** `workspace_id` (**required** UUID), `currency` (optional ISO-4217 code).
- **Response `200 OK`:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "items": [
    {
      "id": "99999999-9999-4999-8999-999999999999",
      "workspace_id": "22222222-2222-4222-8222-222222222222",
      "owner_user_id": "11111111-1111-4111-8111-111111111111",
      "visibility": "PRIVATE",
      "name": "Salário Mensal",
      "direction": "INCOME",
      "amount_cents": 800000,
      "currency": "BRL",
      "day_of_month": 5,
      "is_active": true,
      "created_at": "2026-03-01T12:00:00.000Z"
    }
  ],
  "totals": {
    "monthly_income_cents": 800000,
    "monthly_fixed_expenses_cents": 500000
  },
  "count": 1
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 WORKSPACE_NOT_FOUND`.

#### 4.2.9 `POST /api/v1/forecast/recurring`
- **Request:**
```json
{
  "workspace_id": "22222222-2222-4222-8222-222222222222",
  "name": "Salário Mensal",
  "direction": "INCOME",
  "amount_cents": 800000,
  "currency": "BRL",
  "day_of_month": 5,
  "visibility": "PRIVATE"
}
```
- **Response `201 Created`:** returns the created recurring cash-flow object (same schema as `items[]` above).
- **Errors:** `400 VALIDATION_ERROR` (`amount_cents <= 0` or `> 10^13`, `day_of_month` outside `1..28`), `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE`, `404 WORKSPACE_NOT_FOUND`.

#### 4.2.10 `DELETE /api/v1/forecast/recurring/:recurringId`
- **Behavior:** Soft-deletes (`is_active = false`) after confirming active membership (`OWNER` or `PARTNER`) and visibility (`PRIVATE` items only deletable by `owner_user_id`).
- **Response `200 OK`:**
```json
{
  "id": "99999999-9999-4999-8999-999999999999",
  "is_active": false
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 INSUFFICIENT_ROLE` (`VIEWER`), `404 RECURRING_CASHFLOW_NOT_FOUND` (unknown, already inactive, cross-workspace, or foreign `PRIVATE`).

---

### 4.3 Auth / RBAC / BOLA Trust Boundaries (M2)

| Scenario | Enforcement Rule | Status |
| :--- | :--- | :--- |
| Cross-workspace `:cardId`, `:statementId`, `:recurringId`, or `expense_account_id`/`source_account_id` | Always verify `(resource.workspace_id, auth.userId, status = 'ACTIVE')` in PostgreSQL | `404 *_NOT_FOUND` |
| Foreign `PRIVATE` card/account/recurring item inside a `FAMILY` workspace (even by `OWNER`) | `visibility = 'PRIVATE' => owner_user_id === auth.userId` | `404 *_NOT_FOUND` (excluded from lists & forecast) |
| `VIEWER` calling `POST /cards`, `POST /purchases`, `POST /pay`, `POST /recurring`, `DELETE /recurring/:id` | Live role check against `workspace_members.role` | `403 INSUFFICIENT_ROLE` |
| `statementId` belonging to Card B passed under `/api/v1/cards/:cardA/statements/:statementId/pay` | Enforce `card_statements.credit_card_id === cardId` | `404 STATEMENT_NOT_FOUND` |

---

### 4.4 Banking Web UI Screen-to-API Contract (For Parallel `ui-builder` Execution)

| View / Route (`frontend/`) | Primary APIs Consumed | Key Banking UX Requirements |
| :--- | :--- | :--- |
| **Auth (`/login`, `/register`)** | `POST /api/v1/auth/login`, `POST /api/v1/auth/register`, `GET /api/v1/workspaces/me` | Store `access_token` in memory (avoid `localStorage` persistence where possible); auto-redirect to `/login` on `401`; show clean `403 REGISTRATION_DISABLED` & `429 RATE_LIMIT_EXCEEDED` (`Retry-After`) banners. |
| **Overview / HQ (`/`)** | `GET /api/v1/accounts`, `GET /api/v1/accounts/:id/balance`, `GET /api/v1/cards`, `GET /api/v1/forecast/cashflow?months=6` | Executive KPI strip: Total Liquid Assets, Total Card Debt, Available Credit Limit, Next Statement Due, 6-Month Minimum Projected Balance (red deficit badge if `deficit_months_count > 0`). |
| **Accounts & Ledger (`/accounts`, `/ledger`)** | `GET /api/v1/accounts`, `POST /api/v1/accounts`, `GET /api/v1/transactions`, `POST /api/v1/transactions` | Strict integer-cent Brazilian input mask (`R$ 1.234,56` → `123456` via digit-only string parsing, zero float multiplication); fresh UUID v4 `Idempotency-Key` per transaction submission; live balanced-entries indicator (`SUM = R$ 0,00`). |
| **Credit Cards & *Parcelas* (`/cards`)** | `GET /api/v1/cards`, `POST /api/v1/cards`, `POST /api/v1/cards/:id/purchases`, `GET /api/v1/cards/:id/statements`, `POST /api/v1/cards/:id/statements/:sid/pay`, `GET /api/v1/cards/:id/installments` | Visual credit limit bar (`used_limit_cents / credit_limit_cents`), *melhor dia de compra* badge (`closing_day`), installment preview table (`1/12 .. 12/12` with exact remainder cent preview), one-click Pay Statement modal (full or partial `amount_cents`, `ASSET` source picker, UUID `Idempotency-Key`). |
| **6–12 Month Cash-Flow Forecast (`/forecast`)** | `GET /api/v1/forecast/cashflow`, `GET /api/v1/forecast/recurring`, `POST /api/v1/forecast/recurring`, `DELETE /api/v1/forecast/recurring/:id` | Horizon toggle (`6 meses` / `12 meses`), recurring income/fixed-expense manager + optional what-if simulation inputs, monthly cash-flow bar/area chart & tabular ledger showing `card_breakdown` per month and highlighted `is_deficit` alert rows. |

---

## 5. Edge Cases & Failure Modes Checklist

### 5.1 Backend (`backend-engineer`)
- [ ] **Close `QG-SEC-009` in `src/domain/money.ts`:** Export `MAX_INSTALLMENT_COUNT = 120` and throw `DomainMathError('INVALID_INSTALLMENT_COUNT', ...)` when `installmentCount > 120`.
- [ ] **Pure Forecast Module (`src/domain/forecast.ts`):** Implement `computeCashflowForecast` with zero DB/clock dependencies and `BigInt` intermediate summation.
- [ ] **Deadlock-Free Locking (`QG-SEC-007`):**
  - On `POST /cards/:cardId/purchases`: lock `credit_cards` row (`FOR UPDATE`), lock referenced `accounts` (`card.liability_account_id`, `expense_account_id`) in `ORDER BY id FOR UPDATE`, then check `available_limit_cents >= total_cents`.
  - On `POST /cards/:cardId/statements/:statementId/pay`: lock `card_statements` row (`FOR UPDATE`) and referenced `accounts` (`source_account_id`, `card.liability_account_id`) in `ORDER BY id FOR UPDATE`, then check `pay_amount <= total_cents - paid_cents`.
- [ ] **`25P02`-Safe Idempotency Recovery:** Use `ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING` or rollback-then-read before comparing `request_hash` on both purchases and statement payments; derive internal ledger `idempotency_key` with distinct prefixes (`cp:<sha256>`, `sp:<sha256>`) so card endpoints never collide with raw `/transactions` keys.
- [ ] **Re-Opening Paid Statement on Additional Purchase:** If a purchase adds an installment into an already-`PAID` statement (early payment before `closing_date`), upsert MUST transition `status` back to `'PARTIAL'` (when `paid_cents > 0`) so `paid_cents <= total_cents` and forecast remaining due remain exact.
- [ ] **Migration `003` Hygiene:** Every new trigger function sets `SET search_path = pg_catalog, public` (`QG-SEC-017`); grant `SELECT, INSERT` only on `statement_payments` and `SELECT, INSERT, UPDATE` on `recurring_cashflows` to `qg_app`.

### 5.2 UI (`ui-builder`)
- [ ] **Zero Float Currency Formatting & Parsing:** Parse `"1.234,56"` by stripping non-digits (`"123456"` → `parseInt(..., 10)`), and format integer cents via integer division/modulo (`Intl.NumberFormat('pt-BR', { style: 'currency', currency })` on exact string/divided display only, never mutating stored cent values).
- [ ] **Idempotency Keys on All Money-Moving Forms:** Generate a UUID v4 `Idempotency-Key` per purchase and statement-payment form session, retain across retries, disable submit while in-flight, and rotate only on completion or form reset.
- [ ] **API Base URL Configuration:** Read `VITE_API_BASE_URL` (default `http://127.0.0.1:3000`) and keep zero secrets or hardcoded credentials in `frontend/`.
- [ ] **Graceful Empty & Error States:** Handle empty accounts/cards/statements cleanly, display exact `422 CREDIT_LIMIT_EXCEEDED` and `422 PAYMENT_EXCEEDS_STATEMENT_DUE` messages, and render clear deficit alerts when `summary.deficit_months_count > 0`.

### 5.3 QA (`qa-tester`)
- [ ] **Domain Tests (`money.ts`, `forecast.ts`):** Verify `splitInstallments(10_000, 121)` throws `INVALID_INSTALLMENT_COUNT` while `120` succeeds; verify `computeCashflowForecast` telescope invariant (`INV-207`), Dec→Jan rollover (`INV-212`), negative starting balance, `0` commitments, and deficit metrics (`INV-209`).
- [ ] **Card Lifecycle Integration Tests:** Auto-create vs link `LIABILITY` account; reject linking `ASSET`/`EXPENSE` (`422`); 3x purchase of R$ 100,00 (`[3334, 3333, 3333]`) on closing day (*melhor dia de compra*) rolling to next cycle; verify Trial Balance `SUM = 0`, `used_limit_cents = 10000`, `available_limit_cents` updated, and statements upserted across 3 months.
- [ ] **Payment & Completion Integration Tests:** Partial payment (`PARTIAL`) followed by final payment (`PAID`), rejecting overpayment (`422`) and paying a `PAID` statement (`409`); verify `installment_items` mark `'PAID'` and `installment_plans` mark `'COMPLETED'` on final payment; verify forecast invariance (`INV-208`) before vs after statement payment!
- [ ] **Concurrency & Idempotency Tests:** Parallel identical purchases/payments return `201` + `200 Idempotency-Replayed: true` (zero duplicates, zero `500`); parallel purchases racing on remaining credit limit allow only the purchases that fit within `credit_limit_cents`; parallel full payments on one statement allow exactly one `201` and reject the second with `409 STATEMENT_ALREADY_PAID`.
- [ ] **Family Privacy & RBAC Matrix:** `VIEWER` gets `403` on card/purchase/payment/recurring writes; Partner B cannot see Partner A's `PRIVATE` card or its committed debt in `GET /api/v1/cards` or `GET /api/v1/forecast/cashflow`, and gets `404` on direct `:cardId` / `:statementId` / `:recurringId` access.

### 5.4 AppSec (`appsec-auditor`)
- [ ] **Credit Limit & Payment TOCTOU Races:** Fire concurrent purchases exceeding remaining limit and concurrent full statement payments to confirm `FOR UPDATE` row locking prevents limit bypass and double-payment.
- [ ] **Cross-Card Statement Hijacking:** Attempt `POST /api/v1/cards/:cardA/statements/:statementOfCardB/pay` — MUST fail with `404 STATEMENT_NOT_FOUND` (and DB trigger `trg_statement_payments_validate` also blocks mismatched `(card_statement_id, credit_card_id)`).
- [ ] **No Sensitive Card Data Storage:** Verify `credit_cards` rejects any `last_four` longer than 4 digits and accepts zero PAN/CVV/expiry fields (strict Zod `.strict()` schemas).
- [ ] **Least-Privilege `qg_app` Enforcement:** Verify `qg_app` cannot `UPDATE`/`DELETE` `statement_payments` and cannot `DELETE` `recurring_cashflows` (soft-delete only), and all new trigger functions pin `SET search_path = pg_catalog, public`.
- [ ] **Frontend XSS & Token Hygiene:** Verify `frontend/` uses zero `dangerouslySetInnerHTML`, avoids persisting JWTs unsafely, and respects backend CORS/CSP headers.
