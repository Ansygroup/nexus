# ADR-052: the dashboard password is printed once and never stored

Status: accepted (2026-12-08). Trigger: issue #240, found while reading the README against the 2026-12-08
user-facing review.

## What was wrong

`scripts/up.sh` wrote `DASH_PASSWORD=<plaintext>` into `.nexus.env` (mode 600, next to the checkout) and the
README told the user to open that file and read it. Nothing else ever read the plaintext: the dashboard needs
only `DASH_PASSWORD_SHA256` (`docker-compose.yml:94`, `services/dashboard/server.mjs:30`), and `scripts/status.sh`
never touched it. A secret was stored forever so it could be read once, and the first trust decision the product
asked of a new user was to manage a credential out of a file.

## The decision

- `scripts/dash-password.sh ensure` generates the password on first run, prints it once as
  `dashboard password: <value>`, and writes only its sha256. `up.sh` calls it, and never writes the plaintext.
- The same command migrates an older `.nexus.env`: it prints the value that is in the file one last time, removes
  the line, and writes the hash of that value. Nobody loses access and the file ends clean.
- `scripts/dash-password.sh rotate` generates a new password, prints it once, rewrites the hash, **and rotates
  `DASH_SESSION_SECRET`**. The session cookie is signed with that secret, so a password change that leaves a
  signed-in browser signed in is not a password change. The container is restarted with the new values passed
  explicitly: a shell that sourced the old file still exports the old hash, and compose lets the environment win
  over the file. Rotate then waits until `$NEXUS_DASHBOARD_BASE/login` answers 200 (60s, `NEXUS_DASHBOARD_WAIT_S`)
  before it prints that the dashboard is back. `docker compose up -d` returns when the container starts, not when
  the process inside is listening; a person who rotates and immediately signs in would hit that gap, and a test
  that fired into it read `000` instead of `401` on both CI runs of this branch.
- `README.md`, `docs/deploy.md` and `scripts/status.sh` say where the password comes from and how to change it.

## Options rejected

- **Generate on first visit with a one-time setup token.** The same single exposure, plus an unauthenticated setup
  route and stored state inside a page that today has none. More surface for the same result.
- **Keep the plaintext, move it to `~/.nexus/`, mode 600.** Still plain, just further from the checkout. It changes
  where the leak is, not whether there is one.
- **Keyring or an external vault.** Correct in principle, wrong here: `up.sh` has to work on a plain Docker host
  and in CI, and both would need a dependency the user installs before their first run.

## How it is verified

`scripts/dash-password-test.sh` needs no docker, no stack and no network: it rewrites an env file in a temp
directory. 21 checks, all passing: the printed value hashes to what is stored, the file keeps its other keys and
stays mode 600, a second run is silent and changes nothing, the migration prints the old value once and removes
the line, rotate changes the password and the session secret, and with `NEXUS_NO_RESTART=1` rotate does not claim
the dashboard was restarted when it did not restart it.

**The negative control, run in full.** The old behaviour was put back (write the plaintext alongside the hash):

```
FAIL: the env file holds no plaintext password
FAIL: a second ensure prints no password
RESULT 17/19 passed, 2 failed
```

and restored:

```
RESULT 19/19 passed, 0 failed
```

The `quickstart` job also proves the live path: `up.sh` prints a password, the env file holds no plaintext, the
printed password signs in with 303, and after `rotate` the old password is 401, the new one 303, and a session
cookie taken before the rotate is refused.

## Not solved here, on purpose

1. The dashboard is one shared credential with no per-person account. Rotating is the only way to remove someone.
2. The password is shown in a terminal once, so a screenshot or a scrollback can hold it. That is the cost of not
   storing it, and it is the smaller one.
