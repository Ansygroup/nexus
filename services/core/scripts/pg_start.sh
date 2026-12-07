#!/usr/bin/env bash
# Start a throwaway local PostgreSQL 16 for NEXUS Phase 1 tests (127.0.0.1 only, trust auth, data in /tmp).
# PG_BIN defaults to the pgserver build already on this VM; override with any PostgreSQL 16 bin dir.
# PostgreSQL refuses to run as root, so when run as root the server runs as `nobody`.
set -euo pipefail
PG_BIN="${PG_BIN:-$HOME/.local/nexora-tools/pgserver/pginstall/bin}"
DATA="${PGDATA_DIR:-/tmp/nexus-p1-pg}"
PORT="${PGPORT:-55432}"
# rm -rf runs on $DATA below, so refuse anything that is not a throwaway directory.
case "$DATA" in /|""|/tmp|"$HOME") echo "refusing to use '$DATA' as the database directory: set PGDATA_DIR to a throwaway path"; exit 1;; esac
AS=()
if [ "$(id -u)" = 0 ]; then
  AS=(runuser -u nobody --)
  # `nobody` can't execute from $HOME here, so use a world-readable copy in /tmp.
  # Keep the pgserver layout so the binaries' RPATH ($ORIGIN/../../../pgserver.libs) still resolves.
  C=/tmp/nexus-pgbin
  if [ ! -x "$C/pgserver/pginstall/bin/postgres" ]; then
    mkdir -p "$C/pgserver"
    cp -r "$(dirname "$PG_BIN")" "$C/pgserver/pginstall"
    cp -r "$(dirname "$(dirname "$(dirname "$PG_BIN")")")/pgserver.libs" "$C/pgserver.libs"
    chmod -R a+rX "$C"
  fi
  PG_BIN=$C/pgserver/pginstall/bin
fi
"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" stop -m fast >"${NULLDEV:-/dev/null}" 2>&1 || true
rm -rf "$DATA" "$DATA.log"
mkdir -p "$DATA"; touch "$DATA.log"
if [ "$(id -u)" = 0 ]; then chown nobody "$DATA" "$DATA.log"; fi
"${AS[@]}" "$PG_BIN/initdb" -D "$DATA" -U nexus -A trust --no-sync >"${NULLDEV:-/dev/null}"
"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1 -c fsync=off -c TimeZone=UTC" -l "$DATA.log" -w start >"${NULLDEV:-/dev/null}"
"$PG_BIN/createdb" -h 127.0.0.1 -p "$PORT" -U nexus nexus
"$PG_BIN/postgres" --version
echo "postgres://nexus@127.0.0.1:$PORT/nexus"
