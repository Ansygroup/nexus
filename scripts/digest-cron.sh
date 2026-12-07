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
LOCK="$ROOT/.nexus.digest.lock"
# A run takes about a second. A lock held longer than this is treated as a crashed run, not a live one.
STALE="${NEXUS_DIGEST_LOCK_STALE:-1800}"
# $ROOT is quoted inside the cron line: cron runs it through sh -c, and an unquoted path with a space breaks it.
LINE="0 8 * * * cd \"$ROOT\" && scripts/digest-cron.sh run >> .nexus.digest.log 2>&1 $TAG"
[ -n "$ROOT" ] && [ "$ROOT" != "/" ] || { echo "could not work out the project directory: nothing was changed"; exit 1; }

# Read the whole table first. A read that fails for any reason other than "no crontab yet" stops the
# command: treating that as an empty table would wipe the user's other entries.
read_crontab() {
  local err rc=0
  err="$(mktemp)"
  CUR="$(crontab -l 2>"$err")" || rc=$?
  if [ "$rc" != 0 ]; then
    if grep -qi 'no crontab' "$err"; then CUR=""; else
      echo "could not read the current crontab, so nothing was changed: $(tr '\n' ' ' < "$err")"; rm -f "$err"; return 1
    fi
  fi
  rm -f "$err"; return 0
}

case "${1:-}" in
  install)
    command -v crontab >/dev/null || { echo "crontab is not installed on this machine. Run scripts/digest-cron.sh run from your own scheduler instead."; exit 1; }
    # Read the current table completely before writing the new one. Piping 'crontab -l | ... | crontab -'
    # lets the write start while the read is still running, and the read then comes back empty: the
    # user's other cron lines were being lost that way.
    read_crontab || exit 1
    KEPT="$(printf '%s\n' "$CUR" | grep -v -F "$TAG" | grep -v '^[[:space:]]*$' || true)"
    if [ -z "$KEPT" ]; then printf '%s\n' "$LINE" | crontab -; else printf '%s\n' "$KEPT" "$LINE" | crontab -; fi
    echo "installed: $LINE" ;;
  uninstall)
    command -v crontab >/dev/null || { echo "crontab is not installed; nothing to remove"; exit 0; }
    read_crontab || exit 1
    KEPT="$(printf '%s\n' "$CUR" | grep -v -F "$TAG" | grep -v '^[[:space:]]*$' || true)"
    # Nothing of ours and nothing of theirs: put the machine back to having no crontab at all.
    if [ -n "$KEPT" ]; then printf '%s\n' "$KEPT" | crontab -; else crontab -r 2>/dev/null || true; fi
    echo "removed the nexus-digest cron entry" ;;
  run)
    # The lock is a symlink, because creating a symlink is one atomic step. A directory plus a pid
    # file written afterwards is not: the second run sees the directory before the pid exists,
    # calls it stale, removes it, and both runs send. The link points at "pid:start-epoch".
    ME="$$:$(date +%s)"
    HELD=""
    for _ in 1 2 3 4 5; do
      if ln -s "$ME" "$LOCK" 2>/dev/null; then HELD=1; break; fi
      CUR="$(readlink "$LOCK" 2>/dev/null || true)"
      [ -n "$CUR" ] || continue          # released between the two calls: try to take it again
      PID="${CUR%%:*}"; SINCE="${CUR##*:}"
      NOW="$(date +%s)"; AGE=$(( NOW - SINCE ))
      if kill -0 "$PID" 2>/dev/null && [ "$AGE" -lt "$STALE" ]; then
        echo "another digest run is in progress (pid $PID, ${AGE}s): skipped"; exit 0
      fi
      # Take over only the exact lock just read, so a run that replaced it in between is not disturbed.
      if [ "$(readlink "$LOCK" 2>/dev/null || true)" = "$CUR" ]; then
        rm -f "$LOCK"
        if kill -0 "$PID" 2>/dev/null; then echo "took over a digest lock held for ${AGE}s (pid $PID, past ${STALE}s)"
        else echo "took over a digest lock left by pid $PID, which is gone"; fi
      fi
    done
    if [ -z "$HELD" ]; then echo "another digest run is in progress: skipped"; exit 0; fi
    # Remove only our own lock: a run that took ours over must keep its own.
    trap '[ "$(readlink "$LOCK" 2>/dev/null || true)" = "$ME" ] && rm -f "$LOCK"' EXIT
    echo "$(date -u +%FT%TZ) digest run"
    scripts/telegram.sh digest ;;
  *) echo "usage: scripts/digest-cron.sh install|uninstall|run"; exit 2 ;;
esac
