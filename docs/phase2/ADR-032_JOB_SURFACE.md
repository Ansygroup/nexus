# ADR-032: the job surface — one job in, one finished result out

Status: accepted (2026-12-03). First working version, deliberately thin.

## Problem
NEXUS today exposes the registry's primitives: projects, capabilities, executions, evidence, approvals.
That is the right internal shape and the wrong shape for the thing we sell. The product contract the owner
set is one sentence: **a task goes in, a finished result comes out**. A caller should not have to know about
capability ids, execution ids, runtime routing or the trust ladder to get work done.

## Decision
Add a job surface over HTTP in front of the existing execution path:

```
POST /v1/jobs            {goal?, capability, input?, timeout_seconds?}   -> one job record
GET  /v1/jobs/{id}       the stored record (status, result, execution, trust, timestamps)
GET  /v1/jobs?limit=N    recent jobs, newest first
GET  /v1/health           liveness and the core it talks to
```

A job record is the whole answer:

```json
{ "job_id": "...", "goal": "count the words",
  "capability": { "id": "...", "key": "text.word_count", "commit_sha": "...", "trust": "tested" },
  "status": "succeeded", "result": { "words": 3 }, "error": null,
  "execution_id": "...", "runtime": "mock",
  "created_at": "...", "finished_at": "..." }
```

Implemented in `services/gateway/jobs.mjs` (the job lifecycle) and `services/gateway/server.mjs` (the HTTP
surface, no dependencies beyond Node 20).

**Named "job", not "task".** The core already owns `/v1/tasks` for the A2A task lifecycle (create, quote,
authorize, deliver, verify, settle, dispute). Two different things called "task" on the same host is how a
client ends up calling the wrong one, so this surface uses `/v1/jobs`: one capability run, one finished result.

## Why this shape
1. **No second execution path.** The surface resolves the capability in the caller's own catalogue and then
   calls the core's existing `POST /v1/capabilities/{id}/executions` and `GET /v1/executions/{id}`. Policy,
   trust re-checks, budget, timeout, idempotency and the evidence trail are the ones that already exist. A
   parallel path would be a second place for a policy bug to hide.
2. **Refusals stay named.** When the core refuses (schema mismatch, policy, budget, no runtime) the task
   fails with the core's own code and message. The surface never invents a success and never masks a failure.
3. **Idempotency at job level.** One idempotency key per job (`job-<id>`) is sent with the execution, so
   re-posting a task id returns the stored record and can never run the work twice.
4. **Honest timeout.** A job still running when the bounded wait expires comes back `202` with
   `finished_at: null`, not a fake completion. `GET /v1/jobs/{id}` shows the later state.
5. **No project code runs here.** Same posture as the rest of the system: the surface drives executions; it
   does not install, build or run anything itself.

## Tenancy (first version)
One org per surface process: `NEXUS_TASKS_ORG_TOKEN` if supplied, otherwise the surface creates its own
sandbox org with the root token at boot. Per-customer orgs, keys and quotas come with the paid-service work,
not here.

## Proof
`services/core/sim/jobs_http_e2e.mjs`, wired into ci, boots the surface against the live core and checks:
a job runs and returns `words: 3`; the stored record is readable; an input that violates the capability
schema is refused `422 INPUT_SCHEMA_MISMATCH`; an unknown capability is `404 CAPABILITY_NOT_FOUND` with no
execution created; an unauthenticated job is `401`; the same job id twice returns one execution; the
recent list shows what ran.

## Not built yet (checked 2026-12-07 at d320e21)
Two of the four lines below went stale and are corrected here rather than left standing.

- ~~No dashboard page yet, so no UI claim: this version is an API only.~~ Built since: `services/dashboard/`
  serves the login gate, the task list, `jobs.html` and `projects.html`, and `services/dashboard/smoke_test.mjs`
  asserts the gate, the page and the proxied task list.
- ~~`goal` is recorded, not interpreted.~~ Built since: ADR-033 routes a goal to a capability and ADR-035 runs a
  named plan. `POST /v1/jobs` takes `goal | capability | plan` (`services/gateway/server.mjs:4-7`), proven by
  `services/core/sim/goal_route_e2e.mjs`.
- Still true: no streaming and no job queue. `POST /v1/jobs` waits, bounded, for the result. There is no SSE
  endpoint and no job worker: `grep -rn EventStream services/core/src services/gateway` returns nothing, and
  the `queued` status in `services/gateway/jobs.mjs` is the core's execution status, not a job queue.
- Partly superseded: ADR-043 gave every container run an owner, an org label and a per-org in-flight cap
  (`NEXUS_SANDBOX_ORG_MAX`, default 2, refused `ORG_QUOTA`), so isolation is no longer only the bare org
  boundary. ADR-047 added one price for one sandbox route (1000 micro-credits of `NXC_SANDBOX`), not a price
  list. Product pricing still does not exist.
