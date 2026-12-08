# ADR-050: the request path is guarded on a median, and the ceiling comes from the distribution

Status: accepted (2026-12-08). Trigger: a guard set from the median of five runs in one job (dispatch 714 ms,
container 475 ms, core+gateway 243 ms) passed one sample at 552 ms and failed the next at 1,050 ms in the same
job, on the same daemon, two minutes apart (run `48020624738`). A guard that fires on the runner rather than on
the code teaches people to ignore it.

## The distribution it is built on (2026-12-08, run `48021105549`, n=10, one job)

Ten full goal-to-result runs in one job, after the boot warm-up (ADR-049):

| # | dispatch_ms | container_ms | core+gateway_ms |
| --- | --- | --- | --- |
| 1 | 561 | 417 | 144 |
| 2 | 570 | 427 | 143 |
| 3 | 556 | 458 | 98 |
| 4 | 555 | 467 | 88 |
| 5 | 562 | 421 | 141 |
| 6 | 560 | 477 | 83 |
| 7 | 556 | 425 | 131 |
| 8 | 565 | 474 | 91 |
| 9 | 556 | 414 | 142 |
| 10 | 554 | 434 | 120 |

Medians: dispatch 557.5, container 432.5, core+gateway 125.5. Worst rolling median-of-3 across those ten:
dispatch 561, container 467, core+gateway 143.

**The variance is real and it is the reason for this ADR.** In one job the same measurement moved 552 -> 1,050 ms
(1.9x) between two runs, and the core+gateway part - which never touches a container - moved 128 -> 441 ms (3.4x).
Within the ten-run distribution above, core+gateway alone ranges 83-144 ms (1.7x). A single sample cannot decide
whether the code regressed.

## Decision
1. The guard (G2R-16) compares the **median of the last three samples taken in the same job**, never one sample.
   Fewer than three samples prints `GUARD not_measured`, which is not a pass.
2. The ceilings are the **worst rolling median-of-3 observed, times 1.5**: dispatch 842 ms, container 700 ms,
   core+gateway 215 ms. They are re-derived from a fresh distribution, not edited to make a run green.
3. It applies only when the core log shows a completed warm-up, because before ADR-049 the same path measured
   458-515 ms in the container part.
4. `NEXUS_GUARD_CEILING_SCALE` shrinks the ceilings so the guard can be shown failing on purpose. At scale 0.1 the
   same numbers fail (run `48020306296`: measured 564/415/149 against 71/48/24).

## Consequences
1. A single slow run no longer turns the guard red; a sustained 1.5x regression does.
2. The guard needs `repeat >= 3` to speak. A run with fewer samples is explicitly unmeasured, not green.
3. The ceilings are a ceiling on a GitHub runner with a warm daemon, not a product promise.

## The distribution between jobs (2026-12-08, ten separate `workflow_dispatch` runs, `repeat=3` each, commit `e13ce7b`)

Ten jobs, three full runs each, no code change between them. The median-of-3 per job:

| run | dispatch_ms | container_ms | core+gateway_ms |
| --- | --- | --- | --- |
| 48022466886 | 551 | 348 | 199 |
| 48022472042 | 543 | 357 | 186 |
| 48022478600 | 561 | 463 | 185 |
| 48022484835 | 556 | 457 | 99 |
| 48022491358 | 1063 | 523 | 539 |
| 48022497301 | 555 | 412 | 141 |
| 48022502835 | 562 | 469 | 104 |
| 48022509349 | 562 | 466 | 96 |
| 48022515112 | 568 | 468 | 90 |
| 48022521050 | 568 | 479 | 89 |

Between jobs: dispatch 543-1063 (median 561.5), container 348-523 (median 464.5), core+gateway 89-539 (median 122.5).

**Within a job against between jobs:**

| | worst within one job | worst between jobs | ratio |
| --- | --- | --- | --- |
| dispatch_ms | 561 | 1063 | 1.9x |
| container_ms | 467 | 523 | 1.1x |
| core_gateway_ms | 143 | 539 | 3.8x |

The container part is stable between jobs (1.1x); the part that never touches a container - routing, the execution
row, the HTTP surface - moves 3.8x. One runner out of ten (48022491358) was degraded for its whole run: all three
samples sat at 1059-1171 ms dispatch and 520-858 ms container, so it is the machine, not one slow moment.

## Ceilings, and the problem with them
As instructed, the ceilings are the worst between-jobs median-of-3 times 1.5: **dispatch 1595 ms, container
785 ms, core+gateway 809 ms**. That is honest, and it is too wide to be useful: the typical container median is
464 ms, so a 1.7x container regression would pass. The guard now catches only gross breakage.

The cause is not the code, it is that a GitHub runner's speed varies by up to 3.8x on the HTTP/DB path between
machines. An absolute ceiling on a shared runner cannot separate "the code got slower" from "this machine is
slower". The fix is to normalise per job - measure a same-job baseline (the warm raw create+start this workflow
already measures, or a fixed probe) and guard the ratio - which is a decision for the owner, not a code change to
make quietly. Recorded here with the numbers so the decision is made against them.

## What the guard guards now (owner decision 2026-12-08)

> التفاوت بين المكن 3.8× على مسار مش بيلمس كونتينر، و1.1× على مسار الكونتينر.

That one sentence decides the design. The container part keeps an **absolute** ceiling of 700 ms (between-jobs
median 464 x 1.5, which also clears the slow job's 523). The dispatch and core+gateway parts are guarded as a
**ratio to the same job's own baseline**: twenty `/v1/health` round trips before any work, median, printed as
`BASELINE health_ms=` and carried in the artifact. A slow runner is slow in the baseline too, so the ratio moves
only when the code does.

A job whose baseline is above `DEGRADED_BASELINE_MS` is a compressed runner: it prints
`GUARD not_measured reason=runner_compressed baseline_ms=... threshold=...` and is neither red nor silently
dropped. The ratio ceilings are derived from a between-jobs distribution of the ratios, not guessed, and until
that distribution exists the guard says `ratio_not_guarded` in words rather than pretending to check.

The wide absolute ceilings (1595 / 785 / 809) are withdrawn: they caught only gross breakage, and a guard that
cannot see a 1.7x regression is not a guard.

## The baseline that was tried and rejected (2026-12-08, ten jobs on `b61de57`)

The first normalisation used twenty `GET /v1/health` round trips per job. It measured `p50 = 1 ms` (min 0, max 2)
on **every** job - including the compressed one whose dispatch was 1056 ms and whose container part was 671-721 ms.
A memory ping does not touch the database, and the database and the HTTP path are what vary. The ratio to it was
the absolute number under another name, so it guarded nothing. It is recorded here because it is the mistake
anyone would make first.

The baseline is now twenty reads of the job record through the same core (`GET /v1/jobs/{id}`), printed as
`BASELINE db_read_p50_ms=... p95_ms=... n=...` so the artifact carries what the ratio was measured against.

## The guard as decided
1. **Ratio** to that DB baseline for all three parts: dispatch, core+gateway, and the container too. The container
   is not immune: its worst between-jobs median was 671 ms against a fleet median of 464.
2. **One absolute ceiling, for gross breakage only:** a container run above 3x the fleet median is red whatever
   the baseline says, so a real regression cannot hide behind a slow baseline.
3. **Compression net:** a job whose baseline p50 is above 1.5x the fleet baseline median prints
   `GUARD not_measured reason=runner_compressed baseline_p50_ms=... threshold=...` - marked with its number, not
   red and not silently dropped.
4. The earlier absolute ceiling of 700 ms is withdrawn; the number it was standing in for is the ratio ceiling
   derived from the between-jobs ratio distribution.

## The decision, and the two normalisations that were withdrawn (2026-12-08)

> جربنا التطبيع على `/v1/health` وعلى قراءة DB — الاتنين رجعوا ١ مللي في كل الجوبز، فالتفاوت مش في عملية صغيرة. الحل: وسيط-٣ + إعادة dispatch، مش تطبيع.

1. **No normalisation.** `/v1/health` answered in 0-2 ms and a single-row DB read answered in 1 ms on every runner,
   including the ones whose request path was 2x slower. There is no cheap operation to normalise against, and a
   ratio to a number that never moves is the absolute number under another name. `GUARD ratio_not_guarded` stays
   in the log so nobody reads the guard as normalised.
2. **Median of three**, which filters a transient spike on its own: `[551, 551, 1050] -> 551` passes, while a
   machine slow for all three of its samples does not: `[1063, 1059, 1171] -> 1063`.
3. **Ceilings from a checked-in distribution**, `docs/phase2/request-path-baseline.json`: the between-jobs medians
   times 1.5 (dispatch 842, container 696, core+gateway 184 as of the 2026-12-08 round of ten jobs). No ceiling is
   a constant in the code; a new round updates the file and the ceiling moves with it.
4. **One automatic re-dispatch** on a guard failure, at the workflow level, so it lands on a different machine. A
   failure at `retry=1` is a real failure and stays red. This is what keeps the ceilings tight enough to catch a
   1.5x regression instead of widening them to cover a slow runner.
5. **Every run writes an artifact** (`request-path-<run_id>-retry<N>`): runner name, every sample, the median, the
   ceilings it was measured against, and the verdict. A slow machine and a regression must be distinguishable from
   the artifact alone, without opening the log.

## The ceiling statistic: p90, not the median (2026-12-08)

> التوزيع ثنائي على core_gateway (٨٣–١٠٤ و١٤٠–٢٠٠)، فالوسيط وقع في الفراغ؛ العتبة من p90.

The first ceiling used the between-jobs median x 1.5. On `core_gateway` that gave 184 ms, and a healthy job whose
median was 188 ms went red (run `48027446195`): the distribution is bimodal, so its median landed in the empty
middle. The ceiling is now p90 (nearest rank) x 1.5 over the raw samples in `request-path-baseline.json`:
dispatch 852 ms, container 719 ms, core+gateway 299 ms. The file carries the samples, the count and the date, and
the guard computes the ceiling at run time, so a moved distribution moves the ceiling on its own.
