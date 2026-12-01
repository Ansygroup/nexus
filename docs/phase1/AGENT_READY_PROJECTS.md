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
