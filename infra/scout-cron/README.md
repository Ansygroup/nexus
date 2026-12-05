# scout-cron

A Cloudflare Worker whose only job is to POST `workflow_dispatch` to `.github/workflows/scout.yml`
on a daily cron. It exists because GitHub's own `schedule` trigger has not fired reliably here:
on 2026-12-05 no scheduled run appeared for six hours after the hourly guard merged, and an earlier
`*/30` cron landed roughly every seven hours.

It is **not deployed**. Deploying needs a token that does not exist in the vault yet.

## What the token must be

A **fine-grained personal access token**, resource owner `Ansygroup`, repository access **only**
`Ansygroup/nexus`, with exactly:

- **Actions: Read and write** — `workflow_dispatch` is an Actions write.
- **Metadata: Read** — mandatory on every fine-grained token.

Nothing else: no Contents, no Workflows (that is for editing workflow files), no Pull requests.

A classic token would need the `workflow` scope instead; the fine-grained one is the tighter choice.

## Deploy, once the token is in the vault

```
cd infra/scout-cron
wrangler secret put GH_TOKEN     # paste the fine-grained PAT when prompted; it is stored encrypted
wrangler deploy                  # free plan; cron-only Worker, no URL
```

Verify with `wrangler tail` around 03:10 UTC, or dispatch manually with
`wrangler deployments list` and the run list in the repo's Actions tab. A failed dispatch throws,
so it appears as a failed Worker run rather than a silent success.

## Limits

- The Worker runs on Cloudflare's free plan: one cron trigger, no paid features, no `workers.dev` route.
- It dispatches the workflow; it does not read the result. The daily scout report still reads the run.
- If the token is revoked or expires, dispatches fail loudly until a new one is set.
