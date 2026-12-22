# QG Financeiro — Stage M1 Security Audit & Carry-Forward Retest

- **Document ID:** `SEC-03` (Updated with Round 2 `[RETEST]` Final Sign-Off)
- **Auditor:** Agent 5 (`appsec-auditor` — Autonomous Adversarial Gatekeeper, strictly read-only on `src/`, `db/`, Docker, CI, and `tests/`)
- **Audit Scope:** Full M1 Auth, Workspaces, Accounts, Double-Entry Ledger API, Repositories (`pg` + `in-memory`), Security Primitives (`password.ts`, `jwt.ts`, `rate-limit.ts`, `auth.ts`), Migration `002_m1_security_hardening.sql`, `docker/postgres/init-roles.sql`, and CI PostgreSQL Integration Pipeline.
- **Verified Automated Signals (Read-Only — Post-Remediation):**
  - `npm audit --json`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low across 434 packages)
  - `npm run typecheck`: **PASS** (`0` TypeScript errors)
  - `npm test`: **PASS** (`7/7` active suites, `188/188` tests passed, `0` failed; `tests/integration/pg-m1.integration.test.ts` conditionally skips without local Postgres and executes live in CI's `postgres-integration` job)

---

## 1. Stage M1 Gate Verdict

> [!TIP]
> ### **STAGE M1 GATE VERDICT: `PASS`** *(Upgraded from Round 1 `BLOCK_STAGE` after full `[RETEST]`)*
> **Stage M1 (Authentication, Workspaces, Chart of Accounts & Immutable Double-Entry Ledger) is CLEARED for Human Stage Sign-Off and GitHub push.**

- **Blocking Findings Remaining:** **0** — All 4 blocking defects (`QG-SEC-021`, `QG-SEC-022`, `QG-SEC-023`, `QG-SEC-024`) plus both non-blocking M1 items (`QG-SEC-025`, `QG-SEC-026`) were remediated by `backend-engineer` and verified **`CLOSED`** on disk with zero introduced regressions.
- **Remaining Non-Blocking Carry-Forwards (M2 / Pre-Production Only):** `QG-SEC-009` (`splitInstallments` upper bound before M2 installments API), `QG-SEC-014` (`@sha256` base-image digest pinning), `QG-SEC-015` (`.nvmrc` + SHA-pinned GitHub Actions), and `QG-SEC-016` (structured PII-redacted security audit logging + encrypted `pg_dump` backup runbook).

---

## 2. Carry-Forward Retest Matrix (Final M1 Status)

| ID | Prior Severity | Final M1 Status | Verified File & Line Evidence |
| :--- | :--- | :--- | :--- |
| **`QG-SEC-004`** | HIGH | **`CLOSED`** | User-scoped idempotency `(workspace_id, owner_user_id, idempotency_key)` enforced across `db/migrations/001_initial_schema.sql:99,414`, `src/repositories/pg-m1-repository.ts:207-237,833-842`, and `src/repositories/in-memory-m1-repository.ts:104-108`. |
| **`QG-SEC-005`** | HIGH | **`CLOSED`** | Self-hosted registration gate defaults `ALLOW_PUBLIC_REGISTRATION=false` in `production` (`src/config/env.ts:353-354`), serialized by `pg_advisory_xact_lock(714_202_602)` (`pg-m1-repository.ts:273-286`) + pre-KDF `hasAnyUser()` check (`src/routes/auth.ts:90-99`). Short-circuiting, SHA-256-hashed bounded-memory rate limiters now protect `/register`, `/login` (`QG-SEC-021`), and pre-auth `/api/v1/*` (`QG-SEC-022`). |
| **`QG-SEC-007`** | HIGH | **`CLOSED`** | Deterministic `ORDER BY id ASC FOR UPDATE` account locking (`pg-m1-repository.ts:680-693`), `FOR UPDATE` target transaction locking (`:759-771`), post-lock idempotency re-checks (`:698-706, 775-783` — closing `QG-SEC-024`), and `25P02`-safe `INSERT ... ON CONFLICT DO NOTHING` (`:833-869`). |
| **`QG-SEC-008`** | MEDIUM | **`CLOSED`** | `crypto.scrypt` (`N=65536, r=8, p=1, keylen=64, maxmem=128 MiB`, 256 MiB hard cap + concurrency semaphore — `QG-SEC-025`), `verifyDummyPassword` timing equalization (`src/security/password.ts:207-212`), HS256-pinned canonical 43-char base64url JWT verification + `nbf`/UUID `sub` validation (`src/security/jwt.ts:114-193` — `QG-SEC-026`), live `users.token_version` lookup (`src/middleware/auth.ts:68-71`), and unified `[60, 3600]s` `JWT_ACCESS_TTL` parsing (`src/config/env.ts:79-94, 206-231` — `QG-SEC-023`). |
| **`QG-SEC-009`** | MEDIUM | **`PARTIAL`** *(M1 Closed; M2 Carry-Forward)* | M1 completely closed: $O(N)$ `trg_ledger_transactions_balanced` (`2..50` entries), Zod `entries.length` `2..50` (`src/routes/transactions.ts:41-43`), per-entry `Math.abs(amount_cents) <= 10^13` (`:13,26-29`), and `1970-01-01..2100-12-31` date bounds (`src/http/validation.ts:50-54`). Non-blocking M2 carry-forward: enforce `installmentCount <= 120` before invoking `splitInstallments` in M2. |
| **`QG-SEC-017`** | MEDIUM | **`CLOSED`** | `db/migrations/002_m1_security_hardening.sql:11-257` pins `SET search_path = pg_catalog, public` and fully schema-qualifies all `public.*` table references across all 6 PL/pgSQL trigger functions. |
| **`QG-SEC-018`** | MEDIUM | **`CLOSED`** | `db/migrations/002_m1_security_hardening.sql:33,62-72` unconditionally sets `NEW.created_xid := pg_current_xact_id()` and enforces exact visibility parity (`NEW.visibility <> v_target.visibility`), mirrored in `pg-m1-repository.ts:817-823` and `in-memory-m1-repository.ts:579-585`. |
| **`QG-SEC-019`** | LOW | **`CLOSED`** | `docker/postgres/init-roles.sql:12` defaults `app_password` to `''` (fails closed via `RAISE EXCEPTION` if `QG_APP_PASSWORD` is unset); `src/config/env.ts:252-261` and `src/db/migrate.ts:55-68` enforce valid PostgreSQL URL and reject placeholder credentials on `DATABASE_MIGRATION_URL` in `production`. |
| **`QG-SEC-020`** | LOW | **`CLOSED`** | `db/migrations/002_m1_security_hardening.sql:228-274` guards `accounts` updates across `type, visibility, owner_user_id` (blocking credit-card conflicts and any post-entry visibility/owner drift) and adds `chk_installment_plans_purchase_date` (`1970-01-01..2100-12-31`). |

---

## 3. Retest Addendum — Verification of M1 Remediations (`QG-SEC-021` through `QG-SEC-026`)

### Verified Clean Baseline Surfaces (Round 1 + Round 2)
- **SQL Injection & Dynamic Queries:** Zero SQLi in `pg-m1-repository.ts` and `migrate.ts` (all user inputs bound via `$N`; `WHERE` predicates are hardcoded literals).
- **BOLA / IDOR, RBAC & Mass Assignment:** Strict Zod `.strict()` schemas on every route; server-derived `ownerUserId`; live `ACTIVE` membership verification (`404` concealment); `VIEWER` write block (`403`); strict `(visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $user))` across every account, balance, transaction, and reversal path.
- **Least-Privilege DB & CI Hygiene:** `qg_app` keeps `SELECT, INSERT` only on ledger tables and zero privileges on `schema_migrations`; CI `postgres-integration` uses ephemeral test credentials and `permissions: { contents: read }`.

### Finding-by-Finding Retest Verification

#### `QG-SEC-021` [HIGH — Previously Blocking] → **`CLOSED`**
- **Verified Locations:** `src/middleware/rate-limit.ts:46-90, 149-170`; `src/routes/auth.ts:62-81`
- **Verified Remediation:**
  1. **Immediate Short-Circuiting (`rate-limit.ts:151-169`):** `createRateLimitMiddleware` immediately emits `429 RATE_LIMIT_EXCEEDED` with `Retry-After` and returns on the first rejected limiter. When `loginIp` rejects, `loginEmail.consume()` is never invoked — closing both single-IP victim lockout and downstream bucket pollution.
  2. **Bounded & SHA-256-Hashed Keys (`rate-limit.ts:46-52`, `auth.ts:74-78`):** `loginLimiter` skips `rawEmail` strings longer than `254` chars (leaving schema validation to return `400`), and `SlidingWindowRateLimiter` slices raw keys to `512` chars and hashes them with SHA-256 into fixed 64-hex-char `Map` keys — eliminating heap-exhaustion OOM vectors.
  3. **Fail-Closed Capacity Saturation (`rate-limit.ts:76-87`):** When `hits.size >= maxKeys`, only genuinely expired entries are swept (`evictExpired`); if capacity remains full, new keys fail closed with `429` rather than FIFO-evicting active blocked buckets.

#### `QG-SEC-022` [HIGH — Previously Blocking] → **`CLOSED`**
- **Verified Locations:** `src/app.ts:96-135`; `src/middleware/rate-limit.ts:14, 29`
- **Verified Remediation:** A shared IP-scoped `preAuthIpRateLimiter` (`DEFAULT_RATE_LIMITS.preAuthIp = 240 req / 60s`) is now mounted *before* `requireAuth` on `/api/v1/workspaces`, `/api/v1/accounts`, and `/api/v1/transactions`, while retaining the stricter per-user `apiRateLimiter` (`120 req / 60s`) *after* `requireAuth`. Revoked-JWT and unauthenticated floods now terminate with `429` before touching `authRepo.findUserAuthStateById()` or the `max: 10` PostgreSQL pool.

#### `QG-SEC-023` [MEDIUM — Previously Blocking] → **`CLOSED`**
- **Verified Locations:** `src/config/env.ts:10-14, 79-94, 179-231, 333-345`; `.env.example:32-33`; `src/routes/auth.ts:116, 169`
- **Verified Remediation:** `parseJwtTtlToSeconds()` parses `<n><s|m|h|d>` or integer seconds with strict `[60, 3600]` bounds enforced in `rawEnvSchema.superRefine()`. `loadEnv()` derives `JWT_ACCESS_TTL_SECONDS` directly from `JWT_ACCESS_TTL` when `JWT_ACCESS_TTL_SECONDS` is omitted, and fails closed with a Zod validation error if both are supplied with conflicting values. `.env.example` now documents `JWT_ACCESS_TTL=15m` as the single clear knob.

#### `QG-SEC-024` [MEDIUM — Previously Blocking] → **`CLOSED`**
- **Verified Locations:** `src/repositories/pg-m1-repository.ts:696-706, 775-783`
- **Verified Remediation:** `createLedgerTransaction()` now re-runs `findExistingIdempotentTransaction()` immediately after acquiring deterministic Step 3 `accounts` locks (`ORDER BY id ASC FOR UPDATE`) AND immediately after acquiring Step 4 target transaction lock (`FOR UPDATE`) — strictly before evaluating `existingReversalRes` or archived-account drift. Concurrent identical reversal retries deterministically return `{ transaction, replayed: true }` (`200 OK`, `Idempotency-Replayed: true`), while distinct-key concurrent reversals still cleanly return `409 TRANSACTION_ALREADY_REVERSED`, preserving deadlock-free lock ordering.

#### `QG-SEC-025` [MEDIUM — Non-Blocking] → **`CLOSED`**
- **Verified Locations:** `src/security/password.ts:9-17, 36-87, 120-149, 185-204`
- **Verified Remediation:** `parseStoredScryptHash()` now enforces `MAX_SCRYPT_N = 131_072`, `MAX_SCRYPT_R = 16`, `MAX_SCRYPT_P = 4`, `128 * N * r < MAX_SCRYPT_MAXMEM (256 MiB)`, bounded hex salt/hash lengths, and clamps `maxmem` strictly to `<= 256 MiB`. A leak-free concurrency semaphore (`MAX_CONCURRENT_SCRYPT = 4`, `MAX_QUEUED_SCRYPT = 32`, `503 SERVICE_BUSY` overflow) protects the libuv threadpool and container RSS from parallel KDF bursts.

#### `QG-SEC-026` [LOW — Non-Blocking] → **`CLOSED`**
- **Verified Locations:** `src/security/jwt.ts:39-40, 114-193`
- **Verified Remediation:** `verifyAccessToken()` enforces `CANONICAL_HS256_SIG_REGEX` (`^[A-Za-z0-9_-]{43}$`) and compares the canonical 43-char base64url ASCII digest with `crypto.timingSafeEqual` (eliminating 2-bit trailing malleability), rejects non-UUID `sub` claims with `401` before hitting PostgreSQL, and rejects malformed or future `nbf` claims (`nbf > now + 60s`).

---

## 4. Structured JSON Verdict Block (Coordinator & Human Reviewer Handoff)

```json
{
  "audit_id": "QG-APPSEC-M1-RETEST-004",
  "stage": "M1_AUTH_WORKSPACES_LEDGER",
  "verdict": "PASS",
  "blocking_findings": [],
  "verification_signals": {
    "npm_audit_vulnerabilities": {
      "critical": 0,
      "high": 0,
      "moderate": 0,
      "low": 0
    },
    "typecheck": "PASS",
    "jest_suites_passed": 7,
    "jest_suites_skipped": 1,
    "jest_tests_passed": 188,
    "jest_tests_failed": 0,
    "pg_integration_suite": "tests/integration/pg-m1.integration.test.ts (runs live in CI postgres-integration job)"
  },
  "carry_forward_retest_matrix": [
    { "id": "QG-SEC-004", "severity": "HIGH", "status": "CLOSED" },
    { "id": "QG-SEC-005", "severity": "HIGH", "status": "CLOSED" },
    { "id": "QG-SEC-007", "severity": "HIGH", "status": "CLOSED" },
    { "id": "QG-SEC-008", "severity": "MEDIUM", "status": "CLOSED" },
    { "id": "QG-SEC-009", "severity": "MEDIUM", "status": "PARTIAL", "note": "M1 closed; splitInstallments upper bound carries to M2" },
    { "id": "QG-SEC-017", "severity": "MEDIUM", "status": "CLOSED" },
    { "id": "QG-SEC-018", "severity": "MEDIUM", "status": "CLOSED" },
    { "id": "QG-SEC-019", "severity": "LOW", "status": "CLOSED" },
    { "id": "QG-SEC-020", "severity": "LOW", "status": "CLOSED" }
  ],
  "m1_retest_verification": [
    {
      "id": "QG-SEC-021",
      "severity": "HIGH",
      "cwe": "CWE-770",
      "status": "CLOSED",
      "verified_at": "src/middleware/rate-limit.ts:46-90,149-170; src/routes/auth.ts:62-81"
    },
    {
      "id": "QG-SEC-022",
      "severity": "HIGH",
      "cwe": "CWE-770",
      "status": "CLOSED",
      "verified_at": "src/app.ts:96-135; src/middleware/rate-limit.ts:14,29"
    },
    {
      "id": "QG-SEC-023",
      "severity": "MEDIUM",
      "cwe": "CWE-613",
      "status": "CLOSED",
      "verified_at": "src/config/env.ts:79-94,206-231,333-345; .env.example:32-33"
    },
    {
      "id": "QG-SEC-024",
      "severity": "MEDIUM",
      "cwe": "CWE-362",
      "status": "CLOSED",
      "verified_at": "src/repositories/pg-m1-repository.ts:696-706,775-783"
    },
    {
      "id": "QG-SEC-025",
      "severity": "MEDIUM",
      "cwe": "CWE-770",
      "status": "CLOSED",
      "verified_at": "src/security/password.ts:9-17,36-87,120-149,185-204"
    },
    {
      "id": "QG-SEC-026",
      "severity": "LOW",
      "cwe": "CWE-347",
      "status": "CLOSED",
      "verified_at": "src/security/jwt.ts:39-40,114-193"
    }
  ],
  "deferred_m2_or_pre_prod_polish": [
    "QG-SEC-009 (M2 splitInstallments API/domain <=120 cap)",
    "QG-SEC-014 (Pre-prod @sha256 base-image digest pinning)",
    "QG-SEC-015 (Pre-prod .nvmrc & SHA-pinned CI Actions)",
    "QG-SEC-016 (Pre-prod structured PII-redacted audit logs & encrypted pg_dump runbook)"
  ]
}
```

---

## 5. Human Security Sign-Off Summary (60-Second Review)

- **Gate Decision (`PASS`):** All **4 blocking M1 findings** (`QG-SEC-021`..`024`) and both non-blocking M1 items (`QG-SEC-025`, `026`) are verified **`CLOSED`** with zero regressions. `npm audit` has **0** vulnerabilities, `typecheck` passes, and all `188` active Jest tests (including M1 Auth, Workspaces, Accounts, BOLA, and Double-Entry Ledger suites) pass cleanly.
- **Auth & Rate-Limiting Hardened End-to-End:** Layered rate limiters short-circuit immediately on rejection, bound and SHA-256-hash keys (`<=512` chars, fail-closed at capacity), throttle unauthenticated/revoked-JWT bursts *before* `requireAuth` touches PostgreSQL, enforce `ALLOW_PUBLIC_REGISTRATION=false` by default in production with serialized bootstrap locking, unify `JWT_ACCESS_TTL` (`60..3600s`), pin canonical HS256 JWTs with live `token_version` revocation + `nbf`/UUID checks, and protect `scrypt` (`N=65536`, `<=256 MiB` cap) with a 4-slot concurrency semaphore.
- **Ledger Integrity & Household Privacy Verified:** Zero SQL injection, strict `FAMILY`/`PRIVATE` stealth-`404` isolation and `VIEWER` write blocks across all routes, least-privilege `qg_app` DB role, hardened `search_path`/sealed-`created_xid`/reversal-parity triggers (`002_m1_security_hardening.sql`), and deadlock-free row locking with post-lock idempotency re-checks so concurrent identical regular and reversal retries deterministically replay `200 OK`.
- **Safe to Sign Off & Push:** Stage M1 is ready for Human Sign-Off and GitHub push (where CI's `postgres-integration` job will also exercise `tests/integration/pg-m1.integration.test.ts` live against PostgreSQL 16 as `qg_app`). Only M2/pre-production polish items (`QG-SEC-009` M2 installment cap, image/action SHA pins, redacted audit logs & backup runbook) remain for later milestones.
