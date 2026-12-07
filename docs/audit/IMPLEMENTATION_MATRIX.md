# Implementation matrix (state of the integration branch, 2026-12-01)

Status codes: IV = IMPLEMENTED_AND_VERIFIED (test ran, result recorded), IU = IMPLEMENTED_BUT_UNVERIFIED, PI = PARTIALLY_IMPLEMENTED, DO = DESIGN_ONLY, MI = MISSING, SB = SECURITY_BLOCKED.

| Component (spec section) | Status | Where | What exists | Verification evidence | Gap |
|---|---|---|---|---|---|
| Core API, auth, tasks, ledger (sandbox credits) | IV | services/core/src/{auth,tasks,registry,settlement,payments}.rs | 40+ HTTP routes under /v1 | CI run 46581659646: cargo 33/33, E2E 75/75 | payments simulated only (by decision) |
| Discovery Engine (5.1) | MI | none | only manual registration of a repo via POST /v1/projects/github | | no search, no sync, no scheduler |
| Intelligence Engine (5.2) | PI | services/analyzer/analyze.mjs | static analysis, evidence = path + blob SHA, trust claimed/detected | CI analyzer job (node --check, 16 reports validate); no unit tests for detectors | not plugin-based, depth <= 3-4, no input/output schema extraction, false positives (generator vs server), 2 of 16 dogfood repos produce zero capabilities |
| Rust analysis worker | PI | services/core/src/github_registry.rs | analysis_jobs table, fake-GitHub fixtures | registry E2E 31/31 | does not use the analyzer; static manifest validation only |
| Capability model + manifest v1 (5.3, 5.4) | IV | services/core/contracts/capability-manifest.schema.json, src/manifest.rs | schema + validator, 5 fixtures, parity cases | manifest_parity_test, capability E2E 53/53 | no io/setup, no versioning/migration, no multiple-adapter fields; evidence level not in manifest by design |
| Draft manifest emitter | IU | services/analyzer/manifest.mjs | 12/16 dogfood reports yield schema-valid drafts | CI analyzer job | schemas generic, argv placeholder |
| Adapter/wrapper engine (5.5) | DO | docs/phase1/AUTO_WRAPPER_DESIGN.md | wrapper_suggestion only (a label) | | nothing generates or runs an adapter |
| Runtime engine (5.6) | PI | services/core/src/runtime.rs | RuntimeAdapter trait, MockRuntime, StubRuntime, profile selection | capability E2E 53/53, 2/2 with mock disabled | no real backend |
| Secure sandbox (5.7) | PI, SB | sandbox/runner.py | docker run policy builder, dry-run, 3 gates, empty image allowlist | policy_test 26/26 (local); negative_test not run (no Docker host) | not production isolation; OWNER_APPROVED gate checks file existence only |
| Registry engine (5.8) | PI | src/capabilities.rs, github_registry.rs, discovery/search route | projects, versions, capabilities, evidence levels, list/get | registry E2E 31/31 | no semantic search, no publish/unpublish/deprecate API |
| Orchestration (5.9) | PI | src/tasks.rs (task quote/accept/deliver/verify) | task protocol exists | E2E | no planner, no multi-capability workflow, no fallback chain |
| MCP/A2A interop (5.10) | IV | services/gateway/mcp_adapter.mjs, mcp_client.mjs, mcp.mjs; services/core/src/a2a.rs | MCP client adapter (an external MCP server's tools become capabilities), MCP server entry (find/describe/invoke/run_plan), A2A card import/export through the DB | mcp_adapter_test.mjs 13/13 and mcp_server_test.mjs 11/11 in CI; a2a_card_e2e.mjs 14/14 against the live core | no card produced by the real A2A SDKs; mcp.mjs dispatches every capability through the Actions runtime (RouterRuntime exists and is unused), so an http/mcp_stdio capability cannot be invoked from that entry |
| Trust engine (5.11) | PI | capability_evidence, set_level route | levels claimed/detected/tested/executed, sandbox-only level setter | negative controls | `executed` needs a trusted-runner signature plus a stored isolated execution; `tested` still accepts an unsigned record (open item). A new commit is a new `project_version`, so its capabilities start again at `claimed`: re-verification happens by construction, not by a timer. |
| Observability (5.12) | PI | audit_logs hash chain | audit chain verified in E2E | T-AUD-1 | no metrics, tracing |
| Async jobs / scale (9) | PI | analysis_jobs, outbox_events | tables + worker | | no queue, no backpressure measurements |
| CI/CD (13) | PI | .github/workflows/ci.yml | core job + analyzer job | green on 61d5634 | no lint/format, no dependency or secret scanning, no migration check job, remaining suites (E2E-1 x100, HTTP workers, negative controls) not in CI |
| Docs (16) | PI | docs/phase0, docs/phase1 | design docs | | most deliverable docs in section 16 do not exist yet |

Counts as assessed on 2026-12-01: components assessed 17; IV 3, IU 1, PI 11, DO 1, MI 2 (SB overlaps the sandbox row).

Corrected 2026-12-07: the MCP/A2A row above said both were missing, and both were already built when this matrix was written (the MCP adapter and its 13/13 test predate it, and the A2A card path landed in #186). With that row moved from MI to IV the counts are IV 4, IU 1, PI 11, DO 1, MI 1. Every other row still carries its 2026-12-01 assessment and has not been re-checked since.
