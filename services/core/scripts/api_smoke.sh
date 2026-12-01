#!/usr/bin/env bash
# NEXUS v0.2 API smoke test (curl + python3 only). Run against a server that is ALREADY running, e.g. the one that
# scripts/run_e2e.sh starts (E2E_SUITE=registry runs this script after sim/registry_e2e.mjs).
# Needs NEXUS_BASE (default http://127.0.0.1:18080) and NEXUS_ROOT_TOKEN (sandbox root bearer token) in the environment.
# Uses the fake GitHub fixture quillwort-labs/text-tools. Prints PASS/FAIL lines and a RESULT line. Read and write
# calls only to the local server; nothing is cloned, fetched or run.
set -uo pipefail
BASE="${NEXUS_BASE:-http://127.0.0.1:18080}"
: "${NEXUS_ROOT_TOKEN:?set NEXUS_ROOT_TOKEN}"
PASS=0; FAIL=0
ok() { if [ "$1" = "1" ]; then PASS=$((PASS+1)); echo "PASS [SMOKE-$2] $3"; else FAIL=$((FAIL+1)); echo "FAIL [SMOKE-$2] $3 -> ${4:-}"; fi; }
key() { echo "smoke-$(date +%s%N)-$RANDOM"; }
jget() { python3 -c "import json,sys; d=json.load(sys.stdin); print(eval('d'+sys.argv[1]))" "$1" 2>/dev/null; }
code() { curl -s -o /tmp/nexus-smoke-body.json -w '%{http_code}' "$@"; }

c=$(code "$BASE/v1/health"); ok $([ "$c" = 200 ] && echo 1) 1 "GET /v1/health -> 200" "$c"
c=$(code -X POST "$BASE/v1/sandbox/orgs" -H "authorization: Bearer $NEXUS_ROOT_TOKEN" -H "idempotency-key: $(key)" -H 'content-type: application/json' -d "{\"name\":\"smoke-org-$RANDOM\"}")
TOKEN=$(jget "['dev_token']" < /tmp/nexus-smoke-body.json)
ok $([ "$c" = 201 ] && [ -n "$TOKEN" ] && echo 1) 2 "create sandbox org -> 201" "$c"
AUTH=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')
c=$(code -X POST "$BASE/v1/projects/github" "${AUTH[@]}" -H "idempotency-key: $(key)" -d '{"provider":"github","owner":"quillwort-labs","repository":"text-tools","visibility":"public"}')
PID=$(jget "['project']['id']" < /tmp/nexus-smoke-body.json); SHA=$(jget "['version']['commit_sha']" < /tmp/nexus-smoke-body.json); JOB=$(jget "['analysis_job']['status']" < /tmp/nexus-smoke-body.json)
ok $([ "$c" = 201 ] && [ ${#SHA} = 40 ] && [ "$JOB" = queued ] && echo 1) 3 "POST /v1/projects/github -> 201, sha=${SHA:0:12}…, job queued" "$c"
c=$(code "$BASE/v1/projects" "${AUTH[@]}"); N=$(jget "['items'].__len__()" < /tmp/nexus-smoke-body.json)
ok $([ "$c" = 200 ] && [ "$N" = 1 ] && echo 1) 4 "GET /v1/projects -> 200 with 1 project" "$c n=$N"
c=$(code "$BASE/v1/projects?tenant_id=00000000-0000-0000-0000-000000000001" "${AUTH[@]}")
ok $([ "$c" = 400 ] && echo 1) 5 "GET /v1/projects?tenant_id=... -> 400 (tenant never from a query param)" "$c"
c=$(code -X POST "$BASE/v1/projects/$PID/resolve" "${AUTH[@]}" -H "idempotency-key: $(key)" -d '{}'); CR=$(jget "['version']['created']" < /tmp/nexus-smoke-body.json)
ok $([ "$c" = 200 ] && [ "$CR" = False ] && echo 1) 6 "POST /v1/projects/{id}/resolve, same SHA -> 200 created=false" "$c $CR"
c=$(code "$BASE/v1/projects/$PID/analysis-jobs" "${AUTH[@]}"); N=$(jget "['items'].__len__()" < /tmp/nexus-smoke-body.json)
ok $([ "$c" = 200 ] && [ "$N" = 1 ] && echo 1) 7 "GET /v1/projects/{id}/analysis-jobs -> 1 queued job" "$c n=$N"
c=$(code -X POST "$BASE/v1/projects/github" -H 'content-type: application/json' -H "idempotency-key: $(key)" -d '{}')
ok $([ "$c" = 401 ] && echo 1) 8 "register without a token -> 401" "$c"
rm -f /tmp/nexus-smoke-body.json
echo "RESULT $PASS/$((PASS+FAIL)) passed, $FAIL failed"
[ "$FAIL" = 0 ]
