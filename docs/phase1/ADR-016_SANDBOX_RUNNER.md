# ADR-016 Sandbox runner for third-party code

- **Status:** Accepted by the main agent (relayed as owner-approved direction, 2026-12-01). Real runs stay blocked by the code gates until a Docker host is ready, the negative test passes and `sandbox/OWNER_APPROVED` exists.
- **Date:** 2026-12-01
- **Branch:** `nexus/sandbox-runner` (never merged by this agent; the main agent owns the merge)

## Context
NEXUS may need to run code it did not write (verifier plugins, agent deliverable checks). ADR-011 says no third-party code in v1. The main agent relayed that the owner wants the foundation built under strict terms (relayed brief, not independently verified by the author; the owner must confirm in ADR review): no network by default, CPU/memory/time limits, full Docker isolation, a negative test and this ADR before any real run.

## Decision
Run each job in a fresh, single-use Docker container built by `sandbox/runner.py`. The runner only builds the `docker run` command from a fixed policy. Callers cannot pass raw docker flags.

Fixed policy (cannot be loosened by a job request, only tightened):
| Control | Setting |
|---|---|
| Network | `--network none` (default and only allowed value in this phase) |
| CPU | `--cpus` default 0.5, hard max 1.0 |
| Memory | `--memory` default 128m, max 512m; `--memory-swap` equal to memory (no swap) |
| Processes | `--pids-limit` 64 |
| Time | wall clock timeout default 10 s, max 60 s, enforced by the runner (kill + `docker rm -f`) and `timeout` inside |
| Filesystem | `--read-only` root; `--tmpfs /tmp` (size 16m, noexec,nosuid); code mounted read-only at `/work`; no other mounts |
| Privileges | `--user 65534:65534`, `--cap-drop ALL`, `--security-opt no-new-privileges`, default seccomp kept, no `--privileged`, no devices |
| Output | stdout/stderr captured and truncated to 64 KiB |
| Environment | empty; no host env, no secrets, no docker socket |
| Image | pinned by digest from an allowlist file; unknown images are refused |
| Lifecycle | `--rm`, unique container name, force-removed after the run |

Gates before a real run (all enforced in code):
1. Default mode is **dry-run**: prints the command, runs nothing.
2. A real run needs `NEXUS_SANDBOX_ENABLE=1` and an owner approval file `sandbox/OWNER_APPROVED` containing the approved ADR commit hash. Neither exists in this branch.
3. The negative test (`sandbox/tests/negative_test.py`) must have a passing log from the same host and image digest, recorded in `sandbox/tests/logs/`. The runner refuses real runs without a log newer than the policy file.

## Negative test (must fail closed)
Run inside the sandbox with hostile payloads, each must be blocked: outbound TCP/DNS, writing to `/`, writing to `/work`, fork bomb (pids limit), memory hog (OOM kill), CPU spin past the timeout (killed), reading host env/secrets, reaching `/var/run/docker.sock`, privilege gain (`setuid`, mount, chown), raw sockets. The test also checks the generated docker args contain every control in the table and that loosening attempts (network=bridge, memory=8g, extra mount, privileged) raise errors. The test payloads are written by us and are not third-party code.

## Not covered / residual risk
Docker shares the host kernel. A kernel escape defeats this. Later hardening options: gVisor (`--runtime=runsc`) or Firecracker, run on a dedicated host with no secrets, rootless Docker. Until then, only code the owner has reviewed may run, and never on the owner's main machine or a host holding credentials. Windows (owner's machine) runs Docker in a VM via WSL2, which helps but is not a guarantee.

## Consequences
Slower start per job (container per run). No network means jobs cannot fetch dependencies, so inputs must be vendored into the mounted dir. Network allowlists need a new ADR.

## Status of this work
Design, runner and policy tests (no Docker needed) are done. The Docker negative test is written but **has not been run**: the build environment has no Docker. No third-party code has been run.
