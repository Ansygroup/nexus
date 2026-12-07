# ADR-048: `tested` evidence has to be re-checkable by someone else

Status: accepted (2026-12-07). Supersedes the trust-level cell in `docs/audit/IMPLEMENTATION_MATRIX.md` for
the `tested` level.

## Context

`capabilities.evidence_level` climbs claimed -> detected -> tested -> executed, and a level is only worth
something if a third party can check it.

`executed` was already closed: it needs a record signed by a configured trusted-runner key, plus a succeeded
execution on an approved isolated runtime (ADR-020, ADR-025). `tested` was not: the plain sandbox endpoint
accepted any unsigned record whose `artifact_sha256` was well-formed, so a level that reads "tested" only meant
that our own endpoint had been told so.

The obvious fix, closing `tested` to signed imports only, was rejected: then nobody outside this deployment
could ever prove anything, and the level would be a statement about our keys rather than about the code.

## Decision

An unsigned `tested` record is accepted only when it carries public proof that anyone can re-run:

1. `run_url` and `artifact_url` are both required.
2. `run_url` is fetched anonymously at record time and must answer 2xx. A 404, a 403, a login wall or an
   unreachable host is refused (`EVIDENCE_RUN_UNREACHABLE`, 422).
3. `artifact_url` is fetched anonymously and its bytes are hashed. The hash must equal the record's
   `artifact_sha256` (`EVIDENCE_ARTIFACT_UNREACHABLE` 422, `EVIDENCE_HASH_MISMATCH` 409).
4. Both URLs must be `https`. `http://` is accepted only for loopback, which is how the suite proves every
   branch without the internet (`EVIDENCE_URL_NOT_PUBLIC`, 400).
5. No credential is used on this path, and no proxy is taken from the environment: a check that needs our key,
   or that goes through our proxy, only proves what we did, not what the world can see.
6. The check runs once, at record time, and its result is stored with the row (`run_url`, `artifact_url`,
   `verified_at`, `verified_artifact_sha256`, migration 0019), so re-reading the record costs nothing.
7. `executed` is untouched: signature only.

Two guards, as in ADR-046: the API performs the fetch, and the database constraint
`capability_evidence_public_verification` refuses a `sandbox-root` `tested` row that has no stored public
verification. Both were proven able to fail (removing the fetch fails five checks; dropping the constraint
fails the hand-insert check).

## What this proves, and what it does not

It proves that, at record time, a public page showed the run and a public artifact hashed to the recorded
value. It does not prove that the run tested the capability: the hash binds the bytes, not the claim, and a
page can be published by anyone. What it buys is that a reviewer can repeat the check without us, which is the
difference between a verifiable record and our word. A later snapshot difference is visible, because the
record carries the hash that was seen.

## Consequences

- Recording `tested` evidence now needs two public URLs; a private artifact cannot be used to raise a level.
- `sim/tested_evidence_public.mjs` (13 checks, local HTTP server) covers the four refusals, the acceptance, the
  stored result, the ladder step, and the second guard.
- One real run against github.com was performed once, manually, with the log attached to the report; CI stays
  offline.
