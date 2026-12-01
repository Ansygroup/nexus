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

## 2026-12-01 10:06 additions
| Source | Content | Decision |
|---|---|---|
| e2e agent patch (local branch nexus/e2e-fixtures, 45 files under tests/e2e) | 7 pinned fixtures, 33 adversarial tests, lifecycle E2E (offline tier) | Applied with `git am` on integration; adapted to the new staging-only runner (tests set NEXUS_SANDBOX_STAGING). 3 of its 5 recorded gaps are now fixed (hostile project gets no wrapper, pipe-to-shell and injection phrases flagged, argv must be a list) and their expectedFailure markers were turned into regular tests. Still open: schema alone allows open network/secrets (Rust gate only), container-service and mcp.json detection. Live tier (Rust+Postgres) not run. |
| gateway (services/gateway) | registry, trust ladder, invoke, MCP stdio server, Actions runtime | Original work on integration; 17 offline unit tests + real E2E 13/13 (docs/evidence/) |

## 2026-12-01 11:22 additions
| Source | Content | Decision |
|---|---|---|
| PR #7 planner | services/gateway/planner.mjs, MCP run_plan, 12 offline tests | Merged (fast-forward) into integration after green CI |
| PR #8 second capability | manifest.draft, workflow dispatch by capability, real 2-step plan E2E 9/9 (docs/evidence/plan-2step-e2e-2026-12-01.json) | Merged |
| PR #9 Rust bridge | services/gateway/rust_registry.mjs (one-way mirror), sim/gateway_bridge.mjs 7/7 in CI | Merged. Limits: gateway keeps run evidence; Rust does not consume it (its own evidence level stays unchanged). Mirror is one-way and file-backed gateway is still the runtime path. |
