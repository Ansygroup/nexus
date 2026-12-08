#!/usr/bin/env bash
# Tests for scripts/dash-password.sh. No docker, no stack, no network: the script only rewrites an env file.
#
# The rule being tested: the plain password is printed once and never written down, and rotating it also rotates
# the session secret. The last check is the negative control: the "no plaintext" assertion is run against a file
# that does have the line, so a check that could never fail is visible as such.
set -uo pipefail
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export NEXUS_NO_RESTART=1   # never touch docker from a unit test

PASS=0; FAIL=0
check() { # description, then a command that must succeed
  local d="$1"; shift
  if "$@" >/dev/null 2>&1; then PASS=$((PASS+1)); echo "PASS: $d"
  else FAIL=$((FAIL+1)); echo "FAIL: $d"; fi
}
check_fails() { # description, then a command that must FAIL (the negative control)
  local d="$1"; shift
  if "$@" >/dev/null 2>&1; then FAIL=$((FAIL+1)); echo "FAIL: $d (it passed, so the check proves nothing)"
  else PASS=$((PASS+1)); echo "PASS: $d"; fi
}
pw_of() { sed -n 's/^dashboard password: //p' | head -1; }
sha_of() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
no_plaintext() { ! grep -q '^DASH_PASSWORD=' "$1"; }
has_key() { grep -q "^$2=" "$1"; }
mode_600() { [ "$(stat -c '%a' "$1")" = "600" ]; }
secret_of() { sed -n 's/^DASH_SESSION_SECRET=//p' "$1" | head -1; }
sha_in() { sed -n 's/^DASH_PASSWORD_SHA256=//p' "$1" | head -1; }

ENVF="$TMP/env"
export NEXUS_ENV_FILE="$ENVF"

# 1. First run: generate, print once, store the hash only.
printf 'NEXUS_DB_PASSWORD=deadbeef\nDASH_USER=ops\n' > "$ENVF"; chmod 600 "$ENVF"
OUT="$(scripts/dash-password.sh ensure 2>&1)"
P1="$(printf '%s\n' "$OUT" | pw_of)"
check "ensure prints the generated password once" test -n "$P1"
check "ensure writes the sha256 of what it printed" test "$(sha_in "$ENVF")" = "$(sha_of "$P1")"
check "the env file holds no plaintext password" no_plaintext "$ENVF"
check "the env file keeps its other values" has_key "$ENVF" NEXUS_DB_PASSWORD
check "the env file is mode 600" mode_600 "$ENVF"

# 2. A second run says nothing and changes nothing.
BEFORE="$(sha_in "$ENVF")"
OUT2="$(scripts/dash-password.sh ensure 2>&1)"
check "a second ensure prints no password" test -z "$(printf '%s\n' "$OUT2" | pw_of)"
check "a second ensure leaves the hash alone" test "$(sha_in "$ENVF")" = "$BEFORE"

# 3. Migration: a file from an older up.sh still has the plaintext line.
OLD="plaintext-from-before"
printf 'NEXUS_DB_PASSWORD=deadbeef\nDASH_USER=ops\nDASH_PASSWORD=%s\nDASH_PASSWORD_SHA256=%s\n' "$OLD" "$(sha_of "something-else")" > "$ENVF"
chmod 600 "$ENVF"
OUT3="$(scripts/dash-password.sh ensure 2>&1)"
check "the migration prints the value that was in the file" test "$(printf '%s\n' "$OUT3" | pw_of)" = "$OLD"
check "the migration removes the plaintext line" no_plaintext "$ENVF"
check "the migration replaces a stale hash with the hash of the real password" test "$(sha_in "$ENVF")" = "$(sha_of "$OLD")"
check "the migrated file is mode 600" mode_600 "$ENVF"

# 4. Rotate: new password, new session secret, still no plaintext.
printf 'DASH_SESSION_SECRET=%s\nDASH_PASSWORD_SHA256=%s\n' "$(printf 'a%.0s' {1..32})" "$(sha_of "$OLD")" > "$ENVF"
chmod 600 "$ENVF"
SECRET_BEFORE="$(secret_of "$ENVF")"
OUT4="$(scripts/dash-password.sh rotate 2>&1)"
P2="$(printf '%s\n' "$OUT4" | pw_of)"
check "rotate prints a new password" test -n "$P2"
check "rotate does not reuse the old password" test "$P2" != "$OLD"
check "rotate writes the sha256 of the new password" test "$(sha_in "$ENVF")" = "$(sha_of "$P2")"
check "rotate changes DASH_SESSION_SECRET, so signed-in browsers are signed out" test "$(secret_of "$ENVF")" != "$SECRET_BEFORE"
check "rotate leaves no plaintext password" no_plaintext "$ENVF"
check "the rotated file is mode 600" mode_600 "$ENVF"
check_fails "with NEXUS_NO_RESTART=1 rotate does not claim the dashboard restarted" bash -c 'printf "%s" "$1" | grep -q "the dashboard restarted"' _ "$OUT4"
check "rotate says the dashboard was not restarted when it did not restart it" bash -c 'printf "%s" "$1" | grep -q "the dashboard was not restarted"' _ "$OUT4"

# 5. Negative control: the same assertions against a file that does have the plaintext line must fail.
printf 'DASH_PASSWORD=%s\n' "$OLD" > "$TMP/with-plain"
chmod 600 "$TMP/with-plain"
check_fails "the no-plaintext assertion fails on a file that has the line" no_plaintext "$TMP/with-plain"
check_fails "the hash assertion fails when the file has no hash" test -n "$(sha_in "$TMP/with-plain")"

echo
echo "RESULT $PASS/$((PASS+FAIL)) passed, $FAIL failed"
[ "$FAIL" = 0 ]
