# QG Financeiro — Specification 04: Profile Overlay Drawer, User Preferences, Password/Logout Revocation & Yield Simulator (Wave 2)

- **Status:** Canonical (Wave 2 Kickoff — 100% Additive Parallel Execution Contract)
- **Owner:** Agent 1 (`domain-architect`)
- **Consumers:** Agent 2 (`backend-engineer`), Agent 3 (`ui-builder`), Agent 4 (`qa-tester`), Agent 5 (`appsec-auditor`), Human Owner (Stage & Security Sign-Off)
- **Depends On:**
  - `docs/specs/01-foundation-and-ledger-spec.md` (Auth, `scrypt` KDF, HS256 JWT + `users.token_version`, Workspaces, Double-Entry Ledger)
  - `docs/specs/02-cards-installments-and-forecast-spec.md` (M2 Cards, Forecast & Banking UI)
  - `docs/specs/03-allocation-buckets-and-goals-spec.md` (M3 Buckets, Goals & MVP v1 Hardening)
  - `db/migrations/001_initial_schema.sql` through `db/migrations/004_m3_buckets_and_goals.sql`
- **Compatibility Guarantee:** Wave 2 is **100% strictly additive** — ZERO breaking changes to any existing M0–M3 endpoint, table, migration, domain module, or automated Jest test.

---

## Non-Negotiable Wave 2 Axioms

1. **Integer Cents & Basis Points Only (Zero Floats):** The compound yield simulator (`src/domain/simulator.ts`) uses 100% pure `BigInt` integer arithmetic across all monthly iterations (`initial_balance_cents`, `monthly_contribution_cents`, `annual_rate_bps` in `0..10_000`) and fails closed with `SimulatorError('PROJECTION_OVERFLOW')` (`422`) if any output exceeds `Number.MAX_SAFE_INTEGER`.
2. **Immediate Server-Side Session Revocation:** Both `PATCH /api/v1/auth/password` and `POST /api/v1/auth/logout` atomically increment `public.users.token_version = token_version + 1` inside an ACID transaction. Because `requireAuth` checks `users.token_version === jwt.ver` live against PostgreSQL on every request, all prior tokens become invalid instantaneously.
3. **Append-Only Security Audit Trail Without PII Leakage:** `public.security_audit_logs` records `PROFILE_UPDATED`, `PREFERENCES_UPDATED`, `PASSWORD_CHANGED`, and `LOGOUT` with a one-way SHA-256 hash of the client IP (`ip_hash`), NEVER raw IP addresses, passwords, or tokens. Protected by `trg_security_audit_logs_immutable` and granted `SELECT, INSERT` ONLY to `qg_app` (never lock with `FOR UPDATE`).
4. **User-Scoped Preferences (Self-Only Trust Boundary):** `GET/PATCH /api/v1/me`, `GET/PATCH /api/v1/me/preferences`, `PATCH /api/v1/auth/password`, and `POST /api/v1/auth/logout` derive the target `user_id` strictly from the verified JWT `sub` claim — never from request parameters or body fields.
5. **Minimalist Topbar + Single Profile Overlay Entry Point:** Account management, workspace switching, language (`pt-BR` / `en-US`), `hide_values` privacy mask, `home_modules` customization, password change, and logout consolidate inside one accessible right-side Profile Overlay Drawer triggered by the topbar user avatar.

---

## 1. User Stories, Business Rules & Pure Domain Contract

### 1.1 Profile, User Preferences & Home Modularity

- **US-401 (Unified Profile & Preferences Hydration):** As an authenticated user, I can call `GET /api/v1/me` on app boot or drawer open to retrieve my profile (`user`), active workspace memberships (`workspaces`), and persisted `preferences` (`locale`, `hide_values`, `home_modules`) in one round-trip.
- **US-402 (Update Display Name):** As an authenticated user, I can update my `display_name` (`PATCH /api/v1/me`) from the Profile Drawer with strict validation and audit logging.
- **US-403 (Sync Language, Privacy Mask & Home Layout Across Sessions):** As an authenticated user, I can read (`GET /api/v1/me/preferences`) and partially update (`PATCH /api/v1/me/preferences`) my `locale` (`pt-BR` | `en-US`), `hide_values` boolean, and `home_modules` visibility/order so preferences survive reloads and sync across devices.

**Business Rules:**
- **BR-401 (Virtual Defaults Before First Preference Write):** If an authenticated user has no row in `public.user_preferences` yet, `GET /api/v1/me` and `GET /api/v1/me/preferences` MUST return the canonical default object without performing a write on `GET`:
  - `locale`: `'pt-BR'`
  - `hide_values`: `false`
  - `home_modules`:
    1. `{ module_id: 'wealth_hero', visible: true, order: 0 }`
    2. `{ module_id: 'accounts_assets', visible: true, order: 1 }`
    3. `{ module_id: 'cards_summary', visible: true, order: 2 }`
    4. `{ module_id: 'long_term_planning', visible: true, order: 3 }`
    5. `{ module_id: 'yield_simulator', visible: true, order: 4 }`
    6. `{ module_id: 'recent_activity', visible: true, order: 5 }`
- **BR-402 (Strict `home_modules` Permutation Validation):** Whenever `home_modules` is supplied to `PATCH /api/v1/me/preferences`:
  - MUST contain **exactly 6** items.
  - Every item MUST be `.strict()` with `{ module_id, visible: boolean, order: integer 0..5 }`.
  - The set of `module_id` values MUST contain **each of the 6 allowed IDs exactly once** (`wealth_hero`, `accounts_assets`, `cards_summary`, `long_term_planning`, `yield_simulator`, `recent_activity`).
  - The set of `order` values MUST be a **strict permutation of `0, 1, 2, 3, 4, 5`** (no duplicates, no gaps).
  - Persisted and returned sorted deterministically by `order ASC`.
- **BR-403 (Display Name Update Bounds):** `PATCH /api/v1/me` accepts `.strict()` `{ display_name }` with trimmed length **`2..80`** characters (strict subset of DB `1..100` `CHECK`), updates `public.users.display_name` & `updated_at`, and appends `PROFILE_UPDATED` to `public.security_audit_logs`.
- **BR-404 (IP Hashing for Audit Privacy):** `security_audit_logs.ip_hash` is computed as `sha256(extractClientIp(req))` (64 lowercase hex chars), or `null` if client IP is unavailable. Raw IP addresses, Authorization headers, JWTs, and passwords MUST NEVER be stored in `security_audit_logs`.

---

### 1.2 Password Rotation & Server-Side Logout Revocation

- **US-404 (Change Password with Instant Revocation of Old Sessions):** As an authenticated user, I can change my password (`PATCH /api/v1/auth/password`) by confirming my current password; all previously issued tokens are immediately invalidated while I receive a fresh access token so my current session continues seamlessly.
- **US-405 (True Server-Side Logout):** As an authenticated user, I can sign out (`POST /api/v1/auth/logout`) so my current JWT is immediately revoked on the server (`token_version` incremented) and cannot be replayed even if previously copied.

**Business Rules:**
- **BR-405 (Password Rotation Rules & Rate Limiting):**
  - `PATCH /api/v1/auth/password` MUST execute behind `preAuthIpRateLimiter` → `requireAuth` → dedicated **pre-KDF password-change limiter (`5 requests / 15 minutes` per `user_id` AND per client IP**, returning `429 RATE_LIMIT_EXCEEDED` + `Retry-After`) BEFORE running `scrypt`.
  - Request body (`.strict()`): `{ current_password (1..128), new_password (12..128) }`.
  - If `new_password === current_password`: reject with **`422 SAME_PASSWORD_FORBIDDEN`** (checked before KDF so no KDF CPU is wasted and no password oracle is created).
  - Verify `current_password` against `users.password_hash` via `crypto.scrypt` (`N=65536, r=8, p=1, keylen=64, maxmem=128 MiB`) + `crypto.timingSafeEqual`. On mismatch, return **`401 INVALID_CREDENTIALS`**.
  - Hash `new_password` with a fresh 16-byte cryptographic salt.
  - Inside ONE `withTransaction`:
    1. `UPDATE public.users SET password_hash = $1, token_version = token_version + 1, updated_at = now() WHERE id = $2 RETURNING token_version`.
    2. `INSERT INTO public.security_audit_logs (user_id, action, ip_hash) VALUES ($1, 'PASSWORD_CHANGED', $2)`.
  - Mint and return a fresh HS256 JWT carrying the newly incremented `ver: newTokenVersion` (`200 OK`, `{ access_token, token_type: 'Bearer', expires_in }`).
- **BR-406 (Server-Side Logout Revocation):**
  - `POST /api/v1/auth/logout` MUST execute behind `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter`.
  - Inside ONE `withTransaction`:
    1. `UPDATE public.users SET token_version = token_version + 1, updated_at = now() WHERE id = $1`.
    2. `INSERT INTO public.security_audit_logs (user_id, action, ip_hash) VALUES ($1, 'LOGOUT', $2)`.
  - Returns `200 OK` `{ "logged_out": true }`. Any subsequent request using the old Bearer JWT MUST fail with `401 UNAUTHORIZED`.

---

### 1.3 Pure Domain Math Contract — Compound Yield Simulator (`src/domain/simulator.ts`)

> **Contract Lock:** Binding for **Agent 2 (`backend-engineer`)** and **Agent 4 (`qa-tester`)**. Zero floats, zero `Math.pow`, zero external dependencies, zero DB/clock dependencies. 100% pure `BigInt` integer math guaranteeing bit-for-bit identical results to the exact cent across all platforms.

```ts
import type { BasisPoints, Cents } from './money';

export const MIN_SIMULATOR_YEARS = 1 as const;
export const MAX_SIMULATOR_YEARS = 50 as const;
export const MAX_ANNUAL_RATE_BPS = 10_000 as const;
export const MAX_INITIAL_BALANCE_CENTS = 10_000_000_000_000 as const; // R$ 100 billion
export const MAX_MONTHLY_CONTRIBUTION_CENTS = 10_000_000_000 as const; // R$ 100 million/month

export type SimulatorErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_INITIAL_BALANCE'
  | 'INVALID_MONTHLY_CONTRIBUTION'
  | 'INVALID_YEARS'
  | 'INVALID_ANNUAL_RATE_BPS'
  | 'PROJECTION_OVERFLOW';

export class SimulatorError extends Error {
  public readonly code: SimulatorErrorCode;

  constructor(code: SimulatorErrorCode, message: string) {
    super(message);
    this.name = 'SimulatorError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface CompoundYieldInput {
  /** Starting principal in non-negative safe-integer cents (0..10_000_000_000_000). */
  initialBalanceCents: Cents;
  /** Recurring monthly deposit in non-negative safe-integer cents (0..10_000_000_000). */
  monthlyContributionCents: Cents;
  /** Investment horizon in whole years (safe integer in 1..50). */
  years: number;
  /** Nominal annual yield rate in basis points (safe integer in 0..10_000, e.g., 1200 = 12.00% a.a.). */
  annualRateBps: BasisPoints;
}

export interface YearlyYieldPoint {
  /** 1-based year index (1..years). */
  year: number;
  /** Cumulative monthly contributions deposited through end of this year (excludes initial balance). */
  contributedCents: Cents;
  /** Cumulative compound yield accrued through end of this year. */
  yieldCents: Cents;
  /** Ending balance at end of this year: initialBalanceCents + contributedCents + yieldCents. */
  endingBalanceCents: Cents;
}

export interface CompoundYieldResult {
  initialBalanceCents: Cents;
  totalContributedCents: Cents;
  totalYieldCents: Cents;
  finalBalanceCents: Cents;
  yearlySeries: YearlyYieldPoint[];
}

/**
 * Simulates monthly compound yield using 100% pure BigInt integer arithmetic (zero floats).
 *
 * Exact Monthly Compounding Formula (Ordinary Annuity / End-of-Month Deposit):
 *   Let monthlyDenominator = 120_000n  (= 10_000 bps * 12 months)
 *   Let halfRound          =  60_000n  (= monthlyDenominator / 2n, exact half-up rounding)
 *
 *   Initialize:
 *     balance              = BigInt(initialBalanceCents)
 *     cumulativeContributed = 0n
 *     cumulativeYield       = 0n
 *
 *   For year = 1 .. years:
 *     For month = 1 .. 12:
 *       monthYield            = (balance * BigInt(annualRateBps) + 60_000n) / 120_000n
 *       balance               = balance + monthYield + BigInt(monthlyContributionCents)
 *       cumulativeYield       = cumulativeYield + monthYield
 *       cumulativeContributed = cumulativeContributed + BigInt(monthlyContributionCents)
 *       If balance > BigInt(Number.MAX_SAFE_INTEGER):
 *         throw new SimulatorError('PROJECTION_OVERFLOW', ...)
 *     Push {
 *       year,
 *       contributedCents: Number(cumulativeContributed),
 *       yieldCents: Number(cumulativeYield),
 *       endingBalanceCents: Number(balance),
 *     }
 *
 * Validation errors (throws SimulatorError):
 *   - !Number.isSafeInteger(initialBalanceCents)                          -> 'INVALID_INTEGER_CENTS'
 *   - initialBalanceCents < 0 || initialBalanceCents > MAX_INITIAL_BALANCE_CENTS -> 'INVALID_INITIAL_BALANCE'
 *   - !Number.isSafeInteger(monthlyContributionCents)                     -> 'INVALID_INTEGER_CENTS'
 *   - monthlyContributionCents < 0 || monthlyContributionCents > MAX_MONTHLY_CONTRIBUTION_CENTS -> 'INVALID_MONTHLY_CONTRIBUTION'
 *   - !Number.isSafeInteger(years) || years < 1 || years > 50             -> 'INVALID_YEARS'
 *   - !Number.isSafeInteger(annualRateBps) || annualRateBps < 0 || annualRateBps > 10_000 -> 'INVALID_ANNUAL_RATE_BPS'
 *   - Any monthly balance exceeds Number.MAX_SAFE_INTEGER                 -> 'PROJECTION_OVERFLOW'
 */
export function simulateCompoundYield(input: CompoundYieldInput): CompoundYieldResult;
```

**Exact Worked Reference Vectors (`src/domain/simulator.ts`):**

| Vector | Input (`initial`, `monthly`, `years`, `annualRateBps`) | Exact Expected Output |
| :--- | :--- | :--- |
| **V1 (0% Linear)** | `(100_000, 50_000, 2, 0)` | `totalContributedCents: 1_200_000`, `totalYieldCents: 0`, `finalBalanceCents: 1_300_000`; Y1: `(600_000, 0, 700_000)`, Y2: `(1_200_000, 0, 1_300_000)` |
| **V2 (12% Lump Sum, 1y)** | `(100_000, 0, 1, 1200)` | `totalContributedCents: 0`, `totalYieldCents: 12_684`, `finalBalanceCents: 112_684`; Y1: `(0, 12_684, 112_684)` |
| **V3 (12% Monthly Only, 1y)** | `(0, 10_000, 1, 1200)` | `totalContributedCents: 120_000`, `totalYieldCents: 6_825`, `finalBalanceCents: 126_825`; Y1: `(120_000, 6_825, 126_825)` |
| **V4 (12% Combined, 3y)** | `(100_000, 50_000, 3, 1200)` | `totalContributedCents: 1_800_000`, `totalYieldCents: 396_925`, `finalBalanceCents: 2_296_925`; Y1: `(600_000, 46_809, 746_809)`, Y2: `(1_200_000, 175_650, 1_475_650)`, Y3: `(1_800_000, 396_925, 2_296_925)` |
| **V5 (Zero Everything)** | `(0, 0, 5, 1200)` | `totalContributedCents: 0`, `totalYieldCents: 0`, `finalBalanceCents: 0`; 5 zero points |
| **V6 (Overflow Guard)** | `(10_000_000_000_000, 0, 50, 10_000)` | Throws `SimulatorError('PROJECTION_OVERFLOW')` (API maps to `422 PROJECTION_OVERFLOW`) |

---

## 2. Financial & Security Invariants (Executable Assertions for `qa-tester`)

| ID | Domain | Mathematical / System Assertion |
| :--- | :--- | :--- |
| **INV-401** | Simulator Zero-Rate Linear Identity | When `annualRateBps === 0`: `totalYieldCents === 0`, `totalContributedCents === monthlyContributionCents * 12 * years`, and `finalBalanceCents === initialBalanceCents + totalContributedCents`. |
| **INV-402** | Simulator Conservation Identity | For EVERY valid simulation and EVERY year `y` (`1..years`): `endingBalanceCents === initialBalanceCents + contributedCents + yieldCents`, AND `totalYieldCents === finalBalanceCents - initialBalanceCents - totalContributedCents`. |
| **INV-403** | Simulator Series Monotonicity & Terminal Equality | `yearlySeries.length === years`; for all `i > 0`: `series[i].year === series[i-1].year + 1`, `contributedCents`, `yieldCents`, and `endingBalanceCents` are monotonically non-decreasing; and `series[years - 1]` matches `totalContributedCents`, `totalYieldCents`, `finalBalanceCents`. |
| **INV-404** | Simulator Safe-Integer & Overflow Boundary | Every numeric output satisfies `Number.isSafeInteger(x) && x >= 0`. Inputs whose compounded balance exceeds `Number.MAX_SAFE_INTEGER` MUST throw `SimulatorError('PROJECTION_OVERFLOW')` (HTTP `422`), never returning `Infinity`, `NaN`, or imprecise floats. |
| **INV-405** | Instant Token Revocation on Password Change | After `PATCH /api/v1/auth/password` succeeds (`200`), `users.token_version` increases by `+1`, the **old** Bearer token immediately fails with `401 UNAUTHORIZED`, the **new** returned Bearer token succeeds on `GET /api/v1/me`, and `security_audit_logs` records `PASSWORD_CHANGED`. |
| **INV-406** | Instant Server-Side Logout Revocation | After `POST /api/v1/auth/logout` succeeds (`200 { logged_out: true }`), `users.token_version` increases by `+1`, reusing the logged-out JWT on ANY protected endpoint immediately returns `401 UNAUTHORIZED`, and `security_audit_logs` records `LOGOUT`. |
| **INV-407** | Preferences Virtual Defaults & Strict `home_modules` Permutation | A fresh user with no `user_preferences` row gets canonical defaults (`pt-BR`, `hide_values: false`, 6 ordered `home_modules`) from `GET /api/v1/me` and `GET /api/v1/me/preferences`. `PATCH /api/v1/me/preferences` persists partial updates and rejects duplicate/missing module IDs, unknown module IDs, or non-permutation `order` arrays with `400 VALIDATION_ERROR`. |
| **INV-408** | Append-Only Security Audit Integrity & Self-Only Isolation | `UPDATE` and `DELETE` on `public.security_audit_logs` fail at the PostgreSQL trigger layer (`trg_security_audit_logs_immutable`) and `qg_app` privilege layer. No user can read or modify another user's profile, preferences, or password (user identity derives strictly from verified JWT `sub`). |

---

## 3. Data Model Delta (`db/migrations/005_user_preferences_and_profile.sql`)

### 3.1 Strictly Additive ER Additions

```mermaid
erDiagram
    users ||--o| user_preferences : configures
    users ||--o{ security_audit_logs : records

    user_preferences {
        uuid user_id PK,FK
        text locale
        boolean hide_values
        jsonb home_modules
        timestamptz updated_at
    }

    security_audit_logs {
        uuid id PK
        uuid user_id FK
        text action
        char64 ip_hash
        timestamptz created_at
    }
```

### 3.2 Exact PostgreSQL 16 Migration Blueprint (`db/migrations/005_user_preferences_and_profile.sql`)

```sql
-- QG Financeiro — Wave 2 Strictly Additive Migration (User Preferences & Security Audit Logs)
-- Depends on: 001_initial_schema.sql .. 004_m3_buckets_and_goals.sql
-- Security hardening:
--   * Zero alterations to existing M0-M3 tables
--   * Append-only `security_audit_logs` protected by hardened `public.fn_prevent_ledger_mutation()`
--   * Least-privilege `qg_app`: SELECT/INSERT/UPDATE on `user_preferences`;
--     SELECT/INSERT ONLY on `security_audit_logs` (zero UPDATE/DELETE/TRUNCATE)

-- ============================================================================
-- 1. USER PREFERENCES (1-TO-1 WITH USERS — LOCALE, PRIVACY MASK, HOME LAYOUT)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_preferences (
  user_id       UUID PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  locale        TEXT NOT NULL DEFAULT 'pt-BR' CHECK (locale IN ('pt-BR', 'en-US')),
  hide_values   BOOLEAN NOT NULL DEFAULT false,
  home_modules  JSONB NOT NULL DEFAULT
    '[{"module_id":"wealth_hero","visible":true,"order":0},{"module_id":"accounts_assets","visible":true,"order":1},{"module_id":"cards_summary","visible":true,"order":2},{"module_id":"long_term_planning","visible":true,"order":3},{"module_id":"yield_simulator","visible":true,"order":4},{"module_id":"recent_activity","visible":true,"order":5}]'::jsonb
    CHECK (jsonb_typeof(home_modules) = 'array' AND jsonb_array_length(home_modules) = 6),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================================
-- 2. SECURITY AUDIT LOGS (APPEND-ONLY — HASHED IP, ZERO SECRETS/PII)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.security_audit_logs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  action      TEXT NOT NULL CHECK (
                action IN ('PROFILE_UPDATED', 'PREFERENCES_UPDATED', 'PASSWORD_CHANGED', 'LOGOUT')
              ),
  ip_hash     CHAR(64) NULL CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_security_audit_logs_user_created
  ON public.security_audit_logs (user_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_security_audit_logs_immutable ON public.security_audit_logs;

CREATE TRIGGER trg_security_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.security_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_prevent_ledger_mutation();

-- ============================================================================
-- 3. LEAST-PRIVILEGE RUNTIME GRANTS FOR `qg_app` (QG-SEC-003)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'qg_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.user_preferences TO qg_app;
    -- Append-only security audit trail: SELECT & INSERT ONLY (zero UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON TABLE public.security_audit_logs TO qg_app;
  END IF;
END
$$;
```

---

## 4. API Contract (6 Additive Wave 2 Endpoints + Profile Overlay Drawer UX)

All endpoints below require `Authorization: Bearer <access_token>` (canonical HS256 JWT + live `users.token_version` lookup), return `Cache-Control: no-store` and `Pragma: no-cache`, use strict `snake_case` JSON matching M1–M3, and enforce Zod `.strict()` schemas.

### 4.1 Endpoint Matrix

| Method | Path | Middleware & Rate Limit | Audit Action | Success Status |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/me` | `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter` | None (read) | `200 OK` |
| `PATCH` | `/api/v1/me` | `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter` | `PROFILE_UPDATED` | `200 OK` |
| `GET` | `/api/v1/me/preferences` | `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter` | None (read) | `200 OK` |
| `PATCH` | `/api/v1/me/preferences` | `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter` | `PREFERENCES_UPDATED` | `200 OK` |
| `PATCH` | `/api/v1/auth/password` | `preAuthIpRateLimiter` → `requireAuth` → **pre-KDF `passwordChangeLimiter` (`5/15m` per user + per IP)** | `PASSWORD_CHANGED` | `200 OK` |
| `POST` | `/api/v1/auth/logout` | `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter` | `LOGOUT` | `200 OK` |
| `POST` | `/api/v1/control/simulator` | `preAuthIpRateLimiter` → `requireAuth` → `apiRateLimiter` | None (pure calc) | `200 OK` |

---

### 4.2 Detailed Endpoint Contracts & JSON Examples

#### 4.2.1 `GET /api/v1/me`
- **Response `200 OK`:**
```json
{
  "user": {
    "id": "11111111-1111-4111-8111-111111111111",
    "email": "user@example.com",
    "display_name": "Primary User",
    "created_at": "2026-03-15T12:00:00.000Z"
  },
  "workspaces": [
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "name": "Personal HQ",
      "type": "PERSONAL",
      "default_currency": "BRL",
      "role": "OWNER",
      "joined_at": "2026-03-15T12:00:00.000Z"
    }
  ],
  "preferences": {
    "locale": "pt-BR",
    "hide_values": false,
    "home_modules": [
      { "module_id": "wealth_hero", "visible": true, "order": 0 },
      { "module_id": "accounts_assets", "visible": true, "order": 1 },
      { "module_id": "cards_summary", "visible": true, "order": 2 },
      { "module_id": "long_term_planning", "visible": true, "order": 3 },
      { "module_id": "yield_simulator", "visible": true, "order": 4 },
      { "module_id": "recent_activity", "visible": true, "order": 5 }
    ]
  }
}
```
- **Errors:** `401 UNAUTHORIZED`, `429 RATE_LIMIT_EXCEEDED`.

#### 4.2.2 `PATCH /api/v1/me`
- **Request (`.strict()`):**
```json
{
  "display_name": "Alex Morgan"
}
```
  *(Validation: trimmed string, length `2..80` chars.)*
- **Response `200 OK`:**
```json
{
  "user": {
    "id": "11111111-1111-4111-8111-111111111111",
    "email": "user@example.com",
    "display_name": "Alex Morgan",
    "created_at": "2026-03-15T12:00:00.000Z"
  }
}
```
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `429 RATE_LIMIT_EXCEEDED`.

#### 4.2.3 `GET /api/v1/me/preferences`
- **Response `200 OK`:**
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
  "updated_at": null
}
```
  *(Note: `updated_at` is `null` when returning defaults prior to first save, and an ISO-8601 UTC timestamp string once persisted.)*
- **Errors:** `401 UNAUTHORIZED`, `429 RATE_LIMIT_EXCEEDED`.

#### 4.2.4 `PATCH /api/v1/me/preferences`
- **Request (`.strict()`, at least 1 of `locale`, `hide_values`, `home_modules` required):**
```json
{
  "locale": "en-US",
  "hide_values": true,
  "home_modules": [
    { "module_id": "wealth_hero", "visible": true, "order": 0 },
    { "module_id": "cards_summary", "visible": true, "order": 1 },
    { "module_id": "accounts_assets", "visible": true, "order": 2 },
    { "module_id": "long_term_planning", "visible": true, "order": 3 },
    { "module_id": "yield_simulator", "visible": false, "order": 4 },
    { "module_id": "recent_activity", "visible": true, "order": 5 }
  ]
}
```
- **Response `200 OK`:**
```json
{
  "locale": "en-US",
  "hide_values": true,
  "home_modules": [
    { "module_id": "wealth_hero", "visible": true, "order": 0 },
    { "module_id": "cards_summary", "visible": true, "order": 1 },
    { "module_id": "accounts_assets", "visible": true, "order": 2 },
    { "module_id": "long_term_planning", "visible": true, "order": 3 },
    { "module_id": "yield_simulator", "visible": false, "order": 4 },
    { "module_id": "recent_activity", "visible": true, "order": 5 }
  ],
  "updated_at": "2026-03-16T10:30:00.000Z"
}
```
- **Errors:** `400 VALIDATION_ERROR` (empty body, invalid `locale`, non-boolean `hide_values`, invalid/missing/duplicate `module_id`, or non-permutation `order`), `401 UNAUTHORIZED`, `429 RATE_LIMIT_EXCEEDED`.

#### 4.2.5 `PATCH /api/v1/auth/password`
- **Rate Limit:** `5 requests / 15 minutes` per authenticated `user_id` AND per client IP (evaluated *before* `scrypt`; returns `429 RATE_LIMIT_EXCEEDED` + `Retry-After` header).
- **Request (`.strict()`):**
```json
{
  "current_password": "StrongBankingPassword#2026",
  "new_password": "RotatedBankingPassword#2027"
}
```
- **Response `200 OK`:**
```json
{
  "access_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "token_type": "Bearer",
  "expires_in": 900
}
```
- **Errors:**
  - `400 VALIDATION_ERROR` (`new_password` `< 12` or `> 128` chars, missing fields, unknown fields)
  - `401 UNAUTHORIZED` (missing/expired/revoked JWT)
  - `401 INVALID_CREDENTIALS` (`current_password` does not match stored hash)
  - `422 SAME_PASSWORD_FORBIDDEN` (`new_password === current_password`)
  - `429 RATE_LIMIT_EXCEEDED` (includes `Retry-After` header)

#### 4.2.6 `POST /api/v1/auth/logout`
- **Request:** empty body (or `{}`; rejects unexpected keys via strict schema if JSON object supplied).
- **Response `200 OK`:**
```json
{
  "logged_out": true
}
```
- **Errors:** `401 UNAUTHORIZED`, `429 RATE_LIMIT_EXCEEDED`.

#### 4.2.7 `POST /api/v1/control/simulator`
- **Request (`.strict()`):**
```json
{
  "initial_balance_cents": 100000,
  "monthly_contribution_cents": 50000,
  "years": 3,
  "annual_rate_bps": 1200
}
```
- **Response `200 OK`:**
```json
{
  "initial_balance_cents": 100000,
  "total_contributed_cents": 1800000,
  "total_yield_cents": 396925,
  "final_balance_cents": 2296925,
  "yearly_series": [
    {
      "year": 1,
      "contributed_cents": 600000,
      "yield_cents": 46809,
      "ending_balance_cents": 746809
    },
    {
      "year": 2,
      "contributed_cents": 1200000,
      "yield_cents": 175650,
      "ending_balance_cents": 1475650
    },
    {
      "year": 3,
      "contributed_cents": 1800000,
      "yield_cents": 396925,
      "ending_balance_cents": 2296925
    }
  ]
}
```
- **Errors:**
  - `400 VALIDATION_ERROR` (floats, negative cents, `initial_balance_cents > 10^13`, `monthly_contribution_cents > 10^10`, `years` outside `1..50`, `annual_rate_bps` outside `0..10_000`)
  - `401 UNAUTHORIZED`
  - `422 PROJECTION_OVERFLOW` (compounded balance exceeds `Number.MAX_SAFE_INTEGER`)
  - `429 RATE_LIMIT_EXCEEDED`

---

### 4.3 Auth, Rate-Limit & Audit Trust Boundaries (Wave 2)

| Trust Boundary | Enforcement Rule | Failure Status |
| :--- | :--- | :--- |
| **Auth Route Separation (`/api/v1/auth`)** | `/register` and `/login` remain public; **`PATCH /api/v1/auth/password`** and **`POST /api/v1/auth/logout`** MUST enforce `preAuthIpRateLimiter` → `requireAuth` (never accessible unauthenticated). | `401 UNAUTHORIZED` |
| **Self-Only Profile & Preferences** | `user_id` is ALWAYS taken from verified `req.auth.userId`; request schemas use `.strict()` rejecting any injected `user_id`, `email`, `role`, or `token_version`. | `400 VALIDATION_ERROR` |
| **Pre-KDF Password-Change Abuse** | `PATCH /api/v1/auth/password` enforces `5/15m` rate limit per `user_id` and per IP *before* calling `scrypt`, preventing authenticated KDF DoS and online current-password guessing. | `429 RATE_LIMIT_EXCEEDED` |
| **Audit Immutability & Privacy** | `security_audit_logs` stores only `ip_hash` (SHA-256), never raw IPs, tokens, or passwords; `qg_app` has `SELECT, INSERT` only and `trg_security_audit_logs_immutable` blocks `UPDATE`/`DELETE`. | DB `42501` / `check_violation` |

---

### 4.4 Profile Overlay Drawer & Topbar UX Contract (Parallel `ui-builder`)

- **Palette & Visual Identity:** Strict minimalist light banking palette (`#F9FAFC` canvas, `#FFFFFF` drawer/cards, `#E2E8F0` hairlines, `#111317` charcoal ink, `#64748B` muted ink, `#FF5500` active orange accent with `#FFF0E6` soft highlight — zero green accents).
- **Topbar Cleanup (`frontend/src/components/TopBar.tsx`):**
  - **Remove from Topbar:** standalone `Hide Values` eye toggle, standalone `Logout` button, standalone `PT | EN` segmented switcher, workspace dropdown, and `PERSONAL` / `OWNER` pills.
  - **Keep in Topbar (Minimalist):**
    - Left: QG Bank logo (`qg-logo.png`) + brand name + clean horizontal navigation tabs (`Home` / `Overview`, `Cards`, `Forecast`, `Ledger`, `Buckets & Goals`).
    - Right: **Single User Avatar Trigger Button** (initials circle, `aria-haspopup="dialog"`, `aria-expanded={isOpen}`, `aria-controls="profile-overlay-drawer"`) opening the Profile Overlay Drawer.
- **4-Block Profile Overlay Drawer (`frontend/src/components/ProfileDrawer.tsx`):**
  - Layout: Right-side drawer on desktop (`max-width: 380px`, `#FFFFFF` surface, `border-l border-[#E2E8F0]`, subtle dark backdrop), responsive full-width sheet on mobile.
  - Accessibility: Focus trap while open, `Esc` key & backdrop-click close, returns focus to Avatar trigger button on close, 100% translated labels & error messages in both `pt-BR` and `en-US` dictionaries.
  - **Block 1 — Header & Workspace Context:**
    - Avatar circle, `user.display_name`, `user.email` (hydrated via `GET /api/v1/me`).
    - Active Workspace switcher (`workspaces[]` from `GET /api/v1/me` / `AuthContext.selectWorkspace`) switching active workspace cleanly without full page reload.
  - **Block 2 — Quick Preferences (Optimistic UI + Backend Sync):**
    - **Language (`pt-BR` | `en-US`):** Orange segmented control (`#FF5500` active / `#FFF0E6` subtle). Toggling updates `I18nContext` immediately and fires `PATCH /api/v1/me/preferences` (`{ locale }`); reverts with translated toast on API failure.
    - **Hide Values (`hide_values`):** Clean toggle switch syncing `PrivacyContext` immediately and persisting via `PATCH /api/v1/me/preferences` (`{ hide_values }`); reverts with translated toast on failure.
    - **Customize Home (`home_modules`):** Expandable checklist with up/down reorder controls + visibility switches for the 6 Home modules (`wealth_hero`, `accounts_assets`, `cards_summary`, `long_term_planning`, `yield_simulator`, `recent_activity`), persisted via `PATCH /api/v1/me/preferences` (`{ home_modules }`) and applied immediately to `OverviewView`.
  - **Block 3 — Account & Security:**
    - Inline **Display Name** editor (`PATCH /api/v1/me`, `2..80` chars) updating `AuthContext` user state immediately.
    - Collapsible **Change Password** form (`PATCH /api/v1/auth/password`: current password, new password `>= 12` chars, confirm match) that seamlessly swaps the stored session `access_token` with the returned fresh token so the user stays signed in without interruption.
  - **Block 4 — Footer:**
    - Subtle **Logout / Sair** button calling `POST /api/v1/auth/logout`, clearing local session token/state, and returning to `AuthView` (even if network fails, clears local session after attempting server revocation).
- **Yield Simulator Widget (`OverviewView` module `yield_simulator` / on-demand panel):**
  - Calls `POST /api/v1/control/simulator` with `MoneyInput` (`masked={isPrivacyMasked}` honoring `hide_values`!) for `initial_balance_cents` and `monthly_contribution_cents`, sliders/inputs for `years` (`1..50`) and `annual_rate_bps` (`0,00%..100,00%`), rendering exact integer-cent projections and `yearly_series` curve.

---

## 5. Edge Cases & Failure Modes Checklist

### 5.1 Backend (`backend-engineer`)
- [ ] **Pure Simulator (`src/domain/simulator.ts`):** Implement exact `BigInt` half-up formula `(balance * BigInt(annualRateBps) + 60_000n) / 120_000n` with overflow check `> BigInt(Number.MAX_SAFE_INTEGER)` throwing `SimulatorError('PROJECTION_OVERFLOW')` (mapped to `422 PROJECTION_OVERFLOW`).
- [ ] **Auth Router Protection Split:** Ensure `PATCH /api/v1/auth/password` and `POST /api/v1/auth/logout` mount behind `preAuthIpRateLimiter` + `requireAuth` while keeping `POST /api/v1/auth/register` and `POST /api/v1/auth/login` public.
- [ ] **No `42501` Locks on Append-Only Tables:** NEVER apply `FOR UPDATE` / `FOR SHARE` to `public.security_audit_logs` (`qg_app` has `SELECT, INSERT` only). Lock `public.users` (`FOR UPDATE`) only when mutating `password_hash` / `token_version`.
- [ ] **Strict `home_modules` Validator:** Reject partial lists (`length !== 6`), duplicate `module_id`, unknown `module_id`, or duplicate `order` values with `400 VALIDATION_ERROR`; normalize persisted order by `order ASC`.
- [ ] **Demo / In-Memory Parity (`QG-SEC-027`):** Implement Wave 2 repository methods in in-memory repository (kept strictly excluded from `tsconfig.build.json` and production `dist/` CI check!) so offline API Jest suites and `dev:demo` exercise all 6 new endpoints identically to PostgreSQL.
- [ ] **Zero Breaking Changes:** Keep all M0–M3 routes (`GET /api/v1/workspaces/me`, accounts, transactions, cards, forecast, buckets, goals) and existing 340+ Jest tests 100% green.

### 5.2 UI (`ui-builder`)
- [ ] **Hydration & Sync Order:** On authenticated boot (`AuthContext`), call `GET /api/v1/me` to hydrate `user`, `workspaces`, `locale` (`I18nContext`), `hide_values` (`PrivacyContext`), and `home_modules` cleanly; gracefully fall back to defaults if `GET /api/v1/me` is unavailable.
- [ ] **Optimistic Rollback:** If `PATCH /api/v1/me/preferences` fails, revert `locale` / `hide_values` / `home_modules` to previous state and display a translated error toast.
- [ ] **Seamless Token Swap on Password Change:** On `200` from `PATCH /api/v1/auth/password`, immediately update `AuthContext` and `client.ts` with the returned `access_token` so subsequent API calls do not hit `401`.
- [ ] **Privacy Mask Parity (`QG-SEC-030`):** Yield simulator inputs and output projections MUST honor `hide_values` / `PrivacyContext`.
- [ ] **Zero XSS & Zero Demo Leaks (`QG-SEC-028`):** Zero `dangerouslySetInnerHTML`, zero `localStorage` tokens, and zero demo credentials in `frontend/dist/`.

### 5.3 QA (`qa-tester`)
- [ ] **Domain Math Suite (`simulator.ts`):** Verify all 6 worked reference vectors (V1–V6), `INV-401`–`INV-404`, floats/negatives/out-of-range inputs (`years: 0`, `51`, `annualRateBps: 10_001`, `initial > 10^13`, `monthly > 10^10`), and exact `PROJECTION_OVERFLOW` detection.
- [ ] **Profile & Preferences API Suite:** Verify `GET /api/v1/me` defaults on fresh user, `PATCH /api/v1/me` (`2..80` bounds, rejects `1`-char or unknown fields like `email`/`role`), `GET/PATCH /api/v1/me/preferences` partial updates (`locale`, `hide_values`, `home_modules`), and rejection of malformed `home_modules` permutations (`400`).
- [ ] **Password Rotation & Logout Revocation Suite:** Verify `PATCH /api/v1/auth/password` rejects wrong `current_password` (`401`), rejects same password (`422 SAME_PASSWORD_FORBIDDEN`), rotates password + invalidates old JWT (`401`) while new returned JWT works (`200`), enforces `5/15m` rate limit (`429` + `Retry-After`), and `POST /api/v1/auth/logout` immediately invalidates the JWT (`401` on replay).
- [ ] **PostgreSQL Integration Suite (`005`):** Verify `user_preferences` upsert, `security_audit_logs` records all 4 action types with 64-char `ip_hash`, and `UPDATE`/`DELETE` on `security_audit_logs` fails under both trigger and `qg_app` privileges.

### 5.4 AppSec (`appsec-auditor`)
- [ ] **Pre-KDF Password-Change Rate Limit:** Confirm `PATCH /api/v1/auth/password` triggers `429 RATE_LIMIT_EXCEEDED` after 5 requests/15m before `scrypt` runs.
- [ ] **True JWT Revocation:** Confirm neither an old pre-password-change JWT nor a post-logout JWT can access ANY protected endpoint (`/me`, `/accounts`, `/transactions`, `/cards`, `/buckets`, `/goals`).
- [ ] **Mass Assignment & Self-Only Isolation:** Fuzz `PATCH /api/v1/me` and `PATCH /api/v1/me/preferences` with `user_id`, `email`, `token_version`, `password_hash`, and `role`; confirm strict `400 VALIDATION_ERROR`.
- [ ] **Audit Log Privacy & Immutability:** Verify `security_audit_logs` contains zero raw IP addresses, zero tokens/passwords, and `qg_app` cannot `UPDATE`/`DELETE`/`TRUNCATE` audit rows.
