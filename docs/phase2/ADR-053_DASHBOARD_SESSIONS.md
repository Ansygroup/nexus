# ADR-053: a dashboard session is a row the process holds, not a cookie it hands out

Status: accepted (2026-12-08). Supersedes the session part of ADR-040. Issue: #245.

## The problem, in one line

The dashboard had one shared credential (`DASH_USER` + `DASH_PASSWORD_SHA256`) and a cookie that *was* the
session: `user.exp.HMAC(user.exp)`. A valid signature with a future expiry was all it took, so:

- a copy of the cookie taken before `/logout` kept working until it expired, and
- anything that could compute that HMAC was a signed-in user.

`smoke_test.mjs` said so in a comment - "the session cookie is stateless (signed, not stored), so logout clears it
in the browser; a copy taken before logout stays valid until it expires" - and the old check asserted only that the
*cleared* value was refused, which is true of any cookie the browser no longer sends.

## Decision

1. **The session lives in the process.** `sessions: Map<sid, {user, exp}>`. The cookie carries an opaque
   32-byte `sid` plus a MAC over it. The MAC keeps the property that rotating `DASH_SESSION_SECRET` signs everyone
   out (`scripts/dash-password.sh rotate` relies on it); the store is what grants access.
2. **`/logout` deletes the row**, so a cookie that was already handed out stops working. That is the whole point:
   a session you cannot revoke is a bearer token with an expiry, not a session.
3. **The store is bounded** (`SESSION_MAX = 10_000`, oldest dropped first) and swept of expired rows on each new
   session, so a process that is up for weeks does not grow without limit.
4. **Sessions do not survive a restart.** Accepted by the owner (2026-12-08): "a restart once a day is acceptable;
   an open door on shared data is far worse than being signed out." A `dashboard_sessions` table in the core is the
   follow-up if we ever run more than one copy.
5. **Invite-only.** No signup link on the sign-in page - not hidden, absent. Accounts are created by an admin, and
   the sign-in form is the only way in.

## Proof that the change does something

Both checks are red on the previous design and green after it, run against a stub core (no database, no container):

| check | before | after |
| --- | --- | --- |
| a copy of the cookie taken before `/logout` | `200` - still signed in | `401` - refused |
| a cookie the process never issued, MAC valid | `200` - any signed payload was a session | `401` - refused |

In CI they are `smoke_test.mjs` **DASH-8** and **DASH-0f**. DASH-8 replaces a check that could not fail for the
reason it claimed: it tested the cleared value, not a copy.

## What this does not fix

Identity is still one person: `DASH_USER` is a single account and every proxied call still uses the process's own
`NEXUS_DASHBOARD_TOKEN`. Stage 2 of #245 makes the sign-in form authenticate against the core's accounts
(`POST /v1/auth/login`, ADR-037) and uses that person's `api_key` for their requests, so the core - not the
dashboard - enforces which org's data a person sees. Until that lands, this ADR makes sessions revocable and does
not make two people different.

## Door conditions (owner, 2026-12-08)

No port opens on the network before #245 is done. When it opens: mandatory auth on every path, no admin path
exposed, ports stay loopback in `docker-compose.yml` with a reverse proxy in front, no public domain without the
owner's word, and a local-network-only port is an acceptable first step.
