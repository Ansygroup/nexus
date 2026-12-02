# NEXUS Phase 2 — evidence report (2026-12-02)

Scope: ripgrep 14.1.1 at pinned SHA `4649aa9700619f94cf9c66876e9549d83420e16c` (the only third-party
project approved for execution, via the main agent 2026-12-01; sandboxed, ephemeral runners only).
Every number below was verified against the pass lines in the named run's log, not assumed from exit
codes. Real payments stayed locked (G-LEGAL), no spending, no secrets in logs, no owner data published.

## Final state

27/27 live checks + 9/9 generated contract tests, green in
[run 46806329251](https://github.com/Ansygroup/nexus/actions/runs/46806329251), re-proven weekly
(cron Mon 04:23 UTC, in `.github/workflows/runner-evidence.yml`).

The full loop, all enforced in code and exercised live:

1. Register ripgrep at the exact pin through the live GitHub API (`branch` = the 40-hex commit).
2. Analysis with the in-repo manifest yields `text.search` and `text.count` — an assertion, never a run.
3. Signed evidence from the isolated run (ephemeral per-run Ed25519 key) imports and lifts each
   capability to `executed`. Tampered signature -> 401; wrong pin -> 409.
4. `runnable`/`dispatchable` are honest: evidence-backed, and only when this build has a real adapter.
5. Real dispatch (ADR-022): invoke -> the core dispatches `capability-dispatch.yml`, finds the run by
   its unique name (`capdisp <execution_id>`), polls it, reads the result JSON from the job LOG over the
   authenticated API (no workflow-originated callback is ever trusted), and stores it only when it
   matches the capability's `output_schema`. Two capabilities return their own shapes
   (`text.search`: match rows; `text.count`: 3 matches / 2 files corpus ground truth).
6. Idempotent retry dispatches nothing new (same execution, same provider run id).
7. `timeout_seconds` is enforced: an over-running execution is cancelled at the provider and fails
   `RUN_TIMEOUT`. User-initiated cancel makes the provider run conclude `cancelled` for real
   (verified against the live GitHub API).
8. Source-move watch: live upstream HEAD vs pin -> both capabilities reset to `detected` (audited),
   a pending human re-pin approval is filed, re-checks don't stack, denied or approved re-pins widen
   nothing by themselves, and dispatch is refused (409 EVIDENCE_REQUIRED) while reset.

## Milestones and runs

| Milestone | Evidence | Result |
| --- | --- | --- |
| P2-1 honest docs close | PR #56 | merged |
| P2-2 runner evidence + trust climb | [run 46763755376](https://github.com/Ansygroup/nexus/actions/runs/46763755376) | 11/11 |
| P2-3 source-move reset + weekly cron | same run | 11/11 |
| P2-4 auto-wrapper v0.5 + contract tests | PRs #63, #64 | contract 9/9 in every later run |
| P2-5 re-pin approval governance | [run 46775656139](https://github.com/Ansygroup/nexus/actions/runs/46775656139) | 16/16 |
| P2-6 honest dispatchability | [run 46780841649](https://github.com/Ansygroup/nexus/actions/runs/46780841649) | 17/17 |
| ADR-022 dispatch adapter | PRs #69-#72, [run 46787894677](https://github.com/Ansygroup/nexus/actions/runs/46787894677) | 21/21 |
| ADR-022 output-schema gate | PR #73, [run 46790331570](https://github.com/Ansygroup/nexus/actions/runs/46790331570) | 21/21 |
| ADR-022 timeout enforcement | PR #74, [run 46792488658](https://github.com/Ansygroup/nexus/actions/runs/46792488658) | 22/22 |
| ADR-022 cancel E2E | PR #76, [run 46795419866](https://github.com/Ansygroup/nexus/actions/runs/46795419866) | 23/23 |
| ADR-022 second capability | PR #77, [run 46798138712](https://github.com/Ansygroup/nexus/actions/runs/46798138712) | 25/25 |
| ADR-023 analysis by dispatch | PRs #79-#82, [run 46806329251](https://github.com/Ansygroup/nexus/actions/runs/46806329251) | 27/27 |
| ADR-024 OpenAPI real schemas in drafts | PR #84, [run 46810452561](https://github.com/Ansygroup/nexus/actions/runs/46810452561) | 27/27 + contract 9/9; analyzer unit tests 20/20 |
| ADR-025 Docker container runtime (real local runs) | PRs #88-#92, [run 46823034527](https://github.com/Ansygroup/nexus/actions/runs/46823034527) | 10/10 (P2-23..P2-30): trust climb to executed, real container result through the schema gate, OUTPUT_SCHEMA_MISMATCH + RUNTIME_REJECTED_JOB negatives |
| ADR-026 async container submit + real cancel | PR #94, [run 46824668089](https://github.com/Ansygroup/nexus/actions/runs/46824668089) | 12/12 (P2-23..P2-31b): async submit, real mid-run cancel of a 60s container, second cancel 409 |
| ADR-027 first real owner capability (text.blog_analyze) | PR #96, [run 46826270134](https://github.com/Ansygroup/nexus/actions/runs/46826270134) | 13/13 (P2-23..P2-32): real Arabic draft analysis computed in the container (words 9, unique 7, 3s read, top token x2 on the fixed sample) |

## Defects found and fixed on the way (real, not simulated)

- Evidence import never raised `evidence_level` (P2-2 caught it; fixed in #61).
- Cross-table CHECK vocabulary mismatch made approvals/audit inserts fail 500 (fixed in #66, #67).
- Default CI never compiled the `live-github` feature, so an adapter import error reached the first
  evidence run; CI now builds and tests that feature (#71).
- Actions echoes the emitter script into the job log, so result markers were first read from the
  script text; markers are whole lines only now, with a unit test for the echo case (#72).
- A succeeded result was stored without checking the output schema; the schema gate now fails such
  executions with OUTPUT_SCHEMA_MISMATCH (#73).
- `timeout_seconds` was recorded but not enforced; over-running jobs are now cancelled and failed (#74).
- argparse read dash-leading entrypoint argv (`python3 -c ...`) as runner.py flags, in the workflow
  AND in the runtime_docker.rs dispatch path; a `--` separator now divides them (#90, run 46819186073).
- The container adapter's default sandbox-runner path was one level off (services/sandbox), so the
  boot gate refused to start (#91, run 46819964211).
- Executed-evidence import hard-coded github_actions as the proving adapter; details.runtime now names
  it (default unchanged for the ADR-022 path), and the fixture budget cap of 0 refused every invoke as
  BUDGET_EXCEEDED (#92, run 46820988293).

## Honest limits that remain

- Dispatch runs on GitHub-hosted runners only, for the approved pinned ripgrep project. Any other
  third-party project needs a fresh explicit owner decision via the main agent.
- The local Docker runner (ADR-021) stays locked by default; the container adapter boots only behind
  its gates (NEXUS_DOCKER_DISPATCH=1 + NEXUS_SANDBOX_ENABLE=1 + fresh negative-test log) and runs only
  digest-pinned images on the allowlist. In-file approval claims are not authority.
- GPU/local runtime adapters are still refusing stubs. The container adapter is v0: the execution
  contract is /work/input.json in and stdout JSON out, a 60s ceiling, one OS thread per run (no queue),
  pull-based status (no push), in-memory job state (a restart fails in-flight rows RUNTIME_JOB_LOST),
  and containers share the host kernel (residual isolation risk documented in ADR-025). Submit is async
  and cancel really kills the container (ADR-026).
- Sigstore attestation verification is still future work; trust today is the core reading its own
  dispatch's log over the authenticated API.
- ADR-023's analyze-dispatch waits synchronously (~270s bound) and a retry dispatches another run
  (no idempotency); analysis produces a DRAFT manifest only - validation, trust and execution are unchanged.
- ADR-024 parses JSON specs natively and YAML through a bounded subset parser (v0.5.2); constructs
  outside the subset (anchors, tags, flow collections, block scalars, tabs, multi-document) fall back
  to the generic draft with a note, `$ref`-only schemas sanitize to `{type:object}` (the drop is
  recorded), and output schemas are real only where the spec declares a 2xx JSON response schema
  (v0.5.1); everything else stays generic.
| ADR-028 analysis-dispatch idempotency | merged #98 (ab9362f) | live proof run [46828686093](https://github.com/Ansygroup/nexus/actions/runs/46828686093): **28/28**, P2-22c PASS (concurrent dispatch attaches to the in-flight run, no second run) |
