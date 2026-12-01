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

## Done when
ripgrep's capability shows `tested` (P2-2) backed by signed runner evidence, a source-move resets it
(P2-3), and a generated wrapper passes its contract tests in the runner (P2-4) — all green in CI
with run links reported per merge.
