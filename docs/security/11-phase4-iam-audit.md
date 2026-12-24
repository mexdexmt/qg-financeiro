# QG Bank (QG Financeiro) — Phase 4 (Stage 9) Enterprise IAM Security, Contract Parity & Privacy Audit

- **Document ID:** `SEC-11` (Phase 4 / Stage 9 Enterprise Banking IAM: Migration `010`, AES-256-GCM + HKDF Cryptography, Refresh Token Rotation & Reuse Detection, Step-Up Auth, OAuth 2.0/OIDC Google & Apple Anti-ATO Account Linking, 2FA TOTP/Backup/Email Magic Code, WebAuthn Passkeys, and Frontend Security Overlay & Step-Up Interceptor Gatekeeper Audit)
- **Auditor:** Agent 5 (`appsec-auditor` — read-only security & contract parity verification)
- **Audit Scope:**
  - **Spec & Additive Migration:** `docs/specs/09-phase4-iam-security-spec.md`, `db/migrations/010_phase4_iam_foundation.sql`
  - **Backend Cryptography, Env, Middleware, Repositories, Routes & CI:** `src/config/env.ts`, `.env.example`, `src/domain/iam-errors.ts`, `src/security/{crypto.service,jwt,oauth-oidc,totp,webauthn}.ts`, `src/middleware/{auth,step-up}.ts`, `src/repositories/{types,m4-types,m8-iam-types,pg-m1-repository,pg-m4-repository,pg-m8-iam-repository,in-memory-m1-repository,in-memory-m4-repository,in-memory-m8-iam-repository}.ts`, `src/routes/{auth,auth-sessions,auth-oauth,auth-mfa,auth-passkeys,families}.ts`, `src/app.ts`, `src/demo-server.ts`, `tsconfig.build.json`, `.github/workflows/ci.yml`, `dist/`
  - **Frontend IAM UI, Step-Up Interceptor, QR SVG, WebAuthn Browser, OAuth Flow & 85/85 Parity:** `frontend/src/api/{types,client}.ts`, `frontend/src/lib/{qr-svg,oauth-flow,webauthn-browser}.ts`, `frontend/src/context/AuthContext.tsx`, `frontend/src/views/AuthView.tsx`, `frontend/src/components/{ProfileDrawer,SecuritySettingsSection,StepUpModal,MfaChallengeModal,TotpSetupModal,OtpCodeInput,OAuthProviderIcons}.tsx`, `frontend/src/i18n/{types,locales/pt-BR,locales/en-US}.ts`, `frontend/src/App.tsx`, `frontend/dist/`
  - **Test Suites & Reports:** `tests/unit/iam-crypto.test.ts`, `tests/api/m9-{sessions-step-up,oauth-google-apple,mfa-totp-passkeys,iam-e2e-wired}.test.ts`, `tests/integration/pg-m9.integration.test.ts`, and external Stage 9 reports (`relatorio-9.1.md`..`relatorio-9.5.md`)
- **Verified Automated Signals (Read-Only):**
  - Backend `npm audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low; **0** runtime dependencies added)
  - Frontend `npm --prefix frontend audit --audit-level=low`: **0 vulnerabilities** (`0` Critical, `0` High, `0` Moderate, `0` Low; **0** runtime dependencies added)
  - Backend `npm run typecheck` & `npm run build`: **PASS** (`0` errors; `dist/demo-server.js` & `dist/repositories/in-memory-m{1..8}*.js` **ABSENT**; `0` `.map` files in `dist/`)
  - Frontend `npm --prefix frontend run typecheck` & `build`: **PASS** (`0` errors; `1687` modules transformed; `0` `.map` files in `frontend/dist/`; `0` inline `<script>` tags in `frontend/dist/index.html`; `frontend/dist/theme-init.js` byte-identical to `frontend/public/theme-init.js`; `0` demo credentials or old-brand strings in `frontend/dist/`)
  - Backend `npm test`: **PASS** (`26/26` active suites, **`416/416`** active tests passed, `0` failed; `9` PG16 integration suites including `pg-m9.integration.test.ts` skip cleanly without local Postgres and execute live as `qg_app` in CI `postgres-integration`)
  - Live Compiled-`dist/` Adversarial Checks: **PASS** (`17` protected IAM routes return `401` + `Cache-Control: no-store` + `Pragma: no-cache` when unauthenticated; scoped `mfa_challenge_token` rejected by `requireAuth` with `401`; `.strict()` mass-assignment payloads rejected with `400 VALIDATION_ERROR`; invalid refresh returns `401 INVALID_REFRESH_TOKEN` + `HttpOnly; Max-Age=0` clear cookie; AES-256-GCM AAD mismatch throws `IamCryptoError`; production weak/placeholder `IAM_ENCRYPTION_KEY` fails closed; OIDC `alg: none` / `HS256` / embedded `jwk` header rejected; WebAuthn CBOR trailing bytes & duplicate map keys rejected; TOTP same-step replay rejected)
  - Code, Schema, Color & Privacy Scans: **0** SQL `DELETE`/`TRUNCATE` in `src/repositories/`; **0** `FOR UPDATE`/`FOR SHARE` on append-only tables (`ledger_transactions`, `ledger_entries`, `statement_payments`, `bucket_split_executions`, `security_audit_logs`, `statement_import_batches`, `imported_statement_rows`); **11/11** active PL/pgSQL trigger functions pin `SET search_path = pg_catalog, public`; **0** frontend XSS/DOM sinks; **0** `window.confirm`/`alert`/`prompt`; **0** unapproved green colors across all Stage 9 frontend files; **0** secrets, private keys, or local home paths across repo files; **5/5** external Stage 9 reports verified present (`relatorio-9.1.md`..`relatorio-9.5.md`); **85/85** exact client↔server HTTP API contract parity (**86** total backend handlers including infra `GET /health/ready`).

---

## 1. Phase 4 (Stage 9 IAM) Gate Verdict

> [!TIP]
> ### **PHASE 4 (STAGE 9 IAM) GATE VERDICT: `PASS`**
> **QG Bank Phase 4 / Stage 9 Enterprise Banking IAM (Migration `010`, Zero-Dependency AES-256-GCM/HKDF Cryptography, Refresh Token Rotation with Family Reuse Revocation, Step-Up Auth, OAuth 2.0/OIDC Google & Apple Anti-ATO Linking, 2FA TOTP/Backup/Email Magic Code, WebAuthn Passkeys, and Frontend Security Overlay + Automatic Step-Up Interceptor) is CLEARED for Human Sign-Off and Git commit.**
>
> - **Blocking Findings:** **0**
> - **New Non-Blocking Findings (Phase 4):** **3** (`QG-SEC-041` — `LOW` [`backend-engineer`]; `QG-SEC-042` — `INFO` [`backend-engineer`]; `QG-SEC-043` — `INFO` [`backend-engineer`])
> - **Carried-Forward Non-Blocking Findings (Phase 3C, unchanged):** **2** (`QG-SEC-039` — `LOW`; `QG-SEC-040` — `INFO`)
> - **Frontend Blocking Findings:** **0**
> - **API Contract Parity:** **85/85 EXACT CLIENT↔SERVER FULL MATCH (100%)** (`60` M0–Phase 3C baseline + `25` Stage 9 IAM endpoints; `86` total backend handlers including infra `GET /health/ready`).

---

## 2. Phase 4 Security Controls Verification Matrix

| Audit Axis | Result | Verified Code, Schema & Artifact Evidence |
| :--- | :--- | :--- |
| **PG16 Migration `010`, Least-Privilege `qg_app` & Append-Only Integrity (`010`, `pg-m8-iam-repository.ts`)** | **PASS** | Migration `010` is strictly additive and idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`, guarded `DO $$` blocks), widens `users.password_hash` to nullable with `chk_users_password_hash_non_empty`, creates all `8` IAM tables (`user_identities`, `user_mfa_methods`, `user_mfa_backup_codes`, `user_mfa_email_codes`, `user_passkeys`, `user_sessions`, `oauth_pkce_states`, `webauthn_challenges`), dynamically extends `chk_security_audit_logs_action` to all `37` canonical actions, and grants `qg_app` **`SELECT, INSERT, UPDATE` ONLY** (`010:341-358`, zero `DELETE`/`TRUNCATE`). Full `src/repositories/` scan confirms **0** `DELETE FROM`/`TRUNCATE` statements and **0** `FOR UPDATE`/`FOR SHARE` on append-only ledger/audit tables. `tests/integration/pg-m9.integration.test.ts` asserts `42501` privilege denial on `DELETE` across all 8 tables in CI PG16. |
| **Zero-Dependency Cryptography & Production Fail-Closed Env (`crypto.service.ts`, `env.ts`)** | **PASS** | Pure Node.js 22 `node:crypto` with HKDF-SHA256 subkey isolation (`encKey`, `pepperKey`, `scopedTokenKey`), AES-256-GCM (`12`-byte CSPRNG IV, `16`-byte tag, mandatory AAD binding `v1:aad:<aad>` / `v1:no-aad`), domain-separated peppered HMAC-SHA256 with `crypto.timingSafeEqual`, and scoped `mfa_challenge_token` isolated from `JWT_SECRET` (empirically verified rejected by `requireAuth` on compiled `dist/app.js`). `src/config/env.ts` fails closed in `NODE_ENV=production` on missing, non-32-byte, dev-fallback, placeholder, or low-entropy `IAM_ENCRYPTION_KEY`, wildcard WebAuthn origins, and incomplete OAuth configurations. |
| **Session Blindage, Refresh Rotation, Family Reuse Detection & Step-Up (`jwt.ts`, `auth.ts`, `step-up.ts`, `auth-sessions.ts`, `families.ts`)** | **PASS** | `user_sessions` stores only HMAC-SHA256 refresh hashes; cookie emitted as `HttpOnly`, `Path=/api/v1/auth`, `SameSite=Lax|Strict`, `Secure` in production. `rotateSessionByRefreshHash` locks the session row `FOR UPDATE`, **commits** full `token_family_id` revocation + `TOKEN_REUSE_DETECTED` audit log BEFORE returning `{ status: 'reused' }` (never rolled back!), clears the cookie, and returns `401 TOKEN_REUSE_DETECTED`. Normal rotation strictly preserves `step_up_verified_at` (never extending the `300s` Step-Up window). `createAuthMiddleware` verifies active `sid` live against `iamRepo.findActiveSessionById` so individual/family revocation takes effect immediately. `requireStepUp(300)` guards `PATCH /auth/password`, `DELETE /families/:id/leave`, `POST /mfa/totp/setup`, `DELETE /mfa/totp`, `DELETE /mfa/email`, `POST /mfa/backup-codes/regenerate`, `POST/DELETE /oauth/:provider/(un)link`, and `DELETE /passkeys/:id`. IP addresses are anonymized (`/24` IPv4, `/48` IPv6) in `user_sessions` and SHA-256 hashed (`ip_hash`) in `security_audit_logs`. |
| **OAuth 2.0/OIDC (Google & Apple) & Anti-ATO Account Linking (`oauth-oidc.ts`, `auth-oauth.ts`)** | **PASS** | Authorization Code + PKCE (`S256`) + CSPRNG `state`/`nonce` stored hashed/AES-256-GCM-encrypted with AAD binding `(provider, flowType, stateHash, userId)` in single-use `oauth_pkce_states`. Strict `redirect_uri` allowlist prevents open redirects. OIDC ID token verifier pins `['RS256', 'ES256']` before JWKS lookup, blocks `alg: none`/`HS256`/`jwk`/`jku`/`x5u`/`x5c`, enforces RSA >= 2048-bit / EC P-256, `iss`, `aud`/`azp`, `exp`, `iat`, constant-time `nonce`, and `email_verified === true` (`403 OAUTH_EMAIL_NOT_VERIFIED`). Never auto-links existing local emails (`409 ACCOUNT_LINK_REQUIRED`). Explicit `POST /:provider/link` requires `requireAuth` + `requireStepUp` + user-bound PKCE state (`initiating_user_id`), and `DELETE /:provider/unlink` locks `users` `FOR UPDATE` to enforce `422 LAST_AUTH_METHOD_PROTECTED`. |
| **2FA (TOTP + 8 Backup Codes + Email Magic Code) & WebAuthn Passkeys (`totp.ts`, `webauthn.ts`, `auth-mfa.ts`, `auth-passkeys.ts`)** | **PASS** | RFC 4648/4226/6238 TOTP evaluated across `±1` step without short-circuit timing leaks, encrypted at rest with AAD `totp:${userId}`, and protected against same-step replay via atomic monotonic `last_used_step`. `8` backup codes shown once and stored strictly as peppered HMAC hashes with single-use `used_at`. Email magic codes enforce 5-minute TTL, single-use `consumed_at`, DB `maxAttempts = 5` lock (`FOR UPDATE`), and strict `5/15m` rate limiting on `/email/send`, `/email/verify`, and `/challenge` (`method: 'email'`), never leaking the code in HTTP responses. Pure-Node W3C WebAuthn Level 2 verifier enforces strict bounded CBOR decoding (depth/item/duplicate-key/trailing-byte checks), `ES256`/`RS256` (>= 2048-bit), exact `origin`, `rpIdHash`, single-use `challenge`, optimistic monotonic `signCount` anti-replay, anti-enumeration on `login/options`, and cross-user isolation on `step_up`. |
| **Frontend IAM UI, Step-Up Interceptor, QR SVG, CSP, i18n & Build Hygiene (`frontend/src/**`, `frontend/dist/`)** | **PASS** | `client.ts` enables `credentials: 'include'`, deduplicated single-flight silent refresh, and automatic single-replay `403 STEP_UP_REQUIRED` modal interception. `qr-svg.ts` renders pure React `<svg><path>` with mandatory `#FFFFFF` quiet zone immune to Dark Mode inversion (`0` `dangerouslySetInnerHTML`). `oauth-flow.ts` validates safe `https:` redirect URLs, checks client `state` anti-CSRF, and strips `code`/`state` immediately via `replaceState` for both `login` (`AuthView.tsx`) and authenticated `link` (`App.tsx`). All destructive/sensitive IAM actions use `ConfirmDeleteModal`, capture-phase `Esc` + `Tab` focus traps, zero green UI, 100% `pt-BR`/`en-US` i18n dictionaries, `0` `.map` files, `0` inline `<script>`, `0` npm audit vulns, and `0` demo/secret leaks. |

---

## 3. Findings Table

| ID | Severity | Gate | Owner | OWASP / CWE | Location | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`QG-SEC-041`** | **`LOW`** | Non-Blocking | `backend-engineer` | OWASP API4:2023 / CWE-307 (Rate-Limit Parity on Email Step-Up) | `src/routes/auth-sessions.ts:453-535` | `POST /api/v1/auth/step-up` with `method: 'email'` applies `stepUpUser` (`10/15m`) rather than the stricter `mfaEmailVerifyUser` (`5/15m`) HTTP limiter enforced by `auth-mfa.ts`. DB-level `verifyAndConsumeEmailMfaCode` (`maxAttempts = 5`, `FOR UPDATE`) and `/mfa/email/send` (`5/15m`) already block >5 guesses per code, making brute-force infeasible; sharing `mfaEmailVerifyUser` (and de-duplicating `verifyRfc6238Totp` with `src/security/totp.ts`) aligns both routes cleanly. |
| **`QG-SEC-042`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP A04 / CWE-362 (Atomic Anti-Lockout Check on Passkey Delete) | `src/routes/auth-passkeys.ts:675-705`, `src/repositories/pg-m8-iam-repository.ts:1639-1656` | Unlike `unlinkOAuthIdentity` (which locks `users` `FOR UPDATE` inside one transaction), `DELETE /api/v1/auth/passkeys/:passkeyId` checks `passwordHash === null && identities.length === 0 && activePasskeys.length <= 1` in separate queries prior to `revokePasskeyById`. Currently unreachable via API (passwordless users cannot unlink their last OAuth provider), but moving the guard inside `revokePasskeyById`'s transaction guarantees strict ACID parity. |
| **`QG-SEC-043`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP A01 / CWE-352 (Defense-in-Depth CSRF Header Check on `/auth/refresh`) | `src/routes/auth-sessions.ts:237-332` | `POST /api/v1/auth/refresh` relies on `HttpOnly` + `SameSite=Lax` (configurable to `Strict`) + strict CORS allowlist (modern browsers do not send `SameSite=Lax` cookies on cross-site POSTs and cannot read responses). Adding an explicit `Origin` / `Sec-Fetch-Site` check (when present) and documenting `IAM_COOKIE_SAMESITE=strict` for same-site production deployments hardens legacy-browser edge cases. |
| *Carried Forward* **`QG-SEC-039`** | **`LOW`** | Non-Blocking | `backend-engineer` | OWASP A01 / CWE-863 (Phase 3C) | `src/repositories/pg-m1-repository.ts:741-815` | Carried forward from `SEC-10`: restrict empty `SHARED -> PRIVATE` account demotion to `owner_user_id` or workspace `OWNER`. |
| *Carried Forward* **`QG-SEC-040`** | **`INFO`** | Non-Blocking | `backend-engineer` | OWASP A03 / CWE-1236 (Phase 3C) | `src/routes/accounts.ts:209-229` | Carried forward from `SEC-10`: apply `sanitizeMetadataString()` on `POST /api/v1/accounts` to match `PATCH`. |

---

## 4. Machine-Readable Phase 4 Verdict Block

```json
{
  "audit_id": "QG-APPSEC-PHASE4-IAM-001",
  "stage": "PHASE4_STAGE9_ENTERPRISE_IAM",
  "verdict": "PASS",
  "blocking_findings": [],
  "non_blocking_findings": [
    {
      "id": "QG-SEC-041",
      "severity": "LOW",
      "category": "OWASP API4:2023 / CWE-307 (Email Step-Up Rate-Limit Parity)",
      "owner": "backend-engineer",
      "location": "src/routes/auth-sessions.ts:453-535",
      "issue": "POST /api/v1/auth/step-up (method='email') uses stepUpUser (10/15m) instead of sharing mfaEmailVerifyUser (5/15m) with auth-mfa.ts; DB maxAttempts=5 already prevents >5 guesses per code.",
      "remediation_spec": "Apply mfaEmailVerifyUser (5/15m) on method==='email' inside POST /api/v1/auth/step-up and import verifyTotpCode from src/security/totp.ts.",
      "qa_regression_case": "Assert 6th rapid POST /api/v1/auth/step-up with method='email' returns 429 RATE_LIMIT_EXCEEDED with numeric Retry-After."
    },
    {
      "id": "QG-SEC-042",
      "severity": "INFO",
      "category": "OWASP A04 / CWE-362 (Transactional Passkey Anti-Lockout Parity)",
      "owner": "backend-engineer",
      "location": "src/routes/auth-passkeys.ts:675-705; src/repositories/pg-m8-iam-repository.ts:1639-1656",
      "issue": "Passkey last-auth-method guard runs outside revokePasskeyById's transaction.",
      "remediation_spec": "Move the password_hash/identities/passkeys anti-lockout check inside revokePasskeyById with SELECT ... FROM public.users FOR UPDATE.",
      "qa_regression_case": "Assert concurrent DELETE /api/v1/auth/passkeys/:id calls cannot leave a passwordless, OAuth-less user with 0 active passkeys."
    },
    {
      "id": "QG-SEC-043",
      "severity": "INFO",
      "category": "OWASP A01 / CWE-352 (Refresh Endpoint CSRF Defense-in-Depth)",
      "owner": "backend-engineer",
      "location": "src/routes/auth-sessions.ts:237-332",
      "issue": "POST /api/v1/auth/refresh relies on SameSite=Lax|Strict + CORS allowlist without an explicit Origin/Sec-Fetch-Site header guard.",
      "remediation_spec": "Optionally reject cross-site Origin or Sec-Fetch-Site: cross-site on /auth/refresh and set IAM_COOKIE_SAMESITE=strict when frontend and API share a site.",
      "qa_regression_case": "Assert POST /api/v1/auth/refresh with disallowed Origin header is rejected with 403."
    }
  ],
  "carried_forward_non_blocking_ids": ["QG-SEC-039", "QG-SEC-040"],
  "verification_signals": {
    "backend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "frontend_npm_audit": { "critical": 0, "high": 0, "moderate": 0, "low": 0 },
    "new_runtime_npm_dependencies": 0,
    "backend_typecheck": "PASS",
    "backend_build": "PASS",
    "frontend_typecheck": "PASS",
    "frontend_build": "PASS",
    "jest_suites_passed": 26,
    "jest_suites_skipped": 9,
    "jest_tests_passed": 416,
    "jest_tests_failed": 0,
    "migration_010_additive_idempotent_least_privilege_qg_app": true,
    "plpgsql_functions_search_path_pinned": "11/11",
    "repository_sql_delete_or_truncate_statements": 0,
    "append_only_for_update_violations": 0,
    "compiled_dist_adversarial_iam_checks": "PASS",
    "frontend_inline_scripts_in_index_html": 0,
    "frontend_xss_sinks": 0,
    "frontend_window_confirm_hits": 0,
    "frontend_green_color_strictly_scoped_to_card_skin_and_2_ledger_triangles": true,
    "backend_dist_demo_and_in_memory_m1_to_m8_excluded": true,
    "dist_and_frontend_dist_sourcemap_files": 0,
    "frontend_dist_demo_and_sample_strings_absent": true,
    "public_repo_privacy_and_secret_leaks": 0,
    "external_stage9_iam_reports_present": "5/5",
    "api_contract_parity_exact_handlers": "85/85 client-server handlers (100%; 86 total backend routes incl. /health/ready)"
  }
}
```

---

## 5. Full Frontend ↔ Backend API Contract Parity Table (85/85 Exact Handlers)

### 5.1 Stage 9 Additive IAM Endpoints (25/25 Verified 1:1)

| Track | Method & Path | Frontend Client (`frontend/src/api/client.ts`) | Backend Route (`src/routes/`) | Status |
| :--- | :--- | :--- | :--- | :--- |
| **9.2** | `POST /api/v1/auth/refresh` | `api.refreshSession()` (`:1187`) + silent refresh (`:214`) | `auth-sessions.ts:237` | **MATCH** |
| **9.2** | `GET /api/v1/auth/sessions` | `api.listSessions()` (`:1197`) | `auth-sessions.ts:337` | **MATCH** |
| **9.2** | `DELETE /api/v1/auth/sessions/:sessionId` | `api.revokeSession()` (`:1205`) | `auth-sessions.ts:369` | **MATCH** |
| **9.2** | `POST /api/v1/auth/logout-all` | `api.logoutAllSessions()` (`:1213`) | `auth-sessions.ts:407` | **MATCH** |
| **9.2** | `POST /api/v1/auth/step-up` | `api.verifyStepUp()` (`:1225`) | `auth-sessions.ts:453` | **MATCH** |
| **9.3** | `GET /api/v1/auth/oauth/:provider/start` | `api.startOAuth()` (`:1235`) | `auth-oauth.ts:413` | **MATCH** |
| **9.3** | `POST /api/v1/auth/oauth/:provider/callback` | `api.oauthCallback()` (`:1252`) | `auth-oauth.ts:483` | **MATCH** |
| **9.3** | `GET /api/v1/auth/oauth/identities` | `api.listOAuthIdentities()` (`:1265`) | `auth-oauth.ts:382` | **MATCH** |
| **9.3** | `POST /api/v1/auth/oauth/:provider/link` | `api.linkOAuthProvider()` (`:1273`) | `auth-oauth.ts:650` | **MATCH** |
| **9.3** | `DELETE /api/v1/auth/oauth/:provider/unlink` | `api.unlinkOAuthProvider()` (`:1285`) | `auth-oauth.ts:726` | **MATCH** |
| **9.4** | `GET /api/v1/auth/mfa/status` | `api.getMfaStatus()` (`:1294`) | `auth-mfa.ts:399` | **MATCH** |
| **9.4** | `POST /api/v1/auth/mfa/totp/setup` | `api.setupTotp()` (`:1302`) | `auth-mfa.ts:429` | **MATCH** |
| **9.4** | `POST /api/v1/auth/mfa/totp/verify` | `api.verifyTotpSetup()` (`:1311`) | `auth-mfa.ts:476` | **MATCH** |
| **9.4** | `DELETE /api/v1/auth/mfa/totp` | `api.disableTotp()` (`:1320`) | `auth-mfa.ts:548` | **MATCH** |
| **9.4** | `POST /api/v1/auth/mfa/backup-codes/regenerate` | `api.regenerateBackupCodes()` (`:1328`) | `auth-mfa.ts:580` | **MATCH** |
| **9.4** | `POST /api/v1/auth/mfa/challenge` | `api.verifyMfaChallenge()` (`:1337`) | `auth-mfa.ts:818` | **MATCH** |
| **9.4** | `POST /api/v1/auth/mfa/email/send` | `api.sendEmailMfaCode()` (`:1349`) | `auth-mfa.ts:652` | **MATCH** |
| **9.4** | `POST /api/v1/auth/mfa/email/verify` | `api.verifyEmailMfaCode()` (`:1363`) | `auth-mfa.ts:734` | **MATCH** |
| **9.4** | `DELETE /api/v1/auth/mfa/email` | `api.disableEmailMfa()` (`:1377`) | `auth-mfa.ts:622` | **MATCH** |
| **9.4** | `POST /api/v1/auth/passkeys/register/options` | `api.getPasskeyRegisterOptions()` (`:1386`) | `auth-passkeys.ts:268` | **MATCH** |
| **9.4** | `POST /api/v1/auth/passkeys/register/verify` | `api.verifyPasskeyRegister()` (`:1395`) | `auth-passkeys.ts:331` | **MATCH** |
| **9.4** | `POST /api/v1/auth/passkeys/login/options` | `api.getPasskeyLoginOptions()` (`:1406`) | `auth-passkeys.ts:406` | **MATCH** |
| **9.4** | `POST /api/v1/auth/passkeys/login/verify` | `api.verifyPasskeyLogin()` (`:1419`) | `auth-passkeys.ts:464` | **MATCH** |
| **9.4** | `GET /api/v1/auth/passkeys` | `api.listPasskeys()` (`:1432`) | `auth-passkeys.ts:635` | **MATCH** |
| **9.4** | `DELETE /api/v1/auth/passkeys/:passkeyId` | `api.deletePasskey()` (`:1440`) | `auth-passkeys.ts:655` | **MATCH** |

### 5.2 M0–Phase 3C Baseline Endpoints (60/60 Exact Handlers Carried Forward — Zero Regressions)
- All `60` baseline client↔server endpoints (`M0/M1`, `M2`, `M3`, `Wave 2`, `Phase 2`, `Phase 3A`, `Phase 3B`, `Phase 3C`) verified intact with additive Step-Up protection on `PATCH /api/v1/auth/password` and `DELETE /api/v1/families/:workspaceId/leave`, plus MFA challenge handoff and `HttpOnly` refresh cookie issuance on `POST /api/v1/auth/login` & `/register`.

**Total Cumulative API Contract Parity:** **85/85 exact client↔server HTTP handlers (100% match; 86 total backend routes including infra `GET /health/ready`).**

---

## 6. Human Security Sign-Off Summary (<60s Review)

- **Final Phase 4 (Stage 9 IAM) Verdict (`PASS`):** Zero blocking findings across Migration `010`, zero-dependency cryptography, session rotation/reuse detection, Step-Up Auth, OAuth Google/Apple anti-ATO linking, 2FA TOTP/Backup/Email, WebAuthn Passkeys, and the React Security Overlay & Step-Up interceptor.
- **Verified End-to-End Controls:**
  - `qg_app` remains strictly `SELECT, INSERT, UPDATE` across all 8 new IAM tables (zero `DELETE`/`TRUNCATE`), zero `FOR UPDATE` locks on append-only tables, and `11/11` PL/pgSQL functions pinned.
  - Zero new runtime npm dependencies; `0` vulnerabilities across backend and frontend; `416/416` Jest tests pass; `dist/` and `frontend/dist/` clean with zero `.map` files, zero demo/in-memory leaks, and zero inline scripts.
  - All `5/5` Stage 9 deliverable reports (`relatorio-9.1.md`..`relatorio-9.5.md`) exist and **85/85** client↔server API handlers match 100%.

---

## 7. AppSec Reinforcement Questions for the Human Lead

1. **Secret Management & Rotation for `IAM_ENCRYPTION_KEY`:** Before Phase 10 (Open Finance tokens) and production deployment, will `IAM_ENCRYPTION_KEY` be injected from a dedicated secret manager/KMS (separate from `JWT_SECRET` and database credentials) with a documented key-versioning (`v1:` → `v2:`) rotation runbook?
2. **Email Delivery Provider for Magic Codes & New-Device Alerts:** In `src/app.ts`, `mfaEmailSender` and `securityAlertHook` are clean injectable hooks (logged to console in `demo-server.ts` only). Which transactional email provider (SES, Postmark, Resend) with SPF/DKIM/DMARC enforcement will you wire into `src/server.ts` before enabling real production users?
3. **Production Cookie Scope (`IAM_COOKIE_SAMESITE`):** If your frontend and API share the same site in production (e.g., `app.qgbank.com` + `api.qgbank.com` behind a reverse proxy), will you configure `IAM_COOKIE_SAMESITE=strict` and `NODE_ENV=production` HTTPS-only termination so refresh cookies are maximally isolated against cross-site requests?
