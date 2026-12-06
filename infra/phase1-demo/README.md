# phase1-demo

A public, read-only surface for the A2A discovery half of NEXUS, on the free plan.

**It is a demo, not the product.** The NEXUS core is a Rust/Axum service with PostgreSQL that
negotiates tasks, settles and issues receipts. It is not deployed, and this Worker does not pretend
to be it: there is no `message/send`, no task state, no settlement, no keys. The agent card says so
(`demo: true`, `capabilities` all false, a `limitations` list), and every unimplemented path answers
`404 NOT_IMPLEMENTED_ON_DEMO` instead of a plausible-looking success.

## What it serves

| Path | Body |
| --- | --- |
| `/.well-known/a2a` | agent card |
| `/.well-known/agent-card.json` | the same card under the standard A2A path |
| `/v1/agent-card` | the same card |
| `/v1/registry/agents` | static sample listing (`source: static-sample`) |
| `/health` | `{ok, surface, live_core: false, version}` |
| `/` | index of the above |

Read-only: anything but `GET`/`HEAD`/`OPTIONS` gets `405`.

## Where it lives

`https://nexus.aipulsedaily.cc.cd/` — a Workers custom domain on the `aipulsedaily.cc.cd` zone, `workers_dev = false`,
so there is no `workers.dev` hostname. Free plan, no bindings, no secrets.

## Deploy

```
cd infra/phase1-demo
wrangler deploy
```

Then check the surface:

```
curl -s https://nexus.aipulsedaily.cc.cd/health
curl -s https://nexus.aipulsedaily.cc.cd/.well-known/a2a | head -20
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://nexus.aipulsedaily.cc.cd/message:send   # 405
```

## Why not the core

The core needs a long-lived process and a Postgres connection. Workers runs request-scoped
isolates, so hosting the core here would be a rewrite, not a deploy. A real public deployment is a
separate decision that costs money, and it is closed until there is a first client.
