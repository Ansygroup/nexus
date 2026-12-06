# ADR-037: Real accounts and API keys (path A, step 2)

- Status: Proposed (build in progress)
- Date: 2026-12-04
- Supersedes: the sandbox-only auth of ADR-004 (`POST /orgs` returns a `dev_token`)

## Context

Every caller today is one of three things:

1. the sandbox root token (`NEXUS_ROOT_TOKEN`), which created organizations; since ADR-041 step 3 it is
   local-dev only (the core refuses to start with it unless `NEXUS_ALLOW_ROOT_TOKEN=1`) and a deployment
   creates organizations with an admin token carrying `registry:write`;
2. an organization bearer token minted by `POST /orgs` and returned in the response body as `dev_token`;
3. an agent signing an RFC 9421-subset request with a registered Ed25519 key.

(2) is the problem. The token is handed out in the same response that creates the tenant, it has
no identity behind it, it cannot be listed, labelled, rotated or revoked, and its only stored form
is `org_tokens.token_sha256` with a `created_at` and nothing else. A tenant that loses the token
has no way back in. Anyone holding the root token could mint tenants forever. Since ADR-041 no deployment holds a root
token: the first admin token comes from a local subcommand, and every token after it is scoped,
expiring and individually revocable.

Path A ("the product someone can actually use") needs a real account: a human, an email, a
password, and API keys that can be seen, named, rotated and revoked.

## Decision

### Accounts

- A new table `users` holds a person: `org_id`, `email` (case-insensitive, unique across the whole
  product - login takes an email and nothing else, so a per-tenant index would make it ambiguous),
  `password_hash`, `salt`, `iterations`, timestamps. A user belongs to exactly one organization;
  multi-user organizations are out of scope here (the org is the tenant, the user is the owner).
- `POST /v1/auth/signup` creates an organization and its first user in one transaction, and returns
  one API key **once**. The key is never retrievable again.
- `POST /v1/auth/login` verifies email + password and mints a fresh API key. This is the recovery
  path when a key is lost: the password stays the durable credential, keys are disposable.

### Password hashing

PBKDF2-HMAC-SHA256, 210,000 iterations, 16-byte random salt, 32-byte derived key. `hmac` and
`sha2` are already dependencies; no new crate is added. The iteration count is stored per row so
it can be raised later without invalidating old hashes: a login that verifies against a lower
count re-hashes at the current count in the same request.

Comparison is constant-time (XOR-accumulate over the full length, never `==` on secrets).

### API keys

`org_tokens` is extended rather than replaced, because every existing authorization path already
reads it:

| column | purpose |
| --- | --- |
| `id` | stable id for list/revoke |
| `label` | what the human calls it ("laptop", "ci") |
| `prefix` | first 12 characters of the plaintext, so a human can tell keys apart |
| `user_id` | which user minted it (nullable: the sandbox `dev_token` has no user) |
| `last_used_at` | set on successful auth, so stale keys are visible |
| `revoked_at` | soft revoke; the row stays for the audit trail |

Key format: `nx_` + 32 random bytes, base64url without padding (46 characters total). Only the
SHA-256 of the key is stored. The plaintext appears in exactly one response, at creation.

Revocation is soft (`revoked_at`) and checked on every bearer auth. A revoked key is refused with
`UNAUTHORIZED` and the same message as an unknown key: telling a caller that a key exists but is
revoked leaks that the key was once valid.

### What stays the same

- Agent request signatures (ADR-004/005) are untouched.
- The sandbox root token still exists for tests and for the migration path; it is not an account.
- `POST /orgs` keeps returning `dev_token` **only** when called with the root token, so existing
  tests and the sandbox keep working. It is not part of the product surface.

## Consequences

- Signup is open in this step. That is a deliberate, bounded risk: it is rate-limited by the
  existing per-org limiter plus a per-IP limiter added in step 3 (rate limiting), and it creates
  an empty tenant, not a spending tenant. Closing signup to invites is a config flag, not a
  redesign.
- Email verification is **not** built. An account is usable with an unverified address; nothing in
  this step sends mail. Saying otherwise would be a claim without a test.
- Passwords are never logged, never returned, and never stored in plaintext or in a reversible form.
- A user with no keys cannot use the API; that is intentional, the key is the interface.

## Tests this must carry

1. signup creates an org + user and returns a key that authenticates;
2. the returned key is not stored in plaintext anywhere (grep the row: only `token_sha256`, `prefix`);
3. login with the right password mints a working key; the wrong password is `UNAUTHORIZED` and
   mints nothing;
4. a revoked key is refused, and an unknown key gets the identical response;
5. listing keys shows `prefix`/`label`/`last_used_at` and never a plaintext key;
6. the same email twice is refused with `EMAIL_TAKEN`, and the failed attempt leaves no empty
   organization behind (the whole signup is one transaction);
7. `last_used_at` advances on a successful call;
8. PBKDF2 re-hash on login when the stored iteration count is lower.
