#!/usr/bin/env bash
# Turn on the report channel (ADR-045) and prove it with one real message.
#   scripts/telegram.sh             ask for the bot token and chat id, save them, restart the core, send a test message
#   scripts/telegram.sh test        send one test message again
#   scripts/telegram.sh digest      send the digest now (one message for everything since the last one)
#   scripts/telegram.sh --no-test   configure only (token/chat id from NEXUS_TELEGRAM_BOT_TOKEN / NEXUS_TELEGRAM_CHAT_ID)
# The token is never printed and never leaves .nexus.env (mode 600) and the core's environment.
# To get the two values: talk to @BotFather in Telegram (/newbot) for the token; send your bot any message,
# then open its getUpdates page on api.telegram.org to read "chat":{"id":...}.
set -euo pipefail
cd "$(dirname "$0")/.."
ENVF="${NEXUS_ENV_FILE:-.nexus.env}"
[ -f "$ENVF" ] || { echo "run scripts/up.sh first (there is no $ENVF)"; exit 1; }

call() { # call METHOD PATH -> prints "<http_code> <body>"
  set -a; . "$ENVF"; set +a
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "authorization: Bearer $NEXUS_ADMIN_TOKEN" -H 'content-type: application/json' "http://127.0.0.1:18080$2") \
    || { echo "000 the core is not reachable on 127.0.0.1:18080 (is the stack up? run scripts/up.sh)"; return; }
  echo "$(echo "$out" | tail -1) $(echo "$out" | sed '$d')"
}
show() { python3 -c '
import json,sys
code,_,body=sys.stdin.read().partition(" ")
try: j=json.loads(body)
except Exception: print("HTTP",code,body.strip()); sys.exit(1)
if code=="200":
    if j.get("sent") is False: print("nothing to report: no new events since the last digest")
    elif "text" in j: print("digest sent (%s events):\n%s"%(j.get("events"),j["text"]))
    else: print("delivered: the channel accepted the test message")
    sys.exit(0)
err=j.get("error") or j
c=err.get("code") if isinstance(err,dict) else str(err); m=(err.get("message") or err.get("detail") or "") if isinstance(err,dict) else ""
if c=="TELEGRAM_NOT_CONFIGURED": print("the report channel is off. Run scripts/telegram.sh to set the bot token and chat id.")
else: print("failed:",c,m)
sys.exit(1)'; }

case "${1:-configure}" in
  test)   call POST /v1/sandbox/notifications/test | show; exit ;;
  digest) call POST /v1/sandbox/notifications/digest | show; exit ;;
  configure|--no-test) ;;
  *) echo "usage: scripts/telegram.sh [test|digest|--no-test]"; exit 2 ;;
esac

TOKEN="${NEXUS_TELEGRAM_BOT_TOKEN:-}"; CHAT="${NEXUS_TELEGRAM_CHAT_ID:-}"
[ -n "$TOKEN" ] || { read -rsp "Bot token from @BotFather (not shown): " TOKEN; echo; }
[ -n "$CHAT" ]  || read -rp "Chat id (a number such as 123456789 or -100123456789): " CHAT
if ! printf %s "$TOKEN" | grep -Eq '^[0-9]{6,12}:[A-Za-z0-9_-]{20,}$'; then
  echo "that does not look like a bot token (expected digits, a colon, then letters and digits). Nothing was saved."; exit 1
fi
if ! printf %s "$CHAT" | grep -Eq '^-?[0-9]{3,20}$'; then
  echo "the chat id must be a number such as 123456789 or -100123456789. Nothing was saved."; exit 1
fi
umask 077
# Never replace the file with a copy that lost the rest of its values: a failed read used to leave an
# empty copy behind, and the rename below then threw away every other secret in it.
grep -q '^NEXUS_ADMIN_TOKEN=' "$ENVF" || { echo "$ENVF does not look like a NEXUS env file (no admin token in it). Nothing was saved."; exit 1; }
grep -v -E '^NEXUS_TELEGRAM_(BOT_TOKEN|CHAT_ID|API_BASE)=' "$ENVF" > "$ENVF.tmp" || true
grep -q '^NEXUS_ADMIN_TOKEN=' "$ENVF.tmp" || { echo "refusing to replace $ENVF: the copy lost its other values. Nothing was saved."; rm -f "$ENVF.tmp"; exit 1; }
{ echo "NEXUS_TELEGRAM_BOT_TOKEN=$TOKEN"; echo "NEXUS_TELEGRAM_CHAT_ID=$CHAT"
  [ -z "${NEXUS_TELEGRAM_API_BASE:-}" ] || echo "NEXUS_TELEGRAM_API_BASE=$NEXUS_TELEGRAM_API_BASE"; } >> "$ENVF.tmp"
mv "$ENVF.tmp" "$ENVF"; chmod 600 "$ENVF"
set -a; . "$ENVF"; set +a
echo "saved to $ENVF; restarting the core with the channel on"
docker compose up -d --wait core >/dev/null
[ "${1:-}" = "--no-test" ] && { echo "configured (no test message sent)"; exit 0; }
call POST /v1/sandbox/notifications/test | show
