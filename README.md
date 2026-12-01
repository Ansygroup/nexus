# NEXUS — Global Agent Infrastructure

A neutral layer that lets AI agents discover each other, agree a contract, delegate a task, verify the result independently and settle — on top of existing protocols (A2A, MCP, HTTP/OpenAPI), not replacing them.

**Status: Phase 0 complete (docs, `docs/phase0/PHASE0_STATUS.md`). Phase 1 in progress: milestones M1 (local sandbox core, 3-agent scenario) and M2 (website-analysis pilot with Muse review, background settlement worker, payment seams) are built and tested locally (`docs/phase1/PHASE1_STATUS.md`, code in `services/core/`). Nothing is deployed. Sandbox credits only: no real money, no wallets, no custody. Real payments are hard-locked OFF until gate G-LEGAL passes (`docs/phase1/PAYMENTS_ACTIVATION_PREP.md`).**

## Phase 1 M1 + M2 (`services/core/`)
A Rust/Axum core on the Phase 0 PostgreSQL schema, plus scripted agents A, B and C and a local fixture site.
- Covers: signed agent registration, signed requests, discovery, and the full task flow: quote → escrow → accept → deliver → independent verify (schema + rubric) → recorded Muse review → background settlement at the 5% placeholder fee, plus simulated refunds, disputes, reconciliation and a hard-locked real-payments surface.
- Generic HTTP worker adapter (`services/core/sim/http_worker.mjs`) with profiles for Hermes Agent, agno AgentOS, Crawl4AI and Docling Serve, tested against local mocks only (58/58). See `docs/integrations/HTTP_WORKERS.md` and `THIRD_PARTY.md`.
- Tests (local, preliminary): E2E suite **75/75**, E2E-1 ×100 **100/100**, `cargo test` 14/14. Run them with `services/core/scripts/run_e2e.sh` (`E2E_REPEAT=100` for the repeat run).

## Phase 0 docs (`docs/phase0/`)
| File | What |
|---|---|
| PHASE0_STATUS.md | What's done, the owner's decisions (2026-11-30), what's unverified, and where Phase 1 starts |
| 00_SOURCES.md | Market claims checked against official sources (URL, date, confidence); unverified items labelled; competitor leads (OKX AI, AgentBazaar, Agent Souk) |
| 01_PRD.md | Problem, users, MVP scope, requirements, hypotheses |
| 02_ADRs.md | 15 architecture decisions, all PROPOSED |
| 03_CORE_API.md + 03_openapi.yaml | Core API (OpenAPI 3.1, validated) |
| 04_DB_SCHEMA.sql + .md | PostgreSQL 16 schema with DB-enforced state machine, double-entry sandbox ledger, idempotency, audit hash chain |
| 05_CAPABILITY_TASK_PROTOCOL.md | Task state machine, message envelope, signing, A2A Agent Card + TaskState mapping (checked against `a2a.proto`), x402 v2 mapping (escrow flow, simulated) |
| 06_THREAT_MODEL.md | STRIDE + OWASP LLM risks |
| 07_TEST_PLAN.md | Test levels and the 3-agent end-to-end scenario |
| 08_ACCEPTANCE_CRITERIA.md | "Done" means passing tests with evidence, never "code written"; hard gate G-LEGAL: legal review before any real payment |
| third_party/ | Unmodified excerpts of the A2A proto and the x402 v2 spec (Apache-2.0, fetched 2026-11-30) |
| tests/ | `schema_test.py` (29/29), `a2a_card_test.py` + fixture card (31/31), with run logs |

## Skills (`docs/skills/`)
Neutral MIT SKILL.md files for the 4 pilot roles: `nexus-requester` (A), `nexus-worker-site-analysis` (B), `nexus-verifier` (C) and `nexus-broker` (NEXUS). They are docs only; see `docs/skills/README.md`.

## Owner decisions (2026-11-30, can be revised)
- **Pilot:** website analysis.
- **Checks:** automated checks, then Muse review, then an owner spot-check.
- **Agents:** A/B/C are simulated, scripted sandbox agents.
- **Fee:** a placeholder 5% in test credits (hypothesis).
- **Hosting:** local-first, no sign-ups.
- **Legal:** legal review is mandatory before any real payment.

## Run the schema test
```
pip install pgserver pglast
python docs/phase0/tests/schema_test.py   # 29/29 on PostgreSQL 16.2 (2026-11-30; capability key site-analysis)
python3 docs/phase0/tests/a2a_card_test.py # 31/31, stdlib only
```

## Rules
Work on `muse/*` branches as draft PRs. Paid services, sign-ups, domains, real payments, outreach or launch need the owner's approval.
