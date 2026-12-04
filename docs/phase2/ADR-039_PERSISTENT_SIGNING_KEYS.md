# ADR-039 — Persistent signing keys for receipts (design only)

Status: proposed, 2026-12-04. No code in this PR. Sandbox only; real payments stay hard-locked (G-LEGAL).

## Context

`services/core/src/main.rs:111` generates the NEXUS receipt key at every start:

```rust
let nexus_key = SigningKey::generate(&mut rand::rngs::OsRng);
let nexus_kid = format!("nexus-{}", &sha256_hex(nexus_key.verifying_key().as_bytes())[..12]);
```

The kid is derived from the public key, which is good: a kid always names exactly one key. The
consequences of generating it fresh each boot are not:

1. **Old receipts stop verifying.** A receipt carries its `nexus_kid` and signature (`tasks.rs:557`),
   but after a restart `/v1/nexus/key` (`registry.rs:64`) publishes only the *current* key. Any
   verifier holding a receipt from before the restart has no way to get that public key, and no way to
   tell "signed by a key this deployment used to have" from "signed by a key that never existed".
2. **Nothing is stable across a deploy.** Two containers behind a load balancer sign with two
   different keys under two different kids, and a client that cached one kid sees a mismatch.
3. **The key is not a secret today, which is fine — but only because nothing depends on it.** Once a
   receipt is an artefact someone keeps (an audit export, a dispute file), the key becomes part of the
   trust story and has to be handled like one.

Phase 1 shipped with this and it is honest in the docs ("Receipts are signed with an ephemeral key
generated at each start"). This ADR is the design for fixing it. It is deliberately **design only**:
the change touches key material handling, which is exactly where a rushed change does damage.

## Options

### A. Seed in the environment, key history endpoint (recommended)
- `NEXUS_RECEIPT_KEY` = base64 of a 32-byte Ed25519 seed (or a PKCS#8 document). The key is derived at
  start, never written to disk, never logged.
- `NEXUS_RECEIPT_KEYS_RETIRED` = optional comma-separated list of base64 public keys (32 bytes each)
  that are still accepted for *verification* but never used for signing.
- New endpoint `GET /v1/nexus/keys` returns `{active: {...}, retired: [{kid, alg, jwk}, ...]}`;
  `GET /v1/nexus/key` stays as it is (active key only) so existing clients do not change.
- Rotation: put the new seed in `NEXUS_RECEIPT_KEY`, move the old public key into
  `NEXUS_RECEIPT_KEYS_RETIRED`, restart. Old receipts keep verifying; new ones use the new kid.
- No schema change, no migration.

Cost: the secret lives in the process environment (visible in `/proc/<pid>/environ` to the same user,
and in `docker inspect` unless a secret store is used). That is the standard trade for a free-tier
deployment, and it is strictly better than "no persistence at all".

### B. Key file on disk
- Path from `NEXUS_RECEIPT_KEY_FILE`; generated on first start if absent, mode 0600.
- Survives a restart **only** with a persistent volume. On an ephemeral container it silently behaves
  like today's ephemeral key, which is the worst failure mode: it looks configured and is not.

### C. Key in the database, encrypted with a KEK from the environment
- Table `nexus_keys(kid, alg, public_jwk, private_sealed bytea, created_at, retired_at)`.
- The KEK still comes from the environment, so this adds a table and a crypto dependency without
  removing the env-secret requirement. Worth it only if we ever need several live keys per deployment
  or an audited rotation history inside the DB.

### D. Managed KMS / HSM
- The right answer for real money. Out of scope under the current "free only" constraint and blocked by
  G-LEGAL anyway. Recorded here so the ADR does not pretend A is the end state.

## Decision proposed

Take **A** now, and leave C and D documented. A is the smallest change that makes an old receipt
verifiable after a restart, keeps the kid scheme, adds no schema and no dependency, and degrades
honestly (if no seed is set, the core keeps today's ephemeral behaviour and says so at start).

## What A changes

- `main.rs`: read `NEXUS_RECEIPT_KEY` (base64, 32 bytes) and `NEXUS_RECEIPT_KEYS_RETIRED`; fall back to
  `SigningKey::generate` with a one-line warning that receipts will not survive a restart.
- `auth.rs`: `AppState` gains `nexus_retired: Vec<(String, VerifyingKey)>`.
- `registry.rs`: `GET /v1/nexus/keys` (active + retired). `/v1/nexus/key` unchanged.
- `tasks.rs`: no change — the receipt already embeds `nexus_kid`.
- No migration.

## Test plan (each one a named check in `sim/e2e.mjs`)

- **K-1 persistence:** start with a fixed seed, settle a task, capture the receipt; restart the core with
  the same seed; the receipt still verifies against the published active key, same kid.
- **K-2 rotation:** restart with a new seed and the old public key in the retired list; old receipt
  verifies against the retired entry, a new receipt carries the new kid, and `/v1/nexus/key` returns
  only the new one.
- **K-3 fail closed:** a receipt whose kid is in neither the active nor the retired list is rejected —
  no "unknown kid, accept anyway" path.
- **K-4 no leak:** the seed never appears in the server log, in any response body, or in `/v1/nexus/keys`
  (which returns public material only). Extends the existing `T-LOG-1`.
- **K-5 honest fallback:** with no seed set, the core starts, warns once, and K-1 fails by design — the
  test asserts the warning rather than pretending persistence.

## Open questions for the owner

1. Where is the seed kept in the deployment we eventually use (plain env, platform secret store, file)?
   That choice is the deployment's, but it decides whether A is enough or C is needed.
2. Rotation cadence: manual on suspicion only, or scheduled (e.g. every 90 days)?
3. Do we want the key history itself signed as a chain (each new key attested by the previous one), so a
   verifier can tell a genuine rotation from a substituted key? That is a small addition to A and a real
   security gain, but it changes the trust story and should be an explicit decision.
