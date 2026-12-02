# NEXUS Phase 2 — plan (2026-12-01)

Constraints (standing): free options only; no real payments (G-LEGAL stays locked); no public
publishing or spending; never run third-party code beyond the approved ripgrep 14.1.1 pinned SHA
without a fresh explicit owner decision via the main agent; never touch repos that are not the owner's.

Grounded in owner direction docs: `../phase1/AGENT_READY_PROJECTS.md` (v0.5 runner, auto-wrapping,
Dockerfile adapter), `../phase1/V02_REGISTRY_DESIGN.md` (registry + trust levels),
`../phase1/AUTO_WRAPPER_DESIGN.md` (static wrapper generation).

## P2-1 — honest docs close (small)
README and `../phase1/PHASE1_STATUS.md` updated to the real Phase-1 closeout numbers.

## P2-2 — isolated runner v0.5 (GitHub Actions)
A `runner.yml` workflow (workflow_dispatch) in THIS repo (owner's repo; never a third-party repo):
1. Boot nexus-core + Postgres (same service pattern as the core CI job).
2. Fetch the approved ripgrep 14.1.1 pinned SHA into the ephemeral runner (no storage; the VM is
   destroyed at job end), build it, run its real test suite.
3. Generate an ephemeral runner keypair for the run, register its public key as a trusted runner,
   sign the result evidence and import it through the existing signed evidence-import endpoint.
4. Assert the ripgrep capability's trust climbs to `tested` with the evidence reference attached.
No secrets, no persisted code, free minutes (public repo). Negative path: tampered evidence stays
refused (existing evidence-import negative tests re-run in the same job).

## P2-3 — trust reset on source change (owner rule)
A check (same workflow, and a weekly cron) comparing upstream ripgrep HEAD against the pinned SHA;
on change, the capability's trust resets to `detected` with an audit event. A capability is only
callable at `tested`/`executed`, so a moved source silently widens nothing.

## P2-4 — auto-wrapper v0.5 on ripgrep (static generation)
From analyzer v0.4 output, generate the wrapper bundle for ripgrep (capability manifest with
`io`/`setup`, SKILL.md, generated contract tests), pinned to the same SHA. The generated contract
tests run inside the P2-2 runner, proving "project -> callable agent" end to end on one real,
owner-approved project.

## Explicitly out of scope
- `../phase1/ADR-021_SANDBOX_RUNNER.md` (local Docker runner): its file claims owner approval, but
  no user-channel approval exists; its own gates (`sandbox/OWNER_APPROVED`, negative test, Docker
  host) are unmet. Untouched until a real owner decision via the main agent.
- Any third-party project other than ripgrep 14.1.1 (pinned SHA): needs fresh approval first.
- Real payments, KYC/AML vendors, public deployment: owner decisions, not started.

## Status (closed 2026-12-02)
All items done, each verified in its own CI run with the pass lines checked in the log:
- P2-1 honest docs close: merged (#56).
- P2-2 runner evidence + import-driven climb to `executed`: green, run 46763755376 (11/11).
- P2-3 source-move reset + weekly cron (Mon 04:23 UTC): green, same run.
- P2-4 auto-wrapper v0.5 + generated contract tests: green (contract 9/9 in every later run).
- P2-5 re-pin approval flow (a source move files a human approval; even an approved re-pin widens
  nothing): green, run 46775656139 (16/16).
- P2-6 honest dispatchability (`runnable` vs `dispatchable`): green, run 46780841649 (17/17).
- ADR-022 real dispatch adapter (PRs #69-#74): the core dispatches `capability-dispatch.yml`,
  finds the run by its unique name, reads the result from the job log itself, stores it only when
  it matches the capability's output schema, enforces `timeout_seconds` (provider cancel +
  RUN_TIMEOUT), and refuses dispatch without `executed` evidence (409 EVIDENCE_REQUIRED). Green,
  run 46792488658 (22/22 + contract 9/9). The v0 callback idea was dropped: dispatch inputs are
  visible on a public repo, so the core trusts only what it fetched itself.
