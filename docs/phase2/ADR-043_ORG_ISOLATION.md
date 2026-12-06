# ADR-043: per-org isolation for container runs

Status: accepted (2026-12-06). Trigger: owner asked how NEXUS compares to AgentVerse OS (one isolated
container per project) and whether one project can break another.

## Before (facts read from code at ce5cc83)
- Every container run was already its own container: no network, read-only root, non-root, caps dropped,
  64 pids, 0.5 cpu / 128 MB, wall clock <= 60 s, digest-pinned allowlisted image, only that run's staging
  dir mounted read-only. No shared filesystem between two runs.
- Gaps: the run had no owner. Staging was flat (`staging/<execution>`), the container carried no org
  label, and there was no cap on concurrent runs, so one org could start unlimited containers and starve
  the host and every other org. Staged input stayed on disk after the run.

## Decision
1. `JobSpec.org_id`; container runs without it are refused (`ORG_REQUIRED`).
2. Staging is `staging/<org>/<execution>`; the runner (`--org`) refuses any mount that is not exactly that
   path for that org, and stamps `--label nexus.org=<org>` on the container.
3. In-flight cap per org (`NEXUS_SANDBOX_ORG_MAX`, default 2, range 1..16), refused as `ORG_QUOTA`. The
   slot is released when the run thread ends, whatever the outcome.
4. The staged execution dir is deleted when the run ends.

## Proof
- `sandbox/tests/policy_test.py` (no Docker): label, own-dir-only mount, org B refused on org A's dir,
  out-of-org dir refused, non-uuid org refused, org dir itself refused.
- `sandbox/tests/negative_test.py` (real containers): org A's container scans its whole filesystem for
  org B's staged secret and must not find it, with a positive control that it sees its own input.
- Rust unit tests: `ORG_REQUIRED`, quota per org (org B unaffected by A), slot freed on drop.

## Not done
No persistent per-project workspace, no per-org network (network stays `none`), no VS Code or agent
desktop. Those are separate decisions.
