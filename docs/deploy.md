# Deploying the NEXUS sandbox stack

The whole stack is three containers: Postgres, the Rust core, and the ops dashboard.
All money is `NXC_SANDBOX` test credit. Real payments are hard-locked OFF in the core
binary (gate G-LEGAL); there is no configuration that turns them on.

## One command

```
NEXUS_ROOT_TOKEN=$(openssl rand -hex 16) docker compose up --build
```

- core API: http://127.0.0.1:18080 (health: `/v1/health`)
- dashboard: http://127.0.0.1:3900

The core applies its migrations on start (`NEXUS_APPLY_MIGRATIONS=1` in compose).
The dashboard holds the root token server-side; the browser only ever sees the page.

## Environment

| Variable | Where | Default | Notes |
|---|---|---|---|
| `NEXUS_ROOT_TOKEN` | core, dashboard | (required) | dev root credential; compose refuses to start without it |
| `NEXUS_DB_URL` | core | (required) | compose wires it to the db service |
| `NEXUS_DB_PASSWORD` | db | `nexus-dev-only` | override for anything beyond a laptop |
| `NEXUS_BIND` | core | `0.0.0.0:8080` in the image | compose publishes on 127.0.0.1:18080 |
| `NEXUS_ALLOW_CONTAINER_BIND` | core | off | required for any non-loopback bind (dev-grade auth; the host port stays loopback-published) |
| `DASH_BIND` | dashboard | `127.0.0.1` | `0.0.0.0` inside a container; it holds the root token, so the host port must stay loopback-published |
| `NEXUS_SETTLE_INTERVAL_MS` | core | 500 | settlement worker tick; 0 disables (use `/v1/sandbox/run-settlements`) |
| `NEXUS_RL_WRITES` | core | 60/min/agent | write rate limit |

## Notes

- Both published ports bind to 127.0.0.1. To expose the stack beyond localhost, put a
  TLS-terminating proxy in front and re-issue `NEXUS_ROOT_TOKEN`; the token is the only
  admin credential.
- The SDK (`sdk/js`) speaks to any reachable core: `new NexusClient(baseUrl, { rootToken })`.
- Data persists in the `nexus-db` volume. `docker compose down -v` wipes everything.
