# NEXUS Phase 1 - the M1 "Still unbuilt" list (2026-11-30), kept as history

Moved out of `PHASE1_STATUS.md` on 2026-12-07: it sat in the middle of the document and a reader going top-down
reached it before the maintained list, so it read as the current state. It is not. The maintained list lives under
"M2 - pilot flow + payment seams" in [PHASE1_STATUS.md](PHASE1_STATUS.md); where the two disagree, that one wins.

- Real domain proof (well-known file / signed Agent Card over HTTPS)
- ES256 keys; key add/rotate
- ~~A2A Agent Card import/export through the DB (T-A2A-1 DB path)~~ done 2026-12-07: `services/core/sim/a2a_card_e2e.mjs` 14/14 against the live core (import as a draft, lossless export, cross-org round trip, every refusal stores nothing). Cards from real A2A SDKs are still unbuilt.
- ~~MCP adapter~~ built before this list was written, so the line was stale: `services/gateway/mcp_adapter.mjs` + `mcp_client.mjs` (external MCP server -> capabilities, real stdio JSON-RPC), 13/13 in CI; and the other direction, `services/gateway/mcp.mjs` (NEXUS as an MCP server: find/describe/invoke/run_plan), 11/11 in CI (`services/gateway/tests/mcp_server_test.mjs`). Still open (checked against the code 2026-12-07: `services/gateway/mcp.mjs:11` still wires a single `ActionsRuntime` for the whole server, with no per-capability runtime dispatch): `mcp.mjs` dispatches every capability through the Actions runtime, so a capability whose own runtime is http or mcp_stdio cannot be invoked from that entry.
- ~~x402 simulation headers (T-X402-SIM-2)~~ done 2026-12-07: `services/core/sim/x402_sim_e2e.mjs` 18/18, twice in CI (v1 flag off and on). T-X402-SIM-1 (the escrow mapping) is done too: `services/core/sim/x402_escrow_e2e.mjs` 8/8.
- Human-approval 202 path and `/approvals` (M3)
- Full disputes (M3; simulated hooks exist since M2)
- ~~SSE streaming for `/events`~~ done 2026-12-04: `GET /v1/tasks/{id}/events` with `Accept: text/event-stream` streams the transitions (resumable with `Last-Event-ID`, closes on a terminal state); the plain GET still returns the JSON list.
- ~~`GET` list endpoints for quotes and capabilities~~ already built, the line was stale: `GET /v1/tasks/{id}/quotes` (services/core/src/tasks.rs:230, `can_read`-checked, exercised in sim/e2e.mjs) and `GET /v1/capabilities` with `?key=` filtering (services/core/src/capabilities.rs:239, exercised in sim/capability_e2e.mjs).
- Contract fuzzing, chaos tests, load tests, `cargo audit`, nightly ×100, CI
- Persistent signing keys, hosting, dashboard, SDKs
- The pilot target of 500 tasks
- Any real payment: blocked by G-LEGAL.
