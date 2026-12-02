# ADR-029: link -> draft agent (the paste-a-link demo)

Status: implemented (v0 demo). Owner direction 2026-12-02 (via Main): the fastest visible proof of
"projects get turned into agents" — paste a GitHub link, get an agent.

## What it does
`link-to-agent.yml` (workflow_dispatch, one input: the GitHub link) boots the sandbox core with the
live read-only GitHub client and the ADR-022 dispatch adapter, then `sim/link_to_agent.mjs`:
1. registers the repo (metadata + pinned SHA only — nothing is cloned, downloaded, installed,
   built or run; ADR-019 path),
2. calls `POST /v1/projects/{id}/analyze-dispatch` — the static analyzer (ADR-023) reads the target
   through the GitHub API on an ephemeral runner and returns a DRAFT manifest,
3. prints a WhatsApp-readable Arabic agent card: project, pinned SHA, license, drafted capabilities,
   trust state, evidence run URL.

## Safety posture (unchanged)
- Analysis only. No project code ever executes in this flow (the analyzer's own gates assert it).
- The draft moves no trust: it still must pass `POST /v1/projects/{id}/analyze` validation, and
  `tested`/`executed` still require isolated-run evidence (ADR-020/025) plus owner approval for any
  third-party project.
- Built-in `GITHUB_TOKEN` only (`contents: read`, `actions: write`); the sandbox root token is
  random and per-run. Sandbox credits only; real payments stay hard-locked OFF.

## Honest limits (v0)
- Result is a log card, not a hosted page. A public page needs the owner's hosting/privacy decision.
- Capabilities come from static signals (claimed/detected); nothing here proves they run.
- One capability shape today: whatever the analyzer detects. Wrapper generation is separate.
