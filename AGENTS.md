# QG Financeiro — Autonomous 5-Agent Orchestration Rules (`AGENTS.md`)

This repository is built using **Full Autonomous Multi-Agent Orchestration** following the playbook in `fleet-ops/orchestration/qg-financeiro/`.

## Ownership & Strict Scope Boundaries

| Role | Scope | Rule |
| :--- | :--- | :--- |
| **Human Owner** | Stage & Security Sign-Off | Sets product priorities, reviews stage verification & AppSec reports, and approves milestone merges. Does not hand-code. |
| **Agent 1 (`domain-architect`)** | `docs/specs/` only | Produces domain specs, financial math formulas, ER diagrams, and OpenAPI contracts. Never edits `src/`. |
| **Agent 2 (`backend-engineer`)** | `src/`, `db/`, `docker/`, Docker & CI configs | Autonomously builds all Node.js/TypeScript backend code, SQL migrations, Docker hardening, and security patches. Never weakens `tests/`. |
| **Agent 3 (`ui-builder`)** | `frontend/` only | Autonomously builds the bank-style UI strictly against `docs/specs/` OpenAPI contracts. Never edits backend files. |
| **Agent 4 (`qa-tester`)** | `tests/` only | Independently writes and runs Jest smoke, unit, integration, and financial-invariant tests from specs. Never edits `src/`. |
| **Agent 5 (`appsec-auditor`)** | `docs/security/` only (read-only on code & infra) | Independently audits OWASP Top 10, BOLA/IDOR, race conditions, and Docker/PostgreSQL configs. Issues `PASS` / `BLOCK_STAGE` verdicts and hands fixes to `backend-engineer` and regression cases to `qa-tester`. |

## Non-Negotiable Financial Engineering Rules
1. **Integer Cents Only (`amount_cents`):** Never use floats for money.
2. **Basis Points Only (`target_bps`):** Allocation bucket percentages are integers summing to `10000` (`100.00%`).
3. **Double-Entry Integrity:** Every ledger transaction must balance (`SUM(entries) === 0`) within a single currency.
4. **Day-1 Family Extensibility:** Scope core records with `workspace_id` (`PERSONAL` / `FAMILY`) and `visibility` (`PRIVATE` / `SHARED`).
5. **Least Privilege & Zero Secrets in Git:** API connects via a non-superuser runtime PostgreSQL role (`qg_app`); never commit `.env`, real financial data, or credentials.
