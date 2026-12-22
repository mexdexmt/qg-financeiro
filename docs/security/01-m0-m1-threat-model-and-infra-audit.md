# QG Financeiro — STRIDE Threat Model & M0/M1 Infrastructure + Spec AppSec Audit

- **Document ID:** `SEC-01`
- **Auditor:** Agent 5 (`appsec-auditor` — Hybrid Adversarial Mode)
- **Audit Scope:**
  - Canonical Spec: `docs/specs/01-foundation-and-ledger-spec.md` (M0, M1, and M2-ready schemas)
  - M0 Source Files: `src/app.ts`, `src/server.ts`, `src/config/env.ts`, `src/db/pool.ts`, `src/routes/health.ts`
  - M0 Infra, Build & CI: `Dockerfile`, `docker-compose.yml`, `.env.example`, `.gitignore`, `.github/workflows/ci.yml`, `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.build.json`
- **Audit Mode:** Read-only inspection; directional mitigations and QA regression handoffs only (no production code modifications, no spoiled patches).
- **Compliance & Privacy Context:** Personal & Family Financial HQ (`BRL` default, household multi-member model). Ledger descriptions, balances, counterparties, and credit card histories constitute high-sensitivity financial PII (subject to data-minimization and privacy-by-design expectations such as Brazil's LGPD when self-hosted for household members).

---

## Executive Summary

QG Financeiro's M0 foundation and Specification 01 establish strong financial-engineering primitives early: loopback-only PostgreSQL port bindings (`127.0.0.1`), a multi-stage non-root `Dockerfile` (`USER node`), least-privilege CI `GITHUB_TOKEN` (`contents: read`), `helmet()` + `100kb` JSON body limits, composite cross-workspace foreign keys, append-only ledger triggers, and live database RBAC verification.

However, this audit identified **16 actionable security & privacy findings** (**7 High**, **7 Medium**, **2 Low**) that must be resolved before exposing M1 authentication, workspaces, and double-entry ledger routes:

- **Immediate M0 Dependency & Config Blockers:** `npm audit` flags a **High-severity DoS vulnerability in direct dependency `zod`** (`GHSA-mrhx-c7xc-m3w5`, CWE-770, CVSS 7.5); `src/config/env.ts` silently falls back to hardcoded local dev `DATABASE_URL` credentials even in `production`; `src/server.ts` binds to all interfaces (`0.0.0.0`/`::`) while logging `127.0.0.1`; and `package.json` mixes Express v4 (`^4.21.2`) with `@types/express` v5 (`^5.0.0`), masking unhandled async route rejections.
- **Database Privilege & Ledger Integrity Gaps:** `docker-compose.yml` configures the app to connect as the `POSTGRES_USER` **superuser**, which can bypass append-only ledger triggers and future Row-Level Security (RLS). Additionally, the Spec 01 DDL leaves visibility consistency, single-currency integrity, zero-entry orphan transactions, and reversal-of-reversal chains unenforced at the database layer.
- **Family-Workspace Privacy & Concurrency Risks:** Scoping `ledger_transactions.idempotency_key` only to `(workspace_id, idempotency_key)` creates a cross-member collision oracle and potential `PRIVATE` transaction replay hazard in `FAMILY` workspaces. Concurrently posted transfers, card statement payments, and account archival flows lack explicit row-locking (`SELECT ... FOR UPDATE` / `FOR SHARE`) guidance against TOCTOU race conditions.

### Verified Positive Controls Observed in M0 & Spec 01

| Control | Location | Verification |
| :--- | :--- | :--- |
| Loopback-only DB ports | `docker-compose.yml` | Both `postgres` (`127.0.0.1:5432`) and `postgres_test` (`127.0.0.1:5433`) prevent LAN exposure. |
| Multi-stage non-root container | `Dockerfile` | Final `runner` stage switches to `USER node` and installs `--omit=dev`. |
| Baseline HTTP hardening | `src/app.ts` | Disables `x-powered-by`, enables `helmet()`, limits JSON payloads to `100kb`. |
| Least-privilege CI token | `.github/workflows/ci.yml` | Declares `permissions: { contents: read }`. |
| Composite tenant FKs & triggers | `docs/specs/01-foundation-and-ledger-spec.md` | Enforces `(id, workspace_id)` FKs, `DEFERRABLE` zero-sum trigger, and append-only triggers. |
| Live DB RBAC & `404` BOLA concealment | `docs/specs/01-foundation-and-ledger-spec.md` | Avoids stale JWT role claims and conceals existence of cross-workspace or other users' `PRIVATE` objects. |

---

## 1. STRIDE Threat Model (Individual & Family Financial HQ)

### 1.1 Architecture & Trust Boundaries

```mermaid
flowchart LR
    U["Household User / Browser (Untrusted Client)"]
    RP["Reverse Proxy / TLS Terminator (Nginx/Caddy — Boundary 1)"]
    API["QG Financeiro Express API Container (Boundary 2: AuthN, RBAC, Validation)"]
    DOM["Pure Domain Math (money.ts, billing-cycle.ts)"]
    PG["PostgreSQL 16 (Boundary 3: ACID, Composite FKs, Triggers, Least-Priv Role)"]
    BKP["Encrypted Off-Host Backup Storage (Boundary 4: At-Rest Confidentiality)"]

    U -->|"HTTPS + Bearer JWT + Idempotency-Key"| RP
    RP -->|"HTTP (Loopback / Internal Net) + X-Forwarded-For"| API
    API -->|"In-process Pure Math"| DOM
    API -->|"Parameterized SQL (TLS / Loopback)"| PG
    PG -->|"pg_dump | age/gpg Encrypted Archive"| BKP
```

**Core Protected Assets:**
1. **Authentication Credentials & Session Material:** Password hashes (`users.password_hash`), `JWT_SECRET`, Bearer tokens, and PostgreSQL credentials.
2. **Financial Integrity (Ledger Truth):** Append-only `ledger_transactions`, zero-sum `ledger_entries`, installment schedules, and basis-point allocation rules.
3. **Household Privacy Boundaries:** Strict separation across `workspace_id` tenants and strict isolation of `PRIVATE` accounts/transactions from other members (including `FAMILY` `OWNER`s).
4. **Availability & Financial Accuracy:** Protection against brute-force CPU/RAM exhaustion, DB pool starvation, and concurrent double-spend/overpayment anomalies.

### 1.2 STRIDE Threat Matrix

| Category | Target Surface | Concrete FinTech Threat Scenario | Spec / M0 Coverage Status | Primary Finding IDs |
| :--- | :--- | :--- | :--- | :--- |
| **S — Spoofing** | Auth / JWT / Reverse Proxy | Attacker forges JWTs using weak/default `JWT_SECRET`, exploits unpinned JWT `alg` validation, replays a stolen Bearer token after password reset/logout, or spoofs `X-Forwarded-For` to bypass IP rate limits on `/login`. | **Partial** — Short TTL (`15m`) planned, but secret validation, algorithm pinning, revocation, `trust proxy`, and rate limiting are missing. | `QG-SEC-002`, `QG-SEC-005`, `QG-SEC-008`, `QG-SEC-012` |
| **T — Tampering** | Double-Entry Ledger / DB Role / Business Math | Compromised app or malicious caller tampers with posted `ledger_entries` (using `SUPERUSER` privileges to disable triggers), submits mixed-currency entries that sum to `0` numerically (`+100 USD` / `-100 BRL`), posts orphan `0`-entry transactions, chains reversals-of-reversals, or injects negative amounts / sign-flips in M2 installment or payment flows. | **Partial** — Immutability and zero-sum triggers exist in spec, but DB role is `SUPERUSER` and currency/orphan/visibility/reversal-chain DB checks are absent. | `QG-SEC-003`, `QG-SEC-006`, `QG-SEC-007`, `QG-SEC-009` |
| **R — Repudiation** | Household Actions / Reversals / Auth Events | In a shared `FAMILY` workspace, a `PARTNER` posts or reverses a large `SHARED` transaction or an `OWNER` modifies membership/visibility, and there is no tamper-evident structured security audit log attributing actor, IP, request ID, timestamp, and action. | **Gap** — `owner_user_id` is stored on ledger rows, but no structured security audit trail or auth event logging exists. | `QG-SEC-016` |
| **I — Information Disclosure** | Multi-Tenant BOLA, `PRIVATE` Visibility, Errors, Backups, LAN Exposure | A `FAMILY` member collides on `Idempotency-Key` to probe or replay another member's `PRIVATE` transaction; `app.listen(PORT)` exposes unencrypted HTTP on the LAN while logging `127.0.0.1`; non-production error handler echoes SQL error details; browser/proxy caches sensitive balance responses; unencrypted `pg_dump` or bank CSV/OFX files leak to disk/git; `.js.map` files ship in production container. | **Partial** — Spec uses `404` concealment for BOLA, but idempotency key scope, bind address, `Cache-Control`, `.dockerignore`, and backup encryption have gaps. | `QG-SEC-004`, `QG-SEC-010`, `QG-SEC-012`, `QG-SEC-014`, `QG-SEC-016` |
| **D — Denial of Service** | Zod Parser, KDF, DB Triggers, Pool, Express Async | Attacker exploits `zod` `GHSA-mrhx-c7xc-m3w5` memory exhaustion; sends 1,500+ ledger entries in one `100kb` JSON body causing $O(N^2)$ `FOR EACH ROW` trigger scans; triggers unbounded `splitInstallments` memory allocation; floods unthrottled `/login` (scrypt/Argon2id RAM/CPU spike); exhausts `pg` pool via missing `statement_timeout`; triggers unhandled `pool` `'error'` event or Express v4 async rejection crash; or inflates balances past `MAX_SAFE_INTEGER` to permanently break balance reads. | **Gap** — Only `100kb` JSON limit and `connectionTimeoutMillis` exist today; critical DoS vectors remain open. | `QG-SEC-001`, `QG-SEC-005`, `QG-SEC-009`, `QG-SEC-011`, `QG-SEC-013` |
| **E — Elevation of Privilege** | Household RBAC, Mass Assignment, Container Runtime | `VIEWER` attempts write endpoints (`POST /accounts`, `POST /transactions`); `PARTNER` attempts mass assignment (`owner_user_id`, `role`, `workspace_id`) or posts a `SHARED` transaction debiting another member's `PRIVATE` account; unauthenticated internet actor registers on an open self-hosted instance; compromised container exploits default Linux capabilities or DB `SUPERUSER`. | **Partial** — Spec defines strict Zod & live DB RBAC, but DB-level visibility constraints, registration gating, and container hardening are missing. | `QG-SEC-003`, `QG-SEC-005`, `QG-SEC-006`, `QG-SEC-014` |

### 1.3 Domain-Specific Threat Deep Dives

1. **Workspace & Household BOLA / `PRIVATE` Isolation:**
   In a `FAMILY` workspace, threat actors are not only external attackers — privacy isolation MUST hold between trusted-but-separate household members (e.g., an `OWNER` must never view or debit a `PARTNER`'s `PRIVATE` account, and a `VIEWER` must never mutate `SHARED` state). Every repository method must bind `(workspace_id, auth.userId, visibility)` explicitly, backed by DB-level guards and `(workspace_id, owner_user_id, idempotency_key)` scoping.
2. **Negative-Amount, Sign-Flip, & Installment Math Abuse:**
   Raw double-entry ledger entries intentionally accept signed integers (`+` debit / `-` credit), which makes M2 higher-level domain endpoints (credit card charges, statement payments, transfers, installment creation, bucket allocations) acutely vulnerable if they accept negative totals, `0` or negative installment counts, oversized installment counts (e.g., `10_000_000` installments causing OOM in `splitInstallments`), non-integer floats, or out-of-range `BIGINT` values that break `Number.isSafeInteger` on subsequent balance aggregation.
3. **TOCTOU Race Conditions (Double-Spend, Overpayment, Archival):**
   Under PostgreSQL's default `READ COMMITTED` isolation level, read-then-write sequences (checking an account balance before a transfer, verifying `paid_cents < total_cents` before recording a credit card statement payment, verifying `is_archived = false` before inserting `ledger_entries`) are vulnerable to parallel-request races unless target parent rows are locked in a deterministic `ORDER BY id` order (`FOR UPDATE` / `FOR SHARE`) or executed under `SERIALIZABLE` isolation with retry on SQLSTATE `40001`.
4. **Self-Hosted Data Privacy & Encrypted Backup Lifecycle:**
   Self-hosted deployments concentrate years of family financial telemetry on a single host. Defense-in-depth requires loopback/TLS-only exposure, dedicated non-superuser DB roles, PII redaction in logs, strict `.gitignore` coverage for ad-hoc exports/keys, and **client-side encrypted backups** (`age` or `gpg` public-key encryption piped directly from `pg_dump --format=custom`, `chmod 600`, with offline recovery key storage and periodic restore tests into `postgres_test`).

---

## 2. M0 Code, Infrastructure, CI & Spec Audit Findings

### 2.1 Dependency, Runtime & CI Supply-Chain Findings

#### `QG-SEC-001` [HIGH] — High-Severity Memory Exhaustion Vulnerability in `zod` & Missing CI SCA Gate
- **Locations:** `package.json:24`, `package-lock.json`, `.github/workflows/ci.yml:11-26`
- **CWE / OWASP:** `CWE-770` (Allocation of Resources Without Limits or Throttling) / OWASP API4:2023 (Unrestricted Resource Consumption) & A06:2021 (Vulnerable and Outdated Components)
- **Observed Evidence:** Running `npm audit` against the current `package-lock.json` reports **1 High** vulnerability in direct production dependency `zod` (`^3.24.1`, affected `<4.6.6`): `GHSA-mrhx-c7xc-m3w5` — *"Zod can exhaust memory while validating oversized constrained collections"* (CVSS `7.5`). Because `zod` validates every incoming M1 JSON request (including `entries` arrays on `POST /api/v1/transactions` and auth payloads), untrusted inputs can amplify memory consumption. Meanwhile, `.github/workflows/ci.yml` executes `typecheck`, `build`, and `test:smoke` without any dependency audit step (`npm audit`).
- **Directional Mitigation Hint:** Upgrade `zod` to a patched release (`>=4.6.7`, accounting for Zod v4 schema migration notes) or enforce tight upstream collection-length caps before schema parsing while upgrading; add an automated SCA gate (`npm audit --omit=dev --audit-level=high`) and Dependabot/Renovate alerts in CI.

#### `QG-SEC-011` [MEDIUM] — Express v4 Runtime Paired with `@types/express` v5 Masks Unhandled Async Rejections
- **Locations:** `package.json:21` (`"express": "^4.21.2"`), `package.json:28` (`"@types/express": "^5.0.0"`)
- **CWE / OWASP:** `CWE-755` (Improper Handling of Exceptional Conditions) / OWASP A05:2021
- **Observed Evidence:** Express v4 does **not** automatically forward rejected `Promise`s from `async` route handlers to the Express error middleware, whereas Express v5 does. Because `@types/express` is pinned to `^5.0.0`, TypeScript (`tsc --noEmit`) will silently accept `async (req, res) => { ... }` handlers in M1 routes without warning. Any thrown PostgreSQL or domain error inside an unwrapped `async` handler will result in an unhandled promise rejection (crashing Node 22+ or hanging client sockets until timeout).
- **Directional Mitigation Hint:** Align `@types/express` to `^4.17.21` (matching `express@^4.21.2`) and standardize an explicit `asyncHandler` wrapper across all routes — OR migrate runtime cleanly to Express v5 after verifying compatibility with `helmet`, `cors`, and middleware.

#### `QG-SEC-015` [LOW] — Node.js Version Parity Drift & Unpinned GitHub Actions
- **Locations:** `package.json:39-41`, `Dockerfile:3,11`, `.github/workflows/ci.yml:16-20`
- **CWE / OWASP:** `CWE-1104` / `CWE-829` (Inclusion of Functionality from Untrusted Control Sphere)
- **Observed Evidence:** `Dockerfile` (`node:22-alpine`) and `.github/workflows/ci.yml` (`node-version: 22`) target Node 22 LTS, while `package.json` specifies `"engines": { "node": ">=22.0.0" }` with no upper major bound and no `.nvmrc`/`.node-version` file. Local development environments running newer majors (e.g., Node 24) diverge from CI/container Node 22, creating subtle discrepancies in native addons (e.g., `argon2`), OpenSSL behavior, and `crypto.scrypt` defaults. Additionally, CI workflow actions (`actions/checkout@v4`, `actions/setup-node@v4`) use mutable major tags rather than full 40-char commit SHAs.
- **Directional Mitigation Hint:** Narrow `engines.node` to `>=22.0.0 <23.0.0`, add a `.nvmrc` matching the LTS major used by `Dockerfile` and `ci.yml`, and pin GitHub Actions to immutable commit SHAs with version comments.

---

### 2.2 Configuration, Express App, Server & Database Pool Findings

#### `QG-SEC-002` [HIGH] — Unconditional Default `DATABASE_URL` Credentials & Missing `JWT_SECRET` Entropy Gate
- **Locations:** `src/config/env.ts:4-13`, `.env.example:15-17`
- **CWE / OWASP:** `CWE-798` (Use of Hard-coded Credentials) & `CWE-1188` (Insecure Default Initialization) / OWASP A02:2021 & A07:2021
- **Observed Evidence:**
  1. `src/config/env.ts` assigns `.default('postgresql://qg_dev:change_me_local_dev_only@127.0.0.1:5432/qg_financeiro')` unconditionally, even when `NODE_ENV === 'production'`. Missing env injection in production fails open to a publicly committed credential string.
  2. `CORS_ORIGIN` unconditionally defaults to `http://localhost:5173` with no URL/origin validation and no check preventing wildcard `'*'` alongside `credentials: true`.
  3. `.env.example` declares `JWT_SECRET=change_me_generate_with_openssl_rand_hex_32` and `JWT_ACCESS_TTL=15m`, which are not yet parsed in `env.ts`. Entering M1 without fail-fast startup validation risks signing JWTs with short, weak, or placeholder secrets.
- **Directional Mitigation Hint:** Remove credential defaults when `NODE_ENV === 'production'`; require `DATABASE_URL`, `CORS_ORIGIN` (validated origin URLs, rejecting `*` when `credentials: true`), and `JWT_SECRET` (minimum 32 bytes / 64 hex chars, explicitly rejecting `.env.example` placeholder prefixes like `change_me`) via `z.superRefine()` at process boot.

#### `QG-SEC-010` [MEDIUM] — Server Listens on All Network Interfaces (`0.0.0.0`/`::`) While Logging `127.0.0.1`
- **Locations:** `src/server.ts:8-18`
- **CWE / OWASP:** `CWE-668` (Exposure of Resource to Wrong Sphere) & `CWE-400` / OWASP A05:2021
- **Observed Evidence:** `app.listen(env.PORT, ...)` omits the bind host argument, causing Node.js to listen on `::` / `0.0.0.0` (all LAN/Wi-Fi interfaces) while printing `listening on http://127.0.0.1:${env.PORT}`. Operators relying on the startup log may unknowingly expose unencrypted financial API traffic to untrusted devices on the home/office LAN. Furthermore, `shutdown()` calls `server.close()` without a forced drain timeout or closing idle keep-alive sockets (`server.closeIdleConnections()`), and HTTP `headersTimeout` / `requestTimeout` / `keepAliveTimeout` are not hardened against slow-loris attacks.
- **Directional Mitigation Hint:** Add a validated `HOST` env variable defaulting to `127.0.0.1` for local development (overridden explicitly to `0.0.0.0` only inside an isolated container behind a TLS reverse proxy), pass `(env.PORT, env.HOST)` to `app.listen()`, log the actual bound `env.HOST`, set explicit HTTP server timeouts, and add a bounded forced-exit timer in `shutdown()`.

#### `QG-SEC-012` [MEDIUM] — Missing `trust proxy` Policy, Malformed-JSON `500` Leak, and Unscoped Caching/CORS
- **Locations:** `src/app.ts:11-36`
- **CWE / OWASP:** `CWE-290` (Spoofing via `X-Forwarded-For`), `CWE-209` (Error Message Info Exposure), `CWE-525` (Browser/Proxy Caching of Sensitive Data) / OWASP A05:2021 & API8:2023
- **Observed Evidence:**
  1. `trust proxy` is unset: behind a reverse proxy (Nginx/Caddy), rate-limiters will see only the proxy IP (global DoS for all household users), whereas setting `trust proxy: true` blindly enables `X-Forwarded-For` spoofing.
  2. The global error handler (`src/app.ts:31-36`) returns HTTP `500` for every thrown error, including malformed JSON `SyntaxError` (`400`) and oversized payloads (`413`), and leaks raw `err.message` whenever `NODE_ENV !== 'production'` (e.g., if `NODE_ENV` is accidentally omitted on a self-hosted server).
  3. No `Cache-Control: no-store` header is set on `/api/v1/*` routes, allowing browsers or intermediate proxies to cache account balances and transaction histories.
  4. `cors()` does not explicitly restrict `methods` and `allowedHeaders` (`Authorization`, `Content-Type`, `Idempotency-Key`) or support clean multi-origin allowlist parsing.
- **Directional Mitigation Hint:** Add an explicit `TRUST_PROXY_HOPS` (integer, default `0`, set to `1` behind a single reverse proxy); classify body-parser `400`/`413` and domain errors explicitly in the error middleware while never returning raw SQL/internal messages outside explicit `development`/`test` modes; enforce `Cache-Control: no-store` and `Pragma: no-cache` on `/api/v1/*`; restrict CORS `methods`, `allowedHeaders`, and `exposedHeaders` (`Idempotency-Replayed`).

#### `QG-SEC-013` [MEDIUM] — PostgreSQL Pool Missing Error Crash Guard, Query Timeouts, TLS Policy, and `/health/ready`
- **Locations:** `src/db/pool.ts:6-27`, `src/routes/health.ts:1-11`
- **CWE / OWASP:** `CWE-755`, `CWE-400`, `CWE-319` (Cleartext Transmission of Sensitive Information)
- **Observed Evidence:**
  1. `getPool()` never attaches `pool.on('error', ...)`. In `pg`, an idle connection drop or PostgreSQL restart emits an unhandled `'error'` event that terminates the Node.js process.
  2. Only `connectionTimeoutMillis` (`5_000`) and `idleTimeoutMillis` (`30_000`) are configured; there is no `statement_timeout` or `query_timeout`, allowing locked or heavy queries to exhaust the 10-connection pool.
  3. No `ssl` policy exists for non-loopback PostgreSQL deployments (risking plaintext DB credentials and ledger traffic across container/host networks).
  4. `checkDatabaseHealth()` and `GET /health/ready` (Spec BR-002/003/004, requiring `<= 2000ms` bounded check with zero error detail leakage) remain unimplemented.
- **Directional Mitigation Hint:** Attach a safe `pool.on('error', ...)` listener (logging sanitized metadata without credentials); configure bounded `statement_timeout` (e.g., `5_000–10_000ms`) and `application_name`; support explicit TLS config (`DATABASE_SSL=require|verify-full`) whenever `DATABASE_URL` targets a non-loopback host; implement `checkDatabaseHealth()` with a strict `<= 2000ms` timeout and generic `"down"` response on failure.

---

### 2.3 Docker, Compose & Self-Hosted Privacy Findings

#### `QG-SEC-003` [HIGH] — Application Connects as PostgreSQL `SUPERUSER`, Weakening Append-Only Ledger & Future RLS
- **Locations:** `docker-compose.yml:6-9`, `.env.example:6-9`, `docs/specs/01-foundation-and-ledger-spec.md` §3.2
- **CWE / OWASP:** `CWE-250` (Execution with Unnecessary Privileges) / OWASP A01:2021 & A05:2021
- **Observed Evidence:** In the official `postgres:16-alpine` image, `POSTGRES_USER` (`qg_dev`) is provisioned as a **PostgreSQL `SUPERUSER`** and owns all migrated tables. Because `DATABASE_URL` connects the API runtime with that exact user, any future SQL injection, compromised dependency, or developer bug can disable immutability triggers (`ALTER TABLE ledger_entries DISABLE TRIGGER ALL` or `SET session_replication_role = 'replica'`), `TRUNCATE` ledger history, or bypass Row-Level Security (`BYPASSRLS`).
- **Directional Mitigation Hint:** Separate database roles into (1) a migration/admin role used exclusively by migration scripts, and (2) a dedicated least-privilege application runtime role (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) granted **only `SELECT, INSERT`** on `ledger_transactions` and `ledger_entries` (explicitly revoking `UPDATE`, `DELETE`, and `TRUNCATE`).

#### `QG-SEC-014` [MEDIUM] — Missing `.dockerignore`, Weak Compose Fallback Password, Unpinned Image Tags, Container Privileges & Source Maps
- **Locations:** `Dockerfile:3-26`, `docker-compose.yml:3-37`, `tsconfig.json:15`, `tsconfig.build.json:1-9`, repository root (missing `.dockerignore`)
- **CWE / OWASP:** `CWE-200`, `CWE-250`, `CWE-798`, `CWE-829`
- **Observed Evidence:**
  1. **Missing `.dockerignore`:** Docker transmits the entire project tree (including `.git/`, `node_modules/`, future `.env`, and local backups) into the build daemon context on every build; any future `COPY . .` instruction would bake secrets directly into image layers.
  2. **Weak Compose Fallback Password:** `docker-compose.yml:8` sets `POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-change_me_local_dev_only}` — failing open to a public password if `.env` is missing.
  3. **Unpinned Mutable Base Images:** `node:22-alpine` and `postgres:16-alpine` lack `@sha256:...` digest pins.
  4. **Container Hardening Missing:** `docker-compose.yml` omits `security_opt: [no-new-privileges:true]`, capability dropping (`cap_drop`), and memory/PID limits (`mem_limit`, `pids_limit`).
  5. **Production Source Maps:** `tsconfig.build.json` inherits `"sourceMap": true` from `tsconfig.json`, copying `dist/**/*.js.map` into the production runner image.
- **Directional Mitigation Hint:** Add a strict `.dockerignore` (excluding `.git`, `.env*`, `node_modules`, `dist`, `coverage`, `backups`, `*.dump`, `*.sql.gz`); switch Compose to fail-closed variable substitution (`${POSTGRES_PASSWORD:?required}`) for non-test services; add `no-new-privileges:true`, `cap_drop`, and memory/PID caps; pin base images by SHA-256 digest; disable `sourceMap` in `tsconfig.build.json`.

#### `QG-SEC-016` [LOW] — Self-Hosted Privacy Gaps: Encrypted Backup Standard, Local Artifact `.gitignore`, and PII-Redacted Audit Logging
- **Locations:** `.gitignore:1-23`, `docker-compose.yml:13-14`, `src/server.ts:9,13`
- **CWE / OWASP:** `CWE-311` (Missing Encryption of Sensitive Data), `CWE-532` (Insertion of Sensitive Information into Log File), `CWE-778` (Insufficient Logging) / OWASP A09:2021
- **Observed Evidence:**
  1. `.gitignore` blocks `*.sql.gz`, `*.dump`, and `backups/`, but does not ignore common personal-finance exports or cryptographic key artifacts (`*.ofx`, `*.qfx`, `*.csv`, `*.bak`, `*.pem`, `*.key`, `*.age`, `*.gpg`) that could accidentally enter version control.
  2. No documented encrypted-backup workflow exists for the persistent `qg_pgdata` volume.
  3. The app relies on raw `console.log` with no structured logger, correlation IDs, PII redaction (passwords, Bearer tokens, emails, transaction descriptions), or security audit log for auth/RBAC/reversal events.
- **Directional Mitigation Hint:** Expand `.gitignore` for financial export formats and private keys (keeping `db/migrations/*.sql` tracked); establish an offline-key encrypted backup procedure (`pg_dump -Fc` piped to `age`/`gpg`, `chmod 600`, tested quarterly against `postgres_test`); adopt structured logging with mandatory secret/PII redaction and an append-only security event trail for M1 auth & workspace membership actions.

---

### 2.4 Spec 01 & Pre-M1 Architecture Findings (Auth, BOLA, Ledger Integrity & Concurrency)

#### `QG-SEC-004` [HIGH] — Intra-Workspace Idempotency-Key Collision & `PRIVATE` Transaction Replay Risk in `FAMILY` Workspaces
- **Locations:** `docs/specs/01-foundation-and-ledger-spec.md` §1.3 (BR-112), §3.2 (`uq_ledger_transactions_idempotency` on `(workspace_id, idempotency_key)`), §4.3.7
- **CWE / OWASP:** `CWE-639` (Authorization Bypass Through User-Controlled Key) & `CWE-203` (Observable Discrepancy) / OWASP API1:2023 (BOLA)
- **Observed Evidence:** `ledger_transactions` enforces `UNIQUE (workspace_id, idempotency_key)` without including `owner_user_id`. In a `FAMILY` workspace, if Member A posts a `PRIVATE` transaction with an `Idempotency-Key`, and Member B submits a request with the same key:
  1. Member B receives `409 IDEMPOTENCY_KEY_CONFLICT`, creating a cross-member existence oracle and denial-of-service vector on predictable keys.
  2. Worse, if the replay path looks up `(workspace_id, idempotency_key)` without enforcing `owner_user_id === auth.userId` (or if Member B matches a predictable payload hash), the API could replay Member A's **`PRIVATE`** transaction payload to Member B (`200 OK`, `Idempotency-Replayed: true`).
- **Directional Mitigation Hint:** Change the uniqueness scope to `UNIQUE (workspace_id, owner_user_id, idempotency_key)` (for both `ledger_transactions` and M2 `installment_plans`) and always filter idempotency lookups by `workspace_id = $1 AND owner_user_id = $2 AND idempotency_key = $3`.

#### `QG-SEC-005` [HIGH] — Missing Rate Limiting, Registration Enumeration (`409`), and Open Self-Registration on Self-Hosted HQ
- **Locations:** `src/app.ts`, `docs/specs/01-foundation-and-ledger-spec.md` §4.3.3 (`POST /api/v1/auth/register`) & §4.3.4 (`POST /api/v1/auth/login`)
- **CWE / OWASP:** `CWE-307` (Improper Restriction of Excessive Authentication Attempts), `CWE-204` (Observable Response Discrepancy) / OWASP API2:2023 & API4:2023
- **Observed Evidence:**
  1. No rate-limiting middleware is configured in `src/app.ts` or mandated in Spec §4 for `/api/v1/auth/login`, `/api/v1/auth/register`, or `/api/v1/transactions`. Because password verification uses memory-hard KDFs, unthrottled login floods cause rapid CPU/RAM exhaustion as well as credential-stuffing exposure.
  2. Spec §4.3.3 returns `409 EMAIL_ALREADY_REGISTERED` on duplicate email, contradicting the anti-enumeration goal of BR-104 by exposing valid household emails via `/register`.
  3. Spec §4.3.3 exposes open public registration without an invite token or self-hosted `ALLOW_PUBLIC_REGISTRATION` / single-household bootstrap guard; exposing the instance via HTTPS reverse proxy lets arbitrary external users create accounts and consume host storage.
- **Directional Mitigation Hint:** Add layered rate limiting (strict IP + normalized-email buckets on `/auth/*`, plus per-user limits on `/api/v1/*`, plus in-flight KDF concurrency cap); gate `/auth/register` behind an explicit config toggle or signed household invite token once the initial owner is bootstrapped; avoid leaking email existence on public registration endpoints.

#### `QG-SEC-006` [HIGH] — Database Layer Omits Visibility, Single-Currency, Orphan-Transaction, and Reversal-Chain Guards
- **Locations:** `docs/specs/01-foundation-and-ledger-spec.md` §3.2 (`ledger_transactions`, `ledger_entries`, `trg_ledger_entries_balanced`, `credit_cards`)
- **CWE / OWASP:** `CWE-840` (Business Logic Errors) & `CWE-863` (Incorrect Authorization) / OWASP API1:2023 & API6:2023
- **Observed Evidence:** Four critical Spec invariants currently rely solely on application-layer checks with zero database enforcement:
  1. **Cross-Currency Mixing:** `ledger_entries` does not check that all referenced accounts share one `currency`, so `+10000 USD` and `-10000 BRL` satisfies `SUM(amount_cents) = 0` at the DB layer!
  2. **Visibility & Private-Owner Tampering:** Nothing in PostgreSQL blocks a `SHARED` `ledger_transaction` from inserting an entry into a `PRIVATE` account, or prevents a member from inserting an entry into another member's `PRIVATE` account within the same `workspace_id`.
  3. **Zero-Entry Orphan Transactions:** `trg_ledger_entries_balanced` fires `AFTER INSERT ON ledger_entries`. Inserting a `ledger_transactions` row with zero entries never fires the trigger, permitting empty ghost transactions and idempotency squatting.
  4. **Reversal-of-Reversal Chains & Card Account Type:** `uq_ledger_transactions_single_reversal` blocks reversing `T1` twice, but allows `T3` to reverse `T2` (where `T2` already reversed `T1`), violating BR-113 item 4. Similarly, `credit_cards.liability_account_id` does not verify `accounts.type = 'LIABILITY'` at the DB layer.
- **Directional Mitigation Hint:** Add a `currency CHAR(3)` column to `ledger_transactions` with composite FK `(account_id, workspace_id, currency)` (or validate currency + visibility + owner + non-archived status inside a `BEFORE INSERT` trigger on `ledger_entries`), add a `DEFERRABLE INITIALLY DEFERRED AFTER INSERT` trigger on `ledger_transactions` asserting `>= 2` entries and rejecting targets with `reversal_of_transaction_id IS NOT NULL`, and enforce `accounts.type = 'LIABILITY'` for `credit_cards`.

#### `QG-SEC-007` [HIGH] — TOCTOU Race Conditions Across Transfers, Card Statement Payments, Account Archival & Idempotency `23505` Recovery
- **Locations:** `docs/specs/01-foundation-and-ledger-spec.md` §1.3, §3.2 (`card_statements`, `accounts`), §5.1
- **CWE / OWASP:** `CWE-362` (Concurrent Execution using Shared Resource with Improper Synchronization) & `CWE-367` (TOCTOU Race Condition) / OWASP API6:2023
- **Observed Evidence:** Under PostgreSQL's default `READ COMMITTED` isolation level:
  1. **Statement Double-Payment / Transfer Overdraft:** Two simultaneous payment/transfer requests reading `card_statements.paid_cents` or `SUM(ledger_entries.amount_cents)` see the same pre-commit snapshot and both commit, resulting in double-debits or negative balances on accounts with non-negative constraints.
  2. **Account Archival / Visibility Mutation Race:** A concurrent `PATCH` archiving an account or changing visibility from `SHARED` to `PRIVATE` can race between a transaction's read check and its `INSERT INTO ledger_entries`.
  3. **PostgreSQL `25P02` Aborted-Transaction Trap on `23505`:** Spec §5.1 instructs catching `23505` (`unique_violation`) on concurrent `Idempotency-Key` inserts and querying the committed row. If that recovery query runs inside the *same* failed PostgreSQL transaction without a `SAVEPOINT` or a rollback-then-read sequence, PostgreSQL aborts the query with `25P02` and returns `500` instead of `200`/`409`.
- **Directional Mitigation Hint:** Lock referenced `accounts` rows (and `card_statements` rows in M2) at the start of `withTransaction` using `SELECT ... FROM accounts WHERE id = ANY($1) ORDER BY id FOR UPDATE` (or `FOR SHARE` for non-balance-constrained postings; `ORDER BY id` guarantees deadlock freedom); for concurrent `Idempotency-Key` collisions, use `INSERT ... ON CONFLICT DO NOTHING` or rollback cleanly before performing the read-back hash comparison.

#### `QG-SEC-008` [MEDIUM] — JWT Lifecycle Hardening & Below-OWASP `scrypt` Parameter Floor
- **Locations:** `docs/specs/01-foundation-and-ledger-spec.md` §1.2 (BR-102, BR-105), §4.3.3–4.3.4
- **CWE / OWASP:** `CWE-347` (Improper Verification of Cryptographic Signature), `CWE-613` (Insufficient Session Expiration/Revocation), `CWE-916` (Weak Password Hash Effort) / OWASP API2:2023
- **Observed Evidence:**
  1. **JWT Algorithm Pinning & Revocation:** Spec §4.3.3 implies `HS256` without explicitly mandating strict algorithm allowlisting (`algorithms: ['HS256']`) on verification, and provides no revocation/invalidation path (no `token_version` or `password_changed_at` check on `users`, no logout/refresh-token rotation contract). Returning `access_token` solely in JSON also nudges SPA clients toward `localStorage` (exposed to any XSS).
  2. **Password KDF Floor:** BR-102 permits `crypto.scrypt` at `N >= 16384, r = 8, p = 1` (16 MiB), which is below current OWASP minimums (`Argon2id` at `m >= 19–46 MiB, t >= 2–3, p = 1`, or `scrypt` at `N >= 65536–131072, r = 8, p = 1` with explicit `maxmem` in Node.js so `crypto.scrypt` does not throw above its 32 MiB default cap).
- **Directional Mitigation Hint:** Prefer `argon2id` (or `scrypt` with `N >= 65536, r = 8, p = 1, maxmem = 128 * 1024 * 1024`) with self-describing PHC format strings for future parameter upgrades; enforce explicit `algorithms` allowlisting + `iss`/`aud`/`exp` validation during JWT verify; add a `token_version` integer on `users` checked alongside live RBAC lookup (or a short-lived refresh-cookie + memory-only access token model in M2) so compromised sessions can be revoked immediately.

#### `QG-SEC-009` [MEDIUM] — Quadratic Ledger Trigger Amplification, Unbounded Installment Arrays, & `BIGINT` Safe-Integer Balance DoS
- **Locations:** `docs/specs/01-foundation-and-ledger-spec.md` §1.4.1 (`splitInstallments`), §3.2 (`trg_ledger_entries_balanced`), §4.3.7 (`POST /api/v1/transactions`)
- **CWE / OWASP:** `CWE-400` (Uncontrolled Resource Consumption) & `CWE-190` / `CWE-681` (Integer Precision Loss) / OWASP API4:2023
- **Observed Evidence:**
  1. **Quadratic Trigger Work:** `trg_ledger_entries_balanced` is a `FOR EACH ROW` constraint trigger running `SELECT COUNT(*), SUM(amount_cents)` per inserted row. Because §4.3.7 specifies no maximum `entries.length`, a single `100kb` JSON request containing ~1,500 minimal entries triggers ~1,500 full transaction-entry scans ($O(N^2)$ ≈ 2.25M row reads per request) at commit time.
  2. **Unbounded `splitInstallments` Count:** While the M2 SQL table bounds `installment_count BETWEEN 1 AND 120`, the pure domain function `splitInstallments(totalCents, installmentCount)` only validates `installmentCount >= 1`. Any endpoint forwarding an uncapped `installmentCount` (e.g., `10_000_000`) causes immediate Node heap OOM.
  3. **Cumulative `BIGINT` > `MAX_SAFE_INTEGER` Balance DoS:** An attacker posting repeated valid balanced transactions near `Number.MAX_SAFE_INTEGER` can push an account's cumulative `SUM(amount_cents)` beyond `2^53 - 1`, breaking safe-integer conversion on `GET /api/v1/accounts/:accountId/balance` permanently.
  4. **Unbounded `effective_date`:** No reasonable date window prevents backdating entries into closed statements or far-future dates (`9999-12-31`).
- **Directional Mitigation Hint:** Enforce strict API and domain caps: e.g., `entries.length` in `[2, 50]`, per-entry `Math.abs(amount_cents)` cap (e.g., `<= 10^13` cents = R$ 100 billion) so cumulative household sums stay far below `Number.MAX_SAFE_INTEGER`, `installmentCount` bounded to `[1, 120]` in both domain & API validation, and a sane `effective_date` window (plus closed-statement lock checks in M2).

---

## 3. Structured JSON Findings Block (Machine-Readable Handoff for `qa-tester` & Human Lead)

> Note: `poc_request` entries below describe **conceptual security verification patterns** for authorized QA regression testing against local/test environments only.

```json
{
  "audit_id": "QG-APPSEC-M0-M1-001",
  "scope": ["docs/specs/01-foundation-and-ledger-spec.md", "M0 src/", "M0 infra & CI"],
  "findings": [
    {
      "id": "QG-SEC-001",
      "severity": "HIGH",
      "owasp": "API4:2023 / A06:2021",
      "cwe": "CWE-770",
      "location": "package.json:24, package-lock.json, .github/workflows/ci.yml:11-26",
      "attack_vector": "Direct production dependency zod@^3.24.1 is affected by GHSA-mrhx-c7xc-m3w5 (CVSS 7.5), allowing excessive memory allocation when validating crafted oversized constrained collections; CI performs no npm audit check.",
      "poc_request": "Conceptual verification: send an API request containing a deeply repeated/oversized constrained collection payload within the 100kb JSON body limit to any Zod-validated M1 endpoint and observe heap spike; run `npm audit --omit=dev` locally to reproduce advisory detection.",
      "mitigation_hint": "Upgrade zod to >=4.6.7 (migrating schemas as needed), enforce pre-parse collection size bounds, and add `npm audit --omit=dev --audit-level=high` as a required CI step.",
      "qa_regression_case": "CI job fails automatically when any HIGH/CRITICAL production dependency advisory exists; Jest stress test confirms constrained array payloads return 400 VALIDATION_ERROR without measurable heap spike."
    },
    {
      "id": "QG-SEC-002",
      "severity": "HIGH",
      "owasp": "A02:2021 / A07:2021",
      "cwe": "CWE-798",
      "location": "src/config/env.ts:4-13, .env.example:15-17",
      "attack_vector": "envSchema unconditionally defaults DATABASE_URL to hardcoded dev credentials even when NODE_ENV=production, and lacks fail-closed validation for JWT_SECRET length/entropy and CORS_ORIGIN format.",
      "poc_request": "Conceptual verification: invoke loadEnv({ NODE_ENV: 'production' }) with DATABASE_URL and JWT_SECRET omitted (or JWT_SECRET set to the .env.example placeholder); observe that configuration currently loads without throwing.",
      "mitigation_hint": "Require explicit DATABASE_URL, CORS_ORIGIN (valid URLs, rejecting '*' with credentials), and JWT_SECRET (>=32 random bytes, rejecting known placeholders) in production via strict Zod refinements so startup fails closed.",
      "qa_regression_case": "Unit tests for loadEnv() assert throwing in NODE_ENV=production when DATABASE_URL is omitted, JWT_SECRET < 32 bytes, JWT_SECRET matches placeholder, or CORS_ORIGIN is '*'."
    },
    {
      "id": "QG-SEC-003",
      "severity": "HIGH",
      "owasp": "A01:2021 / A05:2021",
      "cwe": "CWE-250",
      "location": "docker-compose.yml:6-9, .env.example:6-9, docs/specs/01-foundation-and-ledger-spec.md (§3.2)",
      "attack_vector": "The API connects to PostgreSQL using POSTGRES_USER (a database SUPERUSER and table owner), allowing any compromised query path to disable append-only ledger triggers (DISABLE TRIGGER / session_replication_role) or bypass future RLS policies.",
      "poc_request": "Conceptual verification: query `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;` using the application DATABASE_URL and observe both return true.",
      "mitigation_hint": "Separate migration admin credentials from a least-privilege application runtime DB role (NOSUPERUSER, NOBYPASSRLS) granted only SELECT/INSERT on ledger_transactions and ledger_entries with UPDATE/DELETE/TRUNCATE revoked.",
      "qa_regression_case": "Integration test connects as the app runtime role and asserts current_user is not superuser, cannot DISABLE TRIGGER on ledger_entries, and receives permission denied on UPDATE/DELETE/TRUNCATE against ledger tables."
    },
    {
      "id": "QG-SEC-004",
      "severity": "HIGH",
      "owasp": "API1:2023",
      "cwe": "CWE-639",
      "location": "docs/specs/01-foundation-and-ledger-spec.md (§1.3 BR-112, §3.2 uq_ledger_transactions_idempotency)",
      "attack_vector": "Idempotency keys are unique only per (workspace_id, idempotency_key). Inside a FAMILY workspace, Member B reusing an Idempotency-Key previously used by Member A for a PRIVATE transaction triggers a cross-member conflict oracle (409) or risks replaying Member A's PRIVATE transaction if owner_user_id is omitted from replay lookup.",
      "poc_request": "Conceptual verification: Member A posts POST /api/v1/transactions (visibility: 'PRIVATE', Idempotency-Key: 'shared-key-1') in Family Workspace W; Member B posts POST /api/v1/transactions (Idempotency-Key: 'shared-key-1') in Workspace W with identical or differing payload.",
      "mitigation_hint": "Change the unique constraint to (workspace_id, owner_user_id, idempotency_key) across ledger_transactions and installment_plans, and scope all idempotency replay lookups by authenticated owner_user_id.",
      "qa_regression_case": "Integration test in a FAMILY workspace verifies Member A and Member B can independently use the same Idempotency-Key without 409 collision or cross-user replay, while Member A replaying their own key returns 200 Idempotency-Replayed: true."
    },
    {
      "id": "QG-SEC-005",
      "severity": "HIGH",
      "owasp": "API2:2023 / API4:2023",
      "cwe": "CWE-307",
      "location": "src/app.ts, docs/specs/01-foundation-and-ledger-spec.md (§4.3.3, §4.3.4)",
      "attack_vector": "Unthrottled /api/v1/auth/login and /api/v1/auth/register enable credential stuffing and memory-hard KDF CPU/RAM DoS; /register returning 409 EMAIL_ALREADY_REGISTERED leaks household email existence; open registration allows unauthorized users to create accounts on a self-hosted instance.",
      "poc_request": "Conceptual verification: send burst requests (>20/min) to POST /api/v1/auth/login and probe POST /api/v1/auth/register with an existing household email to observe 409 EMAIL_ALREADY_REGISTERED and absence of 429 Too Many Requests.",
      "mitigation_hint": "Apply strict rate limiting on auth routes (by trusted IP and normalized email) plus KDF concurrency limits; add a self-hosted registration gate (e.g., ALLOW_PUBLIC_REGISTRATION=false after initial owner bootstrap or invite-token requirement); normalize registration responses to prevent email enumeration.",
      "qa_regression_case": "Integration tests verify auth endpoints return 429 after threshold, registration rejects unauthorized public signups when gated, and duplicate-email registration does not leak user existence in public mode."
    },
    {
      "id": "QG-SEC-006",
      "severity": "HIGH",
      "owasp": "API1:2023 / API6:2023",
      "cwe": "CWE-840",
      "location": "docs/specs/01-foundation-and-ledger-spec.md (§3.2 ledger_transactions, ledger_entries, credit_cards)",
      "attack_vector": "PostgreSQL DDL does not enforce single-currency across transaction entries, PRIVATE/SHARED visibility consistency, minimum-2-entries when 0 entries are inserted, reversal-of-reversal prohibition, or LIABILITY type on credit_cards.",
      "poc_request": "Conceptual verification: insert a balanced transaction mixing a BRL account (+10000) and USD account (-10000); insert a SHARED transaction referencing a PRIVATE account; insert a ledger_transactions row with 0 ledger_entries; or submit a reversal targeting an existing reversal transaction.",
      "mitigation_hint": "Add DB-level defense-in-depth: store currency on ledger_transactions with composite FK (account_id, workspace_id, currency), enforce visibility/owner/archived/reversal-chain rules via triggers, add a deferred trigger on ledger_transactions forbidding 0-entry commits, and enforce LIABILITY account type for credit_cards.",
      "qa_regression_case": "DB integration tests assert PostgreSQL itself rejects mixed-currency entries, SHARED-to-PRIVATE entries, 0-entry transactions at COMMIT, reversal-of-reversal chains, and non-LIABILITY credit card backing accounts."
    },
    {
      "id": "QG-SEC-007",
      "severity": "HIGH",
      "owasp": "API6:2023",
      "cwe": "CWE-362",
      "location": "docs/specs/01-foundation-and-ledger-spec.md (§1.3, §3.2, §5.1)",
      "attack_vector": "Parallel transfer, statement-payment, or account-archival requests under READ COMMITTED isolation race between validation reads and ledger inserts (double-spend/overpayment/posting to archived account); naive 23505 idempotency catch inside a failed PG transaction triggers 25P02 aborted-transaction 500s.",
      "poc_request": "Conceptual verification: fire 10 concurrent POST /api/v1/transactions calls with the same Idempotency-Key, 2 concurrent reversals against the same transaction_id, and 2 concurrent full-balance transfers/statement payments against the same source account/statement.",
      "mitigation_hint": "Lock referenced accounts and statements in deterministic ORDER BY id sequence using FOR UPDATE/FOR SHARE inside withTransaction (or use SERIALIZABLE with 40001 retry); handle idempotency conflicts via ON CONFLICT DO NOTHING or clean rollback before replay query.",
      "qa_regression_case": "Concurrency Jest tests (Promise.all) verify exactly 1 transaction persists on 10x identical Idempotency-Key bursts (others return 200 Idempotency-Replayed: true, zero 500s), exactly 1 reversal succeeds (others 409), and concurrent balance/statement writes never cause double-debit or deadlocks."
    },
    {
      "id": "QG-SEC-008",
      "severity": "MEDIUM",
      "owasp": "API2:2023 / A02:2021",
      "cwe": "CWE-347",
      "location": "docs/specs/01-foundation-and-ledger-spec.md (§1.2 BR-102, BR-105, §4.3.3)",
      "attack_vector": "Spec omits explicit JWT algorithm allowlisting during verification, provides no immediate session/token revocation path on password change or device compromise, and allows scrypt N=16384 (below current OWASP memory-hard KDF minimums).",
      "poc_request": "Conceptual verification: present a Bearer JWT with alg='none' or mismatched alg/iss/aud header, replay a valid pre-password-change JWT after user credentials are rotated, and inspect stored password hash parameters.",
      "mitigation_hint": "Pin JWT verification to an explicit algorithm allowlist + strict iss/aud/exp validation; add a users.token_version (or password_changed_at) check during auth middleware lookup for instant revocation; raise password KDF floor to Argon2id (m>=19-46 MiB, t>=2-3, p=1) or scrypt N>=65536 with explicit maxmem.",
      "qa_regression_case": "Auth integration tests assert alg=none and wrong-alg tokens return 401, tokens issued prior to password change/revocation return 401 immediately, and stored hashes satisfy minimum KDF work factors."
    },
    {
      "id": "QG-SEC-009",
      "severity": "MEDIUM",
      "owasp": "API4:2023",
      "cwe": "CWE-400",
      "location": "docs/specs/01-foundation-and-ledger-spec.md (§1.4.1, §3.2 trg_ledger_entries_balanced, §4.3.7)",
      "attack_vector": "Uncapped entries arrays in POST /api/v1/transactions trigger O(N^2) work in the FOR EACH ROW balance trigger; uncapped installmentCount in splitInstallments causes OOM allocation; extreme balanced amounts near MAX_SAFE_INTEGER can permanently overflow safe-integer balance queries; unbounded effective_date corrupts historical reports.",
      "poc_request": "Conceptual verification: submit POST /api/v1/transactions with 1,500 balanced entries inside a <100kb JSON body; call splitInstallments(1000, 10_000_000); post repeated balanced transactions of 9_000_000_000_000_000 cents and call GET /api/v1/accounts/:id/balance.",
      "mitigation_hint": "Enforce tight schema & domain limits: entries.length in [2, 50], per-entry |amount_cents| ceiling well below MAX_SAFE_INTEGER, installmentCount in [1, 120] in domain math as well as DB, and reasonable effective_date range bounds.",
      "qa_regression_case": "Unit and API tests verify >50 ledger entries, installmentCount > 120 or <= 0, negative installment totals, extreme out-of-range cents, and unreasonable dates are cleanly rejected with 400 VALIDATION_ERROR."
    },
    {
      "id": "QG-SEC-010",
      "severity": "MEDIUM",
      "owasp": "A05:2021",
      "cwe": "CWE-668",
      "location": "src/server.ts:8-18",
      "attack_vector": "app.listen(env.PORT) binds to 0.0.0.0/:: (all network interfaces) despite logging 127.0.0.1, exposing unencrypted API traffic on local networks; missing server timeouts and forced shutdown deadline permit slow-loris socket holding.",
      "poc_request": "Conceptual verification: inspect listening socket binding (`ss -tlnp`) after starting `npm run dev` and observe `*:3000` instead of `127.0.0.1:3000`; send slow partial HTTP headers to verify lack of tight header timeout.",
      "mitigation_hint": "Introduce a validated HOST env var (defaulting to 127.0.0.1 locally, explicitly set to 0.0.0.0 only in containerized reverse-proxy environments), bind app.listen(env.PORT, env.HOST), log actual host, configure HTTP timeouts, and add a bounded graceful shutdown timeout.",
      "qa_regression_case": "Server startup test confirms default bind host resolves to 127.0.0.1 and server configures explicit headersTimeout/requestTimeout bounds."
    },
    {
      "id": "QG-SEC-011",
      "severity": "MEDIUM",
      "owasp": "A05:2021",
      "cwe": "CWE-755",
      "location": "package.json:21, package.json:28",
      "attack_vector": "Runtime express@^4.21.2 does not catch rejected promises from async handlers, while @types/express@^5.0.0 permits async route handlers without type errors, risking process crashes or hung requests on any uncaught DB/domain rejection in M1.",
      "poc_request": "Conceptual verification: mount a test async route that throws an Error without next(err); under Express 4 runtime, observe an unhandledPromiseRejection instead of reaching the global JSON error handler.",
      "mitigation_hint": "Pin @types/express to v4 matching express@^4.21.2 and require a shared asyncHandler wrapper on all async routes (or intentionally upgrade runtime express to v5 and verify middleware compatibility).",
      "qa_regression_case": "Smoke/regression test mounts a rejecting async route wrapped with the project's standard route helper and confirms it returns a structured 500 JSON envelope without emitting unhandledRejection."
    },
    {
      "id": "QG-SEC-012",
      "severity": "MEDIUM",
      "owasp": "API8:2023 / A05:2021",
      "cwe": "CWE-290",
      "location": "src/app.ts:11-36",
      "attack_vector": "Unconfigured trust proxy breaks client IP attribution behind reverse proxies; global error handler maps malformed JSON to 500 and leaks err.message whenever NODE_ENV !== 'production'; financial responses lack Cache-Control: no-store; CORS lacks explicit method/header allowlists.",
      "poc_request": "Conceptual verification: send malformed JSON (`{bad`) to any POST endpoint (observe 500 instead of 400); inspect response headers on /api/v1/* for missing Cache-Control: no-store; send forged X-Forwarded-For headers when testing behind a proxy.",
      "mitigation_hint": "Add validated TRUST_PROXY_HOPS config (default 0); handle body-parser 400/413 and typed app errors cleanly before the 500 fallback; set Cache-Control: no-store on /api/v1/*; explicitly restrict CORS methods, allowedHeaders, and exposedHeaders.",
      "qa_regression_case": "Supertest suite verifies malformed JSON returns 400 VALIDATION_ERROR (not 500), production 500 omits internal error text, /api/v1/* sets Cache-Control: no-store, and disallowed CORS origins/methods are rejected."
    },
    {
      "id": "QG-SEC-013",
      "severity": "MEDIUM",
      "owasp": "A02:2021 / A05:2021",
      "cwe": "CWE-319",
      "location": "src/db/pool.ts:6-27, src/routes/health.ts:1-11",
      "attack_vector": "Missing pool.on('error') listener crashes the API on idle DB disconnects; absent statement_timeout allows pool exhaustion; missing SSL option risks cleartext DB traffic outside loopback; /health/ready readiness check is not yet implemented.",
      "poc_request": "Conceptual verification: restart the postgres container while the API is idle and observe unhandled 'error' event behavior; invoke GET /health/ready and observe 404 instead of bounded 200/503 readiness status.",
      "mitigation_hint": "Attach pool.on('error') handler, configure statement_timeout and application_name, enforce TLS when DATABASE_URL is non-loopback, and implement GET /health/ready with <=2000ms bounded check returning generic 'down' on failure.",
      "qa_regression_case": "Integration tests verify GET /health/ready returns 200 when DB is up and 503 with generic body (no connection strings/SQL text) when DB is unreachable or times out, and pool error events do not crash the process."
    },
    {
      "id": "QG-SEC-014",
      "severity": "MEDIUM",
      "owasp": "A05:2021 / A08:2021",
      "cwe": "CWE-250",
      "location": "Dockerfile:3-26, docker-compose.yml:3-37, tsconfig.build.json:1-9",
      "attack_vector": "Missing .dockerignore exposes local files (.env, .git, backups) to the Docker build context; Compose defaults POSTGRES_PASSWORD to a public placeholder; base images use unpinned mutable tags; Compose omits no-new-privileges, cap_drop, and memory/PID caps; tsconfig.build.json ships .js.map files into production images.",
      "poc_request": "Conceptual verification: run `docker compose config` with POSTGRES_PASSWORD unset (observe public fallback password); inspect built /app/dist inside container image for .js.map files; inspect container capabilities and SecurityOpt.",
      "mitigation_hint": "Create a strict .dockerignore; require POSTGRES_PASSWORD via `:?` fail-closed syntax; pin Dockerfile and Compose images to SHA-256 digests; enable no-new-privileges, cap_drop, and resource limits; set sourceMap: false in tsconfig.build.json.",
      "qa_regression_case": "Build verification check confirms .dockerignore exists, production dist/ contains no .map files, container runs non-root with no-new-privileges, and Compose refuses to boot prod DB without explicit password."
    },
    {
      "id": "QG-SEC-015",
      "severity": "LOW",
      "owasp": "A08:2021",
      "cwe": "CWE-829",
      "location": "package.json:39-41, Dockerfile:3, .github/workflows/ci.yml:16-20",
      "attack_vector": "Unbounded engines.node (>=22.0.0) without .nvmrc allows runtime drift between local Node 24+ environments and Node 22 Docker/CI; CI GitHub Actions use mutable @v4 tags instead of immutable commit SHAs.",
      "poc_request": "Conceptual verification: compare `node -v` in developer environment against `Dockerfile` (node:22-alpine) and `ci.yml` (node-version: 22), and inspect `.github/workflows/ci.yml` action references for unpinned tags.",
      "mitigation_hint": "Constrain engines.node to >=22.0.0 <23.0.0, add a repository .nvmrc for Node 22 LTS, and pin GitHub Actions to full commit SHAs.",
      "qa_regression_case": "CI policy lint confirms .nvmrc, Dockerfile, ci.yml, and package.json engines align on the same Node LTS major and workflow actions are SHA-pinned."
    },
    {
      "id": "QG-SEC-016",
      "severity": "LOW",
      "owasp": "A09:2021 / A02:2021",
      "cwe": "CWE-311",
      "location": ".gitignore:1-23, docker-compose.yml:13-14, src/server.ts:9,13",
      "attack_vector": "Personal financial exports (*.ofx, *.csv, *.qfx) and private key files (*.pem, *.key) are not ignored by .gitignore; no encrypted backup procedure protects off-host pg_dump archives; raw console.log lacks PII redaction and security event auditing.",
      "poc_request": "Conceptual verification: test `git check-ignore sample.ofx export.csv private.key` (observe untracked exposure risk); verify absence of structured auth/RBAC audit logs and backup encryption documentation.",
      "mitigation_hint": "Add financial export and private key ignore patterns to .gitignore; document/automate age/gpg encrypted pg_dump backups with chmod 600 and periodic restore verification; adopt structured logging with secret/PII redaction and security audit events for auth/membership/reversals.",
      "qa_regression_case": "Test confirms sensitive fields (password, authorization header, access_token) never appear in structured log output during auth error scenarios, and backup restore drill succeeds from an encrypted dump into postgres_test."
    }
  ]
}
```

---

## 4. Pre-M1 Security Gate Checklist (Go / No-Go)

Before merging any M1 authentication, workspace, or double-entry ledger endpoint, ALL items below MUST pass:

### Gate A — Dependencies, Build & CI Hygiene
- [ ] **`zod` Upgraded (`QG-SEC-001`):** `npm audit --omit=dev --audit-level=high` returns **0** High/Critical vulnerabilities.
- [ ] **CI SCA & Pinning (`QG-SEC-001`, `QG-SEC-015`):** `.github/workflows/ci.yml` runs dependency auditing and uses SHA-pinned GitHub Actions; Node 22 LTS parity locked across `package.json`, `.nvmrc`, `Dockerfile`, and `ci.yml`.
- [ ] **Express Typing Parity (`QG-SEC-011`):** `@types/express` matches runtime Express major version, and every async route uses a verified error-forwarding wrapper.
- [ ] **Container & Ignore Hardening (`QG-SEC-014`, `QG-SEC-016`):** `.dockerignore` added; `.gitignore` covers financial exports & key files; `tsconfig.build.json` disables production source maps; Compose fails closed on missing `POSTGRES_PASSWORD` and applies `no-new-privileges`, `cap_drop`, and resource caps.

### Gate B — Runtime, Express & PostgreSQL Hardening
- [ ] **Fail-Closed Env Validation (`QG-SEC-002`):** `src/config/env.ts` rejects missing `DATABASE_URL`, weak/placeholder `JWT_SECRET`, and unsafe `CORS_ORIGIN` in `production`.
- [ ] **Explicit Bind Host & Timeouts (`QG-SEC-010`):** `src/server.ts` binds explicitly to `HOST` (`127.0.0.1` default locally) with HTTP timeouts and bounded graceful shutdown.
- [ ] **Express Hardening (`QG-SEC-012`):** Validated `TRUST_PROXY_HOPS`, rate limiting on `/api/v1/auth/*` and `/api/v1/*`, `Cache-Control: no-store` on `/api/v1/*`, strict CORS methods/headers, and clean `400`/`413`/`422`/`500` error mapping with zero internal leaks.
- [ ] **Database Pool & Least-Privilege Role (`QG-SEC-003`, `QG-SEC-013`):** `pool.on('error')`, `statement_timeout`, non-loopback TLS policy, bounded `GET /health/ready` (`<= 2000ms`), and dedicated non-superuser runtime DB role (`SELECT, INSERT` only on ledger tables).

### Gate C — Auth, Family BOLA, Ledger & Concurrency Controls
- [ ] **Password KDF & JWT Controls (`QG-SEC-005`, `QG-SEC-008`):** `argon2id` (or `scrypt N>=65536` with explicit `maxmem`), dummy-hash anti-enumeration on login, registration gating/anti-enumeration, explicit JWT `algorithms` allowlist + `iss`/`aud`/`exp`, and immediate token invalidation (`token_version`).
- [ ] **Database Ledger & Privacy Invariants (`QG-SEC-004`, `QG-SEC-006`, `QG-SEC-009`):** Idempotency unique key scoped to `(workspace_id, owner_user_id, idempotency_key)`; DB-enforced single-currency, visibility/owner consistency, `>= 2` entries on every transaction, no reversal-of-reversal chains; strict caps on `entries.length`, `installmentCount`, and per-entry `amount_cents`.
- [ ] **Concurrency & Locking Verified (`QG-SEC-007`):** Deterministic `ORDER BY id` row locking (`FOR UPDATE` / `FOR SHARE`) inside `withTransaction`, safe `23505` idempotency recovery without `25P02`, and automated parallel-request QA tests passing against `postgres_test`.
- [ ] **Encrypted Backups & Redacted Logs (`QG-SEC-016`):** Structured logger redacts credentials/tokens/PII; documented `pg_dump` encryption workflow (`age`/`gpg`) with tested restore.

---

## 5. AppSec Reinforcement Questions for the Human Lead

1. **Database Privilege Boundary vs. Triggers (`QG-SEC-003`):**
   Spec 01 already defines PostgreSQL `BEFORE UPDATE OR DELETE` triggers to keep `ledger_entries` append-only. If the Node.js API connects using the default `POSTGRES_USER` from `docker-compose.yml`, explain *specifically* how an attacker with a SQL injection or compromised container shell could bypass those triggers — and what two distinct PostgreSQL roles (plus exact table grants) you will create in M1 migrations so the database itself remains tamper-evident even if the application layer is compromised.

2. **Family-Workspace Privacy Under Idempotency (`QG-SEC-004`):**
   Suppose two spouses share a `FAMILY` workspace (`workspace_id = W`), and both maintain `PRIVATE` accounts in addition to `SHARED` household accounts. Walk through what happens under the current DDL (`UNIQUE (workspace_id, idempotency_key)`) if both clients generate or reuse the same `Idempotency-Key` (e.g., `"monthly-rent-2026-04"`). How does scoping uniqueness and replay queries to `(workspace_id, owner_user_id, idempotency_key)` close both the existence-oracle and `PRIVATE`-replay risks without breaking retry safety?

3. **Deadlock-Free Concurrency & `25P02` Recovery (`QG-SEC-007`):**
   When two concurrent requests transfer money between Account A and Account B in opposite directions (`A -> B` and `B -> A`) while simultaneously competing on idempotency keys, why does acquiring `SELECT ... FOR UPDATE` locks in `ORDER BY account_id ASC` prevent PostgreSQL deadlocks (`40P01`)? And if two identical-key requests collide on a `UNIQUE` index (`23505`), why will executing the replay `SELECT` inside the same aborted `withTransaction` block fail with `25P02` unless you use a `SAVEPOINT`, `ON CONFLICT DO NOTHING`, or post-rollback read?
