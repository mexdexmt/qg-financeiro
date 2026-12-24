# QG Financeiro — Specification 10: Phase 5 (Stage 10) — Open Finance Brasil & Regulated Bank Aggregation

- **Status:** Canonical (Phase 5 / Stage 10 — 100% Strictly Additive Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` through `docs/specs/09-phase4-iam-security-spec.md`
  - `db/migrations/001_initial_schema.sql` through `db/migrations/010_phase4_iam_foundation.sql`
- **Compatibility Guarantee:** Phase 5 / Stage 10 is **100% strictly additive** — ZERO breaking changes to any of the 85 existing M0–Phase 4 client↔server endpoints, tables, migrations, domain contracts, or 416 existing automated tests.

---

## Non-Negotiable Stage 10 Open Finance Axioms

1. **Zero Bank Passwords Ever Handled by QG Bank:** QG Bank integrates exclusively through regulated Open Finance Brasil aggregators (**Pluggy**, **Belvo**, plus non-production **Sandbox**). Users authenticate directly inside the aggregator/bank consent widget via short-lived `connect_token` / `widget_url`; QG Bank NEVER accepts, logs, or persists banking passwords, PINs, or card CVVs.
2. **Step-Up Authentication on Bank Connections & Revocation:** Starting a new Open Finance bank consent (`POST /api/v1/open-finance/connect/start`), renewing consent (`POST /api/v1/open-finance/connections/:id/renew`), and immediately revoking consent (`DELETE /api/v1/open-finance/connections/:id`) MUST be guarded by Stage 9.2 `requireStepUp(300)` (`403 STEP_UP_REQUIRED` when stale) AND workspace `OWNER`/`PARTNER` RBAC (`VIEWER` receives `403 INSUFFICIENT_ROLE`).
3. **Least-Privilege `qg_app` (Zero `DELETE`/`TRUNCATE` Across Entire Database):** All 4 new Open Finance tables grant `SELECT, INSERT, UPDATE` ONLY to `qg_app`. Consent revocations use `status = 'REVOKED'`, `revoked_at = now()`, and wipe `credentials_encrypted = NULL`. Immutable ledger tables (`ledger_transactions`, `ledger_entries`) and append-only `security_audit_logs` remain untouched (`SELECT, INSERT` ONLY; never locked with `FOR UPDATE`).
4. **Zero-Dependency Cryptography & Signed Webhook Verification (`node:crypto` + native `fetch`):**
   - Aggregator credentials/tokens stored at rest in `credentials_encrypted` MUST use Stage 9.1 `cryptoService.encrypt(..., aad)` (`AES-256-GCM` with per-workspace AAD `of_conn:${workspaceId}:${connectionId}`).
   - Incoming webhooks (`POST /api/v1/open-finance/webhooks/:provider`) MUST verify HMAC-SHA256 over the **exact raw request bytes** via `crypto.timingSafeEqual` AND validate timestamp freshness (`±300s` replay window), rejecting tampered/stale payloads with `401 INVALID_WEBHOOK_SIGNATURE` and deduplicating deliveries atomically by `(provider, external_event_id)`.
5. **Double-Entry Integer-Cent Accounting & CWE-1236 Hygiene:** All bank balances, credit limits, and synced transactions use safe signed integer cents (`BIGINT` / `number`), yield rates use integer basis points (`yield_rate_bps`, e.g., `10500` = `105.00% CDI`), ingested transactions post balanced zero-sum double-entry entries (`SUM(amount_cents) = 0`) with deterministic deduplication fingerprints (`SHA-256`), and external institution/product/transaction strings pass `sanitizeMetadataString()` against CSV/formula injection (CWE-1236).
6. **Fail-Closed Sandbox Policy in Production:** The built-in `sandbox` Open Finance Brasil provider (simulating Itaú, C6 Bank, Mercado Pago, Nubank, Banco Inter) is strictly forbidden in `NODE_ENV=production` (`loadEnv` rejects `OPEN_FINANCE_SANDBOX_ENABLED=true` in production).
7. **Brand, Privacy Mask & i18n Integrity (Zero Legacy Green UI):** All frontend Open Finance screens honor QG Bank's palette (`#F9FAFC`, `#FFFFFF`, `#111317`, `#FF5500`, soft orange `#FFF0E6` / `--accent-soft`), Light & Dark Mode parity, `MoneyAmount` Privacy Mask support, `ConfirmDeleteModal`, keyboard traps (`Esc`/`Tab`), and 100% `pt-BR` / `en-US` dictionary coverage with zero hardcoded UI strings.

---

## 1. Database Migration (`db/migrations/011_phase5_open_finance.sql`)

Strictly additive & idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`, guarded `DO $$ ... $$` blocks):

1. Add idempotent composite unique constraint `uq_financial_notes_id_workspace UNIQUE (id, workspace_id)` on `public.financial_notes` so Open Finance reserve-to-plan mappings enforce database-level workspace tenant isolation.
2. Create `public.open_finance_connections`:
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `workspace_id UUID NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE`
   - `owner_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE`
   - `visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'SHARED'))`
   - `provider TEXT NOT NULL CHECK (provider IN ('pluggy', 'belvo', 'sandbox'))`
   - `institution_code TEXT NOT NULL CHECK (char_length(trim(institution_code)) BETWEEN 1 AND 64)`
   - `institution_name TEXT NOT NULL CHECK (char_length(trim(institution_name)) BETWEEN 1 AND 120)`
   - `external_item_id TEXT NULL CHECK (external_item_id IS NULL OR char_length(trim(external_item_id)) BETWEEN 1 AND 160)`
   - `external_consent_id TEXT NULL CHECK (external_consent_id IS NULL OR char_length(trim(external_consent_id)) BETWEEN 1 AND 160)`
   - `consent_scopes TEXT[] NOT NULL DEFAULT ARRAY['ACCOUNTS_READ','TRANSACTIONS_READ','CREDIT_CARDS_READ','INVESTMENTS_READ']::TEXT[]`
   - `status TEXT NOT NULL CHECK (status IN ('PENDING_CONSENT','CONNECTED','SYNCING','REQUIRES_REAUTH','EXPIRING_SOON','EXPIRED','ERROR','REVOKED'))`
   - `credentials_encrypted TEXT NULL CHECK (credentials_encrypted IS NULL OR char_length(credentials_encrypted) >= 20)`
   - `consent_granted_at TIMESTAMPTZ NULL`
   - `consent_expires_at TIMESTAMPTZ NULL`
   - `last_synced_at TIMESTAMPTZ NULL`
   - `last_sync_error TEXT NULL CHECK (last_sync_error IS NULL OR char_length(last_sync_error) <= 200)`
   - `revoked_at TIMESTAMPTZ NULL`
   - `revoke_reason TEXT NULL CHECK (revoke_reason IS NULL OR revoke_reason IN ('USER_REVOKED','PROVIDER_REVOKED','CONSENT_EXPIRED','SECURITY_REVOKED'))`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `CONSTRAINT uq_open_finance_connections_id_workspace UNIQUE (id, workspace_id)`
   - Partial unique index `uq_open_finance_connections_provider_item_active ON (provider, external_item_id) WHERE external_item_id IS NOT NULL AND revoked_at IS NULL`
   - Index `idx_open_finance_connections_workspace_status ON (workspace_id, status, created_at DESC)`
3. Create `public.open_finance_linked_accounts`:
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `connection_id UUID NOT NULL`
   - `workspace_id UUID NOT NULL`
   - `external_account_id TEXT NOT NULL CHECK (char_length(trim(external_account_id)) BETWEEN 1 AND 160)`
   - `external_type TEXT NOT NULL CHECK (external_type IN ('CHECKING','SAVINGS','CREDIT_CARD','RESERVE_BOX','INVESTMENT'))`
   - `external_subtype TEXT NOT NULL CHECK (char_length(trim(external_subtype)) BETWEEN 1 AND 64)`
   - `product_name TEXT NOT NULL CHECK (char_length(trim(product_name)) BETWEEN 1 AND 140)`
   - `mask TEXT NULL CHECK (mask IS NULL OR char_length(trim(mask)) BETWEEN 1 AND 16)`
   - `currency CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$')`
   - `external_balance_cents BIGINT NOT NULL DEFAULT 0`
   - `credit_limit_cents BIGINT NULL CHECK (credit_limit_cents IS NULL OR credit_limit_cents >= 0)`
   - `statement_due_date DATE NULL`
   - `yield_rate_bps INTEGER NULL CHECK (yield_rate_bps IS NULL OR yield_rate_bps BETWEEN 0 AND 100000)` *(e.g. `10500` = `105.00% CDI`)*
   - `liquidity_type TEXT NOT NULL DEFAULT 'NONE' CHECK (liquidity_type IN ('DAILY','MATURITY','NONE'))`
   - `qg_account_id UUID NULL`
   - `qg_card_id UUID NULL`
   - `mapped_bucket_id UUID NULL`
   - `mapped_plan_note_id UUID NULL`
   - `mapped_plan_horizon TEXT NULL CHECK (mapped_plan_horizon IS NULL OR mapped_plan_horizon IN ('1y','5y','10y'))`
   - `auto_sync_enabled BOOLEAN NOT NULL DEFAULT true`
   - `last_balance_synced_at TIMESTAMPTZ NULL`
   - `revoked_at TIMESTAMPTZ NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - Composite workspace-safe foreign keys:
     - `(connection_id, workspace_id) REFERENCES public.open_finance_connections (id, workspace_id) ON DELETE CASCADE`
     - `(qg_account_id, workspace_id) REFERENCES public.accounts (id, workspace_id) ON DELETE SET NULL (qg_account_id)`
     - `(qg_card_id, workspace_id) REFERENCES public.credit_cards (id, workspace_id) ON DELETE SET NULL (qg_card_id)`
     - `(mapped_bucket_id, workspace_id) REFERENCES public.allocation_buckets (id, workspace_id) ON DELETE SET NULL (mapped_bucket_id)`
     - `(mapped_plan_note_id, workspace_id) REFERENCES public.financial_notes (id, workspace_id) ON DELETE SET NULL (mapped_plan_note_id)`
   - `CONSTRAINT uq_of_linked_accounts_id_workspace UNIQUE (id, workspace_id)`
   - Partial unique index `uq_of_linked_accounts_conn_ext_active ON (connection_id, external_account_id) WHERE revoked_at IS NULL`
4. Create `public.open_finance_sync_events`:
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `connection_id UUID NOT NULL`
   - `workspace_id UUID NOT NULL`
   - `provider TEXT NOT NULL CHECK (provider IN ('pluggy','belvo','sandbox'))`
   - `external_event_id TEXT NOT NULL CHECK (char_length(trim(external_event_id)) BETWEEN 1 AND 160)`
   - `event_type TEXT NOT NULL CHECK (event_type IN ('ITEM_CREATED','ITEM_UPDATED','TRANSACTIONS_CREATED','BALANCE_UPDATED','INVOICE_CLOSED','CONSENT_EXPIRING','CONSENT_REVOKED','MANUAL_SYNC'))`
   - `payload_hash CHAR(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$')`
   - `status TEXT NOT NULL CHECK (status IN ('RECEIVED','PROCESSED','IGNORED_DUPLICATE','FAILED'))`
   - `transactions_ingested INTEGER NOT NULL DEFAULT 0 CHECK (transactions_ingested >= 0)`
   - `transactions_deduplicated INTEGER NOT NULL DEFAULT 0 CHECK (transactions_deduplicated >= 0)`
   - `accounts_updated INTEGER NOT NULL DEFAULT 0 CHECK (accounts_updated >= 0)`
   - `reserves_updated INTEGER NOT NULL DEFAULT 0 CHECK (reserves_updated >= 0)`
   - `error_code TEXT NULL CHECK (error_code IS NULL OR char_length(error_code) <= 64)`
   - `received_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `processed_at TIMESTAMPTZ NULL`
   - `CONSTRAINT fk_of_sync_events_conn FOREIGN KEY (connection_id, workspace_id) REFERENCES public.open_finance_connections (id, workspace_id) ON DELETE CASCADE`
   - `CONSTRAINT uq_of_sync_events_provider_event UNIQUE (provider, external_event_id)`
5. Create `public.open_finance_external_transactions`:
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `workspace_id UUID NOT NULL`
   - `linked_account_id UUID NOT NULL`
   - `external_tx_id TEXT NOT NULL CHECK (char_length(trim(external_tx_id)) BETWEEN 1 AND 160)`
   - `fingerprint_hash CHAR(64) NOT NULL CHECK (fingerprint_hash ~ '^[0-9a-f]{64}$')`
   - `ledger_transaction_id UUID NULL`
   - `posted_date DATE NOT NULL CHECK (posted_date BETWEEN DATE '1970-01-01' AND DATE '2100-12-31')`
   - `amount_cents BIGINT NOT NULL CHECK (amount_cents <> 0)`
   - `currency CHAR(3) NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$')`
   - `description_sanitized TEXT NOT NULL CHECK (char_length(trim(description_sanitized)) BETWEEN 1 AND 255)`
   - `counterparty TEXT NULL CHECK (counterparty IS NULL OR char_length(trim(counterparty)) BETWEEN 1 AND 120)`
   - `category TEXT NULL CHECK (category IS NULL OR char_length(trim(category)) BETWEEN 1 AND 64)`
   - `raw_status TEXT NOT NULL DEFAULT 'POSTED' CHECK (raw_status IN ('POSTED','PENDING'))`
   - `ingested_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - Composite FKs:
     - `(linked_account_id, workspace_id) REFERENCES public.open_finance_linked_accounts (id, workspace_id) ON DELETE CASCADE`
     - `(ledger_transaction_id, workspace_id) REFERENCES public.ledger_transactions (id, workspace_id) ON DELETE SET NULL (ledger_transaction_id)`
   - `CONSTRAINT uq_of_ext_tx_account_ext_id UNIQUE (linked_account_id, external_tx_id)`
   - `CONSTRAINT uq_of_ext_tx_account_fingerprint UNIQUE (linked_account_id, fingerprint_hash)`
6. Extend `chk_security_audit_logs_action` dynamically to **44 actions** (37 existing + 7 Open Finance actions):
   - `'OPEN_FINANCE_CONSENT_STARTED'`
   - `'OPEN_FINANCE_CONNECTED'`
   - `'OPEN_FINANCE_SYNCED'`
   - `'OPEN_FINANCE_MAPPING_UPDATED'`
   - `'OPEN_FINANCE_CONSENT_REVOKED'`
   - `'OPEN_FINANCE_WEBHOOK_PROCESSED'`
   - `'OPEN_FINANCE_WEBHOOK_REJECTED'`
7. Least-privilege grants to `qg_app`: **`GRANT SELECT, INSERT, UPDATE`** ONLY on all 4 new tables (**ZERO `DELETE` / `TRUNCATE`**).

---

## 2. Environment Configuration (`src/config/env.ts` Additive Fields)

- `OPEN_FINANCE_SANDBOX_ENABLED: boolean` (default `true` in `development`/`test`, strictly `false` in `production`; `NODE_ENV=production` + `OPEN_FINANCE_SANDBOX_ENABLED=true` FAILS CLOSED!)
- `OPEN_FINANCE_DEFAULT_CONSENT_DAYS: number` (default `365`, range `30..365`)
- `OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS: number` (default `300`, range `30..900`)
- `OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET: string` (default deterministic dev/test-only secret in non-production; unused in production)
- `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET`, `PLUGGY_WEBHOOK_SECRET`, `PLUGGY_API_BASE_URL` (default `'https://api.pluggy.ai'`; fail-closed completeness check when any Pluggy var is set, HTTPS required in production)
- `BELVO_SECRET_ID`, `BELVO_SECRET_PASSWORD`, `BELVO_WEBHOOK_SECRET`, `BELVO_API_BASE_URL` (default `'https://api.belvo.com'`; fail-closed completeness check when any Belvo var is set, HTTPS required in production)

---

## 3. Pure Domain Logic (`src/domain/open-finance.ts`)

1. **Supported Open Finance Brasil Institution Catalog (`OPEN_FINANCE_INSTITUTIONS`):**
   - `itau` ("Itaú Unibanco"), `c6` ("C6 Bank"), `mercado_pago` ("Mercado Pago"), `nubank` ("Nubank"), `inter` ("Banco Inter"), `btg` ("BTG Pactual"), `bradesco` ("Bradesco"), `santander` ("Santander Brasil"), `caixa` ("Caixa Econômica Federal").
   - Each entry defines `code`, `name`, `shortCode`, `brandAccent` (never unapproved green — neutral graphite/orange/amber/slate badges), `supportedProducts` (`CHECKING`, `CREDIT_CARD`, `RESERVE_BOX`, `INVESTMENT`), and `typicalReserveProduct` (e.g., `"Cofrinho / CDB Liquidez Diária"`, `"CDB Liquidez Diária C6"`, `"Caixinha Mercado Pago"`).
2. **Reserve & *Caixinha* Classifier (`classifyOpenFinanceProduct`):**
   - Inspects `externalType`, `externalSubtype`, `productName`, `liquidityType`, and `yieldRateBps`.
   - Deterministically identifies reserve/fixed-income boxes (*Caixinha*, *Cofrinho*, *CDB Liquidez Diária*, *Porquinho*, *Tesouro Selic*, *RDB*) and returns:
     - `isReserveBox: boolean`
     - `recommendedBucketCategory: 'EMERGENCY_RESERVE' | 'FIXED_INCOME' | 'VARIABLE_INCOME' | 'GOALS'`
     - `recommendedPlanHorizon: '1y' | '5y' | '10y'`
     - `recommendedAccountSubtype: 'CHECKING' | 'SAVINGS' | 'INVESTMENT' | 'CREDIT_CARD'`
3. **Consent Lifecycle Health (`computeConsentHealth`):**
   - Given `status`, `consentExpiresAt`, and `now`:
     - `REVOKED` → `health: 'REVOKED'`, `daysUntilExpiry: 0`, `needsAction: false`
     - `REQUIRES_REAUTH` / `ERROR` → `health: 'REQUIRES_REAUTH'`, `needsAction: true`
     - `PENDING_CONSENT` → `health: 'PENDING'`, `needsAction: true`
     - `daysUntilExpiry <= 0` → `health: 'EXPIRED'`, `needsAction: true`
     - `daysUntilExpiry <= 30` → `health: 'EXPIRING_SOON'`, `needsAction: true`
     - otherwise → `health: 'HEALTHY'`, `needsAction: false`
4. **Signed Webhook HMAC-SHA256 Verification (`signOpenFinanceWebhookPayload` & `verifyOpenFinanceWebhookSignature`):**
   - Signature base string: `${timestampSeconds}.${rawBodyUtf8}`.
   - Digest: `HMAC-SHA256(secret, baseString)` hex lowercase (`sha256=<64-hex>` or raw `64-hex`).
   - Enforces numeric timestamp within `±toleranceSeconds` (default `300s`) and compares via `crypto.timingSafeEqual`.
5. **External Transaction Fingerprint & Double-Entry Mapping (`computeOpenFinanceTxFingerprint`, `buildOpenFinanceLedgerEntries`):**
   - Sanitizes description & counterparty using `sanitizeMetadataString()` (CWE-1236 formula-prefix neutralization).
   - Computes deterministic 64-hex SHA-256 fingerprint over `linkedAccountId|externalTxId|postedDate|amountCents|currency`.
   - For positive inflows (`amountCents > 0`), posts `[+amountCents to linkedAssetAccount, -amountCents to incomeCounterAccount]`; for outflows (`amountCents < 0`), posts `[+abs to expenseCounterAccount, -abs to linkedAssetAccount]`. Strictly asserts `SUM(amountCents) === 0` via `assertBalancedEntries()`.
6. **Semantic Error Codes (`OPEN_FINANCE_ERROR_CODES`):**
   - `OPEN_FINANCE_PROVIDER_NOT_CONFIGURED`, `OPEN_FINANCE_PROVIDER_NOT_SUPPORTED`, `OPEN_FINANCE_INSTITUTION_NOT_SUPPORTED`, `OPEN_FINANCE_CONNECTION_NOT_FOUND`, `OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND`, `OPEN_FINANCE_CONNECTION_REVOKED`, `OPEN_FINANCE_CONSENT_EXPIRED`, `OPEN_FINANCE_INVALID_WEBHOOK_SIGNATURE`, `OPEN_FINANCE_WEBHOOK_TIMESTAMP_EXPIRED`, `OPEN_FINANCE_SYNC_IN_PROGRESS`, `OPEN_FINANCE_MAPPING_CONFLICT`.

---

## 4. Pluggable Aggregator Adapters (`src/security/open-finance-provider.ts`)

Interface `OpenFinanceAggregatorClient`:
- `provider: 'pluggy' | 'belvo' | 'sandbox'`
- `isConfigured: boolean`
- `createConnectSession({ workspaceId, userId, institutionCode, consentDays, redirectUri?, webhookUrl? })` → `{ connectToken, widgetUrl, externalConsentId, expiresInSeconds }`
- `fetchConnectionSnapshot({ externalItemId, institutionCode })` → `{ externalItemId, externalConsentId, consentExpiresAt, accounts: ExternalBankAccountSnapshot[], transactions: ExternalBankTransactionSnapshot[] }`
- `revokeItem({ externalItemId })` → `Promise<void>`
- `verifyWebhookSignature({ rawBody, signatureHeader, timestampHeader, nowSeconds? })` → `{ valid: boolean; reason?: 'missing_secret' | 'missing_signature' | 'expired_timestamp' | 'invalid_signature' }`
- `parseWebhookEvent(payload)` → normalized `{ externalEventId, externalItemId, eventType, payloadHash }`

Implementations:
1. **`createPluggyOpenFinanceAdapter(env)`**: Official Pluggy REST API v2 (`/auth`, `/connect_token`, `/items/:id`, `/accounts`, `/transactions`, `/investments`, `DELETE /items/:id`) + HMAC-SHA256 webhook verification with `AbortSignal.timeout`.
2. **`createBelvoOpenFinanceAdapter(env)`**: Official Belvo Open Finance REST API (`/api/token/`, `/api/links/:id/`, `/api/accounts/`, `/api/transactions/`) + HMAC-SHA256 webhook verification.
3. **`createSandboxOpenFinanceAdapter(env)`** *(non-production only)*: Deterministic, realistic Brazilian bank snapshots for **Itaú** (Conta Corrente + Cartão Itaú Personnalité + *Cofrinho CDB Liquidez Diária 100% CDI*), **C6 Bank** (Conta Global/BRL + Cartão C6 Carbon + *CDB Liquidez Diária 102% CDI*), **Mercado Pago** (Conta Digital + *Caixinha Mercado Pago 105% CDI*), **Nubank** (NuConta + *Caixinha Reserva de Emergência 100% CDI*), and **Banco Inter** (Conta Digital + *Porquinho CDB Liquidez Diária 100% CDI*), plus support for generating incremental transactions on subsequent syncs/webhooks!

---

## 5. HTTP API Contract (`/api/v1/open-finance`)

All authenticated routes sit behind `preAuthIpRateLimiter -> requireAuth -> apiRateLimiter` with `Cache-Control: no-store` and Zod `.strict()` payloads.

| # | Method & Path | Auth / Guard | Request | Response |
|---|---|---|---|---|
| 1 | `GET /api/v1/open-finance/institutions` | `requireAuth` | — | `200` `{ providers: [{ provider, configured, is_sandbox }], institutions: [...] }` |
| 2 | `POST /api/v1/open-finance/connect/start` | `requireAuth` + `requireStepUp(300)` + `OWNER`/`PARTNER` | `{ workspace_id, institution_code, provider?, visibility?, consent_days?, scopes? }` | `201` `{ connection, connect_token, widget_url, expires_in }` *(for sandbox, includes `sandbox_item_id` so UI can complete the simulated consent cleanly in 1 click without ever collecting bank passwords!)* |
| 3 | `POST /api/v1/open-finance/connections/:connectionId/complete` | `requireAuth` + `OWNER`/`PARTNER` | `{ external_item_id, consent_days? }` | `200` `{ connection, sync_summary: { accounts_updated, reserves_updated, transactions_ingested, transactions_deduplicated } }` |
| 4 | `GET /api/v1/open-finance/connections` | `requireAuth` (workspace member) | Query `workspace_id`, `include_revoked?` | `200` `{ workspace_id, summary: { connected_count, expiring_soon_count, total_bank_balance_cents, total_reserves_cents, mapped_reserves_count }, connections: [...] }` |
| 5 | `POST /api/v1/open-finance/connections/:connectionId/sync` | `requireAuth` + `OWNER`/`PARTNER` + per-user sync limiter (`15/15m`) | `{}` (optional) | `200` `{ connection, sync_summary }` |
| 6 | `PATCH /api/v1/open-finance/linked-accounts/:linkedAccountId/mapping` | `requireAuth` + `OWNER`/`PARTNER` | `{ qg_account_id?, mapped_bucket_id?, mapped_plan_note_id?, mapped_plan_horizon?, auto_sync_enabled? }` (nullable to unmap, `>= 1` field) | `200` `{ linked_account }` |
| 7 | `POST /api/v1/open-finance/connections/:connectionId/renew` | `requireAuth` + `requireStepUp(300)` + `OWNER`/`PARTNER` | `{ consent_days? }` | `200` `{ connection, connect_token, widget_url, expires_in }` |
| 8 | `DELETE /api/v1/open-finance/connections/:connectionId` | `requireAuth` + `requireStepUp(300)` + `OWNER`/`PARTNER` | — | `200` `{ revoked: true, connection_id, revoked_at }` |
| 9 | `GET /api/v1/open-finance/events` | `requireAuth` (workspace member) | Query `workspace_id`, `connection_id?`, `limit?` (`1..50`) | `200` `{ events: [...] }` |
| 10 | `POST /api/v1/open-finance/webhooks/:provider` | **HMAC-SHA256 Raw-Body Signature + Timestamp (±300s)** + IP limiter (`60/1m`) | Raw JSON event `{ event_id, event_type, item_id, ... }` + `X-OpenFinance-Signature` + `X-OpenFinance-Timestamp` | `200` `{ received: true, status: 'PROCESSED' \| 'IGNORED_DUPLICATE', event_id, sync_summary? }` or `401 OPEN_FINANCE_INVALID_WEBHOOK_SIGNATURE` |

---

## 6. Frontend Open Finance Experience (`frontend/src/`)

- **Navigation:** Add `'open_finance'` tab to `TabNav.tsx`, `TopBar.tsx`, and `App.tsx` (using `Landmark` icon, localized `"Open Finance"` / `"Bancos"`).
- **Main View (`frontend/src/views/OpenFinanceView.tsx`):**
  - 4 Calm KPI Cards (Connected Banks, Aggregated Bank Balances, Reserves / *Caixinhas*, Consent Health — all Privacy-Mask aware via `MoneyAmount`, zero green!).
  - **Connected Banks & Consent Management Grid:** Institution card with live status badge (`Conectado` in `#FFF0E6` / `#D9480F`, `Expira em breve` in amber, `Revogado` in slate), consent expiration date & countdown, linked checking/card/reserve rows, **Sincronizar agora**, **Renovar consentimento**, and **Revogar consentimento** (gated by `ConfirmDeleteModal` + automatic `StepUpModal`!).
  - **Dedicated *Caixinhas* & Reserves Mapping Section:** Highlights detected reserves (*Caixinha Mercado Pago*, *CDB Liquidez Diária C6*, *Cofrinho Itaú*) with yield rate (`105% CDI`), daily liquidity badge, linked Bucket (*Balde*) badge, linked 1/5/10y Plan badge, and **"Mapear reserva"** CTA opening `ReserveMappingModal.tsx`.
  - **Webhook & Sync Event Feed:** Collapsible event history showing real-time webhook deliveries and manual sync ingestion/deduplication counts.
- **Modals (`frontend/src/views/open-finance/`):**
  - `ConnectBankModal.tsx`: Step 1 — Choose institution (Itaú, C6 Bank, Mercado Pago, Nubank, Inter, etc.), visibility (`PRIVATE`/`SHARED`), consent duration (`90` / `180` / `365` days), explicit Open Finance zero-password security banner; Step 2 — Launch regulated aggregator widget (or complete simulated Sandbox consent cleanly with zero password fields!) and show instant sync summary.
  - `ReserveMappingModal.tsx`: Select target **Allocation Bucket** (*Balde*), **Plan Horizon** (`1y` / `5y` / `10y`), optional specific **Plan Note** (`financial_notes`), and `auto_sync_enabled` toggle.

---

## 7. Security & Functional Acceptance Matrix (`INV-1001` – `INV-1015`)

| ID | Verification Invariant |
|---|---|
| **INV-1001** | `classifyOpenFinanceProduct` accurately classifies Brazilian *Caixinhas*, *CDB Liquidez Diária*, and *Cofrinhos* with deterministic horizon (`1y`/`5y`/`10y`) & bucket category. |
| **INV-1002** | `computeConsentHealth` accurately computes `HEALTHY`, `EXPIRING_SOON` (`<= 30d`), `EXPIRED` (`<= 0d`), `REQUIRES_REAUTH`, and `REVOKED`. |
| **INV-1003** | Webhook HMAC-SHA256 signature verification passes on exact raw bytes within `±300s` and fails closed (`401`) on tampered body, wrong secret, missing header, or stale timestamp (`> 300s`). |
| **INV-1004** | `loadEnv({ NODE_ENV: 'production', OPEN_FINANCE_SANDBOX_ENABLED: 'true', ... })` fails closed; partial Pluggy/Belvo credentials or non-HTTPS URLs in production fail closed. |
| **INV-1005** | Migration `011` is strictly additive & idempotent (`npm run db:migrate && npm run db:migrate`), extends `security_audit_logs` to 44 actions, and grants ZERO `DELETE`/`TRUNCATE` privileges to `qg_app`. |
| **INV-1006** | `POST /open-finance/connect/start`, `POST /connections/:id/renew`, and `DELETE /connections/:id` enforce `requireStepUp(300)` (`403 STEP_UP_REQUIRED` on stale session) and block `VIEWER` (`403 INSUFFICIENT_ROLE`). |
| **INV-1007** | Completing a bank connection ingests accounts, reserves, and balanced zero-sum double-entry transactions (`SUM(amount_cents) = 0`), sanitizing CWE-1236 formula prefixes on descriptions/counterparties. |
| **INV-1008** | Re-syncing or re-delivering the same external transaction NEVER creates duplicate ledger entries (`transactions_deduplicated` increments, ledger balance stays exact). |
| **INV-1009** | Mapping a reserve (*Caixinha* / *CDB*) validates same-workspace ownership and visibility isolation (`PRIVATE` vs `SHARED`), rejecting cross-workspace bucket/note IDs with stealth `404`. |
| **INV-1010** | Revoking consent immediately transitions connection to `REVOKED`, clears `credentials_encrypted`, blocks subsequent syncs (`422 OPEN_FINANCE_CONNECTION_REVOKED`), and preserves historical ledger immutability. |
| **INV-1011** | Signed webhook `POST /open-finance/webhooks/:provider` processes `TRANSACTIONS_CREATED`, `BALANCE_UPDATED`, `INVOICE_CLOSED`, `CONSENT_EXPIRING`, and `CONSENT_REVOKED`; duplicate `(provider, external_event_id)` returns `200 IGNORED_DUPLICATE` without re-posting. |
| **INV-1012** | Cross-workspace BOLA access to connections, linked accounts, or events returns stealth `404`. |
| **INV-1013** | `src/repositories/in-memory-m9-open-finance-repository.ts` is excluded from `tsconfig.build.json` and asserted absent from `dist/` in `.github/workflows/ci.yml` (`QG-SEC-027`). |
| **INV-1014** | Frontend `typecheck` & `build` pass with zero errors, zero hardcoded strings (`pt-BR`/`en-US`), zero legacy green UI, Privacy Mask compliance, and 100% API contract parity (`94/94` authenticated client↔server endpoints). |
| **INV-1015** | Zero regressions across all 416 existing M0–Phase 4 tests (`npm test` 100% green, `npm audit` 0 vulnerabilities). |
