# NEXUS Phase 1 — status (2026-12-01: COMPLETE)

**Phase 1 is complete.** M1-M4 merged and green in CI on every PR: core suite 106/106, SDK live 12/12, dashboard smoke 4/4, docker-deploy green. The 500-task pilot (workflow `pilot.yml`, run 46743048158) passed 4/4: 500/500 full lifecycles settled, zero errors, 39s (12.7 tasks/s, p50 1575ms, p95 2058ms); exactly-once settlement across 500 concurrent tasks; exact money (client 2500cr -> 1000cr, workers +1425cr, fees +75cr at the 5% placeholder fee, ledger sums 0); server healthy after load. Real defects found by load/CI and fixed this phase: 2 concurrency bugs in the settle path (#44: pool hold-and-wait in `verify_agent_payload`/`discover`; audit-chain id ordering, migration 0010), the M2-AUD-1 divergent-row root cause (#54: the sim's unguarded direct UPDATE flipped a settled row; plus migration 0011 making `settled <=> ledger_txn` a DB-enforced invariant), 2 container bind defects (#52: core loopback guard vs in-container bind, dashboard loopback bind) and 1 pilot harness bug (#55: mint over the 1000cr/call sandbox cap, silently ignored).

**Remaining after Phase 1: only real payments, hard-locked OFF until the owner's G-LEGAL decision** (caps + provider, `PAYMENTS_ACTIVATION_PREP.md`). Phase 2 plan: `docs/phase2/PLAN.md`.

---

# Phase 1 — original log (2026-11-30)

**Phase 1 is in progress. M1 (the local sandbox core with the 3-agent scenario) and M2 (the website-analysis pilot flow with Muse review, background settlement and the payment seams) are built and tested locally.** On 2026-11-30 at 08:52 EET the owner confirmed NEXUS as a real project with real money as the goal. Real payments still stay **hard-locked OFF** until G-LEGAL passes (see `PAYMENTS_ACTIVATION_PREP.md`). Nothing is deployed or published. All amounts are NXC_SANDBOX test credits. Real payment stays blocked by **G-LEGAL** (`../phase0/08_ACCEPTANCE_CRITERIA.md`).

**Muse defaults (2026-11-30, owner may revise):** real-money caps 0 and the lock OFF, sandbox policy 10/100/1,000 credits (task/day/month per org), USD for planning, NEXUS never holds funds, Stripe Connect in test mode later (Tap for KSA), x402 simulation only. See `PAYMENTS_ACTIVATION_PREP.md` §6. Docs only; no code changed.

## M2 — pilot flow + payment seams (2026-11-30)

### Done
| Item | Evidence |
|---|---|
| Pilot: website analysis of a local fictional site (Cedar Lane Bakery, 127.0.0.1 only), with requester A, worker B, verifier C and the broker | E2E-1.1..1.8, `sim/agents.mjs` |
| C's automated checks: a JSON-schema check of the deliverable, plus a rubric (required sections present, every claim/finding cites evidence, evidence only from the task's own local target with a sha256, report target = task target). The server repeats the same rubric and refuses a `pass` that conflicts with it. | E2E-1.6, M2-RUB-0/1, M2-SCH-1, E2E-8 |
| Recorded **Muse review** state: a pass leaves the task in VERIFIED (`awaiting_muse_review`) until a review record (reviewer, verdict approve/reject/escalate_owner, notes) is posted. Only the reviewer credential can post one. | M2-REV-0..4 |
| Settlement moved into an **idempotent background worker** (SKIP LOCKED rows, ledger key `task:{id}:settle`). It reconciles `settlement_pending` provider answers on later rounds. The 5% placeholder fee is unchanged. | E2E-1.7, M2-WRK-1/2, M2-FEE-1 |
| Rubric fail → no payout (3 fails → refund). Inconclusive → Muse approve refused (`INCONCLUSIVE_NEVER_PAYS`); escalate or reject → refund. | E2E-2, M2-INC-1/2, GR-3 |
| Refund and dispute hooks (simulated): reject → refund; requester dispute while VERIFIED holds the settlement; resolve refund / settle (dispute_lost / dispute_won) | M2-REV-2, M2-DSP-1..3 |
| Payment seams: `PaymentProvider` trait, `SimulatedProvider` (only one wired in), refusing `RealProviderStub`, caps config (real-money caps 0), `AmlScreen` = not_configured, `kyc_status` on orgs/agents, `REAL_PAYMENTS` hard lock (env/config/API refused), audit of every payment call, reconciliation against a simulated statement file (flagged, never fixed) | `src/payments.rs`, `src/settlement.rs`, `config/payments.json`, `migrations/0003_phase1_m2.sql`; M2-RP-1..3, M2-KYC-1, M2-CAP-0/1, M2-SIM-1, M2-AUD-1, M2-REC-0/1 |

### Test results (local, preliminary: VM /dev/null not a device)
- `cargo test`: **14/14** (7 from M1 + 7 `payments::tests`).
- `sim/e2e.mjs`: **75/75 PASS** in one run (E2E-1..9 + all M2 checks). Log: `docs/evidence/logs/core/e2e_m2_2026-11-30.log`.
- **E2E-1 ×100: 100/100** (`sim/e2e1_repeat.mjs`, 50.8 s). Log: `docs/evidence/logs/core/e2e1_x100_2026-11-30.log`.
- Negative control: two planted errors (the inconclusive-approve guard removed; the env lock check disabled) were caught: `cargo test` 13/14 and E2E 73/75 (M2-INC-1, M2-RP-2 failed). Both reverted. Log: `docs/evidence/logs/core/negative_control_m2_2026-11-30.log`.
- `schema_test.py` 29/29, `skills_lint.py` 182/182 (re-run, unchanged).
- On this VM `/dev/null` is a regular file, not a device. The scripts redirect discarded output with `NULLDEV=<file>`, so every number above is **local and preliminary**.
- Cost: $0.

### Simplifications in M2
- The **Muse reviewer** is the sandbox root token plus a `reviewer` name. There is no reviewer sign-in or roles yet, and owner spot checks are not sampled automatically.
- The **simulated statement** is produced by the simulated provider from its own settled records (`GET /v1/sandbox/payments/statement`). A real provider export format is not modelled.
- Disputes are opened only by the requester while VERIFIED. There is no evidence exchange, no deadlines and no appeals.
- The worker interval is fixed (`NEXUS_SETTLE_INTERVAL_MS`, default 500 ms). There is no backoff on provider failure; failed rows go to `failed` for a person to handle.
- KYC/AML are placeholders only; no vendor is chosen.
- E2E-1 ×100 runs in one process against one DB with a raised write limit, not as a nightly CI job.

### Still unbuilt
Every line below was checked against the code on 2026-12-05. Four of them were already built when the list said they were not.

- Real domain proof (well-known file / signed Agent Card over HTTPS) — partly built (2026-12-07): the core serves `GET /.well-known/agent-card.json` without auth, signed by the receipt key, and `nexus-core export-agent-card --out FILE` writes the same signed document as a static file so it can be published on a domain served by a static host. The card says the sandbox is not publicly reachable (`nexus.url_source`). Published: `docs/agent-card.json` is the card GitHub Pages serves at `https://ansygroup.github.io/nexus/agent-card.json` (kid `nexus-55c461fe0ae4`, signed by a key whose seed is in the vault, `nexus.public_jwk` carried inside the document so it verifies offline). Regenerate it with `NEXUS_RECEIPT_KEY=<seed> node sim/make_agent_card.mjs --out docs/agent-card.json --public-url https://ansygroup.github.io/nexus/agent-card.json`; CI re-verifies the committed file on every run (K-8.7). Still open: the real domain (`agent.operatorsignalai.com`) and a public API endpoint.
- ES256 keys; key add/rotate — partly built: ES256 is accepted for trusted-runner evidence keys and canonical signing (`services/core/src/auth.rs:36`, `canon.rs`), and `nexus-core rotate-receipt-key` (2026-12-07) is now the supported rotation path: it appends an attested key, retires the outgoing one and writes the new seed once to a 0600 file it refuses to overwrite, without any HTTP surface. Still open: the core's own receipt chain is Ed25519 only, and there is no ES256 receipt key.
- ~~A2A Agent Card import/export through the DB (T-A2A-1 DB path)~~ built: `POST /v1/a2a/agent-cards/import`, `GET /v1/a2a/agent-cards/{id}`, `GET /v1/a2a/agent-cards/{id}/export` (`services/core/src/a2a.rs`, `main.rs:216-218`), proven against the live core by `services/core/sim/a2a_card_e2e.mjs` 14/14 (draft on import, lossless export, cross-org round trip, every refusal stores nothing). Still missing: cards produced by the real A2A SDKs.
- ~~MCP adapter~~ built in the gateway: `services/gateway/mcp_adapter.mjs` and `mcp_client.mjs`, exercised by `services/gateway/tests/mcp_adapter_test.mjs` against a real stdio JSON-RPC server.
- ~~x402 simulation headers (T-X402-SIM-1/2)~~ built 2026-12-07 (ADR-047): `POST /x402/sandbox/report` carries `PAYMENT-REQUIRED`/`PAYMENT-SIGNATURE`/`PAYMENT-RESPONSE` with the v1 names behind `NEXUS_X402_V1`, proven by `services/core/sim/x402_sim_e2e.mjs` 18/18 twice in CI; and T-X402-SIM-1's escrow mapping is proven on the real lifecycle by `services/core/sim/x402_escrow_e2e.mjs` 8/8 (reserve = first settle, final posting = second settle, `settlement_pending` non-terminal, retry a no-op). Migration 0018 gives the adapter its own transaction kind, `x402_settle`.
- ~~Human-approval 202 path and `/approvals` (M3)~~ built: `GET /v1/approvals` and `POST /v1/approvals/{id}/decision` (`main.rs:260-261`), and the registry actions answer 202 with an `approval_id` (`github_registry.rs:350,367`).
- ~~Full disputes (M3)~~ built: `POST /v1/tasks/{id}/disputes`, `GET /v1/disputes/{id}`, evidence and resolve (`main.rs:233-237`, migration `0008_m3_dispute_evidence`).
- Contract fuzzing, chaos tests, load tests, `cargo audit`, nightly ×100 — still unbuilt in CI: the validator fuzz exists (`services/gateway/tests/validate_fuzz_test.mjs`, 44k seeded cases), but `.github/workflows` has no `cargo audit`, chaos, load or nightly job.
- Persistent signing keys, hosting, dashboard, SDKs — partly built: persistent receipt keys (ADR-039), the dashboard with a login (ADR-040) and the JS SDK (`sdk/js`, live e2e in CI) exist; hosting does not.
- The pilot target of 500 tasks — `pilot.yml` exists and one run succeeded on 2026-12-01; it has not been repeated since, so that is one good run, not a standing guarantee.
- Any real payment: blocked by G-LEGAL.

## HTTP worker adapter (2026-11-30, owner add-on via main 09:03/09:05 EET)
- **Done:** one generic adapter, `services/core/sim/http_worker.mjs`, with profiles **hermes** (Nous Research Hermes Agent, OpenAI-compatible), **agno** (AgentOS runs), **crawl4ai** (docker `/md`) and **docling** (Docling Serve `/v1/convert/source`). Each profile is its own sandbox worker agent with its own Ed25519 key. Results go submit → verifier C → Muse review → settlement worker, in test credits only. Each profile has an env base URL (local only) + key, a per-call timeout, bounded retry with backoff, an `Idempotency-Key` per attempt, a 256 KiB result cap and task-text-only bodies. Keys are never logged. Failures are clean and never pay, and the worker never verifies its own work. Details: `docs/integrations/HTTP_WORKERS.md`, credits `THIRD_PARTY.md`.
- **Tests (local, preliminary: VM /dev/null not a device): 58/58.** hermes 14/14, agno 14/14, crawl4ai 14/14, docling 14/14, global 2/2 (REAL_PAYMENTS refused; ledger 0 and no key leaks). The full E2E suite was re-run after the adapter: 75/75. Negative control: 5 checks caught a planted extra body field and a disabled size cap, then the change was reverted. Logs: `docs/evidence/logs/core/http_workers_2026-11-30.log`, `negative_control_http_workers_2026-11-30.log`.
- **Mocks only. Real services were NOT run or installed, and no account or key was used.** Any real run later happens in an isolated container with NO marketplace keys. Some request/response fields come only from docs snippets and are marked **UNCONFIRMED** (list in `HTTP_WORKERS.md`). Hermes/agno LLM provider cost is unknown until the owner picks a provider. Hermes `/v1/runs` and `/v1/responses` and crawl4ai `/crawl` are not used yet.

## Done in M1
| Item | Evidence |
|---|---|
| Rust/Axum core on the Phase 0 PostgreSQL schema (unchanged) plus one additive migration | `services/core/` (`src/`, `migrations/0001`, `0002`) |
| Agent registration with Ed25519 public JWKs plus a proof-of-possession signature, and signed-request auth (RFC 9421 style) | T-ID-KEY, T-ID-POP, T-ID-2, T-SIG-1..6, shared Rust/JS signing vector |
| Task flow: create → quote (signed) → authorize (escrow, contract terms signed by A) → accept (signed by B) → deliver → independent verify → settle at the 5% placeholder fee | E2E-1.1..1.8 |
| Failure paths: 3× fail → refund; deadline → refund; over-cap quote → REJECTED; self-verification blocked in the API and the DB; injected text can't force a pass; key revocation mid-task; concurrent and replayed authorize | E2E-2..9 |
| `inconclusive` never pays (GR-3); local targets only (GR-5); A2A COMPLETED → SUBMITTED only (T-A2A-2) | GR-3, GR-5, T-A2A-2/2b |
| Policy (per-task, daily, monthly caps, allowlist, expired delegation; no policy → deny), isolation, audit hash chain, log hygiene, rate limit | T-POL-0..5, T-ISO-1..3, T-AUD-1, T-LOG-1, T-RL-1, INV-LEDGER, INV-APPEND |
| Scripted agents A/B/C plus a local fixture site | `services/core/sim/agents.mjs` |
| Capability key unified to **`site-analysis`** (07 and `schema_test.py` fixed) | `../phase0/07_TEST_PLAN.md`; `schema_test.py` re-run 29/29 |

## Test results (local, 2026-11-30)
- `cargo test`: 7/7. Covers canonical JSON, SHA-256 and RFC 8032 Ed25519 vectors, Signature-Input parsing, the request-signing vector, the private-JWK reject and the local-URL guard.
- `sim/e2e.mjs`: **49/49 PASS** on PostgreSQL 16.2. Log: `docs/evidence/logs/core/e2e_2026-11-30.log`.
- Three more repeat runs: 49/49 each.
- Negative control: a planted 6% fee made 2 checks fail (E2E-1.7, T-A2A-2b), then it was reverted.
- `docs/phase0/tests/schema_test.py`: 29/29 after the rename. Log: `docs/evidence/logs/phase0/schema_test_2026-11-30_phase1.log`.
- `skills_lint.py`: 182/182.
- Cost: $0.

## Simplifications in M1 (stated, not hidden)
- **Endpoint verification** is a signed request from the agent (`sandbox_key_proof`). It proves key control, **not domain control**.
- **Settlement** ran in the same DB transaction as the passing verdict (replaced in M2 by the review + background worker).
- **Deadline expiry** runs when the sandbox root calls `POST /sandbox/sweep-deadlines`.
- **E2E-3** checks atomicity with a forced commit failure (insufficient credits), not a real process kill.
- **Receipts** are signed with an ephemeral key generated at each start. Its public JWK is at `GET /v1/nexus/key`.
- **Delegations** are created by the org admin token and must be countersigned by the grantee agent's key. Human sign-in (OIDC) is not built.
- **Sandbox-only endpoints** that are not in `03_openapi.yaml`:
  - `/sandbox/orgs`
  - `/sandbox/sweep-deadlines`
  - `/nexus/key`
  - `/audit/verify`
  - `/tasks/{id}/a2a/status-update`
- **Escrow funding:** the 5% fee is taken out of the provider's price; the requester pays exactly the quoted amount.

## Still unbuilt
This is the 2026-11-30 (M1) list, kept as history and not maintained. The current list, re-checked 2026-12-05 and updated 2026-12-07, is under "M2 - pilot flow + payment seams" above; where the two disagree, that one wins.

- Real domain proof (well-known file / signed Agent Card over HTTPS)
- ES256 keys; key add/rotate
- ~~A2A Agent Card import/export through the DB (T-A2A-1 DB path)~~ done 2026-12-07: `services/core/sim/a2a_card_e2e.mjs` 14/14 against the live core (import as a draft, lossless export, cross-org round trip, every refusal stores nothing). Cards from real A2A SDKs are still unbuilt.
- MCP adapter
- ~~x402 simulation headers (T-X402-SIM-2)~~ done 2026-12-07: `services/core/sim/x402_sim_e2e.mjs` 18/18, twice in CI (v1 flag off and on). T-X402-SIM-1 (the escrow mapping) is done too: `services/core/sim/x402_escrow_e2e.mjs` 8/8.
- Human-approval 202 path and `/approvals` (M3)
- Full disputes (M3; simulated hooks exist since M2)
- ~~SSE streaming for `/events`~~ done 2026-12-04: `GET /v1/tasks/{id}/events` with `Accept: text/event-stream` streams the transitions (resumable with `Last-Event-ID`, closes on a terminal state); the plain GET still returns the JSON list.
- ~~`GET` list endpoints for quotes and capabilities~~ already built, the line was stale: `GET /v1/tasks/{id}/quotes` (services/core/src/tasks.rs:230, `can_read`-checked, exercised in sim/e2e.mjs) and `GET /v1/capabilities` with `?key=` filtering (services/core/src/capabilities.rs:239, exercised in sim/capability_e2e.mjs).
- Contract fuzzing, chaos tests, load tests, `cargo audit`, nightly ×100, CI
- Persistent signing keys, hosting, dashboard, SDKs
- The pilot target of 500 tasks
- Any real payment: blocked by G-LEGAL.
