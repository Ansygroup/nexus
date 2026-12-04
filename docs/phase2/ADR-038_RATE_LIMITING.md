# ADR-038: rate limiting that names its limits (path A, step 3)

- Status: Proposed (design; implementation follows)
- Date: 2026-12-04
- Depends on: ADR-037 (real accounts). Extends the limiter in `services/core/src/auth.rs`.

## What exists today

`AppState::rate(agent: Uuid, bucket)` keeps a `VecDeque<Instant>` per `(org, bucket)` in process memory,
drops entries older than 60s on each call, and returns 429 `RATE_LIMITED` with `Retry-After` when the
bucket is full. Two buckets: `write` (`NEXUS_RL_WRITES`, default 60/min) and `discovery`
(`NEXUS_RL_DISCOVERY`, default 30/min). It is keyed by the **org**, and it is only called by handlers
that already know the caller.

Four gaps, in the order they matter:

1. **The unauthenticated surface has no limiter at all.** `POST /v1/auth/signup` and
   `POST /v1/auth/login` (ADR-037) take no caller, so nothing limits them. Login is the one endpoint where
   unlimited attempts turn a password into a guess, and signup is where an unlimited caller creates
   tenants.
2. **No per-IP dimension.** An org limit is no help against a caller with no org yet, and it does not stop
   one host from driving many accounts.
3. **The map is unbounded and never evicted.** One entry per `(org, bucket)` lives forever; with an open
   signup that is an entry per tenant, for the life of the process.
4. **It is per process.** Two instances double every limit. There is no shared store in this stack and I am
   not adding Redis for this step; the honest statement is that the limits are per instance and the
   deployment is single-instance today.

## Decision

### 1. A limit on the endpoints that have no caller

New bucket `auth`, checked before any work:

| endpoint | limit | key |
| --- | --- | --- |
| `POST /v1/auth/signup` | 5 per hour | client IP |
| `POST /v1/auth/login` | 20 per 15 minutes | client IP |
| `POST /v1/auth/login` (same email) | 10 per 15 minutes | email, after the IP check |

The email counter exists so one IP rotating addresses still cannot grind a single account, and so a
successful login clears that account's counter (a person who mistypes twice is not punished later).

Both return 429 `RATE_LIMITED` with `Retry-After`, the same shape the write limiter already uses, so a
client has one error path to handle.

### 2. Where the client IP comes from, and when it is trusted

- Default: the socket peer address (`ConnectInfo<SocketAddr>`), which the server always has.
- `X-Forwarded-For` / `X-Real-IP` are read **only** when `NEXUS_TRUST_PROXY=1` is set, because a header is
  attacker-controlled: trusting it unconditionally would let one caller present a new IP per request and
  turn the limiter off.
- If no address can be established at all, the request is limited under a single shared `unknown` key
  rather than skipped. A limiter that fails open is not a limiter.

### 3. Bounded memory

The map gets a cap (`NEXUS_RL_MAX_KEYS`, default 50,000). Empty deques are removed when they drain. On
overflow the limiter evicts the oldest-touched entry rather than growing without limit; eviction can only
make a limit more permissive for one key, which is the failure direction that does not lock a user out of
their own account.

### 4. What this deliberately does not do

- **No hard account lockout.** Locking an account after N failures hands anyone a way to lock a person out
  of their own product by guessing their email. The 429 above slows an attacker; it never disables an
  account.
- **No distributed store.** Documented, not pretended. If the deployment becomes multi-instance, the
  limits become approximate and this ADR needs a successor.
- **No CAPTCHA, no email verification.** Out of scope; ADR-037 already says email verification is unbuilt.

## Tests this must carry

1. the 6th signup from one IP in an hour is 429 with `Retry-After`, and the 5 before it are 201;
2. the 21st login from one IP in 15 minutes is 429;
3. 11 wrong logins for one email from different IPs (`NEXUS_TRUST_PROXY=1` + distinct `X-Forwarded-For`)
   is 429, and a successful login resets that email's counter;
4. `X-Forwarded-For` is ignored when `NEXUS_TRUST_PROXY` is unset (two requests with different headers
   from the same socket count as the same caller);
5. the limiter map stays under `NEXUS_RL_MAX_KEYS` after many distinct keys (read the size back);
6. an authenticated write endpoint keeps its existing per-org limit (no regression);
7. a 429 body is the same `RATE_LIMITED` shape as the write limiter.
