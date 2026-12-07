# nexus-scout-timer

ADR-030's timer. GitHub does not fire a scheduled workflow on time, and nothing inside the repo can
change that. This Worker's Cron Trigger does one thing: dispatch `scout-guard.yml` at 06:17 UTC, after
GitHub's own 04:23 UTC attempt, so a normal day is already covered and a missed day gets a dispatch
hours late instead of never.

It dispatches the **guard**, not `scout.yml`, on purpose. The guard is the only place that asks "did
scout already run today", so the decision stays in one place and this worker cannot cause a second run.

## Deploy (owner's Cloudflare account)

Nothing here is deployed. Deploying is the step that touches the owner's account, so it needs his go-ahead.

```sh
cd cloudflare/scout-timer
npx wrangler deploy                      # free Workers plan, no paid feature used
npx wrangler secret put GH_TOKEN         # fine-grained PAT: Actions: write on Ansygroup/nexus only
npx wrangler tail                        # watch one real fire
```

Test the handler without waiting for the cron:

```sh
npx wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=17+6+*+*+*"
```

## Tests

```sh
node --test test/handler_test.mjs   # 5/5
```

The two failure cases are the point: no token must refuse before any request, and a non-204 answer must
throw instead of passing silently. Both were checked by breaking the code on purpose and watching the
suite fail.
