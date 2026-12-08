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

## The container's floor against the interpreter's boot (2026-12-08, run `48057633167`, n=5 per row)

Issue #235 asked where the 99.5% goes. Run `48055818779` (n=8) put the container at 421.5 of 557.5 ms of the
dispatch, and 312 ms of that was "docker start until the program's first byte" - one number that cannot say
whether the 312 is docker, the interpreter, or the program. This row set separates them: same runner, same policy
flags, two digest-pinned images, four commands that differ in one way. Each command ran 5 times; sample 0 of each
series is the cold one, so every figure below is the median of the 4 warm samples.

| command | total | create (prep) | start -> first byte |
| --- | --- | --- | --- |
| `python:3.12-slim`, `sh -c echo` (floor) | 108 | 29 | 62 |
| `python:3.12-slim`, `python3 -c print(1)` | 121 | 29 | 69 |
| `node:20-slim`, `sh -c echo` (floor) | 109 | 27 | 64 |
| `node:20-slim`, `node -e console.log(1)` | 130 | 27 | 84 |

**The difference inside an image is the interpreter's boot: CPython 13 ms, Node 21 ms.** A container that runs
nothing at all still costs 108-130 ms. Cold, the first `sh -c echo` in the python image took 1,002 ms against a
108 ms warm median (delta 894 ms, n=4 warm), which is the image's first contact and not a per-request cost.

**So the 312 ms on the real path is: docker 110-130 + interpreter 13-21 + about 160-190 ms of the program's own
startup** (loading the SDK, the first HTTP call, the gates). The last part is the only one not yet measured on its
own; the fix for it depends on which piece dominates, and that is the next measurement, not a decision.

What this killed: an earlier reading of a single sample said the container was 85.8% of the dispatch and that the
interpreter was where the money was. With n=8 the container is 421.5 of 557.5 ms (75.6%), and with n=5 per
command the interpreter's boot is 13-21 ms of it. A single sample is a story, not a number.

Reproduce: workflow `container-boot-evidence.yml` (`workflow_dispatch`, input `samples`), which runs
`scripts/measure_container_start.py` for the four rows above and uploads the samples as an artifact.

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

## The three parts of the dispatch overhead (#235, 2026-12-08, run `48083646862`, n=8)

Issue #235 recorded `overhead_ms=1089` of `end_to_end_ms=1094` (99.5%) in run `47885749448` on `2d2fcc4` and
asked for that overhead split before any fix. Same harness, same adapter (`container`, profile `container-eu`),
main at `61909ba`, `repeat=8`. Every run printed its own `SPLIT` and `CORE_TIMINGS` line and
`RESULT 16/16 checks passed`.

| part | ms (median, n=8) | share of dispatch | what it measures |
| --- | --- | --- | --- |
| request -> dispatch accepted | 90.0 | 16.0% | `core_gateway_ms` = `dispatch - container`: gateway + core routing, execution row, audit, outbox, HTTP |
| container cold start | 381.5 | 67.8% | `runner.start_to_first_byte_ms`: the runner's gates mark to its first byte, so docker create/start, image layers, python boot, imports |
| interpreter spawn and teardown outside those gates | 70.0 | 12.4% | `child_wall_ms - gates_to_exit_ms` |
| the program and its exit inside the container | 14.0 | 2.5% | `first_byte_to_exit_ms`; the program itself is 4 ms and the tool 2 ms |
| result read-back in the core | 0 | 0% | `post_ms`: parse, schema gate, cleanup |

Medians for the two headline numbers: `dispatch_ms` 562.5, `container_ms` 473.0.

The parts add up per run, not only in the medians: `core_gateway + (child_wall - gates_to_exit) +
start_to_first_byte + first_byte_to_exit` equals `dispatch` within 1 ms on all eight runs
(565/561/560/571/564/560/562/563 against 565/562/560/572/564/561/562/563).

**What this says.** The container's own cost is 451.5 ms of 562.5 (80.3%): 381.5 ms before the first byte and
70 ms of interpreter spawn and teardown around the program. The work is 4 ms. The core and gateway together are
90 ms, and the core's own pre-dispatch parts (`prep_ms`, `handoff_ms`) are 0 ms at its millisecond resolution.

**What it does not say.**
- "Request -> dispatch accepted" is not its own timestamp. `core_gateway_ms` is the whole core+gateway span
  around the container, and `prep_ms`/`handoff_ms` at 0 ms mean the accept side is below the core clock's
  resolution, not that it is free. Separating it needs a timestamp at the moment the core accepts the job,
  which does not exist yet.
- "Result read-back" is `post_ms` (0 ms) plus the container's exit path. The HTTP read of the finished record
  is inside `core_gateway_ms`, not in a field of its own.
- These are one runner on 2026-12-08 with the `container-eu` profile, not a distribution across machines. They
  are lower than the earlier `48055818779` numbers (dispatch 557.5, container 421.5, core+gateway 134) on the
  container part, so the container figure moves by machine; the shares are what carry over.

No fix is chosen here. The split points at the container cold start, which is the question "The pool decision"
above already measured (n=3 per state).

## Inside the 381.5 ms cold start (#235, 2026-12-08, run `48084488662`, n=8 per row)

The split above says the container's cost is 80.3% of the dispatch. That is a place, not a fix, so this is the
same image the request path uses, measured four ways that differ in exactly one thing. `container-boot-evidence`,
`--samples 8`, raw mode: `docker create` with the runner's policy flags, then `docker start -a`, timing create,
start-to-first-byte and the whole run.

| image, program | create (median) | start -> first byte (median) | run (median) | total (median) |
| --- | --- | --- | --- | --- |
| `nexus-rg`, `sh -c echo` (floor) | 42.5 | 98.5 | 129.5 | 172.5 |
| `nexus-rg`, `rg --version` (the real program) | 42.0 | 98.5 | 128.0 | 171.0 |
| python 3.12-slim, `sh -c echo` | 48.0 | 98.0 | 128.5 | 177.0 |
| python 3.12-slim, `python3 -c print(1)` | 48.5 | 114.5 | 149.0 | 201.0 |
| node 20-slim, `sh -c echo` | 46.5 | 100.5 | 131.0 | 178.5 |
| node 20-slim, `node -e console.log(1)` | 45.0 | 126.0 | 160.5 | 206.5 |

**The four parts asked for.**
- **`docker create` alone**: 42.0-42.5 ms on the real image. On a daemon that has never met the image the first
  create is the whole layer cost: the python image's cold sample was 781 ms of create against a 48 ms median, and
  the rg image's cold sample was 176 ms of total against a 172.5 ms median only because the pull and unpack had
  just happened in the same job. So layers cost ~730 ms once per daemon per image, and ~0 afterwards.
- **`docker start` until the first byte**: 98.5 ms on the real image, identical to the same image running
  `sh -c echo`. Container init and process start are the whole 98.5; the program is not in it.
- **Interpreter boot and imports**: measured as the difference inside one image. CPython adds 16.5 ms
  (114.5 - 98.0), Node adds 25.5 ms (126.0 - 100.5). The image the request path actually runs, `nexus-rg`, has
  no interpreter to boot: `rg --version` and `sh -c echo` are the same 98.5 ms to the first byte and 1.5 ms apart
  in total, inside the noise.
- **The first HTTP request inside the container**: there is none. The sandbox runs `--network none`, so nothing
  in the container makes an HTTP request; the equivalent mark is the first byte on stdout, which is what
  `start -> first byte` above measures. This part of the question does not apply to this runtime as built.

**What this does not say, and it matters.** These rows are the container, measured by a probe that starts docker
itself. The request path measured 381.5 ms from the runner's gates mark to the first byte on the same image. The
container's own share of that span is at most ~141 ms (create 42 + 98.5 to first byte), so **at least 240 ms of
the 381.5 is the wrapper around the container**: the python runner process, its own start-up, and the `docker`
CLI invocations it makes. The two numbers come from different jobs on different runners on the same day, so that
240 ms is an upper bound on the wrapper, not an exact figure. Measuring the wrapper on the request path itself is
the next question, and it is a different one from the four above.

**So the answer to "which fix":** not image layers (0 after the first touch), not the interpreter (there is none
in this image, and 16.5-25.5 ms where there is one), not the program (1.5 ms). The container's create and start
are 141 ms, and the larger part of the cold start is code we wrote around it.
