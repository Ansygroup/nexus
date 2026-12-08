#!/usr/bin/env bash
# One command to bring the NEXUS sandbox stack up on this machine (docker + compose v2 required).
# Secrets are generated once into .nexus.env (mode 600, git-ignored) and reused on later runs.
# Sandbox credits only; real payments are hard-locked OFF (G-LEGAL). Nothing leaves 127.0.0.1.
set -euo pipefail
cd "$(dirname "$0")/.."
ENVF=.nexus.env
rnd() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

PROJECT="${COMPOSE_PROJECT_NAME:-$(basename "$PWD" | tr 'A-Z' 'a-z')}"
if [ ! -f "$ENVF" ] && [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.volume=nexus-db)" ]; then
  echo "a database from an earlier run exists but $ENVF is missing, so its password is lost. Run 'docker compose down -v' first (this deletes the sandbox data), then scripts/up.sh."; exit 1
fi
if [ ! -f "$ENVF" ]; then
  umask 077
  {
    echo "NEXUS_DB_PASSWORD=$(rnd 16)"
    echo "NEXUS_JOBS_TOKEN=$(rnd 32)"
    echo "DASH_USER=ops"
    echo "DASH_SESSION_SECRET=$(rnd 32)"
  } > "$ENVF"
  echo "wrote $ENVF (secrets, mode 600)"
fi
# The dashboard password is never written to a file: it is generated here, printed once, and only its sha256 is
# kept (issue #240). This also migrates an older .nexus.env that still holds the plaintext.
scripts/dash-password.sh ensure
set -a; . "./$ENVF"; set +a

docker compose up -d --build --wait db
if ! grep -q '^NEXUS_ADMIN_TOKEN=' "$ENVF"; then
  ADMIN=$(docker compose run --rm -T --no-deps --entrypoint nexus-core core mint-admin-token --name bootstrap \
    --scopes tokens:admin,read,registry:write,settlement:write,approvals:decide,capabilities:write | tail -1)
  case "$ADMIN" in nxs_admin_*) ;; *) echo "bootstrap token was not minted (a live admin token may already exist in this database; run 'docker compose down -v' for a clean start)"; exit 1;; esac
  echo "NEXUS_ADMIN_TOKEN=$ADMIN" >> "$ENVF"
fi
set -a; . "./$ENVF"; set +a

docker compose up -d --build --wait core
# A stale .nexus.env (database volume removed with `docker compose down -v`) holds an admin token the new database does not know.
if [ "$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $NEXUS_ADMIN_TOKEN" http://127.0.0.1:18080/v1/admin/tokens)" != "200" ]; then
  echo "the admin token in $ENVF is not accepted by this database (was it removed with 'docker compose down -v'?). Run 'docker compose down -v' (this deletes the sandbox data), delete $ENVF, then run scripts/up.sh again."; exit 1
fi
mint() { curl -sf -X POST -H "authorization: Bearer $NEXUS_ADMIN_TOKEN" -H 'content-type: application/json' -d "$1" \
  http://127.0.0.1:18080/v1/admin/tokens | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])'; }
if ! grep -q '^NEXUS_JOBS_ORG_TOKEN=' "$ENVF"; then
  # One org for the local job surface, minted once: scripts/goal.sh registers its demo capability in this org.
  ORG=$(curl -sf -X POST -H "authorization: Bearer $NEXUS_ADMIN_TOKEN" -H 'content-type: application/json' \
    -H 'idempotency-key: local-org-bootstrap-0001' -d '{"name":"local"}' http://127.0.0.1:18080/v1/sandbox/orgs \
    | python3 -c 'import json,sys;print(json.load(sys.stdin).get("dev_token",""))')
  case "$ORG" in ""|None) echo "could not create the local org for the job surface"; exit 1;; esac
  echo "NEXUS_JOBS_ORG_TOKEN=$ORG" >> "$ENVF"
fi
if ! grep -q '^NEXUS_DASHBOARD_TOKEN=' "$ENVF"; then
  echo "NEXUS_DASHBOARD_TOKEN=$(mint '{"name":"dashboard-read","scopes":["read"],"expires_in_days":90}')" >> "$ENVF"
  echo "NEXUS_CORE_TOKEN=$(mint '{"name":"jobs-surface","scopes":["registry:write","read","capabilities:write"],"expires_in_days":90}')" >> "$ENVF"
fi
set -a; . "./$ENVF"; set +a
docker compose up -d --build --wait

curl -sf http://127.0.0.1:18080/v1/health >/dev/null
echo "NEXUS is up."
echo "  core API:  http://127.0.0.1:18080/v1/health"
echo "  dashboard: http://127.0.0.1:3900  (user ops, the password printed above; scripts/dash-password.sh rotate to change it)"
echo "  next:      scripts/first-task.sh   (a full sandbox task through the SDK)"
echo "             scripts/goal.sh \"count the words in this sentence\"   (a goal in words -> a result)"
