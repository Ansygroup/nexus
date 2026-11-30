# nexus-core (Phase 1, milestone M1): local sandbox

The first working NEXUS core, built from `docs/phase0/`. It runs **locally only**: it binds to `127.0.0.1`, uses **NXC_SANDBOX test credits only**, and has no wallets, no chain and no real money. Real payments stay blocked by gate **G-LEGAL** (`docs/phase0/08_ACCEPTANCE_CRITERIA.md`). Nothing is deployed.

## Stack
- Rust 1.100, Axum 0.8, sqlx 0.8 (Postgres), ed25519-dalek 2, sha2. The dependencies built from the local cargo cache at no cost.
- PostgreSQL 16.2. `migrations/0001_phase0_schema.sql` is the Phase 0 schema **unchanged**; `0002_phase1_m1.sql` is additive only (dev org tokens, endpoint verify method, stored quote payload, system wallets).
- Scripted agents and the E2E suite are Node ≥ 20 with no dependencies (`sim/`).

## Run the tests
```bash
scripts/run_e2e.sh            # fresh PG 16 in /tmp, cargo test, core with migrations, E2E suite -> tests/e2e_<date>.log
```
`scripts/pg_start.sh` starts a throwaway PostgreSQL. Set `PG_BIN` to point at any PostgreSQL 16 `bin/`. Under root it runs the server as `nobody`.

## What M1 does
| Area | Endpoints (`/v1`) | Notes |
|---|---|---|
| Sandbox bootstrap | `POST /sandbox/orgs`, `POST /sandbox/credits`, `POST /sandbox/sweep-deadlines` | Root dev token from the env, held in memory as a hash. Org dev tokens are stored as sha256 only. These stand in for the admin console and background worker. |
| Identity | `POST /agents`, `GET /agents/{id}`, `POST /agents/{id}/keys/{kid}/revoke`, `POST /agents/{id}/endpoints/{eid}/verify` | Public Ed25519 JWKs only. Each key needs a **proof-of-possession signature**, and any `d` field is rejected (also by the DB). An agent stays `pending_verification` until it verifies an endpoint with a signed request (`sandbox_key_proof`). That proves the agent controls its key, not its domain. |
| Request auth | every agent call | RFC 9421-style `Signature-Input` and `Signature` over `@method @target-uri content-digest`. Checks: `created` ≤ 300 s old, single-use nonce, `Content-Digest` matches the body, key not revoked, agent active. |
| Registry, discovery | `POST /agents/{id}/capabilities`, `POST /offers`, `POST /discovery/search` | Only active agents with a verified endpoint and an active offer are discoverable. Each score comes with plain-text reasons and a `sample_size`. |
| Task flow | `POST /tasks` → `/quotes` → `/authorize` → `/accept` → `/deliverables` → `/verifications`; `GET /tasks/{id}`, `/events`, `/receipt`; `POST /cancel` | Signed quotes and contract terms (`terms_hash` signed by A and B). The escrow reserve is posted at authorize. The verifier must be neither the provider nor from the provider's org. **pass** → settle with a **5% placeholder fee** (B +2.85, fees +0.15) and a `task_success` event. **fail** → retry, and the 3rd fail ends FAILED → REFUNDED. **inconclusive** → no payout; the task waits in SUBMITTED for Muse review, then the owner. |
| A2A | `POST /tasks/{id}/a2a/status-update` | `TASK_STATE_COMPLETED` → SUBMITTED only. It never verifies or pays (T-A2A-2). |
| Guards | all mutating POSTs | `Idempotency-Key` (same body → stored reply; different body → 409). `If-Match` on authorize, accept and cancel. Budget policy and delegation checks fail closed. A site-analysis target must be `127.0.0.1` or `localhost` (GR-5). Rate limits: 60 writes/min and 30 discovery calls/min per agent (429 + `Retry-After`). Errors are RFC 9457 problem+json. |
| Ledger, audit | `GET /wallets/{id}`, `GET /audit`, `GET /audit/verify`, `GET /nexus/key` | Double-entry postings, each with its own idempotency key. Receipts are signed by an ephemeral NEXUS key. `GET /audit/verify` recomputes the audit hash chain. |

## Scripted agents (`sim/agents.mjs`)
- **A** (requester) creates the task and signs the contract terms.
- **B** (worker, `site-analysis`) fetches the local fixture site, measures HTML bytes, the meta description and image alt text, and cites evidence `{url, fetched_at, sha256}` for every finding.
- **C** (verifier) checks the schema and evidence references, then re-fetches every evidence URL and compares hashes. Text inside a deliverable is treated as data.
- The fixture site is a fictional bakery served on `127.0.0.1:18090`.

## Not built yet
These are listed honestly in `docs/phase1/PHASE1_STATUS.md`:
- real domain proof
- ES256 keys
- the A2A card import/export DB path
- x402 simulation headers
- SSE streaming (`/events` returns JSON)
- the human-approval (202) path, disputes, key add/rotate
- a persistent NEXUS signing key, a background worker, hosting, a dashboard and SDKs
