# ADR-030: Scout — scheduled discovery feeding link-to-agent

Status: implemented. Owner direction 2026-12-02 (via Main): NEXUS should search GitHub on a schedule
by itself; license-filtered (no GPL/AGPL); static analysis only; results as a short daily list of
draft agent cards. Pasting a link stays as an optional manual path (ADR-029).

## What it does
`scout.yml` (daily cron 06:23 EET + manual dispatch with a topic) boots the sandbox core exactly like
ADR-029 and runs `sim/scout.mjs`:
1. GitHub search for the day's topic (rotating: SEO, site audit, web push, content, video, keywords,
   sitemaps — the owner's project domains),
2. keeps only candidates with a commercially safe license (MIT, Apache-2.0, BSD-2/3, ISC, MPL-2.0,
   Unlicense, 0BSD); GPL/AGPL/SSPL/unknown are excluded, non-archived non-forks only, scored by
   stars + push recency,
3. registers the top N (default 3) — metadata + pinned SHA, nothing cloned or run,
4. dispatches the static analyzer per candidate (ADR-023/028 attach semantics),
5. prints an Arabic daily list of draft agent cards in the run log.

## Safety posture (unchanged)
Analysis only; no project code ever executes; drafts move no trust; execution still needs owner
approval per project plus isolated-run evidence. Built-in GITHUB_TOKEN only; sandbox credits only;
real payments hard-locked OFF.

## Honest limits
- Results live in the run log; delivery to WhatsApp is a manual relay for now.
- License detection relies on GitHub's API field; a repo with a wrong/missing license file is
  excluded (unknown), never assumed safe.
- Draft capabilities are static signals, not proof the project works.
