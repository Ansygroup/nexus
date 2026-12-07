#!/usr/bin/env bash
# Send the NEXUS digest on a schedule (ADR-045: the core has no timer, the caller owns the schedule).
#   scripts/digest-cron.sh install     add a daily cron entry (08:00 local time); safe to run twice
#   scripts/digest-cron.sh uninstall   remove only that entry; other cron lines are untouched
#   scripts/digest-cron.sh run         what cron runs: one digest, never two at once
# Needs scripts/telegram.sh to be configured first. Output of scheduled runs goes to .nexus.digest.log.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
TAG="# nexus-digest"
LOCK="$ROOT/.nexus.digest.lock.d"
LINE="0 8 * * * cd $ROOT && scripts/digest-cron.sh run >> .nexus.digest.log 2>&1 $TAG"

case "${1:-}" in
  install)
    command -v crontab >/dev/null || { echo "crontab is not installed on this machine. Run scripts/digest-cron.sh run from your own scheduler instead."; exit 1; }
    { crontab -l 2>/dev/null | grep -v -F "$TAG" || true; echo "$LINE"; } | crontab -
    echo "installed: $LINE" ;;
  uninstall)
    command -v crontab >/dev/null || { echo "crontab is not installed; nothing to remove"; exit 0; }
    { crontab -l 2>/dev/null | grep -v -F "$TAG" || true; } | crontab -
    echo "removed the nexus-digest cron entry" ;;
  run)
    # mkdir is atomic on every platform; the pid file lets a crashed run's lock be taken over.
    if ! mkdir "$LOCK" 2>/dev/null; then
      OLD=$(cat "$LOCK/pid" 2>/dev/null || echo "")
      if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then echo "another digest run is in progress (pid $OLD): skipped"; exit 0; fi
      rm -rf "$LOCK"; mkdir "$LOCK" || { echo "another digest run is in progress: skipped"; exit 0; }
    fi
    echo $$ > "$LOCK/pid"
    trap 'rm -rf "$LOCK"' EXIT
    echo "$(date -u +%FT%TZ) digest run"
    scripts/telegram.sh digest ;;
  *) echo "usage: scripts/digest-cron.sh install|uninstall|run"; exit 2 ;;
esac
