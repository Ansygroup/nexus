# ADR-054: a person's own identity on every dashboard route

- Status: proposed (branch `feat/dashboard-per-user-identity`, PR #252)
- Date: 2026-12-08
- Supersedes: ADR-041 step 1 (the dashboard's shared `read` token), ADR-052 (the dashboard password), and the
  cookie design in ADR-053 that it builds on
- Issue: #245 (a real account per person, not a shared credential behind a login form)

## The problem

The dashboard had a login form and one credential behind it. `NEXUS_DASHBOARD_TOKEN` was a cross-org admin
token with the `read` scope, and `GET /v1/tasks` returned **every org's** task requests. The form decided who
could walk through the door; it never decided what they could see. A shared org token did the same for the
projects view. Anyone who reached the port and knew one password was, in effect, every org.

## The decision

1. **Sign-in is a real NEXUS account.** `POST /login` calls the core's `POST /v1/auth/login` with the email and
   password the person typed. The core is the only place a password is checked. The dashboard stores no
   password and no password hash.
2. **The session carries that person's key.** A session row is `{ user, key, exp }`. Every user route acts with
   that key: `/api/tasks`, `/api/projects`, `/api/projects/:id`. There is no dashboard token, no org token and
   no fallback to either. The process refuses to start without `DASH_SESSION_SECRET`, which signs the session
   cookie id and nothing else.
3. **The core answers per credential.** `GET /v1/tasks` has two callers: an admin token carrying `read` sees
   every org (the ops view, unchanged), and an org key sees only what its own org can read, by the same
   three-way rule as `can_read` (it requested the task, it quoted on it, it verifies it). The response says
   which view answered: `"scope": "all"` or `"scope": "org"`.
4. **Another org's row is not there.** `GET /v1/tasks/{id}` for a task the caller's org cannot read answers
   **404**, not 403: "exists but forbidden" is itself information about another tenant.
5. **Rotation reaches the sessions.** `POST /v1/auth/password` `{current_password, new_password}` verifies the
   current password, writes the new one with PBKDF2 and the current cost, and revokes every key of the org in
   the **same transaction**. Sessions hold keys, so revoking them is what "signed out everywhere" means. The
   dashboard also ends a session the moment a user route comes back 401, so a dead key cannot leave a page that
   looks signed in.
6. **Invite-only.** The sign-in page asks for an email and a password and carries no registration link, hidden
   or otherwise. Accounts are created by whoever runs the deployment.

## What this costs

- Sessions live in memory, so a restart signs everyone out. Accepted by the owner on 2026-12-08 for the first
  outside user.
- A password change revokes the org's keys, which includes keys an agent was using. The org is the security
  boundary; a key minted before the change must not outlive it.
- No rate limit of its own on `POST /v1/auth/password` yet: the caller must already hold a live key and know the
  current password. A per-IP limit is the obvious next step.

## Evidence

- `services/dashboard/static_checks.mjs` is the executable form of "no shared credential on a user route". On
  `main` it fails on three routes:
  `RESULT 0/1 static checks passed, 3 shared-credential use(s) on 11 routes` (`/api/tasks` with the admin token,
  `/api/projects` and `/api/projects/:id` with the org token). After the change:
  `PASS [DASH-S1] no shared credential on any of the 11 user routes`. It also fails when it finds fewer than 8
  routes, so a scan that saw nothing cannot pass.
- `services/dashboard/smoke_test.mjs` signs up two real orgs. The person's list is empty **while** the ops token
  sees the earlier suites' work at the same moment (the negative control: without it, an empty list cannot be
  told apart from a broken query). Another org's task id answers 404 for the second person's key and 200 for the
  ops token. A second person's session does not list the first org's project.
- The session checks from ADR-053 stay: a cookie this process never issued is refused even with a valid MAC,
  and a copy of the cookie taken before `/logout` is refused after it.

## Not in this ADR

- The reverse proxy door and the public domain (stage 3). No port opens before this lands.
- The quickstart job's dashboard checks are rewritten to the account flow (sign up, sign in, change the
  password, and the cookie taken before the change is refused). `scripts/dash-password.sh` still exists and
  still writes a hash that nothing reads: retiring it touches `README.md`, `docs/deploy.md`, `scripts/status.sh`
  and its own test, so it is a separate change rather than a half-done one here.
