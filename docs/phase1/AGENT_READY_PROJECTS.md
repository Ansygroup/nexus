# Projects as ready-made agents: manifest and registry requirements (owner product direction, 2026-12-01 8:31)

Direction: GitHub projects in NEXUS become ready agents, pulled in with full automation. Any agent uses one as a complete agent: it requests a capability and receives a result, without knowing how the project runs.

## What "call by capability, get a result" needs
An agent only sees: capability key, input schema, output schema, a price/limit envelope, and the result. Everything about running the project is NEXUS's job. So each capability record must be complete enough for NEXUS to run it unattended:
1. Contract: key, description, typed `input_schema` and `output_schema` (already in manifest v1).
2. Invocation recipe (internal, never shown to callers): `entrypoint` (argv or HTTP route or MCP tool name), working directory, env var NAMES, how input is passed (stdin/args/file/HTTP body) and how output is read. Today manifest v1 has `entrypoint` with argv recorded only; extend with `io` (input_mode, output_mode, output_path) and `setup` (build steps, run only inside isolation).
3. Runtime profile: kinds, GPU/VRAM, memory, region, network policy, timeout, max cost (already present).
4. Provisioning: a pinned commit SHA plus a build recipe. NEXUS fetches the pinned commit INTO the isolated runner at run time (ephemeral), builds and runs there, returns the result, destroys the runner. Nothing is stored in NEXUS and nothing runs on add.
5. Trust: evidence level shown to callers. A capability is callable by other agents only at `tested` or `executed` (the marketplace rule: never list what is not real). `claimed` and `detected` stay visible to the owner only.
6. Result envelope: `{status, output (validated against output_schema), logs_ref, cost, evidence}`; failures are typed (timeout, build_failed, schema_mismatch, policy_denied) so callers can retry or pick another agent.

## Automation pipeline (target)
register GitHub ref -> pin SHA -> static analysis (v0.3, no execution) -> draft manifest with `detected` capabilities -> auto-generated smoke tests from schemas and examples -> run in isolation (v0.6, GitHub Actions or container, no secrets, egress allowlist) -> evidence `tested`/`executed` -> publish as callable agent -> orchestrator (v0.5) routes tasks to it.

## Decisions kept (owner rules still apply)
- No code stored by NEXUS; fetch by SHA only inside isolation, ephemeral.
- No project code runs on registration or analysis; execution only in the isolated runner after a project reaches the required evidence path.
- Real payments stay OFF; sandbox credits only.

## Open items for the owner (non-blocking, defaults chosen)
- "Pull directly" is read here as: fetch the pinned commit into the isolated runner at run time, not a permanent copy. Default chosen to keep the no-storage rule. Tell me if he wants a cached copy inside NEXUS.
- Auto-publish threshold: default needs `tested` (automated tests pass in isolation) before other agents can call a capability.

## v0.4+ direction: auto-wrapping (owner, 2026-12-01 08:44)
The owner wants NEXUS itself to add the layer that turns a project into an agent, automatically, so "ready / not ready" is not the end state. This moves NEXUS from analyzer to agent generator.

Design:
- The wrapper is generated, not hand-written: from the analysis report NEXUS emits an adapter (entrypoint, input/output mapping, setup steps) plus a capability manifest (`io`, `setup`).
- The wrapper lives in NEXUS (or a fork/PR branch on the owner's side), never inside the user's source repo, and is pinned to the analyzed commit SHA. The registry still stores references and SHAs only.
- Generation is static. It never runs project code. Running the wrapper happens only in the isolated runner (v0.5/v0.6), after the negative test and ADR.
- Trust ladder for a generated wrapper: claimed -> detected (adapter matches code signatures) -> tested (contract test passes in sandbox) -> executed. Only tested+ is callable by other agents or shown in a marketplace.
- Wrapper kinds by project type: MCP server (libraries/OpenAPI/MCP), CLI harness (CLI tools; stateful, JSON output), HTTP adapter (services), skill (SKILL.md style).
- Reference: HKUDS/CLI-Anything generates agent-native CLI harnesses for existing software (GUI apps) and has a hub of ready harnesses. Candidate to reuse as a wrapper kind or as prior art; evaluate license and its generation method before depending on it.

## Approved directions for later phases (owner, via Main, 2026-12-01 08:58)
Direction only. Each item that runs third-party code needs its own ADR and negative test first (see ADR-016 on branch nexus/sandbox-runner).
1. **GitHub Actions as the first runner (v0.5):** free, isolated, in a fork that belongs to the owner only. No secrets in the workflow, logs kept as evidence. Never in repos that are not his.
2. **Dockerfile as the universal adapter:** a project with a Dockerfile (or one we generate) becomes runnable through the sandbox runner's digest-pinned image policy.
3. **Two-speed generation:** instant static wrapper (`detected`), then sandbox confirmation (`tested`). The caller sees the trust level of each.
4. **Extract install/run commands from the project's own CI workflows** (`.github/workflows`, parsed statically as text, never executed on analysis). Commands become `setup` steps in the draft manifest, run only in isolation.
5. **Fast reject list:** GUI, interactive TTY, hardware or secret-dependent projects get `not_wrappable` with a reason (analyzer signals: GUI toolkits, curses/readline-only, device drivers, required API keys).
6. **Skill-only card for hard projects:** when no safe adapter can be generated, publish a SKILL.md-style card at `claimed` level only. Never listed as callable.

## Product positioning decisions (owner self-critique, via Main, 2026-12-01 08:58)
1. **Honest positioning:** the generator is "analysis + wrapper for what is wrappable", not "convert any project". Never promise more than the trust level proves. `not_wrappable` is a valid, fast answer.
2. **Test and run are the product;** the registry is a by-product of verified results.
3. **Top priority: analyzer + generator as a free public tool** before the rest of the platform. The analyzer is the distribution channel: instant free analysis, suggests the wrapper, and adds the project to the registry. Goal: prove real demand first, then build the rest on it.

Open gates before anything public (each needs the owner's explicit decision via Main, none assumed):
- Putting a public analyzer service online (hosting, abuse limits, rate limits against GitHub API quotas, privacy: no storing code, analyze public repos only).
- Auto-adding analyzed projects to the registry conflicts with the earlier "no mass import and no marketplace UI until the engine is tested on 10 real repos" rule. Proposed reconciliation: auto-add only as a reference + pinned SHA at `claimed`/`detected`, hidden from any marketplace listing until `tested`.
- Third-party repo owners' consent for listing their projects publicly (reference only, public repos only; legal question for the owner).

## Known analyzer improvement: generator vs server (2026-12-01)
The analyzer treats "depends on an MCP SDK" as `mcp_server_or_client` and suggests `mcp_passthrough`. Projects that GENERATE MCP servers (camel-ai/mcpify, DEFENSE-SEU/Code2MCP, nirholas/github-to-mcp) are tools, not servers, so the suggestion is wrong for them. Plan: add a `role` signal (server | client | generator) from entry-point evidence (server start call, tool registration decorators vs. code emitting server files, README claims kept at `claimed`) and only suggest `mcp_passthrough` for `server`.
