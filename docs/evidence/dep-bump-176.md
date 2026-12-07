# #176 dependency bump: what actually breaks

Diagnostic only, as the issue asks. No code changes and no version bump is proposed for merge: the
Cargo.toml edit was made, checked, and reverted. Recorded 2026-12-07 against `origin/main` `04d9862`.

## What was bumped

| Crate | Before | After | Resolved |
|---|---|---|---|
| sqlx | 0.8 | 0.9 | 0.9.1 |
| ed25519-dalek | 2 | 3 | 3.0.0 |
| p256 | 0.14 | 0.14 (already current) | 0.14.0 |

`cargo check --all-targets` → **exit 101, 11 errors, 2 warnings.**

## Cause 1: sqlx 0.9 refuses a dynamic query string (9 errors)

`query()` now takes `impl SqlSafeStr`, which `&'static str` implements and a `&String` from `format!`
does not. Every site reports the same error: `dynamic SQL strings should be audited for possible
injections`, `the trait SqlSafeStr is not implemented for &std::string::String`.

- `src/approvals.rs:69`, `:71`, `:89`
- `src/capabilities.rs:243`, `:249`
- `src/migrations.rs:67`
- `src/settlement.rs:218`, `:236`, `:320`

The audited escape hatch exists: `sqlx::AssertSqlSafe` (`sqlx-core-0.9.1/src/sql_str.rs:59`). Each site
needs either a static string or an explicit assertion after someone reads the interpolated part.

## Cause 2: ed25519-dalek 3.0 and `OsRng` (2 errors)

`SigningKey::generate<R: CryptoRng>` (`ed25519-dalek-3.0.0/src/signing.rs:213`), and rand_core's
`OsRng` now implements `TryRng` rather than `CryptoRng`, so it is not accepted:

- `src/auth.rs:366` and `src/auth.rs:436` — `SigningKey::generate(&mut rand::rngs::OsRng)`

## p256 0.14: no errors

One new warning only: unused import `p256::ecdsa::signature::Verifier` at `src/canon.rs:10`.

## The four advisories the bump was meant to move

`services/core/.cargo/audit.toml` ignores four. With the bumped lockfile:

| Advisory | Crate | State after the bump |
|---|---|---|
| RUSTSEC-2026-0620 | curve25519-dalek | 4.1.3 → **5.1.0**; patched `>= 5.1.0` → cleared |
| RUSTSEC-2023-0071 | rsa | rsa 0.9.10 **is gone** from the lockfile → cleared |
| RUSTSEC-2026-0459 | libsqlite3-sys | still 0.30.1; patched `>= 0.39.0` → still affected |
| RUSTSEC-2026-0543 | chrono | still 0.4.45 → still affected |

Two of the four ignores could be deleted with this bump; two cannot.

## What is not measured here

`cargo-audit` is not installed in this environment, so the advisory table compares lockfile versions
against the published patched ranges in the RustSec database (fetched 2026-12-07), not a `cargo audit`
run. The compiler output above is a real `cargo check` on this tree.
