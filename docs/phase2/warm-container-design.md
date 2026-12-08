# Warm containers: one page, a decision, not a build

Checked 2026-12-08 against `goal-to-run-in-job` runs `48002706600` (`2258dd7`) and `48003328780` (`e284f4c`).
Every number below says what it measures.

## The numbers this design is about

One job, 547–555 ms end to end:

| what | ms | share |
| --- | --- | --- |
| container adapter's own clock (`container_ms`) | 392–472 | 71–85% |
| the program inside it (`program_ms`) | 4–52 | 1–9% |
| goal routing (`resolve_ms`) | 31 | 6% |
| core accepting the execution (`post_ms`) | 17 | 3% |

A bare `docker create` + `docker start -a` of the **same pinned image**, with the runner's policy flags and no
wrapper, measured three times: `prep_ms` 24–26, `first_byte_ms` 62–65, `run_ms` 79–81, `total_ms` 103–106.

So of the 392–472 ms the adapter attributes to "the container", **only ~104 ms is the container**. The remaining
~290–370 ms is around it: the `python3 runner.py` process (interpreter start, the owner-approval check, the image
allowlist, the workspace/staging setup, the JSON handoff). That gap is the largest single item and no pool of
warm containers touches it.

## Options, and what each one actually buys

**A. Pre-created container pool.** Keep N containers `docker create`d and `start` them on demand. Saves `prep_ms`
(24–26 ms, 5% of the job). It cannot save `first_byte_ms` (62–65 ms): a container that already ran cannot be
reused, so every request still starts a fresh one.

**B. Image and page-cache pre-warm.** `docker pull` plus a first dummy run at boot. Saves part of `prep_ms` and
part of the cold `run_ms` — the probe numbers above are already warm-cache, so this is bounded by ~25 ms in the
warm case and matters only on a host that has never seen the image.

**C. Lighter image.** Smaller rootfs and fewer layers, which shortens `prep_ms` and the first part of `run_ms`.
Bounded by what the capability needs; the ripgrep image is already small, so the ceiling is low.

**D. Remove the wrapper from the hot path** (keep it as the policy gate, but make it a persistent helper or fold
its checks into the core). This is the only option aimed at the ~290–370 ms, which is the biggest item.

## What breaks with concurrency

- **Per-org isolation.** Staging is `staging/<org>/<execution>` and a project run mounts `workspaces/<org>/<pid>`.
  A pooled container is created for one org's staging dir, so a pool has to be per org or the container must be
  re-created per request (which gives back the prep saving).
- **A container is single-use.** `--rm`, read-only root, non-root, caps dropped. Reusing one after a run means
  resetting its filesystem, which costs more than creating a new one.
- **Pool size is a hard concurrency ceiling.** With N pre-created containers, request N+1 either waits (adding
  latency to exactly the requests the pool was meant to speed up) or pays the full path. The current per-org slot
  limit already bounds this; a pool would have to report "empty pool" honestly rather than queue silently.
- **Cold start moves, it does not vanish.** A deploy, a new image digest, or a new host has an empty pool, so the
  first request after any of those pays the full cost. The dashboard would show a fast median and a slow tail.

## Cost on the server (measured 2026-12-08, n=1 per K, run `48004529987`)

The image is 51,188,529 bytes (48.8 MiB) on disk. Idle cost, from each container's own cgroup and `docker stats`
for the same set:

| K | created, never started | started, idle (`sleep 300`) | per idle container |
| --- | --- | --- | --- |
| 1 | no cgroup exists, 0.0 MiB | 0.78 MiB | 0.78 MiB |
| 10 | no cgroup exists, 0.0 MiB | 5.06 MiB | 0.51 MiB |
| 50 | no cgroup exists, 0.0 MiB | 21.99 MiB | 0.44 MiB |

Host available memory moved by less than the measurement noise (±60 MiB) at every K.

**What this says:** a *created* container costs no memory until it starts, so a pool of created containers is
nearly free in RAM. Fifty started-and-idle containers cost about 22 MiB, which is nothing next to the 48.8 MiB
image they came from. The cost of a pool is therefore not memory; it is the bookkeeping that keeps a container
per org and the concurrency ceiling the pool size imposes.

**What this does not say:** these were `sleep 300` processes. A real capability's process adds its own RSS on top
(n=1 per K here; three samples each would be the honest figure to quote in a decision).

## What I would do first

Measure the wrapper: timestamps inside `sandbox/runner.py` for process start, checks done, `docker create`, first
byte, exit. That turns the ~290–370 ms into named parts. Pooling before that would optimise the 5% and leave the
largest item untouched.

**Decision needed from the owner:** fund the wrapper measurement (D) as the next step, or stop here.
