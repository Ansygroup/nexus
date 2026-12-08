# Deploying the NEXUS sandbox stack

The whole stack is three containers: Postgres, the Rust core, and the ops dashboard.
All money is `NXC_SANDBOX` test credit. Real payments are hard-locked OFF in the core
binary (gate G-LEGAL); there is no configuration that turns them on.

## Bring it up

`scripts/up.sh` does all of the steps below and writes the generated secrets to `.nexus.env` (mode 600, git-ignored); `scripts/first-task.sh` then runs one full sandbox task through the SDK. Both are proven from a clean checkout by the `quickstart` CI job.

There is no single command any more: ADR-041 step 3 removed the root token, so the first admin token is
minted before the core and dashboard start. The exact steps are the usage header of `docker-compose.yml`
(db up, `mint-admin-token`, core up, mint the dashboard and jobs tokens, then `docker compose up -d --build --wait`).

- core API: http://127.0.0.1:18080 (health: `/v1/health`)
- dashboard: http://127.0.0.1:3900

The core applies its migrations on start (`NEXUS_APPLY_MIGRATIONS=1` in compose). ADR-042: each one is
recorded in `schema_migrations` and applied only once, so a restart is a no-op; editing a migration that
already ran makes the boot fail on purpose.
The dashboard holds an admin token server-side and the browser only ever sees the page. It uses
`NEXUS_DASHBOARD_TOKEN` (a minted `read`-scoped token, ADR-041). There is no fallback: the dashboard
refuses to start without it and never sees the root token (ADR-041 step 4).

ADR-041 step 3: no component gets a root token any more. The first admin token in a fresh deployment
comes from the core's own subcommand, which is local only and has no HTTP route:

```
docker compose up -d --wait db
docker compose run --rm -T --no-deps --entrypoint nexus-core core mint-admin-token --name bootstrap \
  --scopes tokens:admin,read,registry:write,settlement:write,approvals:decide,capabilities:write
```

It prints the value once on stdout, records the mint in `admin_tokens` (`created_by`, `created_at`) and
refuses to mint while a live admin token exists unless `--force` is passed.

## Environment

| Variable | Where | Default | Notes |
|---|---|---|---|
| `NEXUS_ROOT_TOKEN` | core (local dev only) | unset | the old root credential; the core refuses to start with it set unless `NEXUS_ALLOW_ROOT_TOKEN=1` (ADR-041 step 3). No deployment needs it |
| `NEXUS_ALLOW_ROOT_TOKEN` | core (local dev only) | unset | explicit opt-in required to run with `NEXUS_ROOT_TOKEN` set |
| `NEXUS_CORE_TOKEN` | jobs surface | (required) | minted admin token with `registry:write`, `read`, `capabilities:write`; replaces the root token the job surface used to hold |
| `NEXUS_JOBS_TOKEN` | jobs surface, dashboard | (required) | the random bearer the job surface accepts; no longer falls back to the root token |
| `NEXUS_DASHBOARD_TOKEN` | dashboard | (required) | minted `read`-scoped admin token the dashboard uses for core calls; no root-token fallback |
| `NEXUS_DB_URL` | core | (required) | compose wires it to the db service |
| `NEXUS_DB_PASSWORD` | db, core | (required) | compose refuses to start without it; there is no default |
| `NEXUS_BIND` | core | `0.0.0.0:8080` in the image | compose publishes on 127.0.0.1:18080 |
| `NEXUS_ALLOW_CONTAINER_BIND` | core | off | required for any non-loopback bind (dev-grade auth; the host port stays loopback-published) |
| `DASH_BIND` | dashboard | `127.0.0.1` | `0.0.0.0` inside a container; it holds an admin token, so the host port must stay loopback-published |
| `DASH_USER` | dashboard | `ops` | sign-in name |
| `DASH_PASSWORD_SHA256` | dashboard | (required) | sha256 hex of the dashboard password. `scripts/dash-password.sh` generates the password, prints it once and writes this hash; the plain password is never stored (issue #240) |
| `DASH_SESSION_SECRET` | dashboard | (required) | 16+ random characters; signs the session cookie |
| `DASH_SECURE_COOKIE` | dashboard | off | set to `1` behind TLS so the cookie is `Secure` |
| `NEXUS_SETTLE_INTERVAL_MS` | core | 500 | settlement worker tick; 0 disables (use `/v1/sandbox/run-settlements`) |
| `NEXUS_RL_WRITES` | core | 60/min/agent | write rate limit |

## Notes

- ADR-041 step 1 (done): the dashboard talks to the core with its own `read`-scoped token. Mint one
  with the bootstrap token and put it in `NEXUS_DASHBOARD_TOKEN`:

  ```
  curl -s -X POST -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
    -d '{"name":"dashboard-read","scopes":["read"],"expires_in_days":90}' \
    http://127.0.0.1:18080/v1/admin/tokens      # the "token" field is shown once
  ```

  The value is `nxs_admin_...`; it can read the task list and nothing else. Without
  `NEXUS_DASHBOARD_TOKEN` the dashboard exits with an error (ADR-041 step 4).
- ADR-041: `POST /v1/admin/tokens` mints a scoped admin token (name, scopes, expiry); only its sha256 is stored and the value is shown once. `GET /v1/admin/tokens` lists metadata, `DELETE /v1/admin/tokens/{id}` revokes. Scopes: `registry:write`, `settlement:write`, `approvals:decide`, `capabilities:write`, `tokens:admin`, `read`. `NEXUS_ROOT_TOKEN` is local-dev only since step 3: the core refuses to start with it set unless `NEXUS_ALLOW_ROOT_TOKEN=1`, and no compose service receives it.
- ADR-040: the dashboard answers nothing without a signed session cookie. Only `/login` and `/logout` are open, and ten failed logins from one address in five minutes are refused.
- Known limit of that session: the cookie is signed, not stored server-side, so `/logout` clears it in the browser but a copy taken before logout stays valid until it expires (`DASH_SESSION_TTL_S`, 12h by default). Server-side revocation arrives with the multi-admin-token work, where a session becomes a row that can be deleted.
- Both published ports bind to 127.0.0.1. To expose the stack beyond localhost, put a
  TLS-terminating proxy in front. There is no root token (ADR-041 step 3): mint scoped admin tokens
  with `mint-admin-token` and `POST /v1/admin/tokens`, and revoke them when done.
- The SDK (`sdk/js`) speaks to any reachable core: `new NexusClient(baseUrl, { rootToken })`.
- Data persists in the `nexus-db` volume. `docker compose down -v` wipes everything.
