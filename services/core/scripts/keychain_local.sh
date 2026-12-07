#!/usr/bin/env bash
# Run the ADR-039 key chain checks locally, in seconds, instead of waiting ~12 minutes for a CI round trip.
# Same script as CI (scripts/run_keychain_e2e.sh), same phases, same database engine - the only difference is
# that the database is a throwaway PostgreSQL on 127.0.0.1 and no image is built.
#
# A fresh database every run: the script assumes an empty chain (phase 1 publishes the genesis key), so reusing
# a database from a previous run makes later phases read a chain that already has keys in it.
#
# Usage: scripts/keychain_local.sh [log-file]
#   PG_BIN=/path/to/postgres/bin   the PostgreSQL 16 binaries to use (default: the pgserver package)
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"

if [ -z "${PG_BIN:-}" ]; then
  for c in "$HOME/.local/lib/python3.10/site-packages/pgserver/pginstall/bin" "$HOME/.local/nexora-tools/pgserver/pginstall/bin"; do
    [ -x "$c/postgres" ] && { PG_BIN="$c"; break; }
  done
fi
if [ -z "${PG_BIN:-}" ] || [ ! -x "$PG_BIN/postgres" ]; then
  echo "no PostgreSQL 16 server binaries found. Set PG_BIN to a bin directory that has 'postgres' and 'initdb'"
  echo "(the pgserver Python package installs one: pip install pgserver)." >&2
  exit 2
fi
export PG_BIN PSQL="$PG_BIN/psql"

echo "== fresh throwaway database"
NEXUS_DB_URL="$(bash scripts/pg_start.sh | tail -1)" || { echo "postgres did not start" >&2; exit 2; }
export NEXUS_DB_URL

if [ ! -x ./target/debug/nexus-core ]; then
  echo "== building nexus-core (once)"
  cargo build --quiet || { echo "build failed" >&2; exit 2; }
fi

echo "== keychain E2E (local)"
timeout 300 bash scripts/run_keychain_e2e.sh "${1:-/tmp/keychain-local.log}"
