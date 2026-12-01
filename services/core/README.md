# nexus-core (Phase 1 M1 + M2, capability layer, v0.2 GitHub registry): local sandbox

The first working NEXUS core, built from `docs/phase0/`. It runs **locally only**: it binds to `127.0.0.1`, uses **NXC_SANDBOX test credits only**, and has no wallets, no chain and no real money. Real payments are **hard-locked OFF** until gate **G-LEGAL** (`docs/phase0/08_ACCEPTANCE_CRITERIA.md`) passes. The seams and switch-on steps are in `docs/phase1/PAYMENTS_ACTIVATION_PREP.md`. Nothing is deployed.

## Stack
- Rust 1.100, Axum 0.8, sqlx 0.8 (Postgres), ed25519-dalek 2, sha2. The dependencies built from the local cargo cache at no cost.
- PostgreSQL 16.2. `migrations/0001_phase0_schema.sql` is the Phase 0 schema **unchanged**; `0002_phase1_m1.sql` and `0003_phase1_m2.sql` are additive only (0002: dev org tokens, endpoint verify method, stored quote payload, system wallets; 0003: `kyc_status`, `task_reviews`, `payment_settlements`, `disputes`, `reconciliation_runs`). `0004_capability_layer.sql` (projects, project_versions, capabilities, runtime_profiles, executions, outbox_events) and `0005_github_registry.sql` (GitHub coordinates, resolved versions, `analysis_jobs`, evidence levels + `capability_evidence`, `isolated_adapters`) are additive too.
- Scripted agents and the E2E suite are Node ≥ 20 with no dependencies (`sim/`).

## Run the tests
```bash
scripts/run_e2e.sh            # fresh PG 16 in /tmp, cargo test, core with migrations, E2E suite -> tests/e2e_<date>.log
E2E_REPEAT=100 scripts/run_e2e.sh tests/e2e1_x100.log   # E2E-1 100 times
NULLDEV=/tmp/null.out scripts/run_e2e.sh                 # if /dev/null is not usable on the host
E2E_SUITE=http_workers scripts/run_e2e.sh tests/http_workers.log   # generic HTTP worker adapter vs local mocks (hermes, agno, crawl4ai, docling)
E2E_SUITE=capability scripts/run_e2e.sh tests/capability.log       # capability layer (mock runtime) + mock-disabled pass
E2E_SUITE=registry scripts/run_e2e.sh tests/registry.log           # v0.2 GitHub registry (FAKE GitHub fixtures) + scripts/api_smoke.sh
python3 scripts/negative_controls.py tests/negative_controls.log   # 18 builds, each with one guard broken; all must be caught
python3 contracts/manifest_parity_test.py                         # JSON Schema vs Rust validator, 34 cases + 5 fixtures
NEXUS_GITHUB_LIVE_SMOKE=1 scripts/github_live_smoke.sh             # OPTIONAL, off by default: one unauthenticated read-only call path to api.github.com
```
`scripts/pg_start.sh` starts a throwaway PostgreSQL. Set `PG_BIN` to point at any PostgreSQL 16 `bin/`. Under root it runs the server as `nobody`.

## What M1 does
| Area | Endpoints (`/v1`) | Notes |
|---|---|---|
| Sandbox bootstrap | `POST /sandbox/orgs`, `POST /sandbox/credits`, `POST /sandbox/sweep-deadlines` | Root dev token from the env, held in memory as a hash. Org dev tokens are stored as sha256 only. These stand in for the admin console and background worker. |
| Identity | `POST /agents`, `GET /agents/{id}`, `POST /agents/{id}/keys/{kid}/revoke`, `POST /agents/{id}/endpoints/{eid}/verify` | Public Ed25519 JWKs only. Each key needs a **proof-of-possession signature**, and any `d` field is rejected (also by the DB). An agent stays `pending_verification` until it verifies an endpoint with a signed request (`sandbox_key_proof`). That proves the agent controls its key, not its domain. |
| Request auth | every agent call | RFC 9421-style `Signature-Input` and `Signature` over `@method @target-uri content-digest`. Checks: `created` ≤ 300 s old, single-use nonce, `Content-Digest` matches the body, key not revoked, agent active. |
| Registry, discovery | `POST /agents/{id}/capabilities`, `POST /offers`, `POST /discovery/search` | Only active agents with a verified endpoint and an active offer are discoverable. Each score comes with plain-text reasons and a `sample_size`. |
| Task flow | `POST /tasks` → `/quotes` → `/authorize` → `/accept` → `/deliverables` → `/verifications`; `GET /tasks/{id}`, `/events`, `/receipt`; `POST /cancel` | Signed quotes and contract terms (`terms_hash` signed by A and B). The escrow reserve is posted at authorize. The verifier must be neither the provider nor from the provider's org. **pass** (only if the server-side schema + rubric agree) → VERIFIED, awaiting the Muse review; settled later by the worker (see M2 below). **fail** → retry, and the 3rd fail ends FAILED → REFUNDED. **inconclusive** → no payout; the task waits in SUBMITTED for Muse review, then the owner. |
| A2A | `POST /tasks/{id}/a2a/status-update` | `TASK_STATE_COMPLETED` → SUBMITTED only. It never verifies or pays (T-A2A-2). |
| Guards | all mutating POSTs | `Idempotency-Key` (same body → stored reply; different body → 409). `If-Match` on authorize, accept and cancel. Budget policy and delegation checks fail closed. A site-analysis target must be `127.0.0.1` or `localhost` (GR-5). Rate limits: 60 writes/min and 30 discovery calls/min per agent (429 + `Retry-After`). Errors are RFC 9457 problem+json. |
| Ledger, audit | `GET /wallets/{id}`, `GET /audit`, `GET /audit/verify`, `GET /nexus/key` | Double-entry postings, each with its own idempotency key. Receipts are signed by an ephemeral NEXUS key. `GET /audit/verify` recomputes the audit hash chain. |

## What M2 adds
| Area | Endpoints (`/v1`) | Notes |
|---|---|---|
| Muse review | `POST /tasks/{id}/review` (reviewer credential = sandbox root) | `approve` on VERIFIED → queues a settlement; `reject` → refund; `escalate_owner` → recorded, nothing pays. Approving an inconclusive result → 409 `INCONCLUSIVE_NEVER_PAYS`. |
| Settlement worker | background loop (`NEXUS_SETTLE_INTERVAL_MS`, default 500, 0 = off), `POST /sandbox/run-settlements`, `GET /tasks/{id}/settlement` | `SimulatedProvider.capture` → one idempotent settle txn (5% placeholder fee: B +2.85, fees +0.15) → SETTLED + `task_success`. `settlement_pending` is retried on the next round. |
| Disputes (simulated) | `POST /tasks/{id}/disputes`, `POST /disputes/{id}/resolve` | Requester only, while VERIFIED; holds the settlement; resolve `refund` / `settle`. |
| Payments (locked) | `GET /payments/status`, `POST /payments/intents`, `POST /payments/webhooks/simulated`, `POST /sandbox/payments/config` | Real-money requests → 403 `REAL_PAYMENTS_LOCKED` with the blocking gates. Startup refuses `NEXUS_REAL_PAYMENTS=1` and any config that enables real payments (exit 3). |
| Reconciliation | `GET /sandbox/payments/statement`, `POST /sandbox/reconcile` | Flags mismatches against a statement file; never edits the ledger. |

## Scripted agents (`sim/agents.mjs`)
- **A** (requester) creates the task and signs the contract terms.
- **B** (worker, `site-analysis`) fetches the local fixture site, measures HTML bytes, the meta description and image alt text, and cites evidence `{url, fetched_at, sha256}` for every finding.
- **C** (verifier) runs a JSON-schema check and the M2 rubric (required sections, evidence for every finding, evidence only from the task's local target), then re-fetches the evidence URLs and compares hashes. Text inside a deliverable is treated as data.
- **MUSE** builds the recorded review body (reviewer, verdict, notes).
- The fixture site is a fictional bakery served on `127.0.0.1:18090`.

## Not built yet
These are listed honestly in `docs/phase1/PHASE1_STATUS.md`:
- real domain proof
- ES256 keys
- the A2A card import/export DB path
- x402 simulation headers
- SSE streaming (`/events` returns JSON)
- the human-approval (202) path, full disputes (M3), key add/rotate
- a persistent NEXUS signing key, hosting, a dashboard and SDKs
- any real payment provider (only a refusing stub exists)

## HTTP worker adapter (`sim/http_worker.mjs`)
One generic adapter that turns an accepted task into a call to a configured HTTP worker service. The profiles are `hermes`, `agno`, `crawl4ai` and `docling`. It submits the result into the normal verify → Muse review → settle flow. It is tested against local mocks only (`sim/mocks/http_worker_mocks.mjs`, suite `sim/http_workers_e2e.mjs`: 58/58, local, preliminary). See `docs/integrations/HTTP_WORKERS.md`; credits are in `THIRD_PARTY.md`.

## Capability layer (ADR-016..018) and v0.2 GitHub registry (ADR-019, ADR-020)
| Area | Endpoints (`/v1`) | Notes |
|---|---|---|
| Projects | `POST/GET /projects`, `GET /projects/{id}`, `POST /projects/{id}/analyze`, `POST /sandbox/projects/{id}/trust` | Pinned to a full 40-char SHA. Analysis = static manifest validation of a local fixture or inline manifest; nothing fetched or run. |
| GitHub registry (v0.2) | `POST /projects/github`, `POST /projects/{id}/resolve`, `GET /projects/{id}/analysis-jobs` | Public repos only. `GitHubClient` trait (`src/github.rs`): `FakeGitHub` (fixtures/github, default and in every test) or `LiveGitHub` (cargo feature `live-github` + `NEXUS_GITHUB_MODE=live`, unauthenticated, read-only). Branch → SHA; one version per SHA; one queued analysis job per version; no worker consumes it in v0.2. Tenant only from credentials; tenant query params → 400. |
| Capabilities | `GET /capabilities`, `GET /capabilities/{id}` | Contract immutable. `evidence_level` claimed/detected/tested/executed; `runnable` only at executed. |
| Evidence (root only) | `POST /sandbox/capabilities/{id}/evidence`, `POST /sandbox/capabilities/{id}/level` | Raising a level needs a stored record (API + DB trigger). `executed` needs a succeeded execution on an isolated adapter, and none exists yet. |
| Executions | `POST /capabilities/{id}/executions`, `GET /executions/{id}`, `POST /executions/{id}/cancel` | Idempotency-Key per tenant. Router: kind → requirements → policy → budget → region → availability, then cost. Only the mock runtime (NEXUS's own handlers) is enabled; GitHub Actions/container/GPU/local are refusing stubs. |
| Webhook | `POST /webhooks/github` | HMAC-SHA256 (`NEXUS_GITHUB_WEBHOOK_SECRET`, env only). Writes an outbox event only. |
| Test hooks | `GET /sandbox/runtime/stats` | Root only: runtime submit count + GitHub mode. |
