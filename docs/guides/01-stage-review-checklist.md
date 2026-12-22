# QG Financeiro — Human Stage & Security Review Playbook

> **Your Role:** Product Owner & Stage/Security Gate Reviewer. You never need to hand-code — the 5 specialist agents design, implement, test, and audit each stage. Your job is to verify the evidence and approve or block stage transitions.

---

## How to Review Any Stage in 2 Minutes

At the end of every milestone, run these four checks before approving the commit:

1. **Automated Quality Gate:**
   ```bash
   npm run typecheck && npm run build && npm test && npm audit --audit-level=high
   ```
   - Expect: `0` TypeScript errors, `100%` Jest tests passing, `0` High/Critical npm advisories.

2. **AppSec Verdict (`docs/security/`):**
   - Open the latest security audit/retest report from `appsec-auditor`.
   - Confirm verdict is **`PASS`** (or every remaining `OPEN` item is explicitly scoped to a future milestone, e.g., auth endpoints not built yet in M0).
   - Never approve a stage with an unacknowledged `HIGH` finding in shipped code.

3. **Diff & Scope Discipline (`git status`):**
   - Verify no `.env` file, real financial data, or secret leaked into staged files.
   - Verify agents respected their folders (`docs/specs/`, `src/`+`db/`, `frontend/`, `tests/`, `docs/security/`).

4. **Docker & Database Sanity (when Docker is installed on Ubuntu):**
   ```bash
   # One-time Ubuntu Docker Engine + Compose v2 install (run when ready):
   sudo apt-get update && sudo apt-get install -y ca-certificates curl
   sudo install -m 0755 -d /etc/apt/keyrings
   sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
   sudo chmod a+r /etc/apt/keyrings/docker.asc
   echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
   sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
   sudo usermod -aG docker "$USER"
   # Log out and back in (or run `newgrp docker`), then verify:
   docker compose version
   ```
   Once Docker is available:
   ```bash
   cp .env.example .env
   npm run db:up
   npm run db:migrate
   curl -s http://127.0.0.1:3000/health/ready
   ```

---

## Stage Gate Checklist

| Stage | Core Deliverable | Required Gate to Advance |
| :--- | :--- | :--- |
| **M0 + Domain Core** | Hardened Docker/PG16 roles, Zod v4, `/health/ready`, `money.ts`, `billing-cycle.ts`, `001_initial_schema.sql` | 100% tests Green, `npm audit` clean, AppSec M0 retest `PASS` |
| **M1 — Auth & Ledger** | Argon2id + JWT auth, workspaces, accounts, double-entry transactions, idempotency | DB integration + BOLA tests Green, AppSec M1 audit `PASS` |
| **M2 — Cards, *Parcelas* & Forecast** | Credit card billing cycles, installments, 12-month forecast API + Banking UI | UI visual check + installment math tests Green + AppSec `PASS` |
| **M3 — Buckets, Goals & Hardening** | `10000 bps` allocation engine, goal ETA, Allocation UI, full OWASP & deploy check | Full MVP E2E & AppSec production sign-off |
