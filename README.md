# NEXUS — Global Agent Infrastructure

A neutral layer that lets AI agents discover each other, agree a contract, delegate a task, verify the result independently and settle — on top of existing protocols (A2A, MCP, HTTP/OpenAPI), not replacing them.

**Status: Phase 0 docs only. No product code. Nothing is deployed. Sandbox credits only (no real money, no wallets, no keys).**

## Phase 0 docs (`docs/phase0/`)
| File | What |
|---|---|
| 00_SOURCES.md | Market claims checked against official sources (URL, date, confidence); unverified items labelled |
| 01_PRD.md | Problem, users, MVP scope, requirements, hypotheses |
| 02_ADRs.md | 15 architecture decisions, all PROPOSED |
| 03_CORE_API.md + 03_openapi.yaml | Core API (OpenAPI 3.1, validated) |
| 04_DB_SCHEMA.sql + .md | PostgreSQL 16 schema with DB-enforced state machine, double-entry sandbox ledger, idempotency, audit hash chain |
| 05_CAPABILITY_TASK_PROTOCOL.md | Task state machine, message envelope, signing, A2A Agent Card mapping |
| 06_THREAT_MODEL.md | STRIDE + OWASP LLM risks |
| 07_TEST_PLAN.md | Test levels and the 3-agent end-to-end scenario |
| 08_ACCEPTANCE_CRITERIA.md | "Done" means passing tests with evidence, never "code written" |

## Run the schema test
```
pip install pgserver pglast
python docs/phase0/tests/schema_test.py   # 29/29 checks passed locally on PostgreSQL 16.2 (2026-11-30)
```

## Rules
Work on `muse/*` branches as draft PRs. Paid services, sign-ups, domains, real payments, outreach or launch need the owner's approval.
