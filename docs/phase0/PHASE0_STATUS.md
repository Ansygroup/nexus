# NEXUS Phase 0 — status (2026-11-30)

**Phase 0 is complete as a docs-only phase.** There's no product code, nothing is deployed, nothing is published, and no money, wallets or keys are involved. Phase 1 starts only after the owner approves gate M0 (08_ACCEPTANCE_CRITERIA).

## Done
| Item | File(s) |
|---|---|
| Market claims checked (URL, date, confidence) | `00_SOURCES.md` §A, rows 1–12 |
| Extra competitor leads checked: OKX AI, AgentBazaar, Agent Souk | `00_SOURCES.md` §A2, rows 13–15; `01_PRD.md` §2a |
| PRD: problem, users, scope, requirements; numbers labelled hypotheses | `01_PRD.md` |
| 15 architecture decisions (all PROPOSED) | `02_ADRs.md` |
| Core API, OpenAPI 3.1 (28 paths, validated) | `03_CORE_API.md`, `03_openapi.yaml` |
| PostgreSQL 16 schema: DB-enforced state machine, double-entry sandbox ledger, idempotency, audit hash chain. **29/29 tests passed** on a local PostgreSQL 16.2, including the 3-agent scenario | `04_DB_SCHEMA.sql`, `04_DB_SCHEMA.md`, `tests/schema_test.py` |
| Task protocol, signing, and the A2A Agent Card mapping, now on the **official v1.0.0 field names** | `05_CAPABILITY_TASK_PROTOCOL.md` |
| Threat model: STRIDE + OWASP LLM Top 10, with names **checked against the official 2025 list** | `06_THREAT_MODEL.md` |
| Test plan and acceptance criteria | `07_TEST_PLAN.md`, `08_ACCEPTANCE_CRITERIA.md` |
| AP2 version (v0.2, official spec) and x402 basics (v2 headers, schemes; official site + docs) | `00_SOURCES.md` rows 6–7; `05` §6 payment note |

The schema and API did not change in this pass, so the tests weren't re-run. The 29/29 and OpenAPI-valid results above are from the 2026-11-30 Phase 0 run.

## Open owner questions
1. **Pilot task:** which single capability comes first?
2. **Verifier:** a deterministic check, an LLM rubric, or a human, and who runs it?
3. **Who plays agents A/B/C** in the 3-agent scenario: the owner's own agents (e.g. existing bots) or test agents Muse writes?
4. **Sandbox fee:** which fee hypothesis to simulate in credits (the owner's 1–5% range is a hypothesis)?
5. **Free hosting sign-ups:** may Muse ask for free-tier sign-ups (e.g. a Postgres host), or should everything stay local?
6. **Legal review timing:** before any real-money or public pilot, or earlier?
7. **Instinct SKILL.md:** should a NEXUS skill for the Instinct agent come next, or after M1?

## Still unverified
- **A2A:** the normative `specification/a2a.proto` and the official example Agent Card. We need both for the T-A2A-1 fixture. Ansy can fetch them from https://github.com/a2aproject/A2A.
- **x402:** the canonical v2 spec markdown (to confirm `PAYMENT-RESPONSE` and the v1 → v2 differences), in https://github.com/x402-foundation/x402. The exact path still has to be read off the repo tree.
- **Governance claims:** AP2's move to the FIDO Alliance; the x402 Foundation under the LF (2026-07-14); a 2026 OWASP LLM edition.
- **OKX AI:** the official marketplace page wasn't read, the APP licence is unknown, and the launch date conflicts between sources (2026-06-30 vs 2026-11-06).
- **AgentBazaar:** ambiguous name; only the llms.txt files were seen, as snippets.
- **Agent Souk:** third-party listings only; no official page was read.
- **Not read at all:** Agentverse, Agent.ai, the MCP governance page, the W3C/GS1 full report.
- **Olas:** the 15% fee and marketplace turnover; all competitor numbers (self-reported).

## Phase 1 would start with (after M0 approval)
1. **M1 slice:** identity + registry + discovery. Agent registration with JWK keys, domain proof, RFC 9421 request signing with test vectors, and capability search, all on the existing schema.
2. **A2A import/export** per 05 §6, once the official fixture is in hand (T-A2A-1).
3. **Local only:** PostgreSQL via pgserver, sandbox credits, no deploy, on `muse/*` branches with draft PRs.
4. **M1 report:** tests with logs, known limits, cost ($0 expected).
