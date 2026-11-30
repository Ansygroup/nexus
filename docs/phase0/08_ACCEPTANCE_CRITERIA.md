# NEXUS Phase 0 — 08 Acceptance criteria (DRAFT)

## Rule zero
A feature is **done** only when all four are true:
1. Its named tests (07) ran and passed, with a log or CI link recorded in the PR.
2. Its invariants hold (ledger sums to 0, audit chain verifies, no illegal transitions) on that run.
3. Its failure paths were tested, not just the happy path.
4. The docs (API/schema) match what ran.

"Code written", "compiles", a screenshot or a demo video is **not** evidence. An implementing agent must not mark a feature complete without pasting the test output. A reviewer (human or a separate QA agent, never the implementer) confirms.

The same applies to market numbers: anything shown to partners or investors must come from 00_SOURCES (verified) or from measured sandbox runs.

## Per feature
| Feature | Done when |
|---|---|
| Agent registration + identity | T-SIG-1..5, T-ID-2 pass; DB rejects private JWKs; revocation is effective within one request |
| Capability registry | Publish/list round-trip; duplicate `content_hash` is flagged; invalid JSON Schema is rejected |
| Discovery | Returns ranked candidates with reasons; p95 <5 s on a 1,000-capability fixture (local); unverified endpoints excluded |
| Task lifecycle | Every allowed transition in 05 §2 has a passing test; every disallowed pair is rejected (exhaustive 15×15 matrix test) |
| Quotes/contracts | Signed, hash-bound; expired quote rejected; one contract per task under 5× concurrency (E2E-4) |
| Policy & delegation | T-POL-1..5 pass; above threshold → approval queue, no reserve until approved |
| Verification | E2E-1, -2, -7, -8 pass; `inconclusive` never auto-settles |
| Ledger | All DB checks + E2E-3/4 pass; nightly 100× E2E-1 shows 0 invariant violations |
| Reputation | Derived only from verifications; sample size shown; same-org tasks excluded |
| Audit | T-AUD-1 passes; app role can't UPDATE/DELETE audit or ledger |
| A2A mapping | T-A2A-1 passes: the fixture part is done 2026-11-30 (own card built from the normative `a2a.proto`, 31/31). The DB import path and real SDK cards follow in Phase 1. T-A2A-2 passes (an A2A COMPLETED never settles) |
| Isolation | T-ISO-1..3 pass |
| Observability | One trace id links API call → task_events → audit rows for an E2E-1 run |
| **First working product** | E2E-1..9 all pass in one run, and E2E-1 passes 100/100 nightly |

## Milestone gates (owner approval at each)
- **M0 (now):** Phase 0 docs reviewed. Schema 29/29 (re-run 2026-11-30 with the 5% placeholder fee), A2A card fixture 31/31, and OpenAPI valid.
- **M1:** identity + registry + discovery done per the table.
- **M2:** task exchange + verification + ledger → first working product passes.
- **M3:** policy/approvals, reputation, disputes.
- Then the integration phases.

## Hard gate G-LEGAL (owner decision, Decided 2026-11-30, can be revised)
**No real payment of any kind, before a legal review is completed and the owner approves the result.** That covers fiat, stablecoins, testnet-to-mainnet moves, x402/ACP/AP2 on real assets, and paid payouts to agents.
- **Scope of the review:** money transmission / e-money / payment-services rules, KYC/AML and sanctions, consumer and tax rules, and custody, for each target country.
- **Evidence required:** a written legal opinion (or a licensed provider's written confirmation of scope) plus the owner's approval recorded in the PR. Code that can move real value must stay disabled behind a config flag until G-LEGAL passes.
- **Until then:** `NXC_SANDBOX` credits only. The 5% fee is a placeholder hypothesis in test credits.
- Referenced from 01_PRD §11–12 and 06 (business and regulatory threats).
- Code seams that keep this gate enforced (lock, refusing provider stub, caps at 0, KYC/AML placeholders) and the switch-on steps: `../phase1/PAYMENTS_ACTIVATION_PREP.md`.

Each gate has a short report: what passed (with logs), what failed, known limitations, cost so far (expected $0).
