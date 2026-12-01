# Merge ledger (integration/nexus-platform)

Base: `nexus/v03-analyzer` @ 2a4123b (already contains muse/phase0-docs, nexus/ci-workflow, nexus/v02-registry). Method: `git merge --no-ff` of each remaining branch, after checking for file overlap. No force-push, no history rewrite, no branch deleted, `main` untouched (still the initial commit 7cc95ed).

| Source branch | Unique commits vs base | Files integrated | Excluded | Conflicts | Tests run after merge | Decision |
|---|---|---|---|---|---|---|
| nexus/v02-design | 2 | docs/phase1/V02_REGISTRY_DESIGN.md | none | none | CI on integration branch (see below) | integrated |
| nexus/v03-dogfood | 1 | services/analyzer/results/dogfood-2026-12-01/*.json (14 static reports) | none | none | analyzer job (draft validation) | integrated as regression fixtures |
| nexus/sandbox-runner | 4 | sandbox/ (runner.py, policy_test.py, negative_test.py, images.allowlist, README), docs/phase1/ADR-021, docs/registry.md, .gitignore | `__pycache__/*.pyc` removed from the patch | none | policy_test 26/26 locally; negative_test NOT run (no Docker) | integrated, runs stay gated |
| nexus/auto-wrapper-design | 1 | docs/phase1/AUTO_WRAPPER_DESIGN.md, CLI_ANYTHING_ANALYSIS.md | none | none | docs only | integrated |
| muse/phase0-docs, nexus/ci-workflow, nexus/v02-registry, nexus/v03-analyzer | 0 (ancestors of base) | already present | | | | no action |

Remaining work: CI result for the merged tip is recorded in the final report, not here. docs/business-model.md was deliberately kept out of the public repo (owner decision).
