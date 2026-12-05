# NEXUS Phase 0 — status (2026-11-30)

**Phase 0 is complete as a docs-only phase.** There's no product code, nothing is deployed, nothing is published, and no money, wallets or keys are involved. Phase 1 starts only after the owner approves gate M0 (08_ACCEPTANCE_CRITERIA).

## Done
| Item | File(s) |
|---|---|
| Market claims checked (URL, date, confidence) | `00_SOURCES.md` §A, rows 1–12 |
| Extra competitor leads checked: OKX AI, AgentBazaar, Agent Souk | `00_SOURCES.md` §A2, rows 13–15; `01_PRD.md` §2a |
| PRD: problem, users, scope, requirements; numbers labelled hypotheses; owner decisions recorded | `01_PRD.md` (§12) |
| 15 architecture decisions (PROPOSED), with the owner's decisions on the verifier chain, hosting and legal | `02_ADRs.md` (ADR-009, -014, -015) |
| Core API, OpenAPI 3.1 (28 paths, validated) | `03_CORE_API.md`, `03_openapi.yaml` |
| PostgreSQL 16 schema: DB-enforced state machine, double-entry sandbox ledger, idempotency, audit hash chain. **29/29 PASS, re-run 2026-11-30 with the 5% placeholder fee** (B 2.85 + fee 0.15) | `04_DB_SCHEMA.sql`, `04_DB_SCHEMA.md`, `tests/schema_test.py`, log `docs/evidence/logs/phase0/schema_test_2026-11-30_fee5.log` |
| Task protocol and signing. The A2A Agent Card mapping is **checked against the normative `a2a.proto`**, with an A2A TaskState ↔ NEXUS state table | `05_CAPABILITY_TASK_PROTOCOL.md` §6 |
| **T-A2A-1 fixture:** our own Agent Card for fictional agent "site-analysis-b", built from the proto. **31/31 PASS** | `tests/fixtures/agent_card_site-analysis-b.json`, `tests/a2a_card_test.py`, log `docs/evidence/logs/phase0/a2a_card_test_2026-11-30.log` |
| x402 v2 checked against the core spec: fields, facilitator, flows, `settlement_pending`; NEXUS = the escrow flow, simulated | `05` §6 x402, `00_SOURCES.md` row 7 |
| Third-party excerpts (Apache-2.0, fetched by Ansy, unmodified excerpts, not full files) | `third_party/A2A_a2a.proto.EXCERPT.md`, `third_party/x402_specification_v2.EXCERPT.md` |
| Threat model: STRIDE + OWASP LLM Top 10 (2025 names checked) + settlement replay row | `06_THREAT_MODEL.md` |
| Test plan (adds T-A2A-2, T-X402-SIM-1) and acceptance criteria, with the **hard gate G-LEGAL** | `07_TEST_PLAN.md`, `08_ACCEPTANCE_CRITERIA.md` |
| Skill files for the 4 pilot roles (neutral MIT SKILL.md, drafted fresh) | `docs/skills/` (README + nexus-requester, nexus-worker-site-analysis, nexus-verifier, nexus-broker). v0.2.0 (2026-11-30): worked examples, JSON shapes checked against `03_openapi.yaml`, failure/edge cases and a step → test checklist in each; `tests/skills_lint.py` **182/182 pass** |

## Owner decisions (Decided 2026-11-30, can be revised)
These came from the owner via main → Ansy at 04:32 EET and were the 7 open questions.
1. **Pilot task:** website analysis, on local or owned test sites only.
2. **Who checks the work:** automated schema/rubric checks first, then Muse review. The owner only spot-checks at the end.
3. **Agents A/B/C:** simulated, scripted agents inside the sandbox (requester, worker, verifier). No real third-party agents.
4. **Sandbox fee:** a placeholder flat **5%**, in test credits only. It's a hypothesis, with no real money anywhere. Tests were updated and re-run: 29/29.
5. **Hosting:** no sign-up now. Local-first. The Cloudflare free tier is a later option, and only if no accounts or credentials are shared; if an account is needed, the question goes back to the owner.
6. **Legal review:** **mandatory before any real payment**. This is gate G-LEGAL in 08, referenced in 01 and 06.
7. **Instinct SKILL.md:** next batch, drafted fresh in a neutral layout. **Done:** `docs/skills/`.

## Still unverified
- ~~**x402:** the `PAYMENT-RESPONSE` header and the v1 → v2 header renames.~~ **Closed 2026-11-30:** `specs/transports-v2/http.md` was fetched by Ansy. See 05 §6 (x402 HTTP transport), test T-X402-SIM-2 in 07 and `third_party/x402_transports-v2_http.EXCERPT.md`.
- **A2A:** cards from real SDKs haven't been tested yet (Phase 1). No official example card file exists, so our own fixture is used.
- **Governance claims:** AP2's move to the FIDO Alliance; the x402 Foundation under the LF (2026-07-14); a 2026 OWASP LLM edition.
- **OKX AI:** the official marketplace page wasn't read, the APP licence is unknown, and the launch date conflicts between sources.
- **AgentBazaar:** ambiguous name; only the llms.txt files were seen, as snippets.
- **Agent Souk:** third-party listings only.
- **Not read at all:** Agentverse, Agent.ai, the MCP governance page, the W3C/GS1 full report.
- **Olas:** the 15% fee and marketplace turnover; all competitor numbers (self-reported).

## Phase 1 would start with (after M0 approval)
1. **M1 slice:** identity + registry + discovery. Agent registration with JWK keys, domain proof, RFC 9421 request signing with test vectors, and capability search, all on the existing schema.
2. **Scripted sandbox agents A/B/C** per `docs/skills/`, running the website-analysis pilot against a local test site.
3. **A2A import/export** per 05 §6: the T-A2A-1 DB path and T-A2A-2.
4. **Local only:** PostgreSQL via pgserver, sandbox credits, no deploy, on the existing `muse/*` branch / PR.
5. **M1 report:** tests with logs, known limits, cost ($0 expected).
