# AgentVerse: what a persistent per-project container needs, and where it could live

Status: options paper, 2026-12-07. Nothing here is deployed, no account was created, no spend. It answers two
questions ADR-046 left open: what has to change in `runtime_docker` for a container to stay alive instead of
running a 60-second job, and which host could carry it.

## 1. What today's runtime actually does

`services/core/src/runtime_docker.rs` (475 lines, ADR-025) runs one capability job:

- `sandbox/runner.py` builds a `docker run` with a fixed policy: `--network none`, read-only root, non-root user,
  capabilities dropped, CPU/memory/pids limits, a wall clock (<= 60 s), digest-pinned images from an allowlist.
- the validated input is staged at `<staging>/<execution_id>/input.json`, mounted read-only at `/work`; the
  container prints a result JSON on stdout and the output-schema gate (ADR-022) checks what it printed.
- submit returns at once and the run happens on a background thread, so a cancel can land mid-run (ADR-026).
- enablement is fail-closed: `NEXUS_DOCKER_DISPATCH=1` + `NEXUS_SANDBOX_ENABLE=1` + python3 + docker + a passing
  negative-test log newer than `runner.py`, or the core refuses to start.

A project workspace already exists and is real: `<workspaces>/<org>/<project>` (`NEXUS_SANDBOX_WORKSPACES`),
mounted writable for that project's runs, with a quota row, an explicit reset and an idle sweep. That part needs
no new work.

## 2. What has to change for a container that stays up

| Piece | Today | Needed | Rough size |
|---|---|---|---|
| Lifecycle | `docker run` per job, bounded by the sandbox wall clock | `create` / `start` / `stop` / `exec` per project, bounded by an idle TTL instead of a wall clock | ~600-900 lines Rust + tests (a container registry row: id, host, port, started_at, last_used_at, state) |
| Reaper | none (each run ends) | a sweeper that stops containers idle past the TTL, and restarts crashed ones | ~150 lines, one endpoint plus a worker |
| Reachability | `--network none` | an inbound HTTP port per project, published to a private network, behind a reverse proxy that carries the session cookie and the org check | ~200 lines proxy + auth, plus the per-project routing table |
| Runner policy | one-shot `docker run` string | the same policy builder, extended to long-lived containers: the image approval gate has to bind to a container's whole life, not to one run | ~200 lines python + its negative tests |
| Output gate | output-schema check on the printed JSON | **nothing to check**: an interactive shell has no schema. This is a policy hole and needs an explicit decision, not a quiet removal | a decision, not code |
| Isolation proof | workspace API test (done, PR #192) | two containers, one per project, one tries to read the other's tree; this is the test that decides whether the design holds | needs the host |

Estimate: three to five focused sessions for the code, and the isolation test comes first because it can kill the
design. The IDE itself (code-server) is the smallest part: ADR-046 measured it at 153-154 MB idle per instance,
258-260 MB with a browser page loaded, three projects peaking around 780 MB.

## 3. Where it could live

| Option | Docker | Free? | Limits that matter here | Owner involvement |
|---|---|---|---|---|
| This sandbox | **no** (no `docker`, `dockerd`, `podman`, no `/var/run/docker.sock`) | - | 1 CPU, 1993 MB | none, but it cannot host this |
| **Oracle OCI Always Free (ARM)** | yes, on Ubuntu / Oracle Linux images | yes, always-free | **2 OCPU / 12 GB total** for Ampere A1 (reduced from 4 / 24 during 2026; instances above the new limit were terminated after 2026-08-18), 1,500 OCPU-hours + 9,000 GB-hours per month, 200 GB block storage total, one home region, ARM64 images only. Idle instances may be reclaimed: under 20% CPU (95th percentile), network and memory over 7 days | account, card for identity verification (see note) |
| GitHub Codespaces | yes | 120 core-hours + 15 GB storage per month on the free plan | about 60 hours a month on a 2-core machine, metered as money with a spending limit to set to 0; per-user, not an always-on server | account |
| Google Cloud e2-micro / AWS free tier | yes | time-limited, not always-free | needs a billing account with a card | account, card |

The Oracle row is the one ADR-046 did not have. It is the only option in this table that is both free for the
life of the account and able to run a Docker daemon, and 2 OCPU / 12 GB is roughly six times this sandbox's
memory - enough for three to five code-server instances with room to spare.

Two things about it are not free of strings:

- **Idle reclamation.** A container that sits under 20% CPU, network and memory for seven days can be reclaimed.
  A project IDE that nobody opens looks exactly like that. Mitigation is a real question (a heartbeat job, or
  accepting that a reclaimed instance is rebuilt from the workspace on next open - the workspace tree is on block
  storage, which is not what gets reclaimed).
- **ARM64 only.** Every image in the allowlist has to exist for `linux/arm64`. Today's allowlist is empty, so
  nothing breaks yet, but any image added for x86 will not run there.

Note on the card: Oracle's signup flow asks for a card for identity verification in practice. The vendor docs page
I fetched does not state it, so treat it as unverified until the owner goes through signup. Either way the account
and the card are the owner's decisions, not mine, and no account was created for this paper.

## 4. What I would not do

Build the IDE before the cross-project isolation proof exists on the real host. On this sandbox that proof cannot
exist: one kernel, one user, no container boundary (ADR-046 said so, and the workspace test in PR #192 says
plainly what it does and does not prove). An IDE without that boundary is worse than no IDE, because it puts one
project's files in front of another project's user with nothing in between.
