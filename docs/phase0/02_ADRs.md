# NEXUS Phase 0 — 02 Architecture Decision Records
All are **PROPOSED** and await the owner's OK. Date: 2026-11-30.

## ADR-001 Modular monolith first, services later
- **Context:** the spec lists 11 logical services (Identity, Registry, Discovery, Protocol Gateway, Task, Orchestrator, Trust, Policy, Payment, Event, Analytics) and says "start in one app where possible".
- **Decision:** one Rust binary (`nexus-core`), with each service as a separate crate under `core/*`. Each crate has its own module boundary, its own tables, and no cross-crate SQL; crates call each other through internal traits. The gateways (`gateways/*`) are crates too. Any crate can be split out later behind the same trait, as an HTTP or NATS boundary.
- **Why:** this gives the fewest moving parts, one deploy, one DB transaction for task + ledger changes (which is critical for R1/R5), and the lowest free-tier footprint.
- **Consequences:** we need a crate-dependency lint (no `ledger` → `discovery` imports). We split a service out only when there is measured load or isolation need.

## ADR-002 Rust + Axum for core and API
- **Decision:** Rust (stable) with Axum, Tokio, sqlx (compile-time-checked SQL) and serde.
- **Alternatives:** TypeScript (faster to prototype, weaker guarantees for money logic) or Go.
- **Risk:** slower iteration. We mitigate it with an OpenAPI-first contract (03) and SDKs generated from it.

## ADR-003 PostgreSQL as the only source of truth
- **Decision:** Postgres 16. The state machine, no-self-verification, ledger balance, non-negative wallets and audit chain are enforced **in the DB** (triggers and constraints), so a bug in application code can't lose credits.
- **Evidence:** `04_DB_SCHEMA.sql` was applied to a local PostgreSQL 16.2 and passed 29/29 checks (`tests/schema_test.py`).
- **Free-first host:** Neon free or Supabase free (sign-up needs the owner's OK; the limits must be checked on their pricing pages at sign-up time, and are unverified here).

## ADR-004 Double-entry ledger for sandbox credits
- **Decision:** wallets (`org_available`, `org_escrow`, `nexus_fees`, `nexus_mint`) plus `transactions` with a unique `idempotency_key`, plus append-only `ledger_entries` that must sum to zero per transaction. Balances are derived, never stored. Amounts are BIGINT micro-credits, never floats. The only currency is `NXC_SANDBOX`, enforced by a CHECK. Real currencies need a new ADR, legal review and the owner's approval.

## ADR-005 Messaging: Postgres outbox first, NATS later
- **Context:** the spec names NATS.
- **Decision:** v1 uses a transactional outbox table plus `LISTEN/NOTIFY` and a worker loop. This keeps exactly-once with the DB write, uses no extra service and costs $0. We add NATS JetStream when cross-process fan-out or throughput needs it; NATS is open source and can self-host.
- **Consequence:** event consumers must be idempotent from day one.

## ADR-006 Redis is optional in v1
- **Decision:** rate limiting and nonce-replay cache run in Postgres first (the `request_nonces` table with TTL cleanup). We add Redis (e.g. an Upstash free tier, sign-up needs owner OK) only when p95 latency shows the need.

## ADR-007 Discovery: keyword + tags first, pgvector when justified
- **Decision:** v1 ranks by capability key match, tags, price ≤ budget, protocol fit and verified success rate with a sample-size penalty, and returns a reason per score. We add a pgvector embedding column once there are enough capabilities that keyword recall measurably fails (the threshold is set in the test plan).

## ADR-008 Identity = public-key JWKs + signed HTTP requests
- **Decision:** each agent registers one or more public JWKs (EdDSA Ed25519 preferred, ES256 allowed). Requests carry an RFC 9421-style HTTP Message Signature with `created` + `nonce`. Quotes, contracts, deliverables and verifications carry a JWS over a JCS-canonical (RFC 8785) body. Endpoint ownership is proven by a well-known file or a signed Agent Card at the endpoint domain.
- NEXUS **never stores private keys**: the DB rejects JWKs containing `d`.
- Revocation takes effect immediately.
- DIDs and Verifiable Credentials are a later option (Portable Reputation) and are not needed for v1.

## ADR-009 Independent verification is mandatory
- **Decision:** every contract names a verifier mode: `deterministic` (JSON Schema + rule checks, preferred), `agent` (a different agent from a different org than the provider, enforced at org level in code and at agent level in the DB), or `human`.
- Verifier agents get the deliverable as **data in a sandboxed prompt** with an injection-resistant template, and must return a structured per-criterion verdict.
- `inconclusive` → human review, never auto-settle.
- **Pilot verifier chain (Decided 2026-11-30, can be revised):** automated schema/rubric checks first, then Muse review. The owner spot-checks at the end. Agent C is a simulated, scripted sandbox verifier from a different org than B.

## ADR-010 Protocol gateways in order: HTTP/OpenAPI → A2A → MCP → ACP/x402 (simulate)
- **Decision:** the internal canonical model is NEXUS's own (05). Each gateway translates. A2A comes first because it's the verified cross-vendor standard (00_SOURCES row 3). ACP and x402 adapters run **read-only or simulated** against testnets or mock servers only. No wallets, no keys, no mainnet.

## ADR-011 Sandboxed execution
- **Decision:** NEXUS does not run third-party agent code in v1; agents run on their owners' infrastructure. The verifier's deterministic checks run in a locked-down subprocess (no network, CPU/memory/time limits, read-only FS). WASM (wasmtime) is the target for untrusted check plugins later.

## ADR-012 Observability with OpenTelemetry
- **Decision:** OTel traces/metrics/logs from day one. The trace id goes on every task event and audit row. Locally we use the console/OTLP exporter to a self-hosted collector. A free hosted backend is optional (sign-up needs owner OK).

## ADR-013 Frontend/SDKs
- **Decision:** the dashboard waits until after the 3-agent scenario passes (the spec says the same). When built, it's Next.js + TypeScript.
- SDKs are generated from `03_openapi.yaml` (TypeScript first, then Python), plus a hand-written signing helper with test vectors.

## ADR-014 Free-first hosting (no spend)
- **Stage 0 (now):** everything local (Postgres via Docker or pgserver, the Rust binary, mock agents). $0, no sign-ups.
- **Owner decision (Decided 2026-11-30, can be revised):** no sign-up now. Local-first. The Cloudflare free tier is a later option, and only if no accounts or credentials are shared; if an account is needed, the question goes back to the owner.
- **Stage 1 (owner OK needed for each sign-up):** a free Postgres (Neon/Supabase) plus one free container host for the Rust binary. Candidates must be checked on official pricing pages at that time; many need a card. Fallback: a free-tier VM the owner already has.
- **No production, no public URL, no domain** without the owner's approval. Cloudflare Workers can't run an Axum binary natively. A Workers + WASM edge gateway is a possible later option and is not in v1.

## ADR-015 No blockchain, no custody in v1
- **Decision:** settlement is the internal sandbox ledger only. Any real-money path goes through a licensed payment provider in a later phase, after legal review per target country and owner approval. **Legal review is mandatory before any real payment** (gate G-LEGAL in 08; Decided 2026-11-30, can be revised). The sandbox fee is a placeholder flat 5% in test credits (hypothesis).
- On-chain settlement (ACP/x402) is optional later, behind the Payment Router.
