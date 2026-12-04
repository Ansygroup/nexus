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

## Decision (owner, 2026-12-04)

The three open questions are answered. The design is fixed as follows and the implementation follows
this section, not the option list above.

1. **Seed: a secret environment variable, kept in the vault.** `NEXUS_RECEIPT_KEY` holds the base64
   32-byte Ed25519 seed. It is stored in the vault, and it is forbidden in the repository, in any file
   on disk, and in any log line. Option C (private key material in the database, sealed with a KEK) is
   deferred until we need automatic rotation; when that happens, the sealed-private-key half of C is
   added on top of what is built now.
2. **Rotation every 90 days.** The old key stays published for verification **forever**, marked
   `retired`. Verification never loses an old key; only signing moves on.
3. **A signed chain.** Each new key's public key is signed by the previous key, and the first key in
   the chain is pinned in this document. A verifier can therefore tell a genuine rotation from a
   substituted key: a key that is not attested by its predecessor is not part of the chain.

### Chain format

`GET /v1/nexus/keys` returns:

```json
{
  "active_kid": "nexus-1a2b3c4d5e6f",
  "rotation_due_at": "2027-03-04T00:00:00Z",
  "chain": [
    {"kid": "nexus-1a2b3c4d5e6f", "alg": "EdDSA", "jwk": {...}, "created_at": "...", "retired_at": null,
     "attestation": null},
    {"kid": "nexus-9f8e7d6c5b4a", "alg": "EdDSA", "jwk": {...}, "created_at": "...", "retired_at": "...",
     "attestation": {"signed_by_kid": "nexus-1a2b3c4d5e6f",
                     "payload_sha256": "...", "signature": "..."}}
  ]
}
```

- The attestation payload is canonical JSON:
  `{"purpose":"nexus-key-attestation","kid":<new>,"jwk":<new>,"created_at_epoch":<new>,"previous_kid":<old>}`,
  signed by the **previous** key. The time is epoch seconds, not a formatted string, so a verifier
  rebuilds exactly the bytes we signed without arguing about timestamp formatting. `payload_sha256` is included so a verifier can check the signature
  against a payload it rebuilds itself rather than trusting ours.
- The genesis key has `attestation: null` and its fingerprint is pinned below. Everything after it must
  chain back to that fingerprint.
- The chain is stored in the database (`nexus_keys`, public material and attestations only — never a
  private key), append-only, one row per key. Seeds stay in the environment; the table never needs a KEK
  because it never holds a secret.
- Rotation procedure: put the new seed in `NEXUS_RECEIPT_KEY` and the outgoing seed in
  `NEXUS_RECEIPT_KEY_PREV` for one start; the core writes the attestation and marks the old key
  `retired`; then remove `NEXUS_RECEIPT_KEY_PREV`. The old private key is never stored anywhere.
- 90 days: `rotation_due_at` is `created_at + 90d`, surfaced by `/v1/nexus/keys`, warned about at start
  once it passes, and reported by a weekly CI check. It is a warning, never an automatic key change:
  rotation stays a deliberate act.

### Genesis fingerprint

The first key's fingerprint is recorded here when the chain is created (first deploy with
`NEXUS_RECEIPT_KEY` set). Until that line is filled in, the chain has no pinned root and this ADR is
not implemented. **Placeholder: to be recorded by the implementation PR.**

## What the implementation changes

- `main.rs`: read `NEXUS_RECEIPT_KEY` (base64, 32 bytes) and, during a rotation only,
  `NEXUS_RECEIPT_KEY_PREV`; fall back to `SigningKey::generate` with a one-line warning that receipts
  will not survive a restart (the sandbox default stays usable, and the warning is honest).
- Migration `0014_nexus_keys.sql`: `nexus_keys(kid text primary key, alg text, public_jwk jsonb,
  created_at timestamptz, retired_at timestamptz, attestation jsonb)`, with a guard trigger that refuses
  DELETE and refuses any change except `retired_at` and a first attestation.
- `auth.rs`: `ReceiptKey` (key, kid, persistent), seed parsing that accepts standard and url-safe
  base64, the canonical attestation payload, signing it with the outgoing key, and
  `verify_attestation`, which fails closed.
- `registry.rs`: `GET /v1/nexus/keys` returns the active kid, the chain, `chain_ok` and `broken_at` (the
  first key whose attestation does not rebuild and verify), and `rotation_due_epoch`. Retired keys come
  from the table, so there is no retired-key environment variable to keep in sync. `/v1/nexus/key` is
  unchanged.
- `tasks.rs`: no change — the receipt already embeds `nexus_kid`.
- The seed is read into memory once, never formatted into a log line, never echoed in an error, never
  returned by any endpoint.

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

None. The three that were open are answered above. The one thing the implementation still needs from
the owner is operational, not design: the actual seed value, which lives in the vault and never in a
message.

## Not in scope

- Sealed private keys in the database (option C). Deferred until automatic rotation is needed.
- KMS/HSM (option D). Blocked by G-LEGAL and by "free only".
- Automatic rotation on the 90-day mark. The date is surfaced and warned about; changing the key stays
  a deliberate, attested act.
