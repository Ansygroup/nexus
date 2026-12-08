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
