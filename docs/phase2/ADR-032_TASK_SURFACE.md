# ADR-032: the task surface — task in, finished result out

Status: accepted (2026-12-03). First working version, deliberately thin.

## Problem
NEXUS today exposes the registry's primitives: projects, capabilities, executions, evidence, approvals.
That is the right internal shape and the wrong shape for the thing we sell. The product contract the owner
set is one sentence: **a task goes in, a finished result comes out**. A caller should not have to know about
capability ids, execution ids, runtime routing or the trust ladder to get work done.

## Decision
Add a task surface over HTTP in front of the existing execution path:

```
POST /v1/tasks            {goal?, capability, input?, timeout_seconds?}   -> one task record
GET  /v1/tasks/{id}       the stored record (status, result, execution, trust, timestamps)
GET  /v1/tasks?limit=N    recent tasks, newest first
GET  /v1/health           liveness and the core it talks to
```

A task record is the whole answer:

```json
{ "task_id": "...", "goal": "count the words",
  "capability": { "id": "...", "key": "text.word_count", "commit_sha": "...", "trust": "tested" },
  "status": "succeeded", "result": { "words": 3 }, "error": null,
  "execution_id": "...", "runtime": "mock",
  "created_at": "...", "finished_at": "..." }
```

Implemented in `services/gateway/tasks.mjs` (the task lifecycle) and `services/gateway/server.mjs` (the HTTP
surface, no dependencies beyond Node 20).

## Why this shape
1. **No second execution path.** The surface resolves the capability in the caller's own catalogue and then
   calls the core's existing `POST /v1/capabilities/{id}/executions` and `GET /v1/executions/{id}`. Policy,
   trust re-checks, budget, timeout, idempotency and the evidence trail are the ones that already exist. A
   parallel path would be a second place for a policy bug to hide.
2. **Refusals stay named.** When the core refuses (schema mismatch, policy, budget, no runtime) the task
   fails with the core's own code and message. The surface never invents a success and never masks a failure.
3. **Idempotency at task level.** One idempotency key per task (`task-<id>`) is sent with the execution, so
   re-posting a task id returns the stored record and can never run the work twice.
4. **Honest timeout.** A task still running when the bounded wait expires comes back `202` with
   `finished_at: null`, not a fake completion. `GET /v1/tasks/{id}` shows the later state.
5. **No project code runs here.** Same posture as the rest of the system: the surface drives executions; it
   does not install, build or run anything itself.

## Tenancy (first version)
One org per surface process: `NEXUS_TASKS_ORG_TOKEN` if supplied, otherwise the surface creates its own
sandbox org with the root token at boot. Per-customer orgs, keys and quotas come with the paid-service work,
not here.

## Proof
`services/core/sim/tasks_http_e2e.mjs`, wired into ci, boots the surface against the live core and checks:
a task runs and returns `words: 3`; the stored record is readable; an input that violates the capability
schema is refused `422 INPUT_SCHEMA_MISMATCH`; an unknown capability is `404 CAPABILITY_NOT_FOUND` with no
execution created; an unauthenticated task is `401`; the same task id twice returns one execution; the
recent list shows what ran.

## Not built yet (stated plainly)
- No dashboard page yet, so no UI claim: this version is an API only.
- `goal` is recorded, not interpreted. Planning a goal into several capability calls is the next ADR; the
  gateway's planner already validates and runs DAGs and will be reused rather than rewritten.
- No streaming, no queue: the call waits (bounded) for the result. Long tasks need the async form.
- No per-tenant isolation beyond the org boundary, and no pricing.
