# ADR-046: AgentVerse OS inside NEXUS - what was measured, what blocks it

Status: proposed (2026-12-06). Measurement only; nothing deployed, no spend, G-LEGAL unchanged.

## Idea
One server, a desktop in the browser, one isolated container per project, VS Code and agents inside it,
reports to the owner over the ADR-045 channel. ADR-043 (org isolation) and ADR-044 (per-project workspace)
already give the isolation and workspace pieces on the core side.

## Measured (sandbox: 1 CPU, 1993 MB RAM, no root)
- Docker: not available. `docker`, `dockerd`, `podman` are absent and there is no /var/run/docker.sock. So
  the per-project container itself was NOT measured.
- code-server 4.149.0 (coder/code-server release) runs without Docker. Download 264.7 MB, unpacked 725 MB.
- One instance: /healthz answered 200 after 0.4 s. Idle RSS 204 MB with no browser connected.
- Three instances in parallel: all up after 2.0 s, idle RSS 462 MB total.
- Three projects, one code-server process each (own port, user-data-dir and project folder), local run:
  startup to /healthz 200: 0.92 s, 0.41 s, 0.41 s. Idle 153-154 MB and 0.3 s CPU each. With three headless
  Chrome pages loading the workbench: peak 258-260 MB each, 778 MB total, 1.3-1.4 s CPU each (4.2 s total
  over 13.4 s wall). An earlier run of three instances with three pages peaked at 1003 MB total.
- Rendering proof: a Chrome DevTools session waited for `.monaco-workbench` in the DOM, then took a
  screenshot: the workbench is drawn (Explorer showing the project's README.md, Welcome editor, status
  bar). An earlier virtual-time screenshot was blank, which only showed that method was wrong.
- Not isolation: all processes run as one user on one kernel. Cross-project file access was not tested.

## Limit
A real per-project container needs a host with a Docker daemon. This sandbox is not one. Free hosts with
Docker, from the vendors' own pages (checked 2026-12-06):
- GitHub Codespaces: free plan includes 120 core-hours and 15 GB storage per month
  (docs.github.com/en/billing/reference/product-usage-included). A 2-core machine is about 60 hours a month.
  Compute is metered as a money amount, and usage past it is charged unless a spending limit is set to 0.
- Oracle Always Free and Google Cloud e2-micro need a billing account or card. Not usable without the owner.

## Decision
**Decided 2026-12-07 by the owner: the host is GitHub Actions.** The repositories are public, so the runner is
free, it has a real Docker daemon, and it needs no card. OCI Always Free was dropped for the reason that decides
it, not for size: it wants a card on the owner's account.

**Codespaces was the first choice and was dropped the same day.** The token we hold is a fine-grained PAT with
no Codespaces permission; asking for one returned 403, and the decision was not to mint another token and not to
ask for a card. That is a limit of the credential, not of Codespaces, and it is recorded here so nobody
re-proposes it without knowing why it stopped.

What that buys and what it does not: a runner proves the per-project container - startup, memory, and that one
project cannot read another - and prints the numbers in its log. It does not give a persistent host, so "stays up
between runs" is still unproven; a runner is created and destroyed per job. The measurement lives in
`tools/agentverse/measure.py` and the `agentverse-isolation` workflow.

The browser IDE stays the interface on top (code-server runs with no Docker, measured above) and the container is
the isolation underneath it. No container isolation claim is made on any host that does not have a Docker daemon.

## Cross-project isolation, measured (2026-12-07)

The line above said cross-project file access was not tested. The part that can be tested without a Docker host
is now tested, against the real core and a real filesystem, with a file planted in the other project's tree so a
refusal that deleted it would be caught: `services/core/sim/workspace_isolation_e2e.mjs`, in CI, 5/5.

What holds today:

- another org asking for a project's workspace is refused, and the refusal carries no org id, no project id, no
  path and no byte count;
- the destructive route is refused the same way, and the other project's file is still on disk with the same
  bytes afterwards;
- the two trees are disjoint siblings - neither path is a prefix of the other;
- no operator shortcut: the minted admin token and the raw root token are both 401 on that route.

**Two guards, not one, and they do different jobs.** Removing them one at a time showed which is which:

- the ownership check in `owned_project` stops the API from answering at all. Removed alone: the caller gets 200
  with the other project's id, but the path returned is `<root>/<caller's org>/<other project>`, which does not
  exist, so the other tree is still not read;
- **the path being built from the caller's org and never from the request is what protects the tree.** With the
  ownership check also removed and the path taken from the project's own org, the caller reads the real tree and
  its real byte count. Do not trade that construction for a path supplied by, or derived from, the request - it
  looks like a simplification and it is the whole boundary.

Still not measured, and it decides whether the IDE idea holds: a kernel-level proof that a process in one
project cannot read another project's files. That needs a Docker host, and this sandbox is not one. The test says
so in its own output rather than asserting around it.

### The container host, measured on a runner (2026-12-07, run 47785820101)

The paragraph above said the kernel-level proof needed a Docker host. GitHub Actions gives one for free on a
public repository, and `tools/agentverse/measure.py` ran there: one container per project, each mounting only its
own workspace. Numbers from that run:

| Measurement                                           | Value        |
| ----------------------------------------------------- | ------------ |
| container start, project A / project B                | 0.46 / 0.20 s |
| memory per container, A / B                           | 1.8 / 1.4 MB |
| peak memory per container, A / B                      | 5.6 / 5.1 MB |
| processes per container, A / B                        | 4 / 4        |
| isolation scan: a bounded grep for B's secret, from A | 0.07 s       |
| a second container on the same project                | 0.21 s       |

All six checks passed in that run:

- the positive control first: A reads its own workspace, because a container that cannot read its own files proves
  nothing about isolation;
- A cannot find B's secret anywhere the scan looks, and the scan reports grep's own status rather than a pipeline
  status, so "no match" cannot hide behind `head`;
- B's tree is not reachable by path from A;
- the workspace outlives the container: A writes a file, a new container on the same project reads it back;
- the same path inside B's container does not exist. This replaced a check that read `/proc/mounts` for a mount
  named `proj-a`, which measured the name of the mount and not the boundary, and failed while every real isolation
  check passed.

What this does not prove: a persistent host. A runner is created and destroyed per job, so "stays up between runs"
is still unmeasured, and that remains an owner decision.

## Slice 2: the routes and the Docker client (2026-12-10)

Slice 1 measured the lifecycle and wrote the rules (`services/core/src/containers.rs`): which transitions are
legal, which containers a reaper may stop, and the flag. This slice makes the rules reachable, and nothing else.

- `POST /v1/projects/{id}/container` creates and starts, or reuses: a running row comes back as-is, a stopped row
  is started again with the same container id, and only a project with no row gets a new container. The daemon
  confirms the state before the row is trusted, because a row is what the core believes, not what is running.
- `POST .../container/stop` and `.../start` move one row through `State::transition`; stopping a stopped container
  is `409 NOT_RUNNING`, not a success.
- `POST /v1/sandbox/containers/reap` stops the running containers whose project has been idle past the TTL. It
  stops, never deletes: the workspace is the thing worth keeping.
- Every route is mounted only when `NEXUS_CONTAINER_LIFECYCLE=1`. The flag refuses to boot without a Docker
  daemon **and** without `NEXUS_CONTAINER_IMAGE` - there is no default image, because a default would be a silent
  choice about what the user's code runs inside.

Proof, all on 2026-12-10: `cargo test containers::` 11/11; `sim/container_lifecycle_e2e.mjs` 13/13 with the flag on
against `sim/fake_docker.sh` (create once, reuse the same id, cross-org 404, stop, restart the same id, reap, a
second reap stops nothing) and 4/4 with the flag off (every route 404, no row written). Boot refusals, run
literally: `refusing to start: NEXUS_CONTAINER_LIFECYCLE=1 needs a Docker daemon: the lifecycle routes create real
containers` (exit 4) and `... needs NEXUS_CONTAINER_IMAGE: there is no default image ...` (exit 4).

## Maintenance: reconciliation and the reaper loop (2026-12-10)

A row is what the core believes; the daemon is what is true. `containers::decide` settles every disagreement in
the daemon's favour - running row + exited container becomes stopped, stopped row + running container becomes
running - and the one case it refuses to settle is a daemon that did not answer: the row is left exactly as it
was and the cycle counts it as `unknown`. No evidence, no change.

The loop runs every `NEXUS_CONTAINER_REAP_SECONDS` (default 60) and once at boot, before the router serves, so a
row left behind by a core that died mid-run is corrected at the door. Every cycle prints one line:
`REAP rows=N reconciled=N stopped=N overdue=N unknown=N unknown_longest_s=N stuck=N` - the numbers that say whether
maintenance is alive at all, and whether it is arriving after the fact.

`overdue` is the reaper's normal work: every row is overdue exactly once, in the cycle that stops it, so it is not a
signal by itself. `stuck` is: rows due in two cycles running, which means the reaper saw them and they are still
due. `unknown_longest_s` is the oldest unanswered row's age in this process, because a cumulative `unknown` count
can hide one row that has been unanswered for an hour. `GET /v1/sandbox/containers/maintenance` serves the same
counters cumulatively, so "is the loop running" has an answer other than a log grep.

Worst case for an orphan is TTL + one cycle: 900 s + 60 s. Measured on 2026-12-10 by killing the core with
SIGKILL after `open`: before this change the row and the container both stayed `running` indefinitely with
nothing to correct them; after it, the restart's boot reconciliation printed
`REAP reconcile project=... row=running daemon=stopped -> stopped` and the row was `stopped`.

## Declared outputs (2026-12-10)

A capability can now say which files it is expected to produce, in the v1.1 manifest `io` block:

```json
"io": {"input_mode": "argv", "output_mode": "file_json",
       "outputs": [{"path": "out/report.json", "kind": "json"}, {"path": "notes/summary.txt", "kind": "text"}]}
```

The path is relative to the project workspace and is validated there: no leading `/`, no `..` or empty segment, at
most 20 items, `kind` in `json|text|binary`, no duplicate paths. A path that could reach outside the workspace is
refused at analysis, before anything is stored.

At the point where a run is recorded, every declared output must exist and be non-empty. If one is missing the
execution is recorded as `failed` with `error.code = "missing_outputs"` and the names, never as a success - a row
that says "succeeded" over an empty workspace is a lie everything above it builds on. Declared but unverifiable (no
workspace) is not success either.

Proof, 2026-12-10: `sim/outputs_manifest_e2e.mjs` 5/5 against a real server - the mock runtime writes neither
declared file, the execution comes back `failed` with `missing_outputs`, the database row says `failed`, and a
manifest with `../escape.json` is refused before it can be stored.
