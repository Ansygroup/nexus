# NEXUS Phase 0 — 00 Sources and claim check

Status: DRAFT. Verification date for every row: **2026-11-30**. Pages were read as fetched page text, not in a browser.
Confidence key: **high** = official page read in full by Muse; **medium** = official page seen only as a search snippet, or a third-party source that cites an official one; **low/unverified** = third-party only or not found.

Rule for all NEXUS docs: only the "Verified wording" column may be quoted as fact. Everything else stays labelled "unverified" or is left out.

## A. The spec's claims, checked

| # | Spec claim | Verdict | Verified wording / note | Source (URL) | Confidence |
|---|---|---|---|---|---|
| 1 | Olas Mech: "12.3M+ service requests, 10.3M deliveries, as of 29 Nov 2026" | **Partly verified** | The official Mech page, fetched 2026-11-30 00:14 UTC, says "more than 12,347,270 requests and 10,390,295 deliveries". It's a live counter, so the number moves. The page shows **no date** ("29 Nov 2026" is not on it). These are platform-reported figures, not an independent audit. Third-party reads of the same counters (on-chain and Olas's own blog, cited by third parties) put lifetime marketplace turnover at only ~$104k–$111k and fees collected under ~$1.1k. Treat those turnover figures as **unverified**. | https://olas.network/agent-economies/mech | high (counter), unverified (turnover) |
| 2 | Virtuals ACP: "2,000+ agents in its docs" | **Verified as self-reported** | The official ACP overview says "We onboarded over 2,000 agents across the ecosystem" over "18 months in production". It also says ACP is the reference implementation of ERC-8183 (a *proposed* Ethereum standard), with roles Client / Provider / Evaluator and non-custodial wallets. Third-party press also cites ~18,000 "ecosystem agents" and 81,908 launched (**unverified**; it depends on what is counted). | https://os.virtuals.io/acp/overview | high |
| 3 | Linux Foundation, April 2026: A2A backed by 150+ organisations, with cloud integrations | **Verified** | Press release dated April 9, 2026: "more than 150 organizations supporting the standard". It names AWS, Cisco, Google, IBM, Microsoft, Salesforce, SAP and ServiceNow, plus Azure AI Foundry / Copilot Studio and Amazon Bedrock AgentCore Runtime. v1.0 adds Signed Agent Cards. The core repo has 22,000+ stars and there are 5 SDK languages. | https://www.linuxfoundation.org/press/a2a-protocol-surpasses-150-organizations-lands-in-major-cloud-platforms-and-sees-enterprise-production-use-in-first-year | high |
| 4 | "MCP is evolving for scale/enterprise readiness" | **Not checked against an official MCP page** | The LF release above calls MCP "another Linux Foundation project" that complements A2A. Third-party sources say MCP moved to the LF Agentic AI Foundation on 2025-12-09 and A2A joined it on 2026-08-17 (**unverified**). | (LF release above, for the LF-project fact only) | medium |
| 5 | A W3C report on agent commerce covering identity, delegation, intent, data compatibility and payments | **Partly verified** | There's no single "W3C report" with that title. What exists: the Joint W3C/GS1 workshop "E-commerce for Humans and AI Agents" (Zurich + online, 8–9 Sep 2026). Its slides cover trust, payments, liability, agent identity (KYA), and a map of "Fourteen protocols". Among them is the line "Agents can already search and compare. Paying works only in narrow, mostly human-confirmed ways." These are workshop slides and position papers, **not** a W3C Recommendation or official report. | https://www.w3.org/2026/Talks/TPAC/plh-ecommerce-tpac2026.pdf ; https://www.w3.org/2026/09/ecommerce-agents/slides/Jean_Luc_Di_Manno_Fime.pdf | medium (snippets of official W3C PDFs; not read in full) |
| 6 | AP2 = payment authorisation / mandates | **Verified (role); details medium** | The LF release says AP2 "enables secure, agent-driven transactions, with more than 60 organizations across payments and financial services". Third-party sources say AP2 v0.2 (2026-04-28) moved to the FIDO Alliance and uses Checkout + Payment mandates (**unverified** here; the official AP2 site wasn't read). | LF release above | high (60+ orgs) / medium (rest) |
| 7 | x402 = pay per HTTP request | **Verified only at the concept level** | Several implementer docs describe HTTP 402 → payment requirements → retry with a payment header. **Header names differ between implementations and versions** (e.g. `X-Payment` vs `PAYMENT-REQUIRED`/`PAYMENT-SIGNATURE`). The canonical spec / foundation page wasn't read. Third-party sources say it's governed by an "x402 Foundation, Linux Foundation, since July 2026" (**unverified**). A third-party summary of a July 2026 arXiv preprint says many Base x402 settlements were classified as fictitious or internal (**unverified**, but a useful caution). | https://docs.avax.network/academy/blockchain/x402-payment-infrastructure/03-technical-architecture/02-http-payment-required (implementer doc) | medium |
| 8 | Fetch.ai Agentverse: registry + discovery across frameworks | **Not verified** | No official Agentverse page was read in this pass. | — | unverified |
| 9 | Agent.ai: marketplace/network for builders | **Not verified** | No official page was read. | — | unverified |
| 10 | Olas fee: 15% marketplace fee | **Unverified** | This appears only in third-party reads of the contract and the Olas blog. The official Mech page describes a "DAO fee" without stating a %. | https://olas.network/agent-economies/mech (no % shown) | unverified |

## B. Numbers in the spec that are the owner's hypotheses, not market facts
These are kept, **always labelled as hypotheses**:
- transaction fee 1–5%
- SaaS from $29
- verification at $0.05 per check
- the $12,300/month illustration (explicitly not a forecast)
- all the pilot targets (50 agents, 3 protocols, 500 tasks, 90% success, discovery under 5 s, 0 settlement errors)
- the week/month timelines

## C. Still to verify before any public or investor use
Have someone fetch these in a browser:
- the official Agentverse docs
- Agent.ai docs
- the official A2A spec pages (Agent Card fields for v1.0)
- the official AP2 spec (v0.2 mandate shapes)
- the canonical x402 spec (header names, current version)
- the MCP governance page
- the full text of the W3C/GS1 workshop report, if one is published

The Agent Card mapping in 05 §6 is written against the **field names commonly documented for A2A**. Every field must be checked against the official spec before code is written (marked TODO-VERIFY there).
