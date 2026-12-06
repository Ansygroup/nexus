# ADR-044: a persistent workspace per project

Status: accepted (2026-12-06). Trigger: the owner asked for the AgentVerse-style "one project, its own
space" capability, with the isolation policy unchanged and a real behavioural proof.

## Before
Every container run got a fresh staging directory mounted read-only at `/work`, and the container was
removed when it finished (ADR-025, ADR-026). Two runs of the same project could not see each other's
files: a run started from zero every time, so nothing longer than one 60-second run was possible.

## Decision
1. `JobSpec.project_id`. A run with a project gets a writable mount at `/workspace`; a run without one
   (analysis dispatch) gets no writable mount at all.
2. The tree is `<workspaces>/<org>/<project>` - `NEXUS_SANDBOX_WORKSPACES`, default `sandbox/workspaces`.
   The runner (`--workspace`, `--project`) accepts only exactly that path for that org, refuses symlinks,
   refuses a directory not named after the project, refuses a directory the container user (65534) could
   not write, and refuses if the workspace root and the staging root overlap in either direction.
3. The workspace root is created `0777` by the core so the non-root container user can write; the runner
   re-checks the mode bits per run and refuses a directory that is not other-writable.
4. Quota per project (`NEXUS_WORKSPACE_QUOTA_MB`, default 256 MiB, range 1..10240). Before a run starts,
   a workspace already over quota is refused with `WORKSPACE_QUOTA_EXCEEDED` and nothing is run. During a
   run the runner measures the tree once a second and kills the container when it grows past the quota.
5. `project_workspaces` row per project: `quota_mb`, `created_at`, `last_used_at`, `run_count`, `reset_at`.

## Cleanup policy (what stays, what goes, when)
- **Stays:** everything under `/workspace`. It is the point of the workspace and is never deleted by a run.
- **Goes at the end of every run:** the per-run staging directory (`/work`), the container's tmpfs, the
  container itself.
- **Goes on quota:** nothing. The run is killed and the data stays; further runs refuse to start until the
  workspace is back under quota or explicitly reset. A quota breach never silently deletes owner data.
- **Goes on explicit reset:** `POST /v1/projects/{id}/workspace/reset` deletes the tree, marks `reset_at`
  and writes an audit event. Nothing else deletes it.
- **Goes on idle sweep:** `POST /v1/sandbox/workspaces/sweep {"ttl_days": N}` (admin only, default 30) deletes
  workspaces unused for N days and audits each removal. There is no timer: the operator calls it.

## Proof
- `sandbox/tests/policy_test.py` (no Docker): the `/workspace:rw` mount and the `nexus.project` label, org A
  refused on org B's workspace, wrong-project directory refused, path outside `<root>/<org>/` refused,
  workspace without org refused, project without workspace refused, non-uuid project refused, non-writable
  directory refused, symlinked workspace refused, workspace root equal to the staging root refused.
- `sandbox/tests/negative_test.py` (real containers): a run writes `/workspace/keep.txt`, a **new** container
  reads it back (persistence is on the host, not in the container); project A scans its whole filesystem for
  a secret placed in project B's workspace and does not find it, while still seeing its own file; a run that
  writes past a 2 MiB quota is killed and its data is left on disk; org B cannot mount org A's workspace.
- Rust unit tests: the path is per org and per project, `WORKSPACE_QUOTA_EXCEEDED` mapping, tree byte count.

## Not done
No network inside the workspace (still `none`), no IDE, no docker-in-docker, no per-project service
network. Those are separate decisions and two of them are refused on policy.
