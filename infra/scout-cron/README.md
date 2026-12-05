# scout-cron

A Cloudflare Worker whose only job is to POST `workflow_dispatch` to `.github/workflows/scout.yml`
on a daily cron. It exists because GitHub's own `schedule` trigger has not fired reliably here:
on 2026-12-05 no scheduled run appeared for six hours after the hourly guard merged, and an earlier
`*/30` cron landed roughly every seven hours.

## Deployed state (2026-12-05)

- Worker `nexus-scout-cron`, cron `10 3 * * *` (03:10 UTC = 05:10 Cairo), `workers_dev = false`,
  so it serves no URL at all: there is no `fetch` handler.
- `GH_TOKEN` is set as an encrypted **Secret** on the Worker (Production). The value went from the
  browser that created the token straight into the Cloudflare dashboard; it is deliberately **not**
  in the vault, not in a file, not in any log. If it is lost, create a new token and set it again.
- Workers Logs are on (`[observability] enabled = true`), so an invocation and its exception are
  visible in the dashboard instead of vanishing.

**The cron is not yet proven to fire.** See Verification below before trusting it.

## What the token must be

A **fine-grained personal access token**, resource owner `Ansygroup`, repository access **only**
`Ansygroup/nexus`, with exactly:

- **Actions: Read and write** — `workflow_dispatch` is an Actions write.
- **Metadata: Read** — mandatory on every fine-grained token.

Nothing else: no Contents, no Workflows (that is for editing workflow files), no Pull requests.

A classic token would need the `workflow` scope instead; the fine-grained one is the tighter choice.

## Verification

A successful dispatch creates a `workflow_dispatch` run of `scout.yml` within seconds, so the run
list is the proof; the Worker logs are the diagnosis when there is no run.

Checked on 2026-12-05 between 09:10 and 10:35 UTC:

- The trigger is registered: the API returns `10 3 * * *` for the script, the dashboard's Trigger
  events page shows "Next Sun, 06 Dec 2026 03:10:00", and the deployed version's handlers are
  `["scheduled"]`.
- Six forced schedules (`09:17`, `09:22`, `09:24`, `10:07`, `10:12`, `10:17`, plus `*/2` and a
  dashboard-created `*/30`) produced **zero** invocations: Workers analytics and Workers Logs are
  empty for the whole window, and GitHub shows no `workflow_dispatch` run.
- Control: `pushkit`, same account, same window, cron `*/5` logs an invocation at every five-minute
  mark. So cron triggers work on this account; this script's trigger is the thing not firing.

The most likely explanation is trigger propagation: Cloudflare documents that "scheduled
invocations can be missed until propagation completes", and every one of those tests fired within
seconds or a couple of minutes of the trigger being created or changed. A trigger created well in
advance (the hourly `0 * * * *` set at 10:32 UTC) is the clean test of that theory.

The other difference from the working `pushkit` is shape: `pushkit` has a `fetch` handler and a
route, this Worker has neither. If propagation turns out not to be the cause, that difference is
the next thing to test.

Until a real dispatch is seen, the daily scout duty does **not** depend on this Worker: the 06:40
Cairo routine dispatches by hand when no run exists.

## Deploying again

```
cd infra/scout-cron
wrangler secret put GH_TOKEN     # paste the fine-grained PAT when prompted; it is stored encrypted
wrangler deploy                  # free plan; cron-only Worker, no URL
```

Changing the cron with `PUT /accounts/:id/workers/scripts/nexus-scout-cron/schedules` updates the
schedule without redeploying; changing `wrangler.toml` and redeploying also works. Either way,
give propagation time before concluding anything from a missed fire.

## Limits

- The Worker runs on Cloudflare's free plan: one cron trigger, no paid features, no `workers.dev` route.
- It dispatches the workflow; it does not read the result. The daily scout report still reads the run.
- If the token is revoked or expires (2027-03-05), dispatches fail loudly until a new one is set.
