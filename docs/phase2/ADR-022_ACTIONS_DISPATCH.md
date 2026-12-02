# ADR-022 Real dispatch adapter: invoke capabilities on GitHub Actions

- **Status:** Proposed. DRAFT for owner decision. Nothing here is implemented or approved; `dispatchable=false` (P2-6) stays the honest state until this ADR is accepted AND implemented with its gates.
- **Date:** 2026-12-02
- **Author:** NEXUS development agent (autonomous Phase-2 work, relayed through the main agent)

## Context
Today the trust ladder tops out at `executed` via **imported** evidence: an external isolated run (the
runner-evidence workflow) proves a capability ran; the core records it. But the core cannot **dispatch** a new
invocation: the `github_actions` adapter is a refusing stub, and P2-6 made the API say so (`dispatchable: false`).
The owner's definition of done is "task in, finished result out" — that needs real dispatch, not imported proof.

## Decision (proposed)
Implement a `GithubActionsRuntime` adapter in the core:

1. **Dispatch**: POST `/repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches` (workflow_dispatch)
   with the capability id, input hash and a callback token in `inputs`. Read-only scopes are not enough; this
   needs `actions:write` on the dispatching token.
2. **Wait/poll**: poll `GET /actions/runs?event=workflow_dispatch` (bounded: timeout from the capability's
   `execution_policy.max_timeout_seconds`, poll interval >= 10s) or, preferred, a **callback**: the workflow
   POSTs the signed result envelope to the existing evidence-import endpoint, and the core correlates by
   `run_url`/run id. Polling is the v0; callback is already half-built (import endpoint + trusted keys).
3. **Result mapping**: on success, the imported `executed` evidence (same envelope as P2-2) both records the
   execution row and fulfills the waiting task; on failure/timeout the task fails with the run URL attached.
4. **Exactly-once**: dispatch is idempotent on the task's idempotency key (provider_execution_id = run id;
   a retried dispatch returns the existing execution).

## Gates (all enforced in code, mirroring ADR-021's posture)
1. The adapter only dispatches for capabilities at `executed` whose `runtime.kinds` include `github_actions`,
   on a project whose pin is current (a moved source — P2-3 — blocks dispatch until a re-pin is approved, P2-5).
2. The dispatching token is never logged; the workflow it triggers is a NEXUS-owned workflow in a NEXUS-owned
   repo; the target project runs only inside the sandbox policy (ADR-021's table applies inside the job).
3. Negative test stays first in every dispatch workflow run.
4. Per-run ephemeral runner keys only; no long-lived secrets in the job.
5. Real payments stay OFF regardless.

## Alternatives considered
- **Local Docker dispatch (ADR-021)**: complements this (lower latency, no Actions minutes) but is separately
  gated and owner-locked; this ADR does not touch it.
- **Poll-only without callback**: simpler, but couples task latency to the poll loop and burns API quota.
- **Keep import-only**: leaves "task in, result out" unproven; rejected.

## Consequences
- `dispatchable` becomes true for github_actions capabilities in builds with the adapter enabled
  (`NEXUS_ACTIONS_DISPATCH=1` + token), and P2-6b's honesty check gains the inverse case.
- CI cost: one extra workflow run per dispatched invocation (public-repo minutes).
- The task lifecycle finally closes end to end on a real, owner-approved third-party project (ripgrep).
