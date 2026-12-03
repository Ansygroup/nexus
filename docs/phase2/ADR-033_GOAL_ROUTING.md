# ADR-033: goal routing — the task picks the capability

Status: accepted (2026-12-03). Extends ADR-032.

## Problem
ADR-032 gave the product its contract: a job goes in, a finished result comes out. But the caller still had to
name a capability key (`text.word_count`). That is the registry's vocabulary, not a person's. Someone with a
task says "count the words in this text"; nobody says "text.word_count". Until the surface can take the task
itself, "task in, result out" is only half true.

## Decision
`capability` becomes optional on `POST /v1/jobs`. With no capability named, the surface routes the `goal` to one
capability in the caller's own live catalogue (`GET /v1/capabilities`) and records how it chose:

```
POST /v1/jobs  { "goal": "count the words in this text", "input": { "text": "one two three" } }
-> 201 { "job_id": "...", "capability": { "key": "text.word_count", ... },
         "routing": { "source": "goal", "chosen": "text.word_count", "score": 1,
                      "matched_terms": ["count", "word", "text"],
                      "candidates": [ ... top 5 with score, runnable, evidence_level ... ] },
         "status": "succeeded", "result": { "words": 3, "chars": 13 },
         "summary": "text.word_count finished: words=3, chars=13" }
```

Routing lives in `services/gateway/goal_router.mjs` as one pure function, `routeGoal(goal, capabilities)`.
`JobService.route` feeds it the catalogue and the job record keeps the evidence.

### How a goal is scored
- The goal and the capability are both reduced to words: lowercase, split on anything non-alphanumeric
  (so `text.word_count` becomes `text`, `word`, `count`), stopwords dropped, trailing `s` removed.
- A goal word found in the capability **key** counts 3; a goal word found only in its **description** counts 1.
- `score = min(1, hits / (3 × goal words))`, so a capability named by the goal scores 1.0 and one sharing a
  single word scores 0.33. Highest score wins; ties break on key name only for ordering, never for choosing.

### Evidence level: reported, not enforced
The router does **not** decide what may run. The catalogue's `runnable` flag reports whether a capability has
`executed` evidence, and the core owns the decision to execute. A choice below `executed` is therefore made
and flagged, not blocked:

```json
"routing": { "chosen": "text.word_count", "evidence_level": "claimed", "runnable": false,
             "warning": "text.word_count is at evidence level \"claimed\", not \"executed\": its result is not evidence-backed" }
```

This was the first version's mistake, found by the CI E2E: it refused with `409 CAPABILITY_NOT_RUNNABLE` on a
freshly analysed fixture, because analysis leaves capabilities at `claimed` — and a surface that refuses work
the core would happily run is a surface that lies about the product. The warning keeps the honesty without
blocking: the result comes back, and the record says what it is worth.

### What it refuses, and why that is the feature
- **`409 GOAL_AMBIGUOUS`** — two or more capabilities score exactly the same. The surface does not coin-toss:
  it returns the tied candidates and the caller names one. Guessing here is how a user gets a hash when they
  asked for a word count.
- **`422 GOAL_NOT_ROUTABLE`** — nothing in the catalogue shares a word with the goal. The answer lists what
  the catalogue does have. Inventing an execution for an unrelated goal is worse than saying "I can't".
- **`400 BAD_FIELD`** — neither a goal nor a capability. A job with no work named is not a job.
- **`GOAL_EMPTY`** — a goal made only of stopwords routes nowhere; it is refused rather than matched to
  whatever happens to be first.

An explicit `capability` always wins over a goal, and the record then carries `routing: null`, so a caller who
knows what they want never has their choice second-guessed.

## The finished result a person reads
A succeeded job now carries `summary`, built from the result's own fields only (`key=value` for scalars,
`key[n]` for arrays, six fields at most). Nothing is computed, rounded or narrated beyond the result body:
it is the same data, in one line, so a UI can show a job without knowing each capability's schema.

## Evidence
- `services/gateway/tests/goal_router_test.mjs` — 10 unit tests over the router: tokenization, three goals to
  three different capabilities, key weight over description weight, miss, empty goal, exact tie, a
  below-executed choice flagged rather than refused, no warning on a runnable choice, and the evidence each
  candidate carries.
- `services/core/sim/goal_route_e2e.mjs` — against a live core with the word fixture registered: three goals
  route to three different capabilities with real executions and real results, the claimed-evidence warning is
  on the record, a tie is 409, a miss is 422, neither field is 400, an explicit capability is honoured with
  `routing: null`, and the stored record still shows the routing afterwards. Nothing mocked beyond the core's
  own mock runtime; no project code runs.

## Limits (deliberate, for this version)
1. **Keyword routing, not intent understanding.** A goal that shares no words with the catalogue misses even
   when a human would see the fit. There is no embedding model and no network call; the router must stay
   deterministic and offline so its answer can be audited.
2. **English words only** in the stopword list and the `s` rule. Arabic or mixed-language goals route on
   whatever words survive tokenization; this is not yet tested.
3. **It does not fill the input.** The caller still supplies `input`. Deriving input from the goal (extract the
   URL, the text, the file) is the next layer, and it needs its own decision on where that extraction runs.
4. **One capability per job.** No chaining or planning across capabilities; `services/gateway/planner.mjs`
   already plans DAGs, and wiring a goal to a plan rather than a single capability is the following step.
5. **A correct route can still be refused by the core.** `text.uppercase_eu` needs region `eu` and this build
   has no runtime profile there, so a goal routed to it comes back `RUNTIME_UNAVAILABLE` with the job id. That
   is the core's decision about runtimes, not the router's: the surface reports it unchanged.
6. **Score is a heuristic**, so it is reported next to every choice rather than hidden. If routing is wrong,
   the record says exactly which words matched and by how much.
