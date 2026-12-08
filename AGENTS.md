# nexus — agent entry

Where you are: one repo. A Rust core, a Node gateway, a Python analyzer, a shelf of capability manifests, 16 CI workflows. Sandbox credits only: real payments are hard-locked OFF (gate G-LEGAL), and no third-party project's code runs without the owner's approval for that exact commit (ADR-021).

This file routes. It holds no content: every row ends in a file that does.

| Where | What lives there |
| --- | --- |
| `services/core/` | the product: Rust/Axum core, task lifecycle, ledger, receipts, migrations, 24 sim harnesses |
| `services/gateway/` | goal routing, plans, manifest validation |
| `services/analyzer/` | static analysis of public repos (never runs their code) |
| `services/dashboard/` | ops dashboard |
| `capabilities/` | the shelf: one `nexus.manifest.json` per capability, consumed by the gateway |
| `tests/` | e2e fixtures, adversarial and lifecycle suites |
| `docs/phase0/ phase1/ phase2/` | phase reports; **`docs/phase2/ADR-*.md` is where every design decision lives** |
| `docs/evidence/` | committed run logs and evidence, one folder per suite |
| `docs/integrations/` | HTTP worker and agent integration notes |
| `.github/workflows/` | CI, scout, deploy, evidence gates |
| `docs/CHANGE_IMPACT.md` | **read before you move or rename anything**: what else moves with it |

## Route by task

- **Change a behavior in the core** → `services/core/src/`, then the ADR that introduced it in `docs/phase2/`, then the harness in `services/core/sim/` that covers it.
- **Add or change a capability** → `capabilities/<name>/nexus.manifest.json`, then the gateway parity test and that capability's e2e, then its trust page states (ADR-051).
- **Add a migration** → `services/core/migrations/`, then `services/core/src/main.rs` (the array that applies it) and `scripts/migrations_listed_test.py`.
- **Change CI** → `.github/workflows/ci.yml`; the `core` job runs the suites, `keychain` runs the restart tests.
- **Know what is true right now** → `docs/phase*/PHASE*_STATUS.md`, the newest ADR, and the latest green run, in that order.
- **Why something is the way it is** → `docs/phase2/ADR-*.md`, numbered; the number in a code comment points back to one.

## Rules that are not negotiable here

- Never force-push. Never commit a secret: seeds and tokens live in the vault, not in the repo, a file, or a log.
- **Merge, then delete the branch, in that order.** Deleting a pull request's head branch first closes the pull
  request instead of merging it: the work reads as done and is not. Confirm the merge sha, then delete. Restoring
  the ref and reopening the pull request is the recovery, never the plan (this happened on #252).
- Sandbox credits only. No real money movement of any kind.
- Tests are the evidence: a claim in a doc says which run proved it, or says it is unverified.
- A capability ships with its evidence page. A new capability is not done until `/job` shows its three states, real, unproven and failed, from the day it lands (ADR-051). No page, no capability.

If a row above is wrong or missing, fix this file in the same PR that made it wrong.
