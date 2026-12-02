# ADR-028: Analysis-dispatch idempotency (in-flight dedupe)

Status: Accepted (owner via main agent, 2026-12-02: continue the unblocked v1 list). Builds on ADR-023.

## Problem

`POST /v1/projects/{id}/analyze-dispatch` dispatched a fresh GitHub Actions run on every call. A
retry (client timeout, double click, two agents at once) spent another run and another ~3 minutes of
runner minutes for the same project at the same pin.

## Decision

One in-flight analysis per project+pin. The core keeps an in-memory map
`project_id -> (pinned_sha, provider_execution_id)`:

- A concurrent request for the same project at the same pin attaches to the running provider job and
  polls it; both callers get the same provider_execution_id, run_url and draft. The submit happens
  inside the map lock, so two racers cannot both dispatch.
- When the run goes terminal the entry is removed (only if it still names the same job): a LATER
  request is a new analysis on purpose — re-analysis after new evidence or a new pin must stay
  possible.
- A stale entry (the adapter forgot the job, e.g. after a core restart) is dropped and resubmitted
  once, so a dead entry can never wedge a project.
- In-memory only: a restart simply allows one fresh dispatch. Nothing is stored, no trust moves;
  drafts still go through the existing validation path unchanged (ADR-023).

## Consequences

- E2E: P2-22c in runner-evidence fires two concurrent dispatches and asserts one provider run id.
- Limit kept honest: dedupe covers only the in-flight window; two SEQUENTIAL analyses dispatch two
  runs by design.
