# Branch comparison (2026-12-01)

`main` = 7cc95ed "Initial commit" (empty project). All work lives on branches. Commit counts are ahead of main.

Ancestry (verified with `git merge-base --is-ancestor`): `muse/phase0-docs` is contained in every other branch. `nexus/ci-workflow` is contained in v02-registry, v03-analyzer, v03-dogfood, sandbox-runner, auto-wrapper-design. `nexus/v02-registry` is contained in v03-analyzer, v03-dogfood, sandbox-runner, auto-wrapper-design. `nexus/v02-design` is a side branch off muse/phase0-docs. dogfood, sandbox-runner and auto-wrapper-design branch from v03-analyzer.

| Branch | Head | Ahead of main | Unique content | Overlap / conflict | Security-relevant |
|---|---|---|---|---|---|
| muse/phase0-docs | aea5dc0 | 12 | Phase 0 docs, M1/M2 Rust core (auth, tasks, payments sandbox, ledger) | none | payments are simulated (NXC_SANDBOX credits) |
| nexus/ci-workflow | 96c8764 | 14 | .github/workflows/ci.yml (Postgres 16, per-suite DB, pipefail) | none | read-only token |
| nexus/v02-design | 1dde7af | 14 | docs/phase1/V02_REGISTRY_DESIGN.md | none | none |
| nexus/v02-registry | 46b867b | 17 | capability layer, GitHub registry (migrations 0004, 0005, manifest.rs, github_registry.rs), fake-GitHub fixtures | none | never-run rule: no process spawn in src/ |
| nexus/v03-analyzer | 2a4123b | 25 | static analyzer (analyze.mjs), draft manifest (manifest.mjs), CLI, CI analyzer job | none | HTTPS GET only, caps 40 files / 200 KiB |
| nexus/v03-dogfood | e026724 | 20 | 14 analyzer reports as fixtures | none | public data only |
| nexus/sandbox-runner | abffbd6 | 24 | ADR-021, docker policy builder (dry-run default), policy + negative tests | none | gates; untested against real Docker |
| nexus/auto-wrapper-design | 91108e7 | 21 | auto-wrapper design, CLI-Anything analysis | none | docs only |

Duplicated functionality: none found. Incompatibility found and fixed: ADR number 016 was used twice (capability manifest, sandbox). Sandbox ADR renumbered to 021.
