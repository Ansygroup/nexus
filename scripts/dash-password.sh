#!/usr/bin/env bash
# The dashboard password, without a password in a file.
#
# The dashboard needs one thing: the sha256 of the password (`DASH_PASSWORD_SHA256`). The plain password exists
# for exactly one reader, once: the person signing in for the first time. So it is printed once and never
# written down. `.nexus.env` keeps the hash and nothing else.
#
#   scripts/dash-password.sh ensure    generate on first run, migrate an old plaintext line. `up.sh` calls this.
#   scripts/dash-password.sh rotate    a new password, printed once, and the dashboard restarted with it.
#
# Rotate also changes `DASH_SESSION_SECRET`: the cookie is signed with it, so a password change that leaves a
# signed-in browser signed in is not a password change.
set -euo pipefail
cd "$(dirname "$0")/.."
ENVF="${NEXUS_ENV_FILE:-.nexus.env}"
rnd() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
sha() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }

# Rewrite the env file in one step: same content minus the keys named, plus the lines given, mode 600.
rewrite() { # $1 = keys to drop (ERE alternation, may be empty), rest = lines to append
  local drop="$1"; shift
  [ -f "$ENVF" ] || die "$ENVF does not exist. Run scripts/up.sh first."
  local tmp; tmp="$(mktemp "${ENVF}.XXXXXX")"
  if [ -n "$drop" ]; then
    grep -v -E "^(${drop})=" "$ENVF" > "$tmp" || true
  else
    cat "$ENVF" > "$tmp"
  fi
  local line; for line in "$@"; do printf '%s\n' "$line" >> "$tmp"; done
  chmod 600 "$tmp"
  mv "$tmp" "$ENVF"
}

# Print the password once, in one line a caller can read: "dashboard password: <value>".
announce() { say "dashboard password: $1"; }

ensure() {
  [ -f "$ENVF" ] || die "$ENVF does not exist. Run scripts/up.sh first."

  # Migration: an older up.sh wrote the plaintext here. It is printed once more, then it is gone for good.
  if grep -q '^DASH_PASSWORD=' "$ENVF"; then
    local plain; plain="$(sed -n 's/^DASH_PASSWORD=//p' "$ENVF" | head -1)"
    rewrite 'DASH_PASSWORD|DASH_PASSWORD_SHA256' "DASH_PASSWORD_SHA256=$(sha "$plain")"
    say "$ENVF held the dashboard password in plain text. It is removed from the file now, and this is the last"
    say "time it is shown. The file keeps its sha256, which is all the dashboard reads."
    announce "$plain"
    return 0
  fi

  if ! grep -q '^DASH_PASSWORD_SHA256=' "$ENVF"; then
    local plain; plain="$(rnd 8)"
    rewrite '' "DASH_PASSWORD_SHA256=$(sha "$plain")"
    say "Generated the dashboard password. It is shown once and not written to any file; the file keeps its"
    say "sha256. Lost it? scripts/dash-password.sh rotate"
    announce "$plain"
    return 0
  fi

  # Nothing to do: the hash is there and there is no plaintext. Stay quiet, this runs on every up.sh.
  return 0
}

# The dashboard answers before a rotate is called done. `docker compose up -d` returns when the container is
# started, not when the process inside is listening; a person who runs rotate and immediately signs in would hit
# that gap, so rotate waits it out instead of printing "done" over it.
wait_ready() {
  local base="${NEXUS_DASHBOARD_BASE:-http://127.0.0.1:3900}" limit="${NEXUS_DASHBOARD_WAIT_S:-60}"
  local i code
  for i in $(seq 1 "$limit"); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$base/login" 2>/dev/null || true)"
    if [ "$code" = "200" ]; then say "the dashboard answers on $base/login (200)"; return 0; fi
    sleep 1
  done
  say "the dashboard did not answer on $base/login within ${limit}s. It has the new password, but it is not"
  say "reachable yet: check 'docker compose logs dashboard'."
  return 1
}

rotate() {
  [ -f "$ENVF" ] || die "$ENVF does not exist. Run scripts/up.sh first."
  local plain; plain="$(rnd 8)"
  local secret; secret="$(rnd 32)"
  rewrite 'DASH_PASSWORD|DASH_PASSWORD_SHA256|DASH_SESSION_SECRET' \
    "DASH_PASSWORD_SHA256=$(sha "$plain")" "DASH_SESSION_SECRET=$secret"
  say "Rotated the dashboard password and the session secret: every browser signed in with the old password is"
  say "signed out. This is the only time the new password is shown."
  announce "$plain"
  if [ "${NEXUS_NO_RESTART:-0}" = "1" ]; then
    say "NEXUS_NO_RESTART=1: the dashboard was not restarted. It reads the new hash on its next start."
  elif command -v docker >/dev/null 2>&1; then
    # The new values are passed explicitly: a shell that sourced the old file still exports the old hash, and
    # compose lets the environment win over the file. Without this the container would restart with the old one.
    DASH_PASSWORD_SHA256="$(sha "$plain")" DASH_SESSION_SECRET="$secret" docker compose up -d dashboard >/dev/null
    wait_ready || exit 1
    say "the dashboard restarted with the new hash"
  else
    say "docker is not available here, so the dashboard was not restarted. Restart it to apply the new password."
  fi
}

case "${1:-}" in
  ensure) ensure ;;
  rotate) rotate ;;
  *) die "usage: scripts/dash-password.sh ensure|rotate" ;;
esac
