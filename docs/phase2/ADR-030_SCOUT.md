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

## Addendum (2026-12-03): the schedule did not fire, so the guard and a heartbeat control
`scout.yml` landed on `main` at 2026-12-02 07:21 UTC. The first eligible cron slot, 2026-12-03 04:23 UTC,
produced no run, and six hours later the repo still had **zero** `event=schedule` runs in its whole
history (`gh api repos/.../actions/runs?event=schedule` -> 0). A manual dispatch stood in for the day
(run 47039565073). This is not the usual "scheduled runs are delayed" window: the delay documented by
GitHub is minutes, not hours.

Two responses, deliberately separate:

1. **`scout-guard.yml`** (self-healing, not diagnosis): at 07:17 UTC it dispatches `scout.yml` only when
   no scout run at all has started that day. It also counts consecutive completed days with no scout
   run; at 3 or more it logs `GUARD_ALERT_CRON_BROKEN` and opens one deduped issue, because a streak that
   long is the schedule itself failing rather than one missed day.
2. **`schedule-heartbeat.yml`** (control, temporary): a plain `*/30 * * * *` schedule that only records
   its firing time. If it fires, scheduled events work in this repo and the fault is specific to
   `scout.yml` (next suspect: its `run-name` expression referencing `inputs`, which only exists for
   `workflow_dispatch`). If it never fires either, scheduled events are not being delivered to this repo
   at all, and the guard is the real fix rather than a stopgap. Remove the heartbeat once the cause is
   recorded here.

Confound to keep honest: landing these files is itself a push to `main`, and a push can re-register
schedules. If `scout` starts firing tomorrow, that push is a competing explanation and the heartbeat is
what separates the two.

## Addendum 2 (2026-12-04): the control answered — scheduled delivery is not reaching this repo

The heartbeat control from the previous addendum has now had two full days and has never fired. Counted at
2026-12-04 04:45 UTC, the repo's whole run history holds **zero** `event=schedule` runs: 38 pull_request,
26 push, 36 workflow_dispatch. `scout.yml` and `schedule-heartbeat.yml` both sit on `main`, `main` is the
default branch, the repo is public, and every workflow shows `state: active`. The documented causes that
remain are therefore not the explanation: not a non-default-branch file, not a disabled workflow, not the
60-day inactivity rule (the repo was created 2026-11-30).

Three changes, each with a job:

1. **`schedule-probe.yml`** — a third, freshly registered schedule with nothing in it: no services, no
   inputs, no expressions that could fail at parse time. If it fires, scheduled delivery works and the
   fault is specific to the two older files. If it does not fire, scheduled delivery is not reaching this
   repo at all. The file is temporary and is deleted once this ADR records the answer.
2. **`keepalive.yml`** — one weekly commit, so a quiet stretch cannot trigger GitHub's 60-day
   auto-disable of scheduled workflows. It guards the inactivity rule only; it does not prove schedules run.
3. **`scout.yml` prints `SCOUT_TRIGGER <event>` as its first step**, so every report states from the log
   itself whether the cron or a person started that run, instead of the reporter asserting it.

Until a scheduled run is observed, `scout-guard.yml` (07:17 UTC, dispatches the scout when the day has no
run) is the mechanism that keeps the daily search alive, not a stopgap, and every scout report says the run
was a stand-in. If the probe has not fired within 24 hours of this change, that is the answer and the guard
is promoted from control to the design.

## Addendum 3 (2026-12-05): scheduled delivery works, but arrives hours late and unevenly

The probe fired. So did the heartbeat and the scout. Scheduled delivery does reach this repo; what it does
not do is arrive on time. Measured on 2026-12-05 05:31 UTC:

| workflow | cron | runs observed | cadence |
| --- | --- | --- | --- |
| `schedule-heartbeat` | `*/30 * * * *` | 2026-12-04 07:12, 16:11, 23:24; 2026-12-05 04:34 | about once every 7 hours, not every 30 minutes |
| `schedule-probe` | (probe) | 2026-12-05 03:17 | hours apart |
| `scout` | `23 4 * * *` | 2026-12-04 05:21 (failed, see below) | no run at all on 2026-12-05 |
| `scout-guard` | was `17 7 * * *` | 2026-12-04 15:55 | scheduled 07:17, started 15:55 — 8.5 hours late |

Two separate faults, then, and only one of them was a bug in this repo:

1. **A real bug, already fixed.** The 2026-12-04 scout failure was not the schedule: its first step ran
   before `actions/checkout` and inherited `working-directory: services/core`, which did not exist yet
   (`/usr/bin/bash: No such file or directory`). Fixed in #121; that is why the dispatched run on 2026-12-05
   is green.
2. **Queue delay, not a cron problem.** A `*/30` cron lands roughly every 7 hours here, so any single daily
   slot can miss a day outright and a daily guard can itself arrive most of a day late. Frequency of the
   cron is not what is being honoured; the queue is.

Change: `scout-guard` now runs hourly (`17 * * * *`, #135). Not because an hourly cron is honoured hourly —
the table above says it is not — but because a workflow that is *due* at every hour is queued at whichever
moment the scheduler does fire, and its existing "any scout run today" check collapses however many delayed
guard runs arrive into at most one dispatch per day. A missed daily slot now costs hours, not the day.

Decided 2026-12-07 by the owner: the timer is a Cloudflare Cron Trigger on the existing free Workers plan.
No new service and no cost; it is the platform the project already runs on, so no separate timer server is
needed. Still open, and it is the work and not the choice: the cron itself is not defined yet. That means a
worker with a `scheduled` handler calling `workflow_dispatch` on `scout.yml`, the credential it uses, and the
schedule in its `wrangler.toml`. The worker is written and tested in `cloudflare/scout-timer/` (5/5, both
failure cases proven by breaking the code first); what is left is deploying it to the owner's account, which is
the one step that touches his Cloudflare account. Until it exists the daily list depends on the guard and on the stand-in
dispatch being reported honestly as one.
