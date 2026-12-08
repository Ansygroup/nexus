# ADR-051: the trust page computes its state on the server, from the stored record

Status: accepted (2026-12-08). Owner decision 2026-12-08 10:36 with three conditions: the state is computed on
the server, a mock-runtime run must come out "غير مثبت" naming what is missing, and no internal id appears on the
page. One page per job, answering one question: what did you do with my task, and what backs it.

## The problem

The jobs list already said `mock runtime` next to a result, but that chip was decided in the browser from the job
JSON (`j.runtime === 'mock'`). A verdict a page computes about itself is a verdict the page can get wrong, and a
screenshot of it proves nothing about what the record says. The reader also had to assemble "is this evidence?"
from a status word, a trust level and a warning line scattered across the card.

## The three states, and the fields that decide them

The state is computed once, per request, in `services/dashboard/trust.mjs`, from the stored job record and
nothing else. It reads no clock, no environment and no request headers.

| state | when |
| --- | --- |
| `failed` | `status` is `failed` or `cancelled`. The page shows the stored error code and message. |
| `unproven` | the run did not succeed, or it succeeded and any one requirement below is missing. The page lists every missing piece. |
| `real` | the run succeeded and every requirement below holds. |

A `real` state needs all of these, each one a separate line of the check:

1. `status` is `succeeded`.
2. `result` is stored (an object, not null).
3. `execution_id` is stored: there is a run to point at.
4. `runtime` is stored and is not `mock`.
5. `capability.trust` is `executed` or `tested` on the evidence ladder (`claimed` means registered, never run).
6. `capability.commit_sha` is stored: the code that ran is pinned.
7. `routing.locally_proved` is not true: proved on a machine is not proved by CI.
8. No warning is attached to the job.

Anything else is `unproven`, and the page names the exact missing item instead of rounding up. "Not proven" with
no reason is the failure mode this ADR exists to prevent.

## What the page does not carry

No job id as text, no execution id, no provider execution id, no capability id, no adapter name, no routing
profile (source, score, matched terms). Those are wiring and they belong to the ops views. The pinned commit
stays: it is a public git sha, and it is the one thing that lets someone else find the code that ran. The page
also carries no script, so what a browser shows is what the server decided.

## The mock test is a condition, not a nicety

`services/dashboard/trust_test.mjs` boots the dashboard against a fake job surface holding four stored records
(real, mock, failed, no-execution) and asserts the rendered HTML. No core and no database: the record is the only
input, so the test cannot pass because something upstream was generous. 13 checks, all passing.

**The negative control, proven able to fail.** Two mutations of the guard, each run in full:

```
MUTATION 1: drop the mock-runtime check
FAIL [T-2] a mock-runtime run renders "غير مثبت" and names the mock runtime as the reason  -> chip=real mockNamed=false
FAIL [T-2b] the mock page carries the "proves the path, not a capability" wording, not a bare label
FAIL [T-4] the verdict reads the fields: dropping any one of them flips a real record to unproven (negative control)  -> {"mock_runtime":"real",...}
RESULT 10/13 passed, 3 failed

MUTATION 2: drop the execution-record check
FAIL [T-4] the verdict reads the fields: ...  -> {"no_execution":"real",...}
FAIL [T-5] a run with no recorded execution renders "غير مثبت" and says the execution is missing  -> chip=real
RESULT 11/13 passed, 2 failed

RESTORED
RESULT 13/13 passed, 0 failed
```

A guard that answered `real` for everything fails this test, which is the only reason its pass means anything.

## What this does not prove

The page reports what the record says. It cannot prove the record is honest: a record written by a compromised
gateway would render as `real`. What it does prove is that no result reaches a reader without the fields that make
it evidence, and that a mock run cannot pass for one.

## The image is part of the page, and CI said so first

The first CI run on this branch (run `48032634392`, commit `6b2f0d9`) came back red in `docker-deploy` and
`quickstart`, six jobs green. The literal line from `docker-deploy`:

```
FAIL: the dashboard started without a token
```

That check runs the dashboard container with an empty `NEXUS_DASHBOARD_TOKEN` and expects it to print
`NEXUS_DASHBOARD_TOKEN is required`. It did not, because the container died before reaching that line:
`services/dashboard/Dockerfile` copied files by name (`COPY server.mjs index.html jobs.html ./`) and the new
`trust.mjs` was not in the list, so the import at the top of `server.mjs` failed first. `quickstart` failed at
the second `scripts/up.sh` for the same reason: `docker compose up --wait` has a container that exits.

The same line was already missing `projects.html`, which `server.mjs` reads for `/projects`: that view would have
thrown inside the request handler in the container. Both files are in the COPY line now.

The cheap guard: the trust test asserts that every file `server.mjs` imports or reads appears in the Dockerfile's
COPY line. Negative control, run in full with the old line restored:

```
FAIL [T-12] every file server.mjs imports or reads is in the dashboard image  -> missing from COPY: trust.mjs, projects.html
RESULT 13/14 passed, 1 failed
```

A module missing from an image is invisible to every test that runs on the host, which is why this check lives
next to the page's own tests and not in a deploy job.
