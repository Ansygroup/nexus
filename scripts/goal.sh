#!/usr/bin/env bash
# One goal in human words -> one finished result, on the stack scripts/up.sh started.
#
# What makes this possible on a fresh install: the demo capability below is a BUILT-IN handler (the core's own
# mock runtime, no third-party code), and it is proved on this machine before anything is routed to it. That
# proof is level `locally_proved`, which is NOT `executed`: `executed` still means "ran in an isolated runtime
# with evidence a trusted runner signed", and no gate treats this level as a substitute for it. The dashboard
# shows the result with the label «مُثبت على الجهاز — مش من الـCI».
#
# usage: scripts/goal.sh "<goal in words>" [text]
#        scripts/goal.sh --negative        # the control: one character, zero words
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .nexus.env ] || { echo "run scripts/up.sh first"; exit 1; }
set -a; . ./.nexus.env; set +a
CORE="${NEXUS_BASE:-http://127.0.0.1:18080}"
JOBS="${NEXUS_JOBS_BASE:-http://127.0.0.1:18090}"
ORG_TOKEN="${NEXUS_JOBS_ORG_TOKEN:?run scripts/up.sh again: .nexus.env has no org token}"
JOBS_TOKEN="${NEXUS_JOBS_TOKEN:?run scripts/up.sh again: .nexus.env has no jobs token}"
SHA=4649aa9700619f94cf9c66876e9549d83420e16c

if [ "${1:-}" = "--negative" ]; then
  GOAL="count the words in an empty string"
  TEXT=" "                      # one character, zero words: the control for the positive run
  MODE=negative
else
  GOAL="${1:?usage: scripts/goal.sh \"<goal in words>\" [text]}"
  TEXT="${2:-the quick brown fox}"
  MODE=positive
fi

api() { # method path token body
  curl -sS -o /tmp/goal_body.$$ -w '%{http_code}' -X "$1" -H "authorization: Bearer $3" \
    -H 'content-type: application/json' -H "idempotency-key: goal-sh-$(printf %s "$2$4" | sha256sum | cut -c1-32)" \
    -d "${4:-{\}}" "$CORE$2"
}
body() { cat /tmp/goal_body.$$; }

# 1. the demo project and its built-in capability (idempotent: a second run reuses them)
PROJ_CODE=$(api POST /v1/projects "$ORG_TOKEN" "{\"name\":\"nexus-demo\",\"source\":{\"kind\":\"local_fixture\",\"fixture\":\"demo.json\",\"commit_sha\":\"$SHA\"}}")
PROJ_ID=$(body | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("id") or "")')
if [ -z "$PROJ_ID" ]; then
  PROJ_ID=$(curl -sS -H "authorization: Bearer $ORG_TOKEN" "$CORE/v1/projects" | python3 -c 'import json,sys
d=json.load(sys.stdin); items=d.get("projects") or d.get("items") or []
print(next((p["id"] for p in items if p.get("name")=="nexus-demo"), ""))')
fi
[ -n "$PROJ_ID" ] || { echo "could not register the demo project (HTTP $PROJ_CODE): $(body)"; exit 1; }

MANIFEST=$(cat <<JSON
{"manifest_version":"1","project":"nexus-demo","commit_sha":"$SHA","license":"MIT","capabilities":[
 {"key":"text.word_count","description":"Counts words and characters in a text. Runs the core's own built-in handler on this machine; no third-party code.","input_schema":{"type":"object","required":["text"],"additionalProperties":false,"properties":{"text":{"type":"string","minLength":1,"maxLength":10000}}},"output_schema":{"type":"object","required":["words","chars"],"properties":{"words":{"type":"integer","minimum":0},"chars":{"type":"integer","minimum":0}}},"runtime":{"kinds":["mock"],"gpu":false,"vram_mb":0,"memory_mb":128,"region":"any"},"permissions":{"network":"none","secrets":[],"filesystem":"none"},"execution_policy":{"max_timeout_seconds":60,"max_cost_micro":5000,"idempotent":true},"entrypoint":{"kind":"mock","handler":"word_count"}}]}
JSON
)
AN_CODE=$(api POST "/v1/projects/$PROJ_ID/analyze" "$ORG_TOKEN" "{\"manifest\":$MANIFEST,\"visibility\":\"private\"}")
CAP_ID=$(body | python3 -c 'import json,sys
d=json.load(sys.stdin); caps=d.get("capabilities") or []
print(next((c["id"] for c in caps if c.get("key")=="text.word_count"), ""))' || true)
[ -n "$CAP_ID" ] || { echo "the demo capability was not registered (HTTP $AN_CODE): $(body)"; exit 1; }

# 2. prove it here, on this machine, before routing anything to it
PROOF_CODE=$(api POST "/v1/sandbox/capabilities/$CAP_ID/evidence/local-proof" "$ORG_TOKEN" "{\"script_path\":\"scripts/goal.sh\",\"input\":{\"text\":\"$TEXT\"}}")
LEVEL=$(body | python3 -c 'import json,sys;print(json.load(sys.stdin).get("level") or "")' || true)
[ "$LEVEL" = "locally_proved" ] || { echo "the local proof did not land (HTTP $PROOF_CODE): $(body)"; exit 1; }

# 3. the goal goes to the job surface, which routes it with no capability named
RES=$(curl -sS -X POST -H "authorization: Bearer $JOBS_TOKEN" -H 'content-type: application/json' \
  -d "{\"goal\":\"$GOAL\",\"input\":{\"text\":\"$TEXT\"}}" "$JOBS/v1/jobs")
python3 - "$RES" "$MODE" <<'PY'
import json, sys
job = json.loads(sys.argv[1]); mode = sys.argv[2]
routing = job.get("routing") or {}
res = job.get("result") or {}
print(f"goal:      {job.get('goal')}")
print(f"routed:    {routing.get('source')} -> {routing.get('chosen')} (score {routing.get('score')})")
print(f"level:     {routing.get('evidence_level')}" + ("  [proved on this machine, not by CI]" if routing.get("locally_proved") else ""))
print(f"status:    {job.get('status')}")
print(f"result:    {json.dumps(res, sort_keys=True)}")
if mode == "negative":
    ok = job.get("status") == "succeeded" and int(res.get("words", -1)) == 0
    print("negative control: words == 0 -> PASS" if ok else "negative control: expected 0 words -> FAIL")
else:
    ok = job.get("status") == "succeeded" and int(res.get("words", 0)) >= 1
    print("goal answered with a real result -> PASS" if ok else "goal did not produce a result -> FAIL")
sys.exit(0 if ok else 1)
PY
