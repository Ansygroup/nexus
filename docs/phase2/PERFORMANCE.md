# Performance numbers: the rule, and the numbers of record

## The rule (owner decision 2026-12-08)

**Every performance number carries its sample count and its date.** A number without them is not evidence, and
it is not repeated in a report or a PR until it has them.

Why this rule exists: on 2026-12-08 a goal measured 555 ms end to end after the same measurement read 1,094 ms
the day before. Both were single samples from a CI runner that had just started. One number had been quoted as if
it were a constant, and it was off by 2x. A single sample is a data point, not a measurement.

Labels to use, exactly:
- `n=1` — one sample, one date, one commit. Read it as "a run", never as "the speed".
- `n=N` — N samples, with the range or the median printed next to it.
- any number from a CI runner is a **fresh-runner** number unless the report says otherwise; a warm steady state
  on a long-lived host is a different measurement that has not been made yet.

## Numbers of record

| what it measures | number | n | date | source |
| --- | --- | --- | --- | --- |
| goal end to end (job surface, container path) | 547 ms, 555 ms | 2 | 2026-12-08 | runs `48002548331`, `48002706600` |
| goal end to end (same path, day before) | 1,094 ms | 1 | 2026-12-07 | run `47885749448` |
| `docker create` for the pinned image, warm cache | 24–26 ms | 3 | 2026-12-08 | run `48003328780` |
| `docker start -a` to first byte | 62–65 ms | 3 | 2026-12-08 | run `48003328780` |
| full `docker start -a` to exit | 79–81 ms | 3 | 2026-12-08 | run `48003328780` |
| the adapter's `container_ms` (its own clock around the runner) | 392 ms, 472 ms, 477 ms | 3 | 2026-12-08 | runs above |
| the program inside the container | 4 ms, 52 ms | 2 | 2026-12-08 | runs above |
| whole `goal-to-run` job, including runner provisioning | 204 s → 148 s → 96 s → 77 s | 1 each | 2026-12-07 | four separate runs, one sample per change |

The 204→148→96→77 s series is four `n=1` points from four different changes. It shows direction, not a rate, and
each point is a fresh runner that also pulled and built images.

## What these numbers do not say

- Nothing here is a warm steady-state figure. Every sample came from a CI runner that had just started.
- The gap between the adapter's `container_ms` (392–477 ms) and a bare `docker create` + `start` (103–106 ms) is
  the wrapper around the container: `python3 runner.py`, its gates, staging, the JSON handoff. That is measured by
  `scripts/measure_container_start.py --runner` (ten samples), not yet in this table.

## Where a container start's time goes (2026-12-08, run `48005549881`, n=10 per row)

Two measurements, same image digest (`nexus-rg`), same task (`rg --version`), same runner.

**Cold against warm.** The probe ran immediately after the image pull, before anything else started it, so
sample 0 is cold by construction:

| | total_ms | create (prep) | start -> first byte |
| --- | --- | --- | --- |
| cold (sample 0) | 3,241 | 2,837 | 378 |
| warm (samples 1-9, median) | 226 | 35 | 178 |

The warm series decays toward a floor as the page cache fills: 412, 320, 484, 395, 210, 226, 144, 187, 141.
The same ten starts run again after the suite had already started containers: 136-155 ms, median 142, and
`cold_vs_warm.delta_ms = -1` because there is nothing left to warm. So a start costs 3.2 s cold, 141-226 ms warm.

**The core's share of the adapter's clock** (`usage.extra.timings`, n=2 that day: 459/458 and 515/515):

| part | ms | what it is |
| --- | --- | --- |
| prep_ms | 0 | validate, org slot, workspace quota walk, staging input.json |
| handoff_ms | 0 | thread spawn |
| child_wall_ms | 458, 515 | the whole `python3 sandbox/runner.py` process |
| post_ms | 0 | parse, schema gate, cleanup |

Inside the child, the runner's own marks put 402/459 (88%) and 453/515 in `gates_to_exit_ms` (docker
create/start/wait), ~40-50 ms in interpreter startup plus `docker rm -f`, and single digits in the program.
**The core adds nothing measurable; the whole number is the container and the process around it.**

What this does not say: n=1 for the cold sample, and the cold case is "first start on a fresh runner", not a
dropped kernel cache.

## The pool decision (2026-12-08, run `48005963912`, n=3 per state, one runner)

Same image, same task (`rg --version`), one runner, three containers per state:

| state | total (median) | first byte | range |
| --- | --- | --- | --- |
| created, request starts it | 101 | 74 | 94-103 |
| already started, request execs into it | 43 | 41 | 40-43 |
| started, request after 5 min quiet | 45 | 42 | 41-45 |
| started, request after 30 min quiet | 42 | 41 | 40-46 |

**Decision: no minimum-size pool.** A started container saves 58 ms over a created one (101 -> 43 ms), and a
started container does not go cold in half an hour of quiet (43 -> 45 -> 42, inside the noise). Fifty-eight
milliseconds does not pay for a pool that has to be kept running every day, and the maintenance and failure
modes of a pool are paid daily while the saving is paid once per request.

What the numbers do say is where the money is: the cold state costs 1,829 ms in this run and 3,241 ms in the
earlier one, against 133 / 226 ms warm. The expensive thing is being cold, not being created rather than started.

What this does not cover: one runner, a simple task, `sleep` containers rather than a real capability, and
quiet periods only up to 30 minutes.

## What the cold start pays for (2026-12-08, run `48014431107`, fresh runner, n=1 for the cold path)

The cold number was never pull time: the probe runs after the image is pulled. Timing the pull itself, on the
same fresh runner, gives the whole path:

| part | ms | share of 2,556 |
| --- | --- | --- |
| `docker pull` (48.8 MiB image) | 626 | 24% |
| first `docker create` after that pull | 1,822 | 71% |
| `docker start` to first byte | 82 | 3% |
| the command itself (`rg --version`) | 26 | 1% |
| **total before a user sees output** | **2,556** | |

So it is not the pull and it is not the start: it is the daemon materialising the image into a container for the
first time. The same image, created again on the same daemon, costs 35-200 ms (n=9 warm series, median 148).
Removing the image and pulling it again on a daemon that had already unpacked those layers costs 1,090 ms to
pull and 201 ms for the next create - the expensive part is the first materialisation per daemon, not the bytes.

That makes the cheap fix a one-time warm-up per boot, not a smaller image: a smaller image only shrinks the 24%
that the pull owns.

What this does not cover: one runner, one sample for the cold path, and a fast network. On a slower link the pull
share grows and the create share shrinks.

## What the boot warm-up does, and what it does not (2026-12-08, run `48015050199`, n=5)

The core does one throwaway `docker create` per allowlisted digest at boot, never starts it, and removes it on
every path. It ran once: `WARMUP create_ms=114 ok=true`. Five full goal-to-result runs after it:

| | median | range |
| --- | --- | --- |
| dispatch_ms | 549 | 548-552 |
| container_ms | 365 | 359-374 |
| core_gateway_ms | 187 | 177-189 |

against a 2,556 ms cold path (pull + first create + start). None of the five, including the first, paid the cold
first-create.

**What it guarantees:** the daemon has met the image before a user's request arrives, so no request carries the
first-materialisation cost. **What it does not do:** it does not save 1,822 ms per request. In this run the
warm-up itself cost 114 ms, because by boot time the daemon had already finished unpacking - part of the cold
cost was being absorbed by the seconds between the pull and the first request. The warm-up turns that from luck
into a guarantee, and the guarantee is the point.

## The guard on these numbers (2026-12-08)

G2R-16 in `goal-to-run-in-job` checks the request path against ceilings set from the n=5 medians above plus 30%:
dispatch 714 ms, container 475 ms, core+gateway 243 ms. It applies only to a run whose core log shows a completed
warm-up, because before ADR-049 the same path measured 458-515 ms in the container part and a ceiling applied to a
cold daemon would fail on something that is not a regression. A run that cannot be measured prints
`GUARD not_measured` instead of passing. `NEXUS_GUARD_CEILING_SCALE` shrinks the ceilings so the guard can be
shown failing on purpose.
