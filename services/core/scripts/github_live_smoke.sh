#!/usr/bin/env bash
# OPTIONAL live GitHub smoke test (v0.2, ADR-019). OFF by default: does nothing unless NEXUS_GITHUB_LIVE_SMOKE=1.
# Builds nexus-core with --features live-github, starts it on 127.0.0.1:18081 with NEXUS_GITHUB_MODE=live and registers
# ONE public repository (default octocat/Hello-World, GitHub's own demo repo). The server makes two unauthenticated,
# read-only GETs to api.github.com (repo metadata, branch -> commit SHA). No token, nothing cloned, nothing run.
# Usage: NEXUS_GITHUB_LIVE_SMOKE=1 scripts/github_live_smoke.sh [log]   (LIVE_OWNER / LIVE_REPO to override)
set -uo pipefail
cd "$(dirname "$0")/.."
if [ "${NEXUS_GITHUB_LIVE_SMOKE:-0}" != "1" ]; then echo "live GitHub smoke skipped (set NEXUS_GITHUB_LIVE_SMOKE=1 to run it)"; exit 0; fi
export PATH="$HOME/.cargo/bin:$PATH"
LOG="${1:-tests/github_live_smoke_$(date -u +%F).log}"
OWNER="${LIVE_OWNER:-octocat}"; REPO="${LIVE_REPO:-Hello-World}"
{
  echo "== NEXUS live GitHub smoke $(date -u +%FT%TZ) repo=$OWNER/$REPO (unauthenticated, read-only)"
  cargo build --offline --quiet --features live-github 2>&1 | grep -E "^error" && exit 2
  cp target/debug/nexus-core /tmp/nexus-core-live
  cargo build --offline --quiet 2>&1 | grep -E "^error"   # restore the default (fake-only) binary
  DB_URL=$(scripts/pg_start.sh | tail -1) || { echo "postgres failed"; exit 2; }
  TOKEN="smoke-root-$(date +%s%N)"
  NEXUS_DB_URL="$DB_URL" NEXUS_BIND=127.0.0.1:18081 NEXUS_APPLY_MIGRATIONS=1 NEXUS_ROOT_TOKEN="$TOKEN" NEXUS_ALLOW_ROOT_TOKEN=1 NEXUS_GITHUB_MODE=live \
    /tmp/nexus-core-live > /tmp/nexus-core-live.log 2>&1 &
  SRV=$!
  for i in $(seq 1 50); do curl -sf http://127.0.0.1:18081/v1/health >"${NULLDEV:-/dev/null}" && break; sleep 0.2; done
  ORG=$(curl -s -X POST http://127.0.0.1:18081/v1/sandbox/orgs -H "authorization: Bearer $TOKEN" -H "idempotency-key: live-$(date +%s%N)" -H 'content-type: application/json' -d '{"name":"live-smoke"}')
  DEV=$(echo "$ORG" | python3 -c "import json,sys; print(json.load(sys.stdin)['dev_token'])")
  T0=$(date +%s%N)
  OUT=$(curl -s -w '\nHTTP %{http_code}' -X POST http://127.0.0.1:18081/v1/projects/github -H "authorization: Bearer $DEV" -H "idempotency-key: live-$(date +%s%N)" \
        -H 'content-type: application/json' -d "{\"provider\":\"github\",\"owner\":\"$OWNER\",\"repository\":\"$REPO\",\"visibility\":\"public\"}")
  T1=$(date +%s%N)
  echo "$OUT" | python3 -c "
import json,sys
raw=sys.stdin.read(); body,_,st=raw.rpartition('\nHTTP ')
try:
    d=json.loads(body)
except Exception:
    d={'raw': body[:200]}
v=d.get('version',{}); p=d.get('project',{})
print('HTTP', st.strip(), '| mode', d.get('github_mode'), '| repo', p.get('github_full_name'), '| branch', p.get('tracked_branch'), '| sha', v.get('commit_sha'), '| job', d.get('analysis_job',{}).get('status'), '| code', d.get('code'), '| detail', d.get('detail'))
ok = st.strip()=='201' and len(v.get('commit_sha') or '')==40
print('LIVE SMOKE', 'PASS' if ok else 'FAIL')
sys.exit(0 if ok else 1)"
  RC=$?
  echo "elapsed_ms $(( (T1 - T0) / 1000000 ))"
  kill $SRV 2>"${NULLDEV:-/dev/null}"
  echo "== exit $RC"
  exit $RC
} 2>&1 | tee "$LOG"
exit "${PIPESTATUS[0]}"
