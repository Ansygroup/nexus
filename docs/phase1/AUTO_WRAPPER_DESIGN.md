# NEXUS Auto-Wrapper: design (v0.4+), DRAFT

Status: proposal for the lead agent to review and merge. Branch `nexus/auto-wrapper-design`, based on `nexus/v03-analyzer` (so it can reference the analyzer and manifest schema). Companion: `CLI_ANYTHING_ANALYSIS.md`.
Direction it serves: `AGENT_READY_PROJECTS.md` ("v0.4+ direction: auto-wrapping"). Rules kept: no code stored in NEXUS, no project code runs on register/analysis, fetch by pinned SHA only, run only in the isolated runner, payments stay OFF (`NXC_SANDBOX`).

## 1. Goal
Input: a GitHub reference that is **not agent-ready** (no manifest, no MCP, no OpenAPI, maybe only a README and a CLI).
Output, produced automatically:
1. An **analysis-backed capability manifest** (valid against `services/core/contracts/capability-manifest.schema.json`), every field tagged with trust `claimed|detected`.
2. A **wrapper bundle**: `SKILL.md`, a machine contract (OpenAPI 3.1 fragment and/or MCP tool list), and a **run adapter** (small, generated, declarative where possible).
3. **Generated contract tests** (from schemas + examples) so the wrapper can climb to `tested` in the sandbox.
A caller then sees only: capability key, input schema, output schema, price/limit envelope, result.

## 2. Principles
1. **Generate statically, run only in isolation.** Generation reads files through the GitHub API (HTTPS GET), at one commit SHA.
2. **Declarative before code.** Prefer an adapter described as data (`invoke` recipe) interpreted by a NEXUS-owned runner shim, over generating executable glue. Less code generated means less to trust.
3. **Evidence per field.** Each detected fact carries `{path, blob_sha, hint}` as the v0.3 analyzer already does.
4. **Honest uncertainty.** If input/output cannot be inferred, emit `needs_review` with the reason. Never invent a schema and call it detected.
5. **The wrapper lives outside the project.** In NEXUS storage as a record (references + generated text artifacts, no project source) or in a PR branch on the owner's fork. Pinned to the analyzed SHA. Re-generated when SHA changes.
6. **Untrusted input everywhere.** Target repo text is data (section 8).

## 3. Pipeline
```
register(ref) -> pin SHA -> fetch tree (API) -> [A] Detect -> [B] Classify -> [C] Extract interface
   -> [D] Synthesize I/O schemas -> [E] Emit wrapper bundle -> [F] Emit contract tests -> [G] Lint/validate
   -> draft manifest (detected) -> (later) sandbox run -> tested -> executed
```
All of A-G are pure functions of (tree, selected file contents at SHA). Deterministic, cacheable by `commit_sha + generator_version`.

### A. Detect: entry points
Signals, ranked by reliability. Each yields a candidate `entry_point{kind, ref, evidence}`:
| Ecosystem | Signals |
|---|---|
| Python | `pyproject.toml [project.scripts]`, `setup.py entry_points console_scripts`, `__main__.py`, `if __name__ == "__main__"`, `click/typer/argparse/fire` usage (AST) |
| Node | `package.json` `bin`, `main`, `scripts.start`, `commander/yargs/oclif` imports; MCP SDK imports (`@modelcontextprotocol/sdk`) |
| Go | `cmd/*/main.go`, `cobra` usage |
| Rust | `[[bin]]` in Cargo.toml, `src/main.rs`, `clap` derive |
| Services | `Dockerfile` EXPOSE/CMD, `docker-compose.yml`, FastAPI/Flask/Express route decorators, `openapi.(json|yaml)`, `swagger.json` |
| MCP | `mcp.json`, `server.json`, `@mcp.tool()` decorators, `FastMCP`, README "MCP server" claims (claimed only) |
| Skills | existing `SKILL.md`, `AGENTS.md`, `.claude/`, `skills/` dirs: import and normalize rather than regenerate |
| Libraries | public exports (`__all__`, `exports` field, `lib.rs` pub fns): lowest priority, need an explicit function pick |

### B. Classify: wrapper kind
Decision order: existing MCP server -> `mcp-passthrough`; OpenAPI/HTTP service -> `http-adapter`; CLI with machine output -> `cli-harness`; CLI without it -> `cli-harness` + `output_adapter` (stdout parse rules, flagged `needs_review`); library -> `lib-shim` (generated one-function entry, highest risk, off by default); docs-only -> no wrapper, report why. A repo can yield several capabilities of different kinds.

### C. Extract interface
- **CLI**: AST/regex over parser definitions gives commands, subcommands, options (name, type, default, required, help). Same technique as CLI-Anything's `skill_generator.py` `extract_commands_from_cli`, widened to more frameworks. Fallback: parse the README usage block and `--help` text *captured later in the sandbox* (probe step, section 6).
- **HTTP**: lift routes and models from OpenAPI, or from decorators with type hints.
- **MCP**: lift tool names + `inputSchema` directly.
- Pick **primary capabilities**: at most N (default 5) per repo, scored by README prominence, example presence, simplicity of I/O. More is noise. The rest stay as `detected_secondary`.

### D. Synthesize I/O schemas
- CLI options -> JSON Schema `input_schema` (flag->property, `type`->JSON type, choices->enum, required->required). Positional args -> ordered properties.
- Output: if `--json`/`--format json` exists, use it and mark `output_schema` as `{type: object}` until the sandbox probe infers shape. Else text mode: `{type: object, properties: {stdout: string, exit_code: int, artifacts: [path]}}`. Be honest: this is a *weak* contract and caps trust at `detected`.
- Files in/out: represent as `{kind: "file", name, max_bytes}`; the runner shim stages them. Never accept arbitrary paths from callers.
- Cap sizes and add `additionalProperties: false`.

### E. Emit wrapper bundle
Files (all text, all templated, NEXUS-owned templates):
```
wrapper/<owner>__<repo>@<sha7>/
  manifest.json          # capability manifest (schema-valid)
  SKILL.md               # agent-facing, generated from template
  contract.openapi.json  # per-capability POST /invoke/<key> request/response
  mcp.tools.json         # same tools in MCP shape
  adapter.json           # declarative run recipe (below)
  provenance.json        # generator version, SHA, evidence list, template hashes
```
`adapter.json` (declarative; runner shim interprets it):
```json
{
  "setup": [{"run": ["pip","install","--no-deps","-r","requirements.txt"], "network": "allow:pypi"}],
  "invoke": {"kind": "cli", "argv": ["python","-m","pkg.cli","convert","{input.file}","--format","{input.format}"],
             "cwd": ".", "env_names": [], "stdin": null,
             "input_files": {"file": "/work/in/file"},
             "output": {"mode": "json_stdout", "artifacts_glob": ["/work/out/*"]}},
  "limits": {"timeout_s": 60, "mem_mb": 1024, "network": "none"},
  "result_map": {"status": "exit_code==0 ? ok : failed"}
}
```
Rules: argv is a list, never a shell string. Placeholders only from validated input. No secrets in recipe, `env_names` are names only.

`SKILL.md` generated from a NEXUS template (same frontmatter style as CLI-Anything's: `name`, `description`) with: what it does, capability keys, input/output schema summary, example calls, limits and price envelope, trust level, "how errors look" (typed: `timeout, build_failed, schema_mismatch, policy_denied`). Extra: a **provenance footer** (SHA, trust, generator version) so a reader knows it is machine-made.

### F. Contract tests (auto)
For each capability: (1) schema self-test (examples validate), (2) **smoke**: run with the smallest example input in the sandbox, assert exit 0 and output validates, (3) **negative**: bad input is rejected before run, (4) **limits**: timeout and size caps trigger typed errors, (5) **no-egress**: network-off run fails cleanly. Example inputs come from README code blocks, `examples/`, test fixtures, or synthesized from schema (min valid values). Without any example the capability stays `detected` ("no executable evidence").

### G. Lint / validate
Manifest schema, adapter schema, argv safety (no shell metachar interpretation, no `sh -c`), placeholder coverage, SKILL.md lint (extend `skills_lint.py`), size caps, no secret-looking values, license gate (copyleft capability flagged as in `fixtures/capability/copyleft_tools.json`).

## 4. Trust ladder for wrappers (extends existing)
`claimed` (README/LLM said) < `detected` (static extraction, matched signatures) < `tested` (contract tests pass in sandbox) < `executed` (real task completed and verified). Only `tested`+ is callable by other agents. Generated wrapper starts at `detected` at best. A wrapper that changes (new SHA, new generator version) resets to `detected`.

## 5. Where an LLM may help (and where not)
Allowed, optional, off by default for v0.4: (a) summarizing README into `description`, (b) proposing example inputs, (c) choosing among ambiguous entry points, (d) drafting SKILL.md prose. Rules: the LLM sees only extracted facts plus README, in a **delimited data block**; output is parsed into a fixed JSON shape and *validated*; anything LLM-sourced is `claimed`, never `detected`. The LLM never emits argv, shell, or code that is executed. Deterministic extraction is the spine, so results are reproducible and auditable.

## 6. Probe step (v0.5, sandbox only)
Once the isolated runner exists: run `<entry> --help`, `<cmd> --help` per subcommand, and `--version` with network off, capture text, refine the schema (this is how we recover options AST missed, like dynamic argparse). Probe output is untrusted text, parsed by NEXUS code. Same for HTTP: start service, fetch `/openapi.json`, `/docs`. Probe results can promote claims to `detected` with evidence `{probe, sha256(output)}`.

## 7. Integration with what exists
- **Analyzer** (`services/analyzer/analyze.mjs`): add `entry_points[]` and `interface[]` to the report (report_version 0.4). Reuse its trust/evidence format.
- **Manifest** (`capability-manifest.schema.json`, `src/manifest.rs`): the generated `manifest.json` must pass both the JSON schema and the Rust validator (use `manifest_parity_test.py` as the gate). Add optional fields: `adapter_ref`, `wrapper_kind`, `generator_version`.
- **Registry**: store wrapper bundle hash + SHA; text artifacts only. Migration `0006_wrapper_bundles.sql` (table: capability_id, commit_sha, generator_version, bundle_sha256, trust, created_at).
- **HTTP worker adapter** (`sim/http_worker.mjs`): the `http-adapter` kind reuses its guards (local-only in sandbox, size cap, bounded retry, idempotency key).
- **Skills** (`docs/skills/`): wrapped capabilities appear to callers through the existing `nexus-requester` skill; they do not get new skills each. The per-capability SKILL.md is for discovery and humans.
- **Prior art as a provider**: if the target is software CLI-Anything already has a harness for (check `registry.json` by name/homepage), emit `provider: cli-anything` with their `install_cmd` pinned by SHA and `skill_md` link, instead of generating our own.

## 8. Threat model (short)
| Threat | Mitigation |
|---|---|
| Prompt injection from repo text (README, comments, docs telling an agent what to do) | Repo text is data; LLM use optional, delimited, output validated, LLM output never executable, never gains tools |
| Malicious `setup.py`/postinstall/build scripts | Never run on register or analysis. In sandbox: no secrets, no NEXUS tokens, egress allowlist (package registry only during setup, none during invoke), CPU/mem/time caps, ephemeral FS |
| Command injection through generated argv | argv arrays, placeholders from JSON-schema-validated input, no shell, file inputs staged by runner under fixed paths |
| Path traversal / arbitrary file read via file params | Callers pass content or NEXUS file handles, never paths |
| Supply-chain swap after analysis | Everything pinned to commit SHA; deps from lockfile where present; flag unpinned deps as risk |
| Fake capability (README lies) | `claimed` never callable; needs sandbox tests |
| Output exfiltration of secrets | No secrets in sandbox; output size caps; output validated against schema |
| License problems | Gate on license; copyleft flagged; never vendor code |
| Poisoned wrapper regeneration | Provenance + template hashes; generator version in bundle; diff review before auto-publish at first |

## 9. Brainstorm (real options, with my take)
1. **Two-speed generation.** *Fast lane* (static, seconds, free): detect + manifest + SKILL.md, trust `detected`. *Slow lane* (sandbox probe + tests, minutes): promotes to `tested`. Registry shows lane status per project. **Take**: this is the spine.
2. **"Wrap by convention" for the 80% case.** Most useful repos are one of: Click/Typer CLI, FastAPI app, Express app, MCP server, Dockerized service. Ship 5 recipes, solid, instead of a general solver. **Take**; add recipes by frequency from analyzer results (we already have 10 reports: click, ripgrep, express, docling, crawl4ai, agno, cli, mcp servers...).
3. **Use the repo's own tests as the contract test.** If the project has tests and CI, mine its CI workflow for the exact install+run commands (`.github/workflows/*.yml`): that is a known-good build recipe, written by the authors. Parse `run:` steps into `setup`. **Take, high value**: turns a guess into evidence (`detected` with CI-file evidence), and the analyzer already detects CI.
4. **Dockerfile as the universal wrapper.** If a Dockerfile exists, the adapter is just "build, run with args". Skips language-specific logic. **Take**; needs the sandbox to support container builds (GitHub Actions can).
5. **Wrap through GitHub Actions only.** The "runner" is a workflow in the owner's fork, triggered by `workflow_dispatch`, no infra of our own, free tier, logs as evidence. **Take as the first runner (v0.5)**; matches the free-first rule. Limits: queue latency (tens of seconds), 6h cap, public-fork visibility. Open question on private repos.
6. **Self-describing capability from `--help` diffing.** Fuzz `--help` of subcommands in sandbox to build the tree. **Take as probe (section 6)**; cheap and robust.
7. **LLM-written adapter, human-approved.** For hard repos only, an LLM drafts `adapter.json` in a PR; the owner or a verifier agent approves; stays `claimed` until tests pass. **Maybe, v0.6+**; keep behind the "deep" mode.
8. **Marketplace flywheel.** Each wrapper is also a PR to the project ("agent-ready" badge + `nexus.manifest.json` in their repo). Authors adopt, and next time we need no wrapper. **Maybe** (needs owner OK: outreach). Gives distribution and cuts our maintenance.
9. **Wrapper confidence score** shown to callers: `0-100` from evidence count, test coverage, example presence, age, stars, license. Sort discovery by it. **Take**, simple, helps pricing.
10. **Skill-first for the long tail.** For repos too hard to run, emit only SKILL.md + manifest as *documentation for humans/agents*, trust `claimed`, not callable. Zero risk, still useful as a catalog. **Take** (ready/not-ready is not a dead end).
11. **Cross-provider capability keys.** Normalize to keys like `text.convert`, `doc.extract`, `web.crawl`, so 5 wrapped projects compete for the same key. This is the matrix idea from CLI-Anything. **Take**, v0.5.
12. **Cost-aware wrapping.** Estimate run cost from runtime hints (GPU deps, model downloads) and refuse to publish capabilities above the cost envelope. **Take**, uses existing `runtime` field.
13. **Reject list.** Repos needing GUI, interactive TTY, hardware, or secrets get `not_wrappable` with a reason, fast. **Take**, saves compute and honesty.
14. **Wrapper as a "diff" against upstream.** Keep wrappers tiny (adapter.json) so a SHA bump usually only re-runs tests. Auto-PR "bump SHA" when tests pass. **Take**, maintenance story.

## 10. Phased plan
- **v0.4a (no sandbox, ~1 week)**: analyzer emits `entry_points`/`interface` for Python+Node CLIs (AST), CI-derived setup (idea 3), manifest + SKILL.md + adapter.json generator, validators, golden tests on the 10 existing reports. Exit: generated manifests for click/ripgrep/express pass schema and Rust validator; SKILL.md passes lint.
- **v0.4b**: HTTP/OpenAPI and MCP passthrough recipes; Dockerfile recipe; reject list; confidence score; migration 0006.
- **v0.5**: runner on GitHub Actions (isolated, no secrets, egress rules), probe step, contract tests, promotion to `tested`. Needs its own ADR and negative test, per existing rule.
- **v0.6**: `executed` via real tasks + independent verifier; capability-key normalization; optional LLM assist; PR-to-upstream flywheel (owner approval needed).

## 11. Acceptance criteria (v0.4a)
1. For each of the 10 reports in `services/analyzer/results/`, the generator either emits a schema-valid wrapper bundle or a `not_wrappable` with a reason. No crash.
2. Determinism: same input -> byte-identical bundle (hash equal).
3. No network call except GitHub API GETs; no project file written to disk outside a temp dir; no code execution (asserted by test that stubs `child_process`).
4. Every detected field has evidence; every LLM-sourced field is `claimed` (if LLM mode on).
5. argv safety tests: shell metacharacters in repo-controlled strings never reach a shell form.
6. Injection test: a fixture repo whose README contains instructions aimed at an agent produces no change in output beyond quoted data.
7. Wrapper trust never exceeds `detected` without a sandbox record.

## 12. Open questions for the owner (defaults chosen, non-blocking)
1. Where do generated wrappers live: NEXUS DB only (default) or also a PR branch in the owner's fork?
2. Allow the optional LLM-assist lane (default: off until v0.5)?
3. OK to open "agent-ready" PRs on third-party repos later (default: no outreach without his approval)?
4. Deep-mode LLM harness generation à la CLI-Anything for selected projects (default: off).
