#!/usr/bin/env bash
# ADR-039 live checks: the receipt key chain across restarts. Four server starts against one database, because
# persistence, rotation and append-only history are exactly the properties a single process cannot show.
#   K-1  same seed, restart  -> same kid, chain does not grow, an old receipt still verifies
#   K-2  new seed + PREV     -> one attested key added, the old one retired, old receipts still verify
#   K-3  guard trigger + a forged attestation -> history cannot be rewritten, and a broken chain is reported
# Seeds are generated here, held in shell variables, and never written to a file or echoed: test values only,
# same shape as production (base64 of a 32-byte Ed25519 seed). Sandbox credits only, 127.0.0.1 only.
# Usage: scripts/run_keychain_e2e.sh [log-file]
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
LOG="${1:-tests/keychain_e2e_$(date -u +%F).log}"
mkdir -p "$(dirname "$LOG")"
exec > >(tee "$LOG") 2>&1

export NEXUS_BIND=127.0.0.1:18080 NEXUS_BASE=http://127.0.0.1:18080
export NEXUS_SERVER_LOG=/tmp/nexus-core-keychain.log KC_STATE=/tmp/keychain-state.json
export NEXUS_ROOT_TOKEN="${NEXUS_ROOT_TOKEN:-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}"
export NEXUS_ALLOW_ROOT_TOKEN=1  # ADR-041 step 3: local dev only; the core refuses a root token otherwise
export PSQL="${PSQL:-psql}"

echo "== ADR-039 key chain E2E $(date -u +%FT%TZ)"
if [ -z "${NEXUS_DB_URL:-}" ]; then
  NEXUS_DB_URL=$(scripts/pg_start.sh | tail -1) || { echo "postgres failed"; exit 2; }
  export NEXUS_DB_URL
  export PSQL="${PG_BIN:-/tmp/nexus-pgbin/pgserver/pginstall/bin}/psql"
fi
echo "== database: ${NEXUS_DB_URL%%\?*}"
[ -x ./target/debug/nexus-core ] || { cargo build --quiet || { echo "build failed"; exit 2; }; }

SEED1=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))')
SEED2=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))')
[ "$SEED1" != "$SEED2" ] || { echo "seed generation collided"; exit 2; }
rm -f "$KC_STATE"

restart() { # restart <migrations 1|0> [KEY=VALUE ...]
  local mig=$1; shift
  pkill -x nexus-core 2>/dev/null; sleep 0.5
  env NEXUS_APPLY_MIGRATIONS="$mig" NEXUS_DB_URL="$NEXUS_DB_URL" "$@" ./target/debug/nexus-core >> "$NEXUS_SERVER_LOG" 2>&1 &
  for _ in $(seq 1 60); do curl -sf "$NEXUS_BASE/v1/health" >/dev/null && return 0; sleep 0.2; done
  echo "server did not start"; tail -20 "$NEXUS_SERVER_LOG"; return 1
}

FAILS=0
# A phase that fails has to say so itself: which phase, which exit code, and what it was doing. On 2026-12-07 one
# local run printed "failed phases 1" while every phase printed "RESULT ... 0 failed", and nothing in the output
# said which phase exited non-zero or why - it took four more runs to conclude it could not be reproduced. The
# diagnostic is here rather than in the phase bodies so every phase, present and future, carries it.
phase() { # phase <n> <description>
  echo "== K phase $1: $2"
  local out rc
  out="$(KC_PHASE="$1" node sim/keychain_e2e.mjs 2>&1)"; rc=$?
  printf '%s\n' "$out"
  [ "$rc" -eq 0 ] && return 0
  FAILS=$((FAILS + 1))
  echo "FAIL [phase $1] \"$2\" exited $rc after $(printf '%s\n' "$out" | wc -l) lines of output"
  echo "  last check lines:"
  printf '%s\n' "$out" | grep -E '^(PASS|FAIL|FATAL|RESULT)' | tail -3 | sed 's/^/    /'
  echo "  last output line: $(printf '%s\n' "$out" | tail -1)"
  echo "  command: KC_PHASE=$1 node sim/keychain_e2e.mjs"
}

restart 1 NEXUS_RECEIPT_KEY="$SEED1" || exit 2
phase 1 "genesis key published, receipt signed"

restart 0 NEXUS_RECEIPT_KEY="$SEED1" || exit 2
phase 2 "same seed after a restart: same kid, chain unchanged, old receipt still verifies"

restart 0 NEXUS_RECEIPT_KEY="$SEED2" NEXUS_RECEIPT_KEY_PREV="$SEED1" || exit 2
phase 3 "rotation: new key attested by the old one, old key retired and still verifying"

restart 0 NEXUS_RECEIPT_KEY="$SEED2" || exit 2
phase 4 "append-only history and a forged attestation"

# K-5: no seed at all. The ephemeral key must stay out of the chain, and the start must say so.
restart 0 || exit 2
phase 5 "no seed: ephemeral key, chain untouched, warning in the log"

# K-6: the supported rotation path. `rotate-receipt-key` appends an attested key and writes the new seed
# exactly once, to a file it refuses to overwrite. The restarted core must then sign with that seed.
echo "== K phase 7: rotate-receipt-key appends an attested key and writes the new seed once"
ROT_OUT=/tmp/keychain-rot.$$.seed
rm -f "$ROT_OUT"
if NEXUS_RECEIPT_KEY="$SEED2" NEXUS_DB_URL="$NEXUS_DB_URL" ./target/debug/nexus-core rotate-receipt-key --out "$ROT_OUT" > /tmp/keychain-rot.log 2>&1; then
  echo "PASS [K-6.1] rotate-receipt-key exited 0"; sed 's/^/  /' /tmp/keychain-rot.log
else
  echo "FAIL [K-6.1] rotate-receipt-key failed"; cat /tmp/keychain-rot.log; FAILS=$((FAILS + 1))
fi
if [ -f "$ROT_OUT" ] && [ "$(stat -c %a "$ROT_OUT")" = "600" ]; then
  echo "PASS [K-6.2] the new seed is in a file with mode 600"
else
  echo "FAIL [K-6.2] seed file missing or wrong mode: $(stat -c %a "$ROT_OUT" 2>&1)"; FAILS=$((FAILS + 1))
fi
SEED3=$(cat "$ROT_OUT" 2>/dev/null)
# The seed goes through the environment, never argv: a base64url seed can begin with "-", and node then reads it as
# an option ("node: bad option: -vsa...") - which fails this check on a good file and prints the seed into the log.
# Seen 2026-12-07; a 1-in-64 false failure and a real seed leak in the runner output.
if SEED3="$SEED3" node -e 'process.exit(Buffer.from(process.env.SEED3,"base64url").length === 32 ? 0 : 1)'; then
  echo "PASS [K-6.3] the file holds one 32-byte seed (base64url) and nothing else"
else
  echo "FAIL [K-6.3] the file is not a 32-byte seed"; FAILS=$((FAILS + 1))
fi
H1=$(sha256sum "$ROT_OUT" | cut -d' ' -f1)
if NEXUS_RECEIPT_KEY="$SEED2" NEXUS_DB_URL="$NEXUS_DB_URL" ./target/debug/nexus-core rotate-receipt-key --out "$ROT_OUT" > /tmp/keychain-rot2.log 2>&1; then
  echo "FAIL [K-6.4] a second run with the same --out succeeded"; cat /tmp/keychain-rot2.log; FAILS=$((FAILS + 1))
else
  echo "PASS [K-6.4] a second run refuses the existing seed file"; grep -F "already exists" /tmp/keychain-rot2.log | sed 's/^/  /'
fi
H2=$(sha256sum "$ROT_OUT" | cut -d' ' -f1)
if [ "$H1" = "$H2" ]; then
  echo "PASS [K-6.5] the refused run left the seed file byte for byte unchanged"
else
  echo "FAIL [K-6.5] the refused run changed the seed file"; FAILS=$((FAILS + 1))
fi
# The refusals are part of the contract, so each one is exercised here, not only described.
NO_SEED_OUT=/tmp/keychain-noseed.$$.seed; rm -f "$NO_SEED_OUT"
if env -u NEXUS_RECEIPT_KEY NEXUS_DB_URL="$NEXUS_DB_URL" ./target/debug/nexus-core rotate-receipt-key --out "$NO_SEED_OUT" > /tmp/keychain-noseed.log 2>&1; then
  echo "FAIL [K-6.9] rotation ran with no NEXUS_RECEIPT_KEY"; FAILS=$((FAILS + 1))
else
  if grep -qF "was never added to the chain" /tmp/keychain-noseed.log && [ ! -f "$NO_SEED_OUT" ]; then
    echo "PASS [K-6.9] with no seed it refuses, says why, and writes no file"; sed 's/^/  /' /tmp/keychain-noseed.log
  else
    echo "FAIL [K-6.9] refused but the message or the missing file is wrong"; cat /tmp/keychain-noseed.log; FAILS=$((FAILS + 1))
  fi
fi
STRANGER_SEED=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))')
STRANGER_OUT=/tmp/keychain-stranger.$$.seed; rm -f "$STRANGER_OUT"
if NEXUS_RECEIPT_KEY="$STRANGER_SEED" NEXUS_DB_URL="$NEXUS_DB_URL" ./target/debug/nexus-core rotate-receipt-key --out "$STRANGER_OUT" > /tmp/keychain-stranger.log 2>&1; then
  echo "FAIL [K-6.10] rotation ran for a key the chain has never seen"; FAILS=$((FAILS + 1))
else
  if grep -qF "is not in the published chain" /tmp/keychain-stranger.log && [ ! -f "$STRANGER_OUT" ]; then
    echo "PASS [K-6.10] a key the chain has never seen is refused, with no file written"; sed 's/^/  /' /tmp/keychain-stranger.log
  else
    echo "FAIL [K-6.10] refused but the message or the missing file is wrong"; cat /tmp/keychain-stranger.log; FAILS=$((FAILS + 1))
  fi
fi

restart 0 NEXUS_RECEIPT_KEY="$SEED3" || exit 2
export KC_ROTATED_SEED_FILE="$ROT_OUT"
phase 7 "the key the subcommand added is active, attested by its predecessor, and the chain still verifies"

# K-7: the public agent card. The core serves it at the well-known path, and export-agent-card writes the same
# signed document as a static file for a domain served by a static host. Both must verify with the public key only.
echo "== K phase 8: the public agent card verifies with the published key only"
CARD_FILE=/tmp/agent-card.$$.json; rm -f "$CARD_FILE"
if NEXUS_RECEIPT_KEY="$SEED3" ./target/debug/nexus-core export-agent-card --out "$CARD_FILE" --public-url https://agent.operatorsignalai.com > /tmp/card-export.log 2>&1; then
  echo "PASS [K-7.0] export-agent-card wrote the signed card"; sed 's/^/  /' /tmp/card-export.log
else
  echo "FAIL [K-7.0] export-agent-card failed"; cat /tmp/card-export.log; FAILS=$((FAILS + 1))
fi
if NEXUS_RECEIPT_KEY="$SEED3" ./target/debug/nexus-core export-agent-card --out "$CARD_FILE" > /tmp/card-export2.log 2>&1; then
  echo "FAIL [K-7.6] a second export overwrote the card file"; cat /tmp/card-export2.log; FAILS=$((FAILS + 1))
else
  if grep -qF "already exists" /tmp/card-export2.log; then
    echo "PASS [K-7.6] a second export refuses to overwrite the card file"
  else
    echo "FAIL [K-7.6] refused without the overwrite message"; cat /tmp/card-export2.log; FAILS=$((FAILS + 1))
  fi
fi
CARD_NODE=/tmp/agent-card-node.$$.json; rm -f "$CARD_NODE"
if NEXUS_RECEIPT_KEY="$SEED3" node sim/make_agent_card.mjs --out "$CARD_NODE" --public-url https://agent.operatorsignalai.com > /tmp/card-node.log 2>&1; then
  echo "PASS [K-7.8] the node generator wrote a card"; sed 's/^/  /' /tmp/card-node.log
else
  echo "FAIL [K-7.8] the node generator failed"; cat /tmp/card-node.log; FAILS=$((FAILS + 1))
fi
export KC_CARD_FILE="$CARD_FILE"
export KC_CARD_FILE_NODE="$CARD_NODE"
# The card committed in docs/ is what GitHub Pages serves. It is generated by hand, so CI checks it every run:
# if it stops verifying against the key it carries, or advertises a URL it is not served from, the build fails.
if node sim/verify_agent_card.mjs --file ../../docs/agent-card.json --expect-url https://ansygroup.github.io/nexus/agent-card.json > /tmp/card-repo.log 2>&1; then
  echo "PASS [K-8.7] the card committed in docs/ verifies against the key it carries and advertises the URL it is served from"
  sed 's/^/  /' /tmp/card-repo.log
else
  echo "FAIL [K-8.7] the committed card does not verify"; cat /tmp/card-repo.log; FAILS=$((FAILS + 1))
fi
if node sim/verify_agent_card.mjs; then
  echo "PASS [K-7.x] the served card and the exported file verify, and edited cards do not"
else
  echo "FAIL [K-7.x] agent card verification failed"; FAILS=$((FAILS + 1))
fi

# K-9: ES256 in the receipt chain. The chain is algorithm-agile, so `rotate-receipt-key --alg ES256` appends a
# P-256 key attested by the Ed25519 key before it and the restarted core signs receipts with it. The refusal and
# the seed file are checked here; the chain, the cross-algorithm attestation and the signatures are phase 9.
echo "== K phase 9: an ES256 key in the chain, attested across algorithms"
ES_OUT=/tmp/keychain-es256.$$.seed; rm -f "$ES_OUT"
BAD_OUT=/tmp/keychain-badalg.$$.seed; rm -f "$BAD_OUT"
if NEXUS_RECEIPT_KEY="$SEED3" NEXUS_DB_URL="$NEXUS_DB_URL" ./target/debug/nexus-core rotate-receipt-key --alg ES512 --out "$BAD_OUT" > /tmp/keychain-badalg.log 2>&1; then
  echo "FAIL [K-9.1] rotation accepted --alg ES512"; FAILS=$((FAILS + 1))
else
  if grep -qF -- "--alg must be EdDSA or ES256" /tmp/keychain-badalg.log && [ ! -f "$BAD_OUT" ]; then
    echo "PASS [K-9.1] an unknown algorithm is refused before anything is generated or written"; sed 's/^/  /' /tmp/keychain-badalg.log
  else
    echo "FAIL [K-9.1] refused but the message or the missing file is wrong"; cat /tmp/keychain-badalg.log; FAILS=$((FAILS + 1))
  fi
fi
if NEXUS_RECEIPT_KEY="$SEED3" NEXUS_DB_URL="$NEXUS_DB_URL" ./target/debug/nexus-core rotate-receipt-key --alg ES256 --out "$ES_OUT" > /tmp/keychain-es256.log 2>&1; then
  echo "PASS [K-9.2] rotate-receipt-key --alg ES256 appended a P-256 key"; sed 's/^/  /' /tmp/keychain-es256.log
else
  echo "FAIL [K-9.2] rotate-receipt-key --alg ES256 failed"; cat /tmp/keychain-es256.log; FAILS=$((FAILS + 1))
fi
if [ -f "$ES_OUT" ] && [ "$(stat -c %a "$ES_OUT")" = "600" ]; then
  echo "PASS [K-9.2b] the P-256 seed is in a file with mode 600"
else
  echo "FAIL [K-9.2b] P-256 seed file missing or wrong mode: $(stat -c %a "$ES_OUT" 2>&1)"; FAILS=$((FAILS + 1))
fi
ES256_SEED=$(cat "$ES_OUT" 2>/dev/null)
restart 0 NEXUS_RECEIPT_KEY="$ES256_SEED" NEXUS_RECEIPT_KEY_ALG=ES256 || exit 2
phase 9 "the core signs with ES256, attested by its Ed25519 predecessor, and every earlier receipt still verifies"

# K-4: neither seed may appear anywhere in the server log the four starts wrote.
echo "== K phase 6: the seeds never reach the server log"
# The ES256 seed is only in the list when the rotation produced one: an empty pattern would match every line
# and turn a failed rotation into a fake leak report.
LEAK_SEEDS=(-e "$SEED1" -e "$SEED2" -e "$SEED3")
[ -n "${ES256_SEED:-}" ] && LEAK_SEEDS+=(-e "$ES256_SEED")
SEED_COUNT=$(( ${#LEAK_SEEDS[@]} / 2 ))
if grep -qF "${LEAK_SEEDS[@]}" "$NEXUS_SERVER_LOG"; then
  echo "FAIL [K-4.1] a seed appears in $NEXUS_SERVER_LOG"
  FAILS=$((FAILS + 1))
else
  echo "PASS [K-4.1] none of the $SEED_COUNT seeds appears in $NEXUS_SERVER_LOG ($(wc -l < "$NEXUS_SERVER_LOG") lines checked)"
fi
# ...and the check is only worth something if it can fail: plant a seed in a copy of the same log and prove
# the same grep finds it. Without this, a wrong pattern reports a clean log forever.
PROBE_LOG=/tmp/keychain-leak-probe.$$.log
{ cat "$NEXUS_SERVER_LOG"; echo "planted seed: $SEED1"; } > "$PROBE_LOG"
if grep -qF "${LEAK_SEEDS[@]}" "$PROBE_LOG"; then
  echo "PASS [K-4.2] the same check fails on a log that does contain a seed, so K-4.1 can fail"
else
  echo "FAIL [K-4.2] the seed-leak check passed a log that contains a seed: it cannot fail"
  FAILS=$((FAILS + 1))
fi
rm -f "$PROBE_LOG"

pkill -x nexus-core 2>/dev/null
echo "== keychain E2E: failed phases $FAILS"
exit "$FAILS"
