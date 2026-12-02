# ADR-025 Docker container runtime: real local execution behind the ADR-021 policy

- **Status:** Implemented (2026-12-02). Owner direction relayed by the main agent (2026-12-02: "Go ahead with the Docker local manager (ADR-021) and real runtime adapters now"). Real payments stay locked; private data stays local.
- **Date:** 2026-12-02
- **Author:** NEXUS development agent (autonomous Phase-2 work, relayed through the main agent)

## Context
Every runtime adapter except `mock` and (since ADR-022) `github_actions` is a refusing stub, so a
capability whose runtime kind is `container` can never execute: "done = task in, finished result out"
is unreachable for anything that is not a built-in mock handler or a GitHub Actions job. ADR-021
already designed the isolation boundary (`sandbox/runner.py`: fixed locked-down `docker run` policy,
digest-pinned allowlisted images, per-commit owner approvals for third-party code, a hostile-payload
negative test) but its negative test has never been run (the build environment has no Docker) and no
adapter calls the runner.

## Decision
A new `DockerRuntime` adapter (`services/core/src/runtime_docker.rs`) executes `container`-kind
capabilities on the local Docker host THROUGH `sandbox/runner.py`, never around it.

1. **Enablement (fail-closed, same shape as ADR-022).** The adapter replaces the `container` stub only
   when `NEXUS_DOCKER_DISPATCH=1` AND `NEXUS_SANDBOX_ENABLE=1`; boot also requires `python3`, `docker`,
   `sandbox/runner.py`, and a passing negative-test log newer than `runner.py`. Any miss refuses to
   start the core (exit 4), never a silent fallback.
2. **Manifest contract.** The `command` entrypoint variant gains an optional `image` field:
   `name@sha256:<64 lowercase hex>` (schema + Rust validator + contract cases, parity-tested). The
   pinned image IS the code that runs; an optional field keeps every existing manifest valid.
3. **Approval surface.** For container execution the approval unit is the image digest on
   `sandbox/images.allowlist` (its documented purpose: "owner/main agent adds a verified digest"),
   enforced by `runner.build_command` on every run. `runner.py` gains `require_approval="image"` for
   this path; the per-commit `OWNER_APPROVED` gate stays unchanged for the third-party (`commit`) path.
   Nothing about the ADR-021 fixed policy (no network, read-only, non-root, caps dropped, limits) is
   loosened.
4. **Execution contract.** The adapter stages `<staging>/<execution_id>/input.json` (the validated
   input), runs `python3 runner.py <image> <dir> <argv...> --execute --require-approval image`, and
   parses the container's stdout as the result JSON. stdout is capped at 64 KiB and the wall clock at
   `min(timeout_seconds, 60)` by the runner; a non-zero exit, timeout, unparseable stdout, or an output
   that fails the capability's `output_schema` is a Failed execution (`OUTPUT_SCHEMA_MISMATCH` keeps
   the ADR-022 gate semantics). stderr (truncated) is recorded on the error, never in the output.
5. **Trust ladder unchanged.** `dispatchable` still requires evidence level `executed`; the adapter
   changes HOW a dispatch runs, not WHEN one is allowed. A fresh container capability starts at
   `claimed` and climbs only through signed runner evidence.
6. **Routing** uses the seeded `container-eu` profile (adapter `container`, network `none`), enabled
   per boot with `NEXUS_ENABLE_RUNTIME_PROFILES=container-eu` exactly like `gha-standard`. No schema
   migration.

## Consequences
- A `container` capability with a digest-pinned image and `executed` evidence produces a real result
  on the local Docker host, inside the ADR-021 isolation boundary.
- `gpu` and `local` stay refusing stubs; GPU needs hardware policy and `local` has no isolation
  boundary at all (a `local` run would be the host itself).
- Submit is synchronous (bounded at 60s + runner overhead), so `cancel` can only report
  `EXECUTION_FINISHED`/`RUNTIME_JOB_NOT_FOUND`; asynchronous cancel is future work.

## Honest v0 limits
- Inputs arrive only as `/work/input.json`; there is no artifact/bundle mount beyond it (vendored
  inputs need a new field and ADR).
- The 60s/512MiB/1-CPU ADR-021 ceilings cap job size; larger jobs need a policy ADR, not a flag.
- Docker shares the host kernel (ADR-021 residual risk stands: gVisor/Firecracker/rootless are the
  documented hardening path).
- The image allowlist is resolved per environment; the E2E pins the digest resolved at pull time, the
  same pattern the approved third-party ripgrep run used.

## Verification
- Rust unit tests: image-pattern validation, adapter validate() refusals (no image, bad digest,
  non-command entrypoint, oversized argv/timeout), runner-output parsing (success, schema mismatch,
  non-zero exit, timeout, truncation).
- `sandbox/tests/policy_test.py` (no Docker): image-approval mode still refuses without
  `NEXUS_SANDBOX_ENABLE=1`, without a negative-test log, and on unknown approval modes.
- Manifest parity (43/43 + 2 new image cases) and the existing contract suites unchanged.
- Live E2E (`docker-runtime-evidence.yml`, GitHub-hosted runner with Docker): negative test runs for
  real (ADR-021 gap closed), fixture capability climbs claimed→executed on signed evidence, then a
  dispatched execution returns a real container-computed result that passes the output-schema gate.
