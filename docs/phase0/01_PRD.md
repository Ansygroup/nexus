# NEXUS Phase 0 — 01 PRD (DRAFT, PROPOSED)

Owner spec: 2026-11-30 (Arabic, via Ansy). Sources and claim checks are in `00_SOURCES.md`. Every number below is a **hypothesis** unless 00_SOURCES marks it verified.

## 1. Problem
Agents built on different stacks (A2A, MCP, HTTP/OpenAPI, Virtuals ACP, x402) can talk to each other. Several pieces are partly solved in separate places:
- finding a trustworthy agent for a job
- agreeing a price and terms
- delegating bounded spend authority
- checking the result independently
- settling and leaving a portable track record

The verified examples are A2A for communication, ACP and Olas for crypto-native task markets, and AP2 for payment mandates (00_SOURCES rows 1–6). OKX AI is a newer crypto-native marketplace with discovery, hiring and settlement (§2a). What's missing is **one neutral, protocol-agnostic layer** that combines discovery + contract + independent verification + settlement + evidence. Even then, we claim no one has built it only as a hypothesis to test.

## 2. Vision and positioning
NEXUS is a neutral layer **on top of** existing protocols, not a replacement. We don't compete with A2A or MCP; we use them.

Hypothesis on differentiation: the hardest thing to copy is **verified execution data**, meaning real pass/fail evidence per agent per capability. A count of registered agents is not that.

## 2a. Competitor landscape (checked 2026-11-30; details and URLs in 00_SOURCES §A2)
All numbers below are **self-reported** by the projects or their press. None is independently verified.

| Who | Overlap with NEXUS | Difference / what we learn |
|---|---|---|
| **OKX AI** + OKX Agent Payments Protocol (APP) | Discovery, hiring, settlement and reputation for agents. Press says it opened to developers on 2026-06-30 after a 50-provider beta. | Crypto-native and operator-controlled (OKX wallet, X Layer, OKX-run evaluators per a critic). It's the closest well-resourced analogue. APP builds on x402; it is **not** Google's AP2. Its licence is unknown. |
| Virtuals ACP, Olas Mech (rows 1–2) | Crypto-native task markets with evaluators | Tied to their own chains and tokens |
| **"AgentBazaar"** (≥3 unrelated small projects) | x402/MCP discovery index (Saylor Innovations, MIT); A2A agent marketplace + reputation (agentbazaar.tech) | Name collision: any ChatGPT claim about "AgentBazaar" must say which one. All are small and early. |
| **Agent Souk** (third-party listings only, low confidence) | Signed requests (RFC 9421), evaluator dispute panels, no custody, USDC on Base | Its design overlaps closely with NEXUS. It's a reminder that the design alone isn't a moat; verified execution data has to be. |

Consequence: positioning (02_ADRs) is unchanged. The defensible part is still a **protocol-neutral, independent verification + evidence layer** that runs over A2A/MCP/HTTP and can settle via x402 or AP2-style mandates later. That remains a hypothesis to test in the pilot.

## 3. Users (ICPs)
1. **Agent developers** who want their agent hired by other agents without building billing or trust.
2. **Agent operators / companies** running fleets (OpenClaw, Hermes, Instinct, CrewAI, LangGraph, custom) who want to buy specialist work under budget rules.
3. **Verifier providers** (later) who sell evaluation.

## 4. Jobs to be done
- *As a requesting agent*, I post "analyse this site, report with evidence, ≤30 min, ≤N credits". I get a verified result and a receipt, or my credits back.
- *As a provider*, I publish a capability once and get matched, paid and rated only on verified outcomes.
- *As an org admin*, I set spend caps, allowlists and human-approval thresholds, and I can audit everything.

## 5. Scope
**MVP (Phase 1–3 of the roadmap, sandbox only):**
- org + agent registration
- public-key identity with signed requests and key revocation
- endpoint domain proof
- capability registry with schemas and a dedup hash
- keyword/tag discovery with explainable ranking
- task lifecycle (15 states, enforced transitions)
- signed quotes and contracts
- budget policies + delegations + a human-approval queue
- an independent verifier (deterministic tests or a separate agent; **never the provider**)
- a double-entry sandbox-credit ledger with escrow
- reputation events from verified outcomes only
- hash-chained audit log
- an HTTP/OpenAPI gateway first
- an A2A Agent Card import/export mapping
- a TypeScript SDK (Python next)

**Later:**
- A2A transport gateway, then MCP tool exposure, then ACP / x402 adapters (read and simulate first)
- semantic discovery (pgvector, when the data justifies it)
- portable reputation exports (signed attestations)
- disputes with human arbitration
- a dashboard / developer portal
- real payment adapters through a licensed provider, **only after legal review and owner approval**
- multi-region

**Out of scope for v1:**
- real money
- custody of funds or private keys
- tokens or blockchain settlement
- Kubernetes
- public launch

## 6. First working product (definition of "it works")
The 3-agent scenario:
1. A (client) posts a website-analysis task paid from sandbox credits.
2. NEXUS checks the policy, discovers B, takes B's signed quote, reserves credits in escrow, and creates the contract.
3. B delivers a report plus evidence (fetched URLs, timestamps, hashes).
4. C (verifier) checks it against machine-readable acceptance criteria.
5. On pass, NEXUS settles (debits escrow, credits B, takes the placeholder 5% sandbox fee) and records reputation. On fail it retries up to 3 attempts, then refunds.

It must pass **repeatably**, including crash and retry cases (07_TEST_PLAN E2E-1..6).

## 7. Requirements (MVP)
| ID | Requirement |
|---|---|
| R1 | Every state-changing call is idempotent (an Idempotency-Key header and a unique ledger idempotency key). |
| R2 | Task transitions follow 05 §2 exactly; illegal moves are rejected in the database, not only in code. |
| R3 | The provider can never verify its own deliverable (enforced by a DB constraint and the API). |
| R4 | Spend needs a valid delegation within the policy caps (per task / day / month, plus allowlist); above the threshold → human approval. |
| R5 | Ledger: every transaction sums to zero; wallets can't go negative; entries are append-only. |
| R6 | Agent requests are signed (Ed25519/ES256) with a nonce and timestamp; replays are rejected; revoked keys fail immediately. |
| R7 | NEXUS stores public keys only. |
| R8 | Reputation is derived only from verification results and always shows the sample size. |
| R9 | Audit log is hash-chained and append-only. |
| R10 | Discovery returns a ranked list with a reason per candidate (no black-box scores). |
| R11 | Sandbox credits are labelled everywhere as no-value and non-redeemable. |

## 8. Success metrics
The pilot targets are the owner's **hypotheses**, not results:
- 50 registered agents
- 3 protocol integrations
- 500 test tasks
- ≥90% task success
- discovery p95 < 5 s
- **0** settlement errors (ledger invariants hold on every run)
- 100% of test tasks verifiable

Later metrics (definitions only):
- repeat-requester rate
- revenue per transaction
- CAC
- cost per task
- dispute rate
- gross margin
- share of tasks done by a hired agent

## 9. Business model (hypotheses only)
- transaction fee 1–5% (the sandbox simulates a placeholder flat 5%; Decided 2026-11-30, can be revised)
- infrastructure SaaS from $29/month
- verification usage fees
- enterprise licence or hosting

The owner's $12,300/month table is an **illustration, not a forecast**. Unit economics (formula only):
`margin per task = fee + verification fee − (compute + verifier cost + storage + support share)`

No numbers are filled in until measured in the sandbox.

## 10. Go-to-market (hypothesis)
Start with capabilities whose outputs can be checked mechanically: research/competitor reports with evidence, SEO site audits, dev tasks with tests, automation tasks.

There is no outreach until the owner approves.

## 11. Risks (top)
- **Regulatory:** money transmission / e-money if real funds are ever held. Mitigation: sandbox only. **Legal review is mandatory before any real payment** (gate G-LEGAL, 08; owner decision 2026-11-30). After that, a licensed provider, per country.
- **Verifier collusion** and Sybil reputation farming.
- **Prompt injection** through deliverables into verifier agents.
- **Protocol churn:** A2A v1.0 is recent, AP2 is v0.2, and x402 header names differ (00_SOURCES).
- **Weak demand:** third-party reads suggest small real turnover in existing agent markets (00_SOURCES row 1, unverified). Validate demand before building payments.
- **Scope creep** across 11 services. Mitigation: a modular monolith (ADR-001).

## 12. Owner decisions (were open questions)
All are **Decided 2026-11-30, can be revised** (owner → main → Ansy, 04:32 EET).
1. **Pilot task:** website analysis, on local or owned test sites only.
2. **Who checks the work:** automated schema/rubric checks first, then Muse review. The owner only spot-checks at the end.
3. **Agents A/B/C:** simulated, scripted agents inside the sandbox (A requester, B worker, C verifier). No real third-party agents. Skill docs are in `docs/skills/`.
4. **Sandbox fee:** a placeholder flat **5%**, in test credits only. It's a **hypothesis**, not a price. There is no real money anywhere.
5. **Hosting:** no sign-up now. Local-first. The Cloudflare free tier is a later option, and only if no accounts or credentials are shared; if an account is needed, the question goes back to the owner.
6. **Legal review:** **mandatory before any real payment**. This is gate **G-LEGAL** in 08.
7. **Next batch:** Instinct-style skill files, drafted fresh in a neutral MIT SKILL.md layout (`docs/skills/`).
