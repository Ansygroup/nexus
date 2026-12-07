# ADR-038: rate limiting that names its limits (path A, step 3)

- Status: accepted. Designed 2026-12-04; implementation verified in code 2026-12-07 at e940695.
- Date: 2026-12-04
- Depends on: ADR-037 (real accounts). Extends the limiter in `services/core/src/auth.rs`.

## What exists today

`AppState::rate(agent: Uuid, bucket)` keeps a `VecDeque<Instant>` per `(org, bucket)` in process memory,
drops entries older than 60s on each call, and returns 429 `RATE_LIMITED` with `Retry-After` when the
bucket is full. Two buckets: `write` (`NEXUS_RL_WRITES`, default 60/min) and `discovery`
(`NEXUS_RL_DISCOVERY`, default 30/min). It is keyed by the **org**, and it is only called by handlers
that already know the caller.

Four gaps, in the order they matter. Three of them are closed as of 2026-12-07; the fourth is not, and
the status line above would otherwise read as if none of this were built yet:

- Gap 1 (no limiter on the unauthenticated surface) is **closed**: `services/core/src/accounts.rs:123`
  limits signup per client IP and `:171` limits login per client IP, before any work; proven by `T-RL-1`
  and `T-RL-5` in `services/core/sim/auth_rate_limit_e2e.mjs` (3 signups allowed, the 4th is 429 with
  `Retry-After`; 5 logins from one address allowed, the 6th is 429).
- Gap 2 (no per-IP dimension) is **closed** by the same two calls. The org limiter is untouched and still
  the one an authenticated caller meets: `AppState::rate` is still keyed by org (`auth.rs:254`).
- Gap 3 (unbounded map) is **closed**: `rl_max_keys` (`auth.rs:28`) evicts the oldest-touched entry past
  `NEXUS_RL_MAX_KEYS` (default 50,000, `main.rs:210`) instead of growing.
- Gap 4 (per process) is **still open**. The limits are per instance and there is no shared store. This is
  the only line below that a reader should act on.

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

  Accepted as a constraint, not deferred silently (decision 2026-12-07): no Redis and no shared table now,
  because there is no revenue to justify the operational surface and the deployment runs a single replica.
  **Re-review trigger, and this is the condition that makes the gap temporary:** as soon as NEXUS runs more
  than one replica, or takes its first paying customer, whichever comes first, the limiter must be shared
  across instances. Until then the per-instance limits above are the whole limit, and any statement about
  them has to say "per instance".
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
