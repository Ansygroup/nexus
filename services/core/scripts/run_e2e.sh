#!/usr/bin/env bash
# One-shot local test run: fresh PostgreSQL 16, cargo unit tests, nexus-core with migrations, E2E suite.
# Everything binds to 127.0.0.1. Sandbox credits only. Usage: scripts/run_e2e.sh [log-file]
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
LOG="${1:-tests/e2e_$(date -u +%F).log}"
mkdir -p "$(dirname "$LOG")"
{
  echo "== NEXUS Phase 1 M1 test run $(date -u +%FT%TZ)"
  echo "== toolchain: $(rustc --version) | node $(node --version)"
  DB_URL=$(scripts/pg_start.sh | tail -1) || { echo "postgres failed"; exit 2; }
  echo "== postgres: $(${PG_BIN:-/tmp/nexus-pgbin/pgserver/pginstall/bin}/postgres --version) at $DB_URL"
  echo "== cargo test"
  cargo test --quiet 2>&1 | grep -E "^test result|FAILED|panicked"
  cargo build --quiet 2>&1 | grep -E "^error" && exit 2
  export NEXUS_DB_URL="$DB_URL" NEXUS_BIND=127.0.0.1:18080 NEXUS_APPLY_MIGRATIONS=1
  export NEXUS_ROOT_TOKEN="${NEXUS_ROOT_TOKEN:-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d " \n")}"  # random per run, local dev only
  export NEXUS_SERVER_LOG=/tmp/nexus-core.log
  pkill -x nexus-core 2>/dev/null; sleep 0.5
  ./target/debug/nexus-core > "$NEXUS_SERVER_LOG" 2>&1 &
  SRV=$!
  for i in $(seq 1 50); do curl -sf http://127.0.0.1:18080/v1/health >/dev/null && break; sleep 0.2; done
  head -3 "$NEXUS_SERVER_LOG"
  echo "== E2E (sim/e2e.mjs)"
  PSQL=/tmp/nexus-pgbin/pgserver/pginstall/bin/psql NEXUS_BASE=http://127.0.0.1:18080 node sim/e2e.mjs
  RC=$?
  kill $SRV 2>/dev/null
  echo "== exit $RC"
  exit $RC
} 2>&1 | tee "$LOG"
exit "${PIPESTATUS[0]}"
