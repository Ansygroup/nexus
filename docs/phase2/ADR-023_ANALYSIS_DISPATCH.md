# ADR-023 Analysis dispatch: manifests produced by the static analyzer on ephemeral runners

- **Status:** Implemented (2026-12-02). Accepted by the owner via the main agent (2026-12-02: "ACCEPT ADR-023. Build the analysis-by-dispatch path with the same ADR-022 gates").
- **Date:** 2026-12-02
- **Author:** NEXUS development agent (autonomous Phase-2 work, relayed through the main agent)

## Context
Today `POST /v1/projects/{id}/analyze` accepts only a caller-supplied manifest or a local fixture;
its own analysis record says `not_done: ["no repository fetch", "no dependency scan", "no code execution"]`.
The audit (`docs/audit/REPOSITORY_AUDIT.md`) names the open seam: the Node static analyzer
(`services/analyzer`) is not connected to the Rust analysis route, and the route never sees source.
The owner's standing rule: GitHub is the nucleus; the registry stores references and pinned SHAs only;
a project's code is never run on add or analysis. Fetching source into the core process would break
that rule, so the core-side-fetch option is rejected outright.

## Decision (proposed)
Produce manifests where fetching is already allowed and ephemeral: on GitHub-hosted runners, through
the ADR-022 dispatch machinery the core already trusts.

1. New NEXUS-owned workflow `analysis-dispatch.yml` (workflow_dispatch; inputs: `execution_id`,
   `repo_owner`, `repo_name`, `pinned_sha`). It checks out the target repo AT THE PIN on an ephemeral
   runner, verifies `git rev-parse HEAD == pinned_sha`, and runs the STATIC analyzer
   (`services/analyzer`) against the checkout. The analyzer reads files only; it never installs,
   builds, or runs the target's code. The draft manifest JSON is printed between the ADR-022
   marker lines.
2. The core gains an analysis-dispatch path (`POST /v1/projects/{id}/analyze-dispatch`): the repo and
   pin come from the registered project row (never the request body) -> dispatch -> poll -> read the
   draft from the job log (same trust model as ADR-022) -> return it to the caller, storing NOTHING.
   The caller submits the draft to the EXISTING `/analyze` endpoint, which runs the unchanged
   validation (`validate_manifest`, `trust_issues`, license policy). Versions stay immutable; a
   capability still starts at `detected` and climbs only via signed runner evidence. As built, the
   analyzer needs no checkout: it reads the target through the GitHub API (owner rule: references
   and pinned SHAs only), and the workflow asserts `code_executed == false` and `commit == pin`.
3. No new trust is granted: the produced manifest is a draft input to existing validation, not a
   decision. The analyzer's output can be wrong and the trust ladder does not move.

## Gates (all enforced in code)
1. The core NEVER fetches source. Fetch happens only on ephemeral runners in the owner's repo.
2. Static analysis only: no install, no build, no execution of the target's code anywhere in the
   analysis path (negative test first, mirroring the sandbox posture).
3. Pin re-verified in the workflow (`rev-parse == pinned_sha`); a moved pin fails the run.
4. Third-party execution approval is unchanged: analyzing a new project produces a manifest and
   nothing else; RUNNING anything still needs the per-project owner approval (today: ripgrep only).
5. Real payments stay OFF regardless.

## Alternatives considered
- **Core-side fetch + analysis**: rejected; violates "references and pinned SHAs only" and pulls
  untrusted content into the core process.
- **Keep caller-supplied manifests only**: works today (ripgrep's manifest is NEXUS-owned), but the
  audit's seam stays open and every new project needs hand-written manifests.

## Consequences
- "Project in, callable draft capabilities out" without human manifest writing, with the trust
  ladder untouched: detected stays unrunnable until signed executed evidence exists.
- Analysis runs cost public-repo Actions minutes only.

## Addendum (v0.5.2): a "nothing callable" verdict is an outcome, not a crash
The analyzer already declined to draft a manifest for `not_wrappable`, `skill_only` and "no wrappable
entry point" reports, but the dispatch workflow treated every missing manifest as an analyzer failure.
A correct verdict therefore turned the run red and the core reported `ANALYSIS_RUN_FAILED` (observed on
`kemalai/FreeCrawl-SEO-Tool`, 2026-12-03: `not_wrappable: GUI toolkit dependency`).
Now the draft carries `no_manifest: true` with its human reason, the workflow closes the run green and
emits `{no_manifest:true, reason}` between the result markers, and the core answers with
`verdict: {kind:"no_manifest", reason}` and `draft_manifest: null`. The scout list prints the verdict
instead of an error. Nothing else moves: no manifest is stored, no trust level changes, and a genuine
analyzer crash (no draft file, or no marker) still fails the run.
