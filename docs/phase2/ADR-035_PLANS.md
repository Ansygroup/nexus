# ADR-035: plans — one task, several capabilities

Status: accepted (2026-12-03). Plan validation and execution are implemented; goal -> plan composition and the
rate-limiting gate follow. Builds on ADR-032 (job surface), ADR-033 (goal routing), ADR-034 (input from a link).

## Problem
Routing sends a task to exactly one capability. Real tasks are rarely one call: "summarise this page and count
its words", "hash this text then uppercase the digest". The platform already has a planner for DAGs
(`services/gateway/planner.mjs`) with real validation — cycles, unknown capabilities, forward references,
output-schema field checks, literal input validation, trust floor. The job surface does not use it, so a task
that needs two steps is either impossible or the caller has to drive it by hand.

## Decision
A job may carry a **plan**: an ordered DAG of steps, each a capability with input, where a step input may be
wired from an earlier step's output with `{"$ref": "<step>.<field>"}`. The job surface executes it and returns
one job record with every step's result.

```
POST /v1/jobs
{ "goal": "count the words on this page then hash the count",
  "plan": [ { "id": "words", "capability": "text.word_count", "input": { "text": { "$ref": "$task.text" } } },
            { "id": "hash",  "capability": "text.sha256",    "input": { "text": { "$ref": "words.words" } } } ] }
```

1. **Validation before anything runs.** The whole plan is validated against the live catalogue first: unknown
   capability, dependency cycle, reference to an unknown step or to a field the producer's `output_schema` does
   not declare, literal input that violates a consumer's `input_schema`. A plan that cannot work is refused with
   every error at once, before a single execution is created — a half-run plan that fails at step three has
   already spent money and left side effects. Evidence level is **reported, not enforced**: a step below the
   `tested` floor still runs and the job carries a warning that its result is not evidence-backed. This is the
   same correction ADR-033 needed for single routing, found the same way — by the E2E refusing work the core
   would happily run, because analysis leaves a fresh capability at `claimed`.
2. **Execution in dependency order**, independent steps in parallel with a small bound, dependents aborted when a
   producer fails. Each step is one execution through the core's existing path, so policy, evidence and the
   audit trail are the same as a single job.
3. **One finished result out.** The job record carries `steps[]` (id, capability, status, result, error,
   execution_id, runtime) plus `result` = the last step's result, so a caller who only wants "the answer" reads
   one field and a caller who wants the working reads the steps.
4. **Refusals keep their names.** A failed step's core code is preserved on that step; the job's `error` names
   the step that failed and its code. Nothing is retried silently: retries happen only for runtime-level
   failures (`failed`, `timeout`), never for invalid input or a schema mismatch, which are deterministic.
5. **Goal → plan.** A caller who has a task but no plan sends `"plan": "auto"` and the surface composes one
   (`services/gateway/plan_compose.mjs`). The rules, in order, and nothing else: a capability may start the chain
   when the task input supplies every input it requires; a capability may follow another when each input it
   requires is either supplied by the task or wired from a field the producer declares, of a compatible type and
   tight enough for the consumer's constraints; the chain ends at the capability whose words best match the goal
   (ADR-033). Depth is bounded at 3, no search explosion, and every composed chain is put through `validatePlan`
   before it is returned, so a chain that cannot run is never offered. A composition is recorded on the job as
   `composition: {depth, chain, reason}` — the steps, why each link is valid, and the alternative producers
   considered and why each was rejected — and the job is marked `composed: true`.
   **Only the best-scoring capability is composed for.** An earlier version tried the six top matches and took
   whichever produced a chain; that answered a different question than the one asked (a goal naming a word count
   came back as an uppercase task because the counter could not be fed), which is worse than saying no. When no
   chain exists the answer is `NO_CHAIN` / `GOAL_NOT_ROUTABLE` with the reason and the candidates considered —
   never an invented one, and never a silent substitution.

## Rate limiting: required before any public exposure
ADR-034 left a real hole: the surface will fetch any URL a caller names, as often as they name it. That is the
cheapest way to take the service down or burn its bandwidth. **This is a release gate, not a follow-up:** before
anyone outside the owner's own machines can send a task, the surface must enforce, per token and per host:

- a token bucket per caller (burst + sustained rate) on `POST /v1/jobs`, and a second bucket on outbound fetches;
- a per-host cap on concurrent fetches and a small per-host cache so the same URL is not re-fetched within a
  short window;
- `429` with `Retry-After` when a bucket is empty, recorded on the job as the refusal reason;
- limits configurable by env (`NEXUS_JOBS_RATE_*`, `NEXUS_FETCH_RATE_*`) with conservative defaults, so the
  numbers can be raised deliberately rather than discovered in an incident.

Order of work: (1) plan validation + execution, (2) goal→plan composition, (3) rate limiting, all before the
surface is exposed beyond local use. If (1) and (2) land quickly, (3) lands in the same change; otherwise (3)
is the next one, and it is not optional.

## Evidence
- `services/gateway/tests/plan_test.mjs` — 14 tests: a valid two-step plan layers in dependency order; unknown
  capability, cycle, reference to an unknown step, self reference, reference to a field the producer does not
  declare, invalid literal input, and the trust floor are each refused; every problem is reported at once;
  execution wires step one's output into step two and returns the last result; a failing producer aborts its
  dependent (`skipped`, `DEPENDENCY_FAILED`) instead of running it on nothing; independent steps share a layer;
  an unresolvable reference fails that step with its own code; a plan over the step limit is refused.
- `services/core/sim/plan_e2e.mjs` — against a live core with two fixtures registered: a two-step plan runs, the
  second step's resolved input is the first step's output, the job result is the last step's result, both steps
  keep their own execution id, and the summary counts the steps; a plan naming an unknown capability is `422
  PLAN_INVALID` with no job and no execution created; a reference to an absent field is refused; a producer the
  core refuses makes the job failed with that step named and the dependent `skipped`.
- `services/gateway/tests/plan_compose_test.mjs` — 9 tests: the task input alone satisfies the best match
  (depth 1); a two-step chain is composed where a producer's output feeds the goal's capability and the wiring
  resolves to the producer's field; depth 3 is found; an incompatible type is not wired; a constraint the
  producer does not promise (a non-empty string where the producer only promises a string) is not wired; a goal
  nothing matches is `GOAL_NOT_ROUTABLE`; a goal whose best match cannot be fed is `NO_CHAIN` rather than a
  substitution; an empty goal is `GOAL_EMPTY`; every composed chain passes the validator, and a catalogue where
  the only chain would be invalid returns no chain.
- `services/core/sim/plan_e2e.mjs` — the four composition checks run against a live core: `plan: "auto"` with a
  two-step goal returns one succeeded job whose result is the last step's result; the job carries `composed: true`
  and the `composition` record with its chain and reason; a goal nothing can do is `422` with the reason and no
  job created; `plan: "auto"` with no goal is `400 BAD_FIELD`.
- Still to produce: the rate-limit tests below, which are the release gate.

## Limits this design accepts
1. Depth is bounded; a task needing many steps is refused rather than planned badly.
2. No branching conditions, no loops, no human-approval step inside a plan (approvals exist in the core's task
   lifecycle and are a different mechanism).
3. Composition uses schema compatibility and words, not intent. When it cannot compose a valid chain it says so.
4. Partial results are not returned as a finished result: a job with a failed step is failed, with the steps
   that succeeded recorded.
