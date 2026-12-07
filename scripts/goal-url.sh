#!/usr/bin/env bash
# One goal in human words -> one finished result from a REAL public URL, on the stack scripts/up.sh started.
#
# This is the first capability that touches something outside this machine: it performs one real HTTPS GET and
# returns the status, the number of bytes received, and the sha256 of exactly those bytes. No credentials, no
# cookies, no redirects followed, public https only. The limits are fixed and printed: 10s default timeout
# (30s max), 1 MiB default read cap (4 MiB max); going over either is a clear error, never a hang.
#
# The evidence level is `locally_proved` (it ran here), but the runtime is `local`, not `mock`: the job proves
# something about the outside world, so it does not carry the "mock runtime" badge.
#
# usage: scripts/goal-url.sh [url]
#        scripts/goal-url.sh --negative      # a host that does not exist: a network error, never a 200
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .nexus.env ] || { echo "run scripts/up.sh first"; exit 1; }
set -a; . ./.nexus.env; set +a
CORE="${NEXUS_BASE:-http://127.0.0.1:18080}"
JOBS="${NEXUS_JOBS_BASE:-http://127.0.0.1:18090}"
ORG_TOKEN="${NEXUS_JOBS_ORG_TOKEN:?run scripts/up.sh again: .nexus.env has no org token}"
JOBS_TOKEN="${NEXUS_JOBS_TOKEN:?run scripts/up.sh again: .nexus.env has no jobs token}"
SHA=5d1c8b0f4a2e6d9c7b3f1a0e8d6c4b2a9f7e5d3c

if [ "${1:-}" = "--negative" ]; then
  URL="https://nexus-no-such-host.invalid/"
  # Same goal text as the positive run on purpose: only the URL differs, so the control isolates the fetch and
  # not the routing (a different goal text routes nowhere and the surface answers 422 before any fetch).
  GOAL="fetch a public page and hash what came back"
  MODE=negative
else
  URL="${1:-https://example.com/}"
  GOAL="fetch a public page and hash what came back"
  MODE=positive
fi

api() { # method path token body
  curl -sS -o /tmp/goal_url_body.$$ -w '%{http_code}' -X "$1" -H "authorization: Bearer $3" \
    -H 'content-type: application/json' -H "idempotency-key: goal-url-$(printf %s "$2$4" | sha256sum | cut -c1-32)" \
    -d "${4:-{\}}" "$CORE$2"
}
body() { cat /tmp/goal_url_body.$$; }

PROJ_CODE=$(api POST /v1/projects "$ORG_TOKEN" "{\"name\":\"fetch-demo\",\"source\":{\"kind\":\"local_fixture\",\"fixture\":\"demo.json\",\"commit_sha\":\"$SHA\"}}")
PROJ_ID=$(body | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("id") or "")' || true)
if [ -z "$PROJ_ID" ]; then
  PROJ_ID=$(curl -sS -H "authorization: Bearer $ORG_TOKEN" "$CORE/v1/projects" | python3 -c 'import json,sys
d=json.load(sys.stdin); items=d.get("projects") or d.get("items") or []
print(next((p["id"] for p in items if p.get("name")=="fetch-demo"), ""))' || true)
fi
[ -n "$PROJ_ID" ] || { echo "could not register the demo project (HTTP $PROJ_CODE): $(body)"; exit 1; }

MANIFEST=$(cat <<JSON
{"manifest_version":"1","project":"fetch-demo","commit_sha":"$SHA","license":"MIT","capabilities":[
 {"key":"web.fetch_probe","description":"Fetches a public URL and returns its HTTP status, the number of bytes received and the sha256 of those bytes. One real HTTPS GET from this machine; no credentials, no cookies, no redirects followed.","input_schema":{"type":"object","required":["url"],"additionalProperties":false,"properties":{"url":{"type":"string","minLength":8,"maxLength":2048},"timeout_seconds":{"type":"integer","minimum":1,"maximum":30},"max_bytes":{"type":"integer","minimum":1024,"maximum":4194304}}},"output_schema":{"type":"object","required":["status","bytes","sha256","content_type"],"properties":{"status":{"type":"integer","minimum":100,"maximum":599},"bytes":{"type":"integer","minimum":0},"sha256":{"type":"string","minLength":64,"maxLength":64},"content_type":{"type":"string"}}},"runtime":{"kinds":["local"],"gpu":false,"vram_mb":0,"memory_mb":128,"region":"any"},"permissions":{"network":"egress_allowlist","egress_allowlist":["example.com","nexus-no-such-host.invalid"],"secrets":[],"filesystem":"none"},"execution_policy":{"max_timeout_seconds":60,"max_cost_micro":0,"idempotent":true},"entrypoint":{"kind":"local","handler":"fetch_url","allow_hosts":["example.com","nexus-no-such-host.invalid"]}}]}
JSON
)
AN_CODE=$(api POST "/v1/projects/$PROJ_ID/analyze" "$ORG_TOKEN" "{\"manifest\":$MANIFEST,\"visibility\":\"private\"}")
CAP_ID=$(body | python3 -c 'import json,sys
d=json.load(sys.stdin); caps=d.get("capabilities") or []
print(next((c["id"] for c in caps if c.get("key")=="web.fetch_probe"), ""))' || true)
[ -n "$CAP_ID" ] || { echo "the fetch capability was not registered (HTTP $AN_CODE): $(body)"; exit 1; }

# Prove it here first. In the positive run the proof is the same GET the job will make.
PROOF_URL="$URL"
[ "$MODE" = "positive" ] || PROOF_URL="https://example.com/"
PROOF_CODE=$(api POST "/v1/sandbox/capabilities/$CAP_ID/evidence/local-proof" "$ORG_TOKEN" "{\"script_path\":\"scripts/goal-url.sh\",\"input\":{\"url\":\"$PROOF_URL\"}}")
LEVEL=$(body | python3 -c 'import json,sys;print(json.load(sys.stdin).get("level") or "")' || true)
[ "$LEVEL" = "locally_proved" ] || { echo "the local proof did not land (HTTP $PROOF_CODE): $(body)"; exit 1; }

RES=$(curl -sS -X POST -H "authorization: Bearer $JOBS_TOKEN" -H 'content-type: application/json' \
  -d "{\"goal\":\"$GOAL\",\"input\":{\"url\":\"$URL\"}}" "$JOBS/v1/jobs")
# The job as the surface returned it, one line: the dashboard screenshot and the report quote this exact object,
# never a reconstruction of it.
printf 'JOB_JSON %s\n' "$(printf '%s' "$RES" | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin),sort_keys=True))')"
python3 - "$RES" "$MODE" <<'PY'
import json, sys
job = json.loads(sys.argv[1]); mode = sys.argv[2]
routing = job.get("routing") or {}
res = job.get("result") or {}
err = job.get("error") or {}
print(f"goal:      {job.get('goal')}")
print(f"routed:    {routing.get('source')} -> {routing.get('chosen')} (score {routing.get('score')})")
print(f"level:     {routing.get('evidence_level')}")
print(f"runtime:   {job.get('runtime')}")
print(f"status:    {job.get('status')}")
if res:
    print(f"result:    {json.dumps(res, sort_keys=True)}")
if err:
    print(f"error:     {json.dumps(err, sort_keys=True)}")
if mode == "negative":
    ok = job.get("status") == "failed" and err.get("code") in ("UPSTREAM_UNREACHABLE", "UPSTREAM_TIMEOUT")
    print("negative control: a host that does not exist is a network error -> PASS" if ok else "negative control: expected a network error -> FAIL")
else:
    ok = (job.get("status") == "succeeded" and int(res.get("status", 0)) == 200
          and int(res.get("bytes", 0)) > 0 and len(str(res.get("sha256", ""))) == 64
          and job.get("runtime") == "local")
    print("goal answered from a real public URL, on the local runtime -> PASS" if ok else "goal did not fetch a real page -> FAIL")
sys.exit(0 if ok else 1)
PY
