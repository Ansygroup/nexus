#!/usr/bin/env bash
# Run one full sandbox task through the SDK against the stack scripts/up.sh started:
# register three agents, quote, escrow, deliver, independent verify, review, settle, receipt.
# After it passes the dashboard shows the settled task. Needs node >= 20 (no npm install).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .nexus.env ] || { echo "run scripts/up.sh first"; exit 1; }
set -a; . ./.nexus.env; set +a
export NEXUS_BASE="${NEXUS_BASE:-http://127.0.0.1:18080}"
node sdk/js/test/live_e2e.mjs
