#!/usr/bin/env bash
# One-shot local test run: fresh PostgreSQL 16, cargo unit tests, nexus-core with migrations, E2E suite.
# Everything binds to 127.0.0.1. Sandbox credits only. Usage: scripts/run_e2e.sh [log-file]
# E2E_REPEAT=N runs sim/e2e1_repeat.mjs (E2E-1 N times, write limit raised) instead of the full suite.
# E2E_SUITE=http_workers runs the generic HTTP worker adapter suite against local mocks.
# NULLDEV=<file> redirects discarded output to a file (for VMs where /dev/null is not a device).
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
LOG="${1:-tests/e2e_$(date -u +%F).log}"
mkdir -p "$(dirname "$LOG")"
{
  echo "== NEXUS Phase 1 (M1+M2) test run $(date -u +%FT%TZ)"
  echo "== toolchain: $(rustc --version) | node $(node --version)"
  DB_URL=$(scripts/pg_start.sh | tail -1) || { echo "postgres failed"; exit 2; }
  echo "== postgres: $(${PG_BIN:-/tmp/nexus-pgbin/pgserver/pginstall/bin}/postgres --version) at $DB_URL"
  echo "== cargo test"
  cargo test --quiet 2>&1 | grep -E "^test result|FAILED|panicked"
  cargo build --quiet 2>&1 | grep -E "^error" && exit 2
  export NEXUS_DB_URL="$DB_URL" NEXUS_BIND=127.0.0.1:18080 NEXUS_APPLY_MIGRATIONS=1
  export NEXUS_ROOT_TOKEN="${NEXUS_ROOT_TOKEN:-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d " \n")}"  # random per run, local dev only
  export NEXUS_SERVER_LOG=/tmp/nexus-core.log NEXUS_BIN="$PWD/target/debug/nexus-core"
  [ -n "${E2E_REPEAT:-}" ] && export NEXUS_RL_WRITES=100000
  pkill -x nexus-core 2>"${NULLDEV:-/dev/null}"; sleep 0.5
  ./target/debug/nexus-core > "$NEXUS_SERVER_LOG" 2>&1 &
  SRV=$!
  for i in $(seq 1 50); do curl -sf http://127.0.0.1:18080/v1/health >"${NULLDEV:-/dev/null}" && break; sleep 0.2; done
  head -3 "$NEXUS_SERVER_LOG"
  export PSQL=/tmp/nexus-pgbin/pgserver/pginstall/bin/psql NEXUS_BASE=http://127.0.0.1:18080
  if [ "${E2E_SUITE:-}" = "http_workers" ]; then
    echo "== HTTP worker adapter E2E (sim/http_workers_e2e.mjs, mocks only)"
    node sim/http_workers_e2e.mjs
  elif [ -n "${E2E_REPEAT:-}" ]; then
    echo "== E2E-1 x$E2E_REPEAT (sim/e2e1_repeat.mjs)"
    node sim/e2e1_repeat.mjs "$E2E_REPEAT"
  else
    echo "== E2E (sim/e2e.mjs)"
    node sim/e2e.mjs
  fi
  RC=$?
  kill $SRV 2>"${NULLDEV:-/dev/null}"
  echo "== exit $RC"
  exit $RC
} 2>&1 | tee "$LOG"
exit "${PIPESTATUS[0]}"
