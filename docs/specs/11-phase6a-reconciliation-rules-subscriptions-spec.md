# QG Financeiro — Specification 11A: Phase 6A (Stage 11A) — Reconciliation Engine, Auto-Categorization Rules, CDI/IPCA Real Profitability, Subscriptions Radar, Safe-to-Spend & Rollover Budgets

- **Status:** Canonical (Phase 6A / Stage 11A — 100% Strictly Additive Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` through `docs/specs/10-phase5-open-finance-spec.md`
  - `db/migrations/001_initial_schema.sql` through `db/migrations/011_phase5_open_finance.sql`
- **Compatibility Guarantee:** Stage 11A is **100% strictly additive** — ZERO breaking changes to any of the 94 existing client↔server endpoints (`96` backend routes), existing tables, migrations, domain contracts, or 465 existing automated tests.

---

## Non-Negotiable Stage 11A Axioms

1. **Zero Floating-Point Money or Rates:** Every balance, transfer volume, budget limit, rollover carryover, Safe-to-Spend breakdown, and subscription price delta is stored and computed in signed safe integer cents (`BIGINT` / `number`). Every return rate, benchmark (`CDI`, `IPCA`), match confidence, and utilization percentage is computed in integer **basis points** (`bps`, where `10_000 = 100.00%`).
2. **Least-Privilege `qg_app` (Zero `DELETE`/`TRUNCATE` Across Entire Database):** All 5 new Phase 11A tables grant `SELECT, INSERT, UPDATE` ONLY to `qg_app`. Rule deletions and budget removals use explicit `revoked_at` / `is_active = false` soft-revocation. Append-only tables (`ledger_transactions`, `ledger_entries`, `security_audit_logs`, etc.) remain untouched and are NEVER locked with `FOR UPDATE`.
3. **Zero ReDoS / Injection Risk in Rules Engine:** Auto-categorization rules (`transaction_rules`) use strictly deterministic non-regex string matching (`CONTAINS`, `EXACT`, `STARTS_WITH`) on lowercased normalized strings (ZERO arbitrary user regexes -> ReDoS structurally impossible!). Every rule name, match pattern, target category, target counterparty, subscription display name, and budget category passes `sanitizeMetadataString()` (CWE-1236 formula-prefix neutralization).
4. **Immutable Ledger Integrity on Transfer Reconciliation:** Confirming an internal transfer pair (`internal_transfer_links`) NEVER deletes or alters posted `ledger_transactions` or `ledger_entries`; it records an explicit reconciliation overlay so analytics, profitability, and budgets exclude double-counted internal transfers while preserving 100% double-entry auditability.
5. **Strict Multi-Tenant Workspace & Visibility Isolation:** Every reconciliation link, rule, subscription, and budget is strictly scoped by `workspace_id` + `PRIVATE`/`SHARED` visibility; `VIEWER` members can read visible workspace intelligence (`GET`) and receive `403 INSUFFICIENT_ROLE` on all mutations (`POST`/`PATCH`/`PUT`/`DELETE`); cross-workspace IDs return stealth `404`.
6. **Zero New Runtime Dependencies & Brand Integrity:** Pure Node 22 + existing Zod/Express/PG stack (zero new npm packages). Frontend adheres strictly to QG Bank's calm palette (`#F9FAFC`, `#FFFFFF`, `#111317`, `#FF5500`, `#FFF0E6` / `--accent-soft` — zero unapproved green!), Light & Dark Mode parity, `MoneyAmount` Privacy Mask compliance, `ConfirmDeleteModal`, keyboard traps (`Esc`/`Tab`), and 100% `pt-BR`/`en-US` i18n with zero hardcoded strings.

---

## 1. Database Migration (`db/migrations/012_phase6a_reconciliation_rules_benchmarks.sql`)

Strictly additive & idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`, guarded `DO $$ ... $$` blocks):

1. **`public.internal_transfer_links`:**
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
   - `outflow_transaction_id UUID NOT NULL`
   - `inflow_transaction_id UUID NOT NULL`
   - `amount_cents BIGINT NOT NULL CHECK (amount_cents > 0)`
   - `currency CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$')`
   - `transfer_date DATE NOT NULL CHECK (transfer_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31')`
   - `match_confidence_bps INTEGER NOT NULL CHECK (match_confidence_bps BETWEEN 0 AND 10000)`
   - `status TEXT NOT NULL CHECK (status IN ('SUGGESTED', 'CONFIRMED', 'DISMISSED'))`
   - `confirmed_by_user_id UUID NULL REFERENCES public.users (id) ON DELETE SET NULL`
   - `confirmed_at TIMESTAMPTZ NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `CONSTRAINT chk_internal_transfer_distinct_tx CHECK (outflow_transaction_id <> inflow_transaction_id)`
   - Composite workspace-safe FKs:
     - `(outflow_transaction_id, workspace_id) REFERENCES public.ledger_transactions (id, workspace_id) ON DELETE CASCADE`
     - `(inflow_transaction_id, workspace_id) REFERENCES public.ledger_transactions (id, workspace_id) ON DELETE CASCADE`
   - `CONSTRAINT uq_internal_transfer_pair UNIQUE (workspace_id, outflow_transaction_id, inflow_transaction_id)`
   - Index `idx_internal_transfer_workspace_status ON (workspace_id, status, transfer_date DESC)`

2. **`public.transaction_rules`:**
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
   - `owner_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE`
   - `visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED'))`
   - `name TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100)`
   - `priority INTEGER NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 10000)`
   - `match_field TEXT NOT NULL CHECK (match_field IN ('DESCRIPTION', 'COUNTERPARTY', 'ANY'))`
   - `match_operator TEXT NOT NULL CHECK (match_operator IN ('CONTAINS', 'EXACT', 'STARTS_WITH'))`
   - `match_pattern TEXT NOT NULL CHECK (char_length(trim(match_pattern)) BETWEEN 1 AND 120)`
   - `direction_filter TEXT NULL CHECK (direction_filter IS NULL OR direction_filter IN ('INFLOW', 'OUTFLOW'))`
   - `min_amount_cents BIGINT NULL CHECK (min_amount_cents IS NULL OR min_amount_cents > 0)`
   - `max_amount_cents BIGINT NULL CHECK (max_amount_cents IS NULL OR max_amount_cents > 0)`
   - `target_category TEXT NOT NULL CHECK (char_length(trim(target_category)) BETWEEN 1 AND 64)`
   - `target_counterparty TEXT NULL CHECK (target_counterparty IS NULL OR char_length(trim(target_counterparty)) BETWEEN 1 AND 120)`
   - `mark_as_internal_transfer BOOLEAN NOT NULL DEFAULT false`
   - `is_active BOOLEAN NOT NULL DEFAULT true`
   - `times_applied INTEGER NOT NULL DEFAULT 0 CHECK (times_applied >= 0)`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `revoked_at TIMESTAMPTZ NULL`
   - `CONSTRAINT chk_transaction_rules_amount_bounds CHECK (min_amount_cents IS NULL OR max_amount_cents IS NULL OR min_amount_cents <= max_amount_cents)`
   - Index `idx_transaction_rules_workspace_priority ON (workspace_id, priority ASC, created_at ASC) WHERE revoked_at IS NULL`

3. **`public.benchmark_series`:**
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `index_code TEXT NOT NULL CHECK (index_code IN ('CDI', 'IPCA'))`
   - `year_month CHAR(7) NOT NULL CHECK (year_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')`
   - `monthly_rate_bps INTEGER NOT NULL CHECK (monthly_rate_bps BETWEEN -2000 AND 5000)` *(e.g. `95` = `0.95%/mês`, `42` = `0.42%/mês`)*
   - `source_label TEXT NOT NULL DEFAULT 'BCB/IBGE' CHECK (char_length(trim(source_label)) BETWEEN 1 AND 64)`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `CONSTRAINT uq_benchmark_series_index_month UNIQUE (index_code, year_month)`
   - Idempotent seed (`INSERT ... ON CONFLICT (index_code, year_month) DO NOTHING`) for `2025-01` through `2026-12` realistic Brazilian `CDI` (`82..105 bps/mo`) and `IPCA` (`18..56 bps/mo`) monthly rates.

4. **`public.detected_subscriptions`:**
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
   - `owner_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE`
   - `visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED'))`
   - `normalized_merchant TEXT NOT NULL CHECK (char_length(trim(normalized_merchant)) BETWEEN 1 AND 120)`
   - `display_name TEXT NOT NULL CHECK (char_length(trim(display_name)) BETWEEN 1 AND 120)`
   - `category TEXT NOT NULL CHECK (char_length(trim(category)) BETWEEN 1 AND 64)`
   - `cadence TEXT NOT NULL CHECK (cadence IN ('WEEKLY', 'MONTHLY', 'ANNUAL'))`
   - `expected_amount_cents BIGINT NOT NULL CHECK (expected_amount_cents > 0)`
   - `previous_amount_cents BIGINT NULL CHECK (previous_amount_cents IS NULL OR previous_amount_cents > 0)`
   - `price_delta_cents BIGINT NOT NULL DEFAULT 0`
   - `expected_day_of_month SMALLINT NOT NULL CHECK (expected_day_of_month BETWEEN 1 AND 31)`
   - `currency CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$')`
   - `status TEXT NOT NULL CHECK (status IN ('SUGGESTED', 'CONFIRMED', 'IGNORED', 'CANCELLED'))`
   - `last_seen_date DATE NOT NULL CHECK (last_seen_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31')`
   - `next_expected_date DATE NOT NULL CHECK (next_expected_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31')`
   - `linked_account_id UUID NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `revoked_at TIMESTAMPTZ NULL`
   - Composite FK `(linked_account_id, workspace_id) REFERENCES public.accounts (id, workspace_id) ON DELETE SET NULL (linked_account_id)`
   - Partial unique index `uq_detected_subscriptions_workspace_merchant_active ON (workspace_id, owner_user_id, visibility, normalized_merchant) WHERE revoked_at IS NULL`

5. **`public.category_budgets`:**
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
   - `owner_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE`
   - `visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED'))`
   - `category TEXT NOT NULL CHECK (char_length(trim(category)) BETWEEN 1 AND 64)`
   - `currency CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$')`
   - `monthly_limit_cents BIGINT NOT NULL CHECK (monthly_limit_cents > 0)`
   - `rollover_enabled BOOLEAN NOT NULL DEFAULT false`
   - `rollover_cap_cents BIGINT NULL CHECK (rollover_cap_cents IS NULL OR rollover_cap_cents >= 0)`
   - `effective_from_month CHAR(7) NOT NULL CHECK (effective_from_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')`
   - `is_active BOOLEAN NOT NULL DEFAULT true`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `revoked_at TIMESTAMPTZ NULL`
   - Partial unique index `uq_category_budgets_workspace_cat_active ON (workspace_id, visibility, lower(category), currency) WHERE revoked_at IS NULL AND is_active = true`

6. **Audit Actions Check Extension (44 → 50 actions):**
   Dynamically drop/recreate `chk_security_audit_logs_action` adding:
   - `'RECONCILIATION_UPDATED'`
   - `'TRANSACTION_RULE_CREATED'`
   - `'TRANSACTION_RULE_UPDATED'`
   - `'TRANSACTION_RULE_DELETED'`
   - `'SUBSCRIPTION_UPDATED'`
   - `'CATEGORY_BUDGET_UPDATED'`

7. **Least-Privilege Grants for `qg_app`:**
   `GRANT SELECT, INSERT, UPDATE` ONLY on all 5 new tables (`internal_transfer_links`, `transaction_rules`, `benchmark_series`, `detected_subscriptions`, `category_budgets`) — **ZERO `DELETE` / `TRUNCATE`**.

---

## 2. Pure Domain Engines

### 2.1 `src/domain/reconciliation-and-rules.ts`
- `RECONCILIATION_ERROR_CODES`:
  - `TRANSFER_LINK_NOT_FOUND`, `TRANSFER_INVALID_PAIR`, `TRANSACTION_RULE_NOT_FOUND`, `SUBSCRIPTION_NOT_FOUND`, `CATEGORY_BUDGET_NOT_FOUND`
- `normalizeMerchantKey(raw: string): string`: Lowercases, strips diacritics, collapses punctuation/whitespace, strips common Brazilian prefixes (`PIX `, `TED `, `DOC `, `PAG*`, `MP *`, `PG *`, `UBER *` normalized safely so `UBER TRIP` vs `UBER EATS` stay distinct!).
- `detectInternalTransferCandidates(flows, existingPairs)`:
  - Matches opposite-sign `ASSET` account flows across **distinct accounts** in the same `workspace_id`, identical `currency`, identical absolute `amountCents`, within `±2` calendar days (`|dateDiff| <= 2`).
  - Scores confidence in basis points: `10_000` (same day + transfer keyword `PIX`/`TED`/`TRANSF`/`CAIXINHA`/`CDB`/`RESGATE`/`APLIC`), `9_000` (same day without keyword), `8_200` (`±1` day + keyword), `7_500` (`±2` days).
  - Never matches a transaction against itself or pairs already `CONFIRMED` or `DISMISSED`.
- `evaluateTransactionRules(rules, tx)`:
  - Evaluates active rules sorted by `(priority ASC, createdAt ASC, id ASC)`.
  - Non-regex case-insensitive (`CONTAINS` / `EXACT` / `STARTS_WITH`) match against `description`, `counterparty`, or both (`ANY`), respecting optional `directionFilter`, `minAmountCents`, `maxAmountCents`.
  - Returns the first winning rule's `{ ruleId, targetCategory, targetCounterparty, markAsInternalTransfer }` or `null`.

### 2.2 `src/domain/profitability-and-subscriptions.ts`
- `compoundMonthlyBps(monthlyRatesBps: readonly number[]): number`:
  - Deterministic integer-precision compounding (`Math.round((prod(1 + r/10000) - 1) * 10000)` with safe clamping) returning cumulative return in `bps`.
- `computeRealReturnBps(nominalBps: number, ipcaBps: number): number`:
  - Fisher exact equation in basis points: `round(((1 + nominal/10000) / (1 + ipca/10000) - 1) * 10000)`.
- `computePortfolioProfitability(input)`:
  - Separates `openingPortfolioCents`, `netDepositsCents` (excluding reconciled internal transfers!), `endingPortfolioCents` (including mapped Open Finance reserve balances when available).
  - Computes `effectiveReturnCents = endingPortfolioCents - openingPortfolioCents - netDepositsCents`.
  - Computes Modified Dietz denominator `weightedCapital = openingPortfolioCents + Math.round(netDepositsCents / 2)` (safely returning `0 bps` when denominator `<= 0`).
  - Returns `{ opening_portfolio_cents, net_deposits_cents, effective_return_cents, ending_portfolio_cents, nominal_return_bps, cdi_benchmark_bps, ipca_benchmark_bps, pct_of_cdi_bps, real_return_bps, period_months, monthly_series }`.
- `detectRecurringSubscriptions(outflows, existingRecords, referenceDate)`:
  - Groups non-transfer outflow transactions by `normalizedMerchant`.
  - Requires `>= 2` occurrences with median interval `5..9d` (`WEEKLY`), `25..35d` (`MONTHLY`), or `350..380d` (`ANNUAL`), amount within `±35%` (wide enough to catch subscription price hikes!).
  - Computes `previousAmountCents`, `expectedAmountCents` (latest), `priceDeltaCents = latest - previous`, `annualizedCostCents` (`* 52` / `* 12` / `* 1`), `expectedDayOfMonth`, and `nextExpectedDate`.
- `computeSafeToSpend(input)`:
  - `safeToSpendCents = liquidCashCents - pendingRecurringBillsCents - pendingSubscriptionsCents - openCardStatementsCents - plannedBucketContributionsCents`.
  - Returns `{ month, currency, liquid_cash_cents, pending_recurring_bills_cents, pending_subscriptions_cents, open_card_statements_cents, planned_bucket_contributions_cents, safe_to_spend_cents, status: 'HEALTHY' | 'TIGHT' | 'DEFICIT' }` (`DEFICIT` if `< 0`, `TIGHT` if `< 15%` of liquid cash, else `HEALTHY`).
- `computeCategoryRolloverBudgets(budgets, monthlySpendsByCategory, targetMonth)`:
  - For each active budget with `rollover_enabled === true`, accumulates prior-month unspent surplus (`monthly_limit_cents - prior_spent_cents`) from `effective_from_month` up to `targetMonth - 1`, clamping carryover to `[0, rollover_cap_cents]` when `rollover_cap_cents !== null` (or allowing positive carryover `>= 0` when uncapped).
  - Returns `{ id, category, currency, visibility, monthly_limit_cents, rollover_enabled, rollover_cap_cents, rollover_carryover_cents, effective_limit_cents, spent_cents, remaining_cents, utilization_bps, is_over_budget }`.
- `computeProactiveAlerts(input)`:
  - Synthesizes prioritized, deduplicated alerts (`severity: 'HIGH' | 'MEDIUM' | 'INFO'`, `type: 'CREDIT_CONTAINMENT_EXCEEDED' | 'CREDIT_CONTAINMENT_NEAR' | 'OPEN_FINANCE_CONSENT_EXPIRING' | 'OPEN_FINANCE_CONSENT_EXPIRED' | 'SUBSCRIPTION_PRICE_HIKE' | 'BUDGET_OVER_LIMIT' | 'UNRECONCILED_TRANSFERS'`, `code`, `title_key`, `target_tab`, `metadata`) — never hardcoding natural-language strings in backend responses so frontend formats 100% in `pt-BR`/`en-US`!

---

## 3. HTTP API Contract (`/api/v1/reconciliation` — 12 Endpoints)

All 12 routes sit behind `preAuthIpRateLimiter -> requireAuth -> apiRateLimiter` with `Cache-Control: no-store` and Zod `.strict()` schemas.

| # | Method & Path | Role | Request | Response (`200` / `201`) |
|---|---|---|---|---|
| 1 | `GET /api/v1/reconciliation/overview` | Member | Query `workspace_id`, `month?` (`YYYY-MM`), `months?` (`3..24`, default `6`) | `200` `{ workspace_id, month, safe_to_spend, profitability, alerts, kpis: { deduplicated_transfers_count, deduplicated_volume_cents, pending_transfer_suggestions_count, active_rules_count, active_subscriptions_monthly_cents, active_subscriptions_annual_cents, price_hikes_count, over_budget_categories_count } }` |
| 2 | `GET /api/v1/reconciliation/transfers` | Member | Query `workspace_id`, `include_dismissed?` | `200` `{ workspace_id, confirmed_count, suggested_count, deduplicated_volume_cents, transfers: InternalTransferItem[] }` |
| 3 | `POST /api/v1/reconciliation/transfers/confirm` | `OWNER`/`PARTNER` | `{ workspace_id, outflow_transaction_id, inflow_transaction_id, action: 'CONFIRM' \| 'DISMISS' }` | `200` `{ transfer: InternalTransferItem }` |
| 4 | `GET /api/v1/reconciliation/rules` | Member | Query `workspace_id` | `200` `{ workspace_id, rules: TransactionRuleItem[] }` |
| 5 | `POST /api/v1/reconciliation/rules` | `OWNER`/`PARTNER` | `{ workspace_id, visibility?, name, priority?, match_field, match_operator, match_pattern, direction_filter?, min_amount_cents?, max_amount_cents?, target_category, target_counterparty?, mark_as_internal_transfer? }` | `201` `{ rule: TransactionRuleItem }` |
| 6 | `PATCH /api/v1/reconciliation/rules/:ruleId` | `OWNER`/`PARTNER` | Partial update (`>= 1` field: `name`, `priority`, `match_field`, `match_operator`, `match_pattern`, `direction_filter`, `min_amount_cents`, `max_amount_cents`, `target_category`, `target_counterparty`, `mark_as_internal_transfer`, `is_active`) | `200` `{ rule: TransactionRuleItem }` |
| 7 | `DELETE /api/v1/reconciliation/rules/:ruleId` | `OWNER`/`PARTNER` | — | `200` `{ deleted: true, rule_id }` |
| 8 | `POST /api/v1/reconciliation/rules/apply` | `OWNER`/`PARTNER` | `{ workspace_id, dry_run?: boolean, only_uncategorized?: boolean }` | `200` `{ workspace_id, dry_run, matched_count, updated_count, matches: [{ transaction_id, rule_id, rule_name, description, target_category, target_counterparty }] }` |
| 9 | `GET /api/v1/reconciliation/subscriptions` | Member | Query `workspace_id`, `include_ignored?` | `200` `{ workspace_id, monthly_total_cents, annual_total_cents, price_hikes_count, subscriptions: SubscriptionItem[] }` |
| 10 | `PATCH /api/v1/reconciliation/subscriptions/:subscriptionId` | `OWNER`/`PARTNER` | `{ status?: 'CONFIRMED' \| 'IGNORED' \| 'CANCELLED', display_name?, category?, expected_amount_cents?, expected_day_of_month? }` (`>= 1` field) | `200` `{ subscription: SubscriptionItem }` |
| 11 | `GET /api/v1/reconciliation/budgets` | Member | Query `workspace_id`, `month?` (`YYYY-MM`) | `200` `{ workspace_id, month, total_effective_limit_cents, total_spent_cents, budgets: CategoryBudgetItem[] }` |
| 12 | `PUT /api/v1/reconciliation/budgets` | `OWNER`/`PARTNER` | `{ workspace_id, visibility?, category, currency?, monthly_limit_cents, rollover_enabled, rollover_cap_cents?, effective_from_month?, is_active? }` | `200` `{ budget: CategoryBudgetItem }` |

---

## 4. Frontend Phase 11A Experience (`frontend/src/`)

1. **Navigation:** Add `'intelligence'` tab to `TabNav.tsx`, `TopBar.tsx`, and `App.tsx` (`Sparkles` or `SlidersHorizontal` icon — `"Inteligência"` / `"Intelligence"`).
2. **`OverviewView.tsx` Upgrades (Calm 80/20):**
   - **Proactive Alerts Strip:** Appears only when actionable alerts exist (`CREDIT_CONTAINMENT_*`, `OPEN_FINANCE_CONSENT_*`, `SUBSCRIPTION_PRICE_HIKE`, `UNRECONCILED_TRANSFERS`, `BUDGET_OVER_LIMIT`) with 1-click navigation to the relevant tab (`cards`, `open_finance`, `intelligence`).
   - **"Livre para Gastar" (Safe-to-Spend) Pill/Card:** Calm expandable card displaying `safe_to_spend_cents` (`MoneyAmount` Privacy Mask compliant!) + itemized formula breakdown (`Saldo Líquido` − `Contas Recorrentes` − `Assinaturas` − `Faturas` − `Baldes`).
3. **`ReconciliationView.tsx` (Dedicated Phase 11A Hub with 4 Clean Sub-Sections):**
   - **KPI Strip:** Safe-to-Spend (`MoneyAmount`), Real Return vs. CDI/IPCA (`bps` + `% CDI`), Monthly Subscriptions (`MoneyAmount` + annualized toggle + price-hike badge), Reconciled Transfers (`count` + deduplicated volume).
   - **1. Consolidated Real Profitability vs. CDI & IPCA:** Clean executive card separating **Net Deposits** vs. **Effective Return** (`MoneyAmount`), comparing **Nominal Return**, **CDI**, **IPCA**, and **Real Return above Inflation** with a clean dual-bar monthly series (QG Orange vs. Graphite/Slate — zero green!).
   - **2. Transfer Reconciliation (`Deduplicação`):** Lists suggested internal transfers (e.g., Pix Itaú → Mercado Pago *Caixinha*) with confidence badge (`98%`) and 1-click **"Confirmar transferência interna"** / **"Ignorar"** buttons, plus confirmed history.
   - **3. Auto-Categorization Rules (`Regras Automáticas`):** Create/Edit/Toggle/Delete rules (`ConfirmDeleteModal`), plus **"Simular regras (Preview)"** and **"Aplicar regras agora"** calling `POST /rules/apply`!
   - **4. Subscriptions Radar & Rollover Category Budgets:**
     - Subscriptions list with `[R]` badge, cadence, next due date, **Annualized cost toggle**, **Price-hike alert pill** (`+R$ 15,00`), and Confirm / Ignore / Cancel actions.
     - Per-Category Rollover Budgets grid with progress bars (QG Orange → Amber → Crimson on overrun, zero green!), rollover carryover badge (`+R$ 120,00 acumulados`), and quick Create/Edit Budget form with **"Ativar Rollover"** toggle!

---

## 5. Acceptance Invariants (`INV-1101` – `INV-1115`)

| ID | Verification Invariant |
|---|---|
| **INV-1101** | `detectInternalTransferCandidates` pairs exact-amount opposite-sign flows across distinct `ASSET` accounts within `±2d`, never self-matches, and excludes already confirmed/dismissed pairs. |
| **INV-1102** | `evaluateTransactionRules` executes strictly by `(priority ASC, createdAt ASC)`, uses zero regex (ReDoS-proof), sanitizes target category/counterparty against CWE-1236, and respects direction & amount bounds. |
| **INV-1103** | `computePortfolioProfitability` separates net deposits from effective return in integer cents, computes exact Modified Dietz `nominal_return_bps`, `% of CDI`, and Fisher `real_return_bps` against `IPCA`. |
| **INV-1104** | `detectRecurringSubscriptions` identifies monthly/weekly/annual cadences, computes exact `price_delta_cents` and `annualized_cost_cents`, and flags price hikes accurately. |
| **INV-1105** | `computeSafeToSpend` computes exact integer-cent `liquid - bills - subscriptions - cards - buckets` and classifies `HEALTHY` / `TIGHT` / `DEFICIT`. |
| **INV-1106** | `computeCategoryRolloverBudgets` carries positive prior-month surplus into effective limit when `rollover_enabled = true`, respects `rollover_cap_cents`, and resets cleanly when `rollover_enabled = false`. |
| **INV-1107** | `computeProactiveAlerts` surfaces credit containment warnings (`>=80%`/`>100%`), Open Finance expiring consents, subscription price hikes, budget overruns, and pending internal transfer suggestions. |
| **INV-1108** | Migration `012` is strictly additive & idempotent, seeds `CDI`/`IPCA` benchmarks idempotently, extends audit actions to 50, and grants ZERO `DELETE`/`TRUNCATE` privileges to `qg_app`. |
| **INV-1109** | Confirming an internal transfer leaves posted `ledger_transactions`/`ledger_entries` 100% immutable while deducting the confirmed pair from double-counted analytics/profitability flows. |
| **INV-1110** | `POST /reconciliation/rules/apply` supports `dry_run: true` (zero DB writes) and `dry_run: false` (persists sanitized `transaction_metadata` and increments `times_applied`). |
| **INV-1111** | `VIEWER` receives `403 INSUFFICIENT_ROLE` on all Phase 11A mutations; cross-workspace IDs return stealth `404`. |
| **INV-1112** | `src/repositories/in-memory-m10-reconciliation-repository.ts` is excluded in `tsconfig.build.json` and CI-verified absent from `dist/` (`QG-SEC-027`). |
| **INV-1113** | Frontend `typecheck` & `build` pass with zero errors, zero hardcoded strings (`pt-BR`/`en-US`), zero unapproved green UI, Privacy Mask compliance, and 100% API contract parity (`106/106` authenticated client↔server endpoints). |
| **INV-1114** | `pg-m11.integration.test.ts` asserts `42501` zero-`DELETE` on all 5 new tables and runs full reconciliation/rules/subscriptions/budgets/overview lifecycle as `qg_app` in CI PG16. |
| **INV-1115** | Zero regressions across all 465 existing M0–Phase 10 tests (`npm test` 100% green, `npm audit` 0 vulnerabilities). |
