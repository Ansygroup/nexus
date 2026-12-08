#!/usr/bin/env bash
# One read-only look at a NEXUS install: is the stack up, is the report channel on, is the digest scheduled.
#   scripts/status.sh
# Changes nothing, prints no secret, and exits 1 when something that should work is not working.
set -uo pipefail
cd "$(dirname "$0")/.."
ENVF="${NEXUS_ENV_FILE:-.nexus.env}"
BASE="${NEXUS_BASE:-http://127.0.0.1:18080}"
DASH="${NEXUS_DASHBOARD_BASE:-http://127.0.0.1:3900}"
LOG=.nexus.digest.log
LOCK=.nexus.digest.lock
BAD=0
say()  { printf '  %-14s %s\n' "$1" "$2"; }
ok()   { say "$1" "$2"; }
no()   { say "$1" "NOT OK: $2"; BAD=$((BAD+1)); }

echo "NEXUS status"

if [ ! -f "$ENVF" ]; then
  echo
  echo "  $ENVF is missing, so there is nothing to look at yet. Run scripts/up.sh."
  exit 1
fi

code() { local c; c="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1" 2>/dev/null)"; printf '%s' "${c:-000}"; }

C="$(code "$BASE/v1/health")"
if [ "$C" = 200 ]; then ok core "up ($BASE/v1/health -> 200)"
else no core "the core is down ($BASE/v1/health -> $C). Run scripts/up.sh"; fi

D="$(code "$DASH/login")"
if [ "$D" = 200 ]; then ok dashboard "up ($DASH -> 200)"
else no dashboard "the dashboard is down ($DASH/login -> $D). Run scripts/up.sh"; fi

if grep -q '^DASH_PASSWORD=' "$ENVF" 2>/dev/null; then
  no dash-password "the plain password is in $ENVF. Run scripts/dash-password.sh ensure: it prints the value once and removes the line"
elif grep -q '^DASH_PASSWORD_SHA256=' "$ENVF" 2>/dev/null; then
  ok dash-password "not stored, only its sha256. To change it: scripts/dash-password.sh rotate"
else
  no dash-password "no DASH_PASSWORD_SHA256 in $ENVF, so the dashboard cannot start. Run scripts/up.sh"
fi

set -a; . "$ENVF"; set +a
CHAN_STATE="unknown"
if [ "$C" = 200 ] && [ -n "${NEXUS_ADMIN_TOKEN:-}" ]; then
  S="$(curl -s --max-time 5 -H "authorization: Bearer $NEXUS_ADMIN_TOKEN" "$BASE/v1/sandbox/notifications/status" 2>/dev/null)"
  CHAN_STATE="$(printf '%s' "$S" | python3 -c '
import json,sys
try: t=json.load(sys.stdin)["telegram"]
except Exception: print("unknown"); raise SystemExit
print("on" if t.get("enabled") and t.get("chat_id_set") and t.get("token_set") else "off")
' 2>/dev/null || echo unknown)"
fi
case "$CHAN_STATE" in
  on)  ok channel "on, a token and a chat id are set" ;;
  off) ok channel "off. To turn it on, run scripts/telegram.sh" ;;
  *)   say channel "unknown: the core did not answer with the channel state" ;;
esac

N=0
if command -v crontab >/dev/null 2>&1; then
  N="$(crontab -l 2>/dev/null | grep -c 'nexus-digest' || true)"
  if [ "$N" = 1 ]; then ok digest-cron "installed (one entry at 08:00 local time)"
  elif [ "$N" = 0 ]; then ok digest-cron "not installed. To add it, run scripts/digest-cron.sh install"
  else no digest-cron "$N nexus-digest entries are installed, expected one. Run scripts/digest-cron.sh uninstall, then install"; fi
else
  say digest-cron "crontab is not installed on this machine, so there is no schedule"
fi

if [ "$N" = 1 ] && [ "$CHAN_STATE" = off ]; then
  no digest "the schedule is installed but the channel is off, so every run at 08:00 fails. Run scripts/telegram.sh"
fi

if [ -f "$LOG" ]; then
  LAST="$(grep -a 'digest run' "$LOG" | tail -1)"
  if [ -n "$LAST" ]; then ok last-digest "${LAST%% *}"
  else say last-digest "the log exists but no digest run is recorded in it"; fi
else
  say last-digest "never: $LOG does not exist yet"
fi

if [ -L "$LOCK" ]; then
  HOLDER="$(readlink "$LOCK" 2>/dev/null || echo '')"
  no digest-lock "a digest run holds it (pid ${HOLDER%%:*}). If nothing is running, the next run takes it over after ${NEXUS_DIGEST_LOCK_STALE:-1800}s"
else
  ok digest-lock "free"
fi

echo
if [ "$BAD" = 0 ]; then echo "everything that should be working is working."
else echo "$BAD thing(s) need attention, above."; exit 1; fi
