# Dependency map

Rust (services/core/Cargo.toml, locked by Cargo.lock): axum 0.8, tokio 1, sqlx 0.8 (postgres), serde/serde_json, uuid, chrono, ed25519-dalek 2, rand 0.8, sha2, base64, hex, async-trait, hmac; optional ureq 2.12 behind feature `live-github` (off by default).
Node (sim/, analyzer/): no package.json, no npm dependencies; uses Node 20 built-ins only (fetch, fs, crypto).
Python: jsonschema (CI only, `pip install jsonschema`, not pinned). Sandbox tests use stdlib.
Infrastructure: Postgres 16 (CI service container), Docker (sandbox, not available in the dev workspace).
Flow: analyzer (Node) -> report JSON -> manifest.mjs -> draft manifest -> (manual) POST /v1/projects -> manifest.rs validation -> capabilities table -> runtime.rs (mock). The Rust registry does not call the analyzer yet; the sandbox runner is not called by core.
Risks: jsonschema unpinned in CI; no lockfile for Node (none needed); no dependency scanning job.
