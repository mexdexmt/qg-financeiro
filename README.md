# QG Financeiro

Banking-grade **individual and family financial headquarters** built with **Node.js, TypeScript, and PostgreSQL 16 (Docker)** using a **5-Agent Autonomous Multi-Agent Orchestration** workflow.

## Core Priorities
1. **Credit Cards, Installments (*Parcelas*) & Cash-Flow Forecast:** Exact closing/due billing cycles, integer-cent remainder splitting, and 6–12 month committed cash-flow projections.
2. **Configurable Allocation Buckets & Savings Goals:** Basis-point percentage allocation (`10000 bps = 100.00%`) across Emergency Reserve, Fixed Income, Variable Income, and custom goals with drift alerts.
3. **Day-1 Family Extensibility:** Core entities are scoped by `workspace_id` (`PERSONAL` / `FAMILY`) and `visibility` (`PRIVATE` / `SHARED`) so household collaboration activates cleanly in Phase 2.

---

## Project Structure & Agent Ownership

```text
qg-financeiro/
├── AGENTS.md                 # Autonomous 5-agent scope & engineering rules
├── Dockerfile                # Multi-stage non-root Node 22 Alpine image
├── .dockerignore             # Excludes tests, docs, .env, git from image build
├── docker-compose.yml        # Hardened PostgreSQL 16 (dev + tmpfs test DB, loopback-only)
├── docker/postgres/          # Least-privilege runtime DB role init scripts (`qg_app`)
├── db/migrations/            # PostgreSQL 16 SQL migrations (Agent 2: backend-engineer)
├── docs/
│   ├── specs/                # Agent 1 (domain-architect) specs & contracts
│   ├── security/             # Agent 5 (appsec-auditor) threat models & stage verdicts
│   └── guides/               # Human Stage & Security Review checklists
├── frontend/                 # Agent 3 (ui-builder) banking UI (M2+)
├── src/                      # Backend API & financial domain engine (Agent 2: backend-engineer)
└── tests/                    # Agent 4 (qa-tester) Jest smoke & invariant suites
```

---

## Getting Started (Local Review & Docker)

### 1. Environment & Verification (No Docker Required for Unit/Smoke Tests)

```bash
cp .env.example .env
npm install
npm run typecheck
npm run build
npm test
npm audit --audit-level=high
```

### 2. Start PostgreSQL 16 via Docker & Run Migrations

```bash
npm run db:up
npm run db:migrate
```

> **Security Note:** Both PostgreSQL services bind strictly to `127.0.0.1` (`5432` for dev, `5433` for tmpfs test DB), run with hardened container options, and provision a least-privilege non-superuser runtime role (`qg_app`).

### 3. Run the Dev Server

```bash
npm run dev
# Liveness & readiness checks:
curl -s http://127.0.0.1:3000/health
curl -s http://127.0.0.1:3000/health/ready
```

---

## Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Start development server with hot reload (`tsx watch`) |
| `npm run typecheck` | Run strict TypeScript check (`tsc --noEmit`) |
| `npm run build` | Compile `src/` into `dist/` (no production source maps) |
| `npm test` | Run full Jest suite (smoke + unit + 113+ financial invariants) |
| `npm run test:smoke` | Run fast M0 smoke & hardening checks (`tests/smoke`) |
| `npm run db:up` | Start local PostgreSQL 16 dev + test containers |
| `npm run db:down` | Stop local PostgreSQL containers |
| `npm run db:migrate` | Apply pending SQL migrations in `db/migrations/` |
