# QG Financeiro — Specification 11B: Phase 6B (Stage 11B) — Contextual Salary Sorter, Interactive Cash-Flow Sankey (`%`-Only Privacy) & Interactive Card Payment Wheel

- **Status:** Canonical (Phase 6B / Stage 11B — 100% Strictly Additive Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` through `docs/specs/11-phase6a-reconciliation-rules-subscriptions-spec.md`
  - `db/migrations/001_initial_schema.sql` through `db/migrations/012_phase6a_reconciliation_rules_benchmarks.sql`
- **Compatibility Guarantee:** Stage 11B is **100% strictly additive** — ZERO breaking changes to any of the 106 existing client↔server endpoints (`108` backend routes), existing tables, migrations, domain contracts, or 495 existing automated tests.

---

## Non-Negotiable Stage 11B Axioms

1. **Zero Floating-Point Money or Ratios:** Every salary split amount, Sankey node/link flow, and card statement payoff simulation uses safe signed integer cents (`BIGINT` / `number`) and integer basis points (`bps`, where `10_000 = 100.00%`). Salary Sorter splits MUST strictly conserve every single cent via Hamilton Largest Remainder (`SUM(allocated_cents) === amount_cents`).
2. **Least-Privilege `qg_app` (Zero `DELETE`/`TRUNCATE` Across Entire Database):** Both new Phase 11B tables (`payday_rules`, `payday_sort_suggestions`) grant `SELECT, INSERT, UPDATE` ONLY to `qg_app`. Append-only tables (`ledger_transactions`, `ledger_entries`, `bucket_split_executions`, `security_audit_logs`) remain untouched and are NEVER locked with `FOR UPDATE`.
3. **Zero Double-Counting in Sankey & Salary Detection:** Both `buildCashFlowSankey` and `detectPaydayCandidates` MUST exclude confirmed Phase 11A `internal_transfer_links` so moving funds between own accounts (e.g., Pix Checking → CDB / *Caixinha*) NEVER triggers a false payday suggestion or inflates Sankey income/expense ribbons.
4. **Idempotent Execution & Strict RBAC/BOLA:** Applying a Salary Sorter split delegates cleanly to QG Bank's idempotent double-entry `buckets.applySplit` (supporting `Idempotency-Key` header!) or records exact allocation execution cleanly; `VIEWER` receives `403 INSUFFICIENT_ROLE` on all mutations (`PUT`/`POST`); cross-workspace IDs return stealth `404`.
5. **Zero New Runtime Dependencies & Brand Integrity:** Pure Node 22 + existing Zod/Express/PG stack (zero new npm packages). Frontend uses pure responsive SVG (zero chart bloat), QG Bank's palette (`#F9FAFC`, `#FFFFFF`, `#111317`, `#FF5500`, `#FFF0E6` / `--accent-soft` — zero unapproved green!), Light & Dark Mode parity, `MoneyAmount` Privacy Mask compliance, keyboard accessibility (`role="slider"` + arrow keys on Payment Wheel, `Esc`/`Tab` traps on modals), and 100% `pt-BR`/`en-US` i18n.

---

## 1. Database Migration (`db/migrations/013_phase6b_salary_sorter.sql`)

Strictly additive & idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`, guarded `DO $$ ... $$` blocks):

1. **`public.payday_rules`:**
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
   - `owner_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE`
   - `visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED'))`
   - `name TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 100)`
   - `match_pattern TEXT NULL CHECK (match_pattern IS NULL OR char_length(trim(match_pattern)) BETWEEN 1 AND 120)`
   - `min_amount_cents BIGINT NOT NULL DEFAULT 100000 CHECK (min_amount_cents >= 1)`
   - `source_account_id UUID NULL`
   - `prioritize_drift BOOLEAN NOT NULL DEFAULT false`
   - `is_active BOOLEAN NOT NULL DEFAULT true`
   - `revoked_at TIMESTAMPTZ NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - Composite FK `(source_account_id, workspace_id) REFERENCES public.accounts (id, workspace_id) ON DELETE SET NULL (source_account_id)`
   - Partial unique index `uq_payday_rules_workspace_owner_vis_active ON (workspace_id, owner_user_id, visibility) WHERE revoked_at IS NULL AND is_active = true`

2. **`public.payday_sort_suggestions`:**
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
   - `owner_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE`
   - `visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED'))`
   - `transaction_id UUID NOT NULL`
   - `source_account_id UUID NOT NULL`
   - `amount_cents BIGINT NOT NULL CHECK (amount_cents > 0)`
   - `currency CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$')`
   - `payday_date DATE NOT NULL CHECK (payday_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31')`
   - `description TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 255)`
   - `status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'DISMISSED'))`
   - `applied_execution_id UUID NULL`
   - `applied_at TIMESTAMPTZ NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - Composite FKs:
     - `(transaction_id, workspace_id) REFERENCES public.ledger_transactions (id, workspace_id) ON DELETE CASCADE`
     - `(source_account_id, workspace_id) REFERENCES public.accounts (id, workspace_id) ON DELETE CASCADE`
   - `CONSTRAINT uq_payday_sort_suggestions_workspace_tx UNIQUE (workspace_id, transaction_id)`
   - Index `idx_payday_sort_workspace_status ON (workspace_id, status, payday_date DESC)`

3. **Audit Actions Check Extension (50 → 53 actions):**
   Dynamically drop/recreate `chk_security_audit_logs_action` adding:
   - `'PAYDAY_RULE_SAVED'`
   - `'PAYDAY_SORT_APPLIED'`
   - `'PAYDAY_SORT_DISMISSED'`

4. **Least-Privilege Grants for `qg_app`:**
   `GRANT SELECT, INSERT, UPDATE` ONLY on `public.payday_rules` and `public.payday_sort_suggestions` (**ZERO `DELETE`/`TRUNCATE`**).

---

## 2. Pure Domain Engines

### 2.1 `src/domain/payday-sorter.ts`
- `PAYDAY_SORTER_ERROR_CODES`: `PAYDAY_SUGGESTION_NOT_FOUND`, `PAYDAY_SUGGESTION_ALREADY_PROCESSED`, `PAYDAY_NO_ACTIVE_BUCKETS`, `PAYDAY_INVALID_SPLIT_TOTAL`.
- `detectPaydayCandidates(inflows, confirmedTransferTxIds, existingSuggestions, activeRule)`:
  - Scans visible `ASSET` inflows (`amountCents > 0`) excluding `confirmedTransferTxIds` and already-processed suggestions (`APPLIED`/`DISMISSED`).
  - Matches if `amountCents >= rule.minAmountCents` (default `100_000` = `R$ 1.000,00`) AND either:
    - `rule.matchPattern` matches case-insensitively (literal substring, zero regex -> ReDoS-proof!) OR
    - no custom `matchPattern` is configured AND (category is `Salário`/`Receitas` OR description contains `SALARIO`/`FOLHA`/`PAGAMENTO`/`CREDITO SALARIO`/`PRO-LABORE`).
  - Also filters by `rule.sourceAccountId` when configured.
- `computePaydaySortAllocation({ amountCents, buckets, prioritizeDrift })`:
  - Standard mode (`prioritizeDrift = false`): exact Hamilton Largest Remainder via `allocateByBasisPoints(amountCents, buckets)` -> `SUM(allocatedCents) === amountCents`.
  - Drift-priority mode (`prioritizeDrift = true`): boosts weights of under-allocated buckets (`deficitBps = max(0, targetBps - actualBps)`) proportionally while keeping non-zero targets intact, normalizes adjusted weights to exact `10_000 bps` (Hamilton remainder on weights!), then calls `allocateByBasisPoints(amountCents, adjustedBuckets)` -> exact `SUM(allocatedCents) === amountCents` and `SUM(effectiveBps) === 10_000`.

### 2.2 `src/domain/cashflow-sankey.ts`
- `buildCashFlowSankey({ flows, confirmedTransferTxIds, currency, fromDate, toDate })`:
  - Filters out any transaction whose `transactionId` is in `confirmedTransferTxIds` (counting `excluded_transfers_count`).
  - Aggregates inflows by category (Column `0`, top 6 + `Outras Receitas`), central pool node `"Renda Consolidada"` (Column `1`), and outflows by category/group (Column `2`: `EXPENSE` top 6 + `Outros`, `CARD` for credit-card payments/purchases, `RESERVE` for savings/investment contributions, plus exact `NET_SAVINGS` balancing node when `inflow > outflow` OR `DEFICIT` inflow balancing node in Column `0` when `outflow > inflow`).
  - Computes exact integer `share_bps` (`0..10_000`) relative to `max(totalInflowCents, totalOutflowCents)` so Privacy Mode hides `R$` while preserving exact `%` proportions!
  - Computes `savings_rate_bps` (`inflow > 0 ? Math.round((netSavingsCents * 10_000) / totalInflowCents) : 0`).

### 2.3 `src/domain/credit-payoff.ts`
- `DEFAULT_MONTHLY_REVOLVING_RATE_BPS = 1450` (`14.50%/mês` typical Brazilian rotativo CET), allowed range `[100, 3500]`.
- `MINIMUM_PAYMENT_BPS = 1500` (`15.00%` Brazilian minimum payment floor).
- `simulateStatementPayoff(input)`:
  - Validates `statementRemainingCents >= 0`, `proposedPaymentCents` in `[0, statementRemainingCents]`, `monthlyRevolvingRateBps` in `[100, 3500]`.
  - `minimum_payment_cents = statementRemainingCents === 0 ? 0 : Math.max(1, Math.round((statementRemainingCents * 1500) / 10_000))`.
  - `unpaid_balance_cents = Math.max(0, statementRemainingCents - proposedPaymentCents)`.
  - `next_cycle_revolving_interest_cents = Number((BigInt(unpaid_balance_cents) * BigInt(monthlyRevolvingRateBps) + 5_000n) / 10_000n)` (exact half-up BigInt rounding!).
  - `minimum_revolving_interest_cents`: interest incurred if user paid only `minimum_payment_cents`.
  - `interest_avoided_vs_minimum_cents = Math.max(0, minimum_revolving_interest_cents - next_cycle_revolving_interest_cents)`.
  - `full_payoff_additional_savings_cents = next_cycle_revolving_interest_cents` (how much MORE user saves by dragging the dial to 100%!).
  - `payment_ratio_bps = statementRemainingCents > 0 ? Math.round((proposedPaymentCents * 10_000) / statementRemainingCents) : 10_000`.
  - `containment_status`: `'NO_CAP' | 'WITHIN_CAP' | 'NEAR_CAP' | 'OVER_CAP'` comparing `statementTotalCents` vs `containmentCapCents` (when set).
  - `estimated_exit_months_delta`: deterministic delta on active `credit_exit_plan` (`0` when full payoff, `+1` per unpaid cycle equivalent or negative months saved when paying above minimum!).
  - `risk_zone`: `'FULL_ZERO_INTEREST'` (`unpaid === 0`), `'PARTIAL_LOW_RISK'` (`payment_ratio_bps >= 7500`), `'PARTIAL_HIGH_INTEREST'` (`proposedPaymentCents > minimum_payment_cents`), or `'MINIMUM_DANGER'`.

---

## 3. HTTP API Contract (6 Strictly Additive Endpoints)

All 6 endpoints sit behind `preAuthIpRateLimiter -> requireAuth -> apiRateLimiter` with `Cache-Control: no-store` and Zod `.strict()` schemas.

| # | Method & Path | Role | Request | Response (`200`) |
|---|---|---|---|---|
| 1 | `GET /api/v1/reconciliation/payday-suggestions` | Member | Query `workspace_id`, `include_history?` | `{ workspace_id, rule, suggestions: PaydaySuggestionItem[] }` |
| 2 | `PUT /api/v1/reconciliation/payday-rules` | `OWNER`/`PARTNER` | `{ workspace_id, visibility?, name, match_pattern?, min_amount_cents, source_account_id?, prioritize_drift, is_active? }` | `{ rule: PaydayRuleItem }` |
| 3 | `POST /api/v1/reconciliation/payday-suggestions/:transactionId/apply` | `OWNER`/`PARTNER` | Header `Idempotency-Key` (optional/generated) + `{ workspace_id, prioritize_drift?, save_as_default_rule?, custom_allocations?: [{ bucket_id, target_bps }] }` | `{ suggestion: PaydaySuggestionItem, applied_allocations: PaydayAllocationLine[], execution_id, replayed }` |
| 4 | `POST /api/v1/reconciliation/payday-suggestions/:transactionId/dismiss` | `OWNER`/`PARTNER` | `{ workspace_id }` | `{ suggestion: PaydaySuggestionItem }` |
| 5 | `GET /api/v1/reconciliation/sankey` | Member | Query `workspace_id`, `from?` (`YYYY-MM-DD`), `to?` (`YYYY-MM-DD`), `months?` (`1..12`, default `3`) | `{ workspace_id, currency, from_date, to_date, total_inflow_cents, total_outflow_cents, net_savings_cents, savings_rate_bps, excluded_transfers_count, nodes: SankeyNodeItem[], links: SankeyLinkItem[] }` |
| 6 | `POST /api/v1/cards/:cardId/statements/:statementId/simulate-payment` | Member (with card visibility) | `{ proposed_payment_cents, monthly_revolving_rate_bps? }` | `{ card_id, statement_id, currency, statement_total_cents, already_paid_cents, remaining_due_cents, minimum_payment_cents, proposed_payment_cents, unpaid_balance_cents, payment_ratio_bps, monthly_revolving_rate_bps, next_cycle_revolving_interest_cents, interest_avoided_vs_minimum_cents, full_payoff_additional_savings_cents, containment_cap_cents, containment_status, estimated_exit_months_delta, risk_zone }` |

---

## 4. Frontend Phase 11B Experience (`frontend/src/`)

1. **Contextual Salary Sorter (`PaydaySorterModal.tsx` + banner on `OverviewView.tsx` & `ReconciliationView.tsx`):**
   - Calm soft-orange contextual card appears on `OverviewView` whenever `payday-suggestions` contains a `PENDING` salary deposit (*"Salário de R$ 13.500,00 identificado — Distribuir em 1 clique nos seus Baldes?"*).
   - Opening `PaydaySorterModal` shows exact cent splits across all active Buckets, a **"Priorizar rebalanceamento de drift"** toggle that dynamically previews drift-weighted allocations, **"Salvar como padrão mensal"** checkbox, **Dispensar** button, and 1-click **"Aplicar distribuição"**!
2. **Interactive Cash-Flow Sankey (`CashFlowSankeyCard.tsx` in `ReconciliationView.tsx` & `ForecastView.tsx`):**
   - Crisp responsive SVG Bezier ribbons in QG Bank's Graphite / Cool Slate / QG Orange palette (zero green!).
   - Period selector (`1m` / `3m` / `6m` / `12m`), excluded internal transfers badge, built-in **"`%` Privacidade" toggle** (auto-active when global Privacy Mask is ON — masks `R$` to `••••` while preserving exact `%` flow ratios!), and **click-to-drill-down** navigating directly to `AccountsLedgerView` (`onNavigate('ledger')`)!
3. **Interactive Card Payment Wheel (`StatementPaymentWheel.tsx` embedded inside `PayStatementModal.tsx`):**
   - Tactile circular SVG arc dial with smooth pointer dragging AND full keyboard slider accessibility (`role="slider"`, `ArrowUp`/`ArrowDown`/`PageUp`/`PageDown`, `Home`/`End`).
   - 3 instant snap preset pills: **Mínimo (15%)**, **Parcial (50%) / Meta Contenção**, and **Fatura Total (0% juros)**.
   - Real-time center readout (`MoneyAmount` Privacy Mask compliant!) + debounced server sync with `POST /cards/:cardId/statements/:statementId/simulate-payment`, showing next-cycle revolving interest avoided/incurred (`CET 14,5% a.m.`), Credit Exit Plan months delta, and risk-zone ring color (Crimson → Amber → QG Orange, zero green!).

---

## 5. Acceptance Invariants (`INV-1151` – `INV-1165`)

| ID | Verification Invariant |
|---|---|
| **INV-1151** | `detectPaydayCandidates` identifies incoming salary credits, strictly excludes confirmed `internal_transfer_links`, and respects `min_amount_cents` & literal `match_pattern` (ReDoS-proof). |
| **INV-1152** | `computePaydaySortAllocation` conserves exact integer cents (`SUM(allocatedCents) === amountCents`) in both standard and `prioritizeDrift = true` modes with `SUM(effectiveBps) === 10_000`. |
| **INV-1153** | `buildCashFlowSankey` strictly excludes confirmed internal transfers, preserves exact inflow/outflow/net-savings conservation, and computes exact integer `share_bps` (`0..10_000`). |
| **INV-1154** | `simulateStatementPayoff` computes exact `BigInt` half-up Brazilian revolving interest, `interest_avoided_vs_minimum_cents`, `full_payoff_additional_savings_cents`, `containment_status`, and `risk_zone` (`0` interest on full payoff). |
| **INV-1155** | Migration `013` is strictly additive & idempotent, extends `chk_security_audit_logs_action` to 53 actions, and grants ZERO `DELETE`/`TRUNCATE` privileges to `qg_app`. |
| **INV-1156** | `POST /payday-suggestions/:txId/apply` is idempotent, records allocation execution without mutating historical payday transaction, marks suggestion `APPLIED`, and optionally saves default `payday_rules`. |
| **INV-1157** | `POST /payday-suggestions/:txId/dismiss` marks suggestion `DISMISSED` and suppresses it from active `PENDING` lists. |
| **INV-1158** | `GET /reconciliation/sankey` reflects confirmed Phase 11A internal transfer exclusions live (`excluded_transfers_count > 0`) and returns stealth `404` on cross-workspace queries. |
| **INV-1159** | `POST /cards/:cardId/statements/:statementId/simulate-payment` validates card visibility/workspace BOLA (stealth `404`), rejects out-of-bounds `proposed_payment_cents` (`400`), and never mutates statement balances. |
| **INV-1160** | `VIEWER` receives `403 INSUFFICIENT_ROLE` on all Salary Sorter mutations (`PUT /payday-rules`, `POST /apply`, `POST /dismiss`) while retaining read access to `GET /payday-suggestions`, `GET /sankey`, and `POST /simulate-payment`. |
| **INV-1161** | `pg-m11.integration.test.ts` (or `pg-m12.integration.test.ts`) asserts `42501` zero-`DELETE` on `payday_rules` & `payday_sort_suggestions` and runs full Phase 11B lifecycle as `qg_app` in CI PG16. |
| **INV-1162** | Frontend `typecheck` & `build` pass with zero errors, zero hardcoded strings (`pt-BR`/`en-US`), zero unapproved green UI, Privacy Mask compliance, and 100% API contract parity (`112/112` authenticated client↔server endpoints). |
| **INV-1163** | Zero regressions across all 495 existing M0–Phase 11A tests (`npm test` 100% green, `npm audit` 0 vulnerabilities). |
