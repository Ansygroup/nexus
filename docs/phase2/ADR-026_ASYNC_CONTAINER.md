# ADR-026: Async container submit and real cancellation

Status: Accepted (owner via main agent, 2026-12-02: "continue with v0 improvements (real
cancellation, status streaming)"). Builds on ADR-025.

## Problem

ADR-025's container adapter ran the whole sandboxed execution inside `submit()`: the HTTP request
blocked for the full run, a known provider id was always already finished, and `cancel()` could only
say `EXECUTION_FINISHED`. Real runs need a cancel that kills a live container and a status that moves
while the run is in flight.

## Decision

- `submit()` stages `input.json`, records the job as `Running`, and starts the bounded sandbox runner
  on its own OS thread (the crate has no tokio `process` feature; the runner's wall clock caps the
  thread at `timeout_seconds` + grace, <= 60s ceiling unchanged). The receipt is `running`
  immediately.
- The container is named deterministically `nexus-<execution_id>` (new `--name` flag on
  `sandbox/runner.py`, restricted by policy to `[a-z0-9-]`, 1-63 chars, no leading dash, so it can
  never become another docker flag).
- `cancel()` flips the job to `Cancelled` and `docker rm -f nexus-<execution_id>` (best effort). A
  cancel that lands mid-run wins over the runner thread's late result: the kill is the truth.
- `status()` reports `running` / `cancelled` / the finished result from the job map. Status streaming
  is the existing `refresh()` read path: `GET /v1/executions/{id}` re-checks the adapter while the
  row is non-terminal, with the ADR-022 wall-clock timeout guard and the output-schema gate applied
  to whatever the run produced.
- The existing `POST /v1/executions/{id}/cancel` route needed no change: it already refreshes,
  refuses terminal executions with 409 EXECUTION_FINISHED, calls the adapter, and audits.

## Consequences

- E2E proof in `docker-runtime-evidence` (P2-31/P2-31b): a 60s sleep container is cancelled in
  seconds, stays cancelled, and a second cancel conflicts.
- v0 limits that remain: one OS thread per running execution (no queue), status is pull-based (no
  push/SSE), job state is in-memory (a core restart fails in-flight rows `RUNTIME_JOB_LOST` via the
  existing refresh path), the 60s ceiling and the ADR-021 sandbox policy are unchanged.
