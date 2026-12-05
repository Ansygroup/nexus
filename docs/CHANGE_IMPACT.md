# Change impact — what else moves when you touch one thing

Measured on 2026-12-05 by counting literal references across the tree (grep, excluding `.git`). Read this before a move, a rename, or a delete: every row here was found by looking, not by reading the tree.

| If you touch | These move with it | How it is wired |
| --- | --- | --- |
| a migration file in `services/core/migrations/` | `services/core/src/main.rs` (the `MIGRATIONS` array), `scripts/migrations_listed_test.py`, the ADR that introduced it | **by file name, not by path**: `("0014_nexus_keys", include_str!("../migrations/0014_nexus_keys.sql"))`. Renaming the file is a code change plus a CI test, not a file move. Nothing greps for `services/core/migrations/`, so a path-only search finds zero referrers and lies to you. |
| `sim/founderos_seed.mjs` or `sim/founderos_seed_aipulse.mjs` (repo root) | `.github/workflows/founderos-demo.yml` | **absolute path in a workflow**: `node "$GITHUB_WORKSPACE/sim/founderos_seed.mjs"`. Moving them breaks a scheduled demo silently: no import, no relative link, nothing that a link checker sees. |
| a capability manifest in `capabilities/<name>/` | gateway `tests/jsonschema_parity.mjs`, that capability's e2e test, the plan tests, `ci.yml` | 34 files reference the shelf. A new card is validated by the parity test the moment it lands. |
| a harness in `services/core/sim/` | the matching line in `.github/workflows/ci.yml` | invoked by file name from the `core` job's run block (24 harnesses). A renamed harness stops being run and nothing fails. |
| `tests/e2e/` fixtures or the lifecycle driver | `ci.yml`, `tests/e2e/lifecycle/e2e_lifecycle.py`, `tests/e2e/pin.py` | the fixtures are pinned by commit and tree SHA in `fixtures.lock.json`; `pin.py --check` fails on drift. |
| `docs/integrations/` | `README.md`, `THIRD_PARTY.md`, the phase reports | prose references only. |
| `docs/evidence/logs/` | nothing | committed run output, cited by phase reports. Safe to add; safe to archive again. |
| `docs/phase2/ADR-*.md` | code comments that name the ADR number | the number is the join key. Renaming a file without updating the comments breaks the trail. |

## Two traps this index exists for

1. **The migration name lives inside a Rust array.** `services/core/migrations/` has zero path referrers, which looks like "nothing depends on it". It does: `main.rs` lists every migration by file name in `include_str!`, and a CI test asserts the list and the directory agree. Search by path and you will move a migration that the core then fails to apply.
2. **The two root `sim/` files are wired by absolute path in a workflow.** No link, no import, no relative reference: `founderos-demo.yml` runs `$GITHUB_WORKSPACE/sim/founderos_seed.mjs`. A tidy-up that moves `sim/` into `services/core/sim/` (where the other 24 harnesses live) looks harmless and breaks the demo.

Both were found by the ICM restructure audit on 2026-12-05; neither is visible from reading the tree.

## How to re-measure

```sh
grep -rl --exclude-dir=.git -F '<path or name>' .   # literal references
grep -rn --exclude-dir=.git -E '<name>' --include=*.yml --include=*.rs --include=*.mjs .
```

Update this file in the same PR that adds a new coupling. A stale impact index is worse than none: it reads like a guarantee.
