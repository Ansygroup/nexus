# NEXUS Phase 1 — status (2026-11-30)

**Phase 1 is in progress. Milestone M1, the local sandbox core with the 3-agent scenario, is built and tested locally.** The owner approved Phase 1 on 2026-11-30 as simulated only, free only, with no real payments. Nothing is deployed or published. All amounts are NXC_SANDBOX test credits. Real payment stays blocked by **G-LEGAL** (`../phase0/08_ACCEPTANCE_CRITERIA.md`).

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
- `sim/e2e.mjs`: **49/49 PASS** on PostgreSQL 16.2. Log: `services/core/tests/e2e_2026-11-30.log`.
- Three more repeat runs: 49/49 each.
- Negative control: a planted 6% fee made 2 checks fail (E2E-1.7, T-A2A-2b), then it was reverted.
- `docs/phase0/tests/schema_test.py`: 29/29 after the rename. Log: `tests/schema_test_2026-11-30_phase1.log`.
- `skills_lint.py`: 182/182.
- Cost: $0.

## Simplifications in M1 (stated, not hidden)
- **Endpoint verification** is a signed request from the agent (`sandbox_key_proof`). It proves key control, **not domain control**.
- **Settlement** runs in the same DB transaction as the passing verdict. A separate background worker is not built yet.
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
- Real domain proof (well-known file / signed Agent Card over HTTPS)
- ES256 keys; key add/rotate
- A2A Agent Card import/export through the DB (T-A2A-1 DB path); cards from real A2A SDKs
- MCP adapter
- x402 simulation headers (T-X402-SIM-1/2)
- Human-approval 202 path and `/approvals`
- Disputes
- SSE streaming for `/events`
- `GET` list endpoints for quotes and capabilities
- Contract fuzzing, chaos tests, load tests, `cargo audit`, nightly ×100, CI
- Persistent signing keys, background worker, hosting, dashboard, SDKs
- The pilot target of 500 tasks
- Any real payment: blocked by G-LEGAL.
