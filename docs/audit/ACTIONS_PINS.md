# GitHub Actions pinned to commit SHAs (2026-12-09)

Independent audit finding: 24 workflows, 0 pinned. Every `uses:` pointed at a moving tag
(`actions/checkout@v4` x35, `actions/upload-artifact@v4` x14, `dtolnay/rust-toolchain@stable` x13,
`actions/setup-node@v4` x13, `Swatinem/rust-cache@v2` x10, `actions/setup-python@v5` x7, `actions/cache@v4` x1).

Each ref was resolved to its commit with `git ls-remote`, peeling annotated tags (`refs/tags/v^{}`), and the
resulting 40-hex sha is what every `uses:` now carries, with the tag kept beside it as a comment. No workflow
logic changed: the diff is `uses:` lines only.

| action | tag | commit sha |
|---|---|---|
| `actions/checkout` | `v4` | `11d5960a326750d5838078e36cf38b85af677262` |
| `actions/upload-artifact` | `v4` | `ea165f8d65b6e75b540449e92b4886f43607fa02` |
| `dtolnay/rust-toolchain` | `stable` | `39008827e6b4319a349e9a42dfc90579dd25f1ca` |
| `actions/setup-node` | `v4` | `49933ea5288caeca8642d1e84afbd3f7d6820020` |
| `Swatinem/rust-cache` | `v2` | `d1527c8f67ef9af357290475d4af4b0fab8f12e0` |
| `actions/setup-python` | `v5` | `a26af69be951a213d495a4c3e4e4022e16d87065` |
| `actions/cache` | `v4` | `0057852bfaa89a56745cba8c7296529d2fc39830` |

## Per workflow

| workflow | triggers | uses | actions | state |
|---|---|---|---|---|
| `agentverse-isolation.yml` | push,workflow_dispatch | 2 | actions/checkout, actions/upload-artifact | pinned |
| `analysis-dispatch.yml` | workflow_dispatch | 2 | actions/checkout, actions/setup-node | pinned |
| `capability-dispatch.yml` | workflow_dispatch | 5 | actions/cache, actions/checkout, actions/upload-artifact, dtolnay/rust-toolchain | pinned |
| `capability-run.yml` | push | 3 | actions/checkout, actions/setup-node, actions/upload-artifact | pinned |
| `ci.yml` | pull_request,push | 21 | Swatinem/rust-cache, actions/checkout, actions/setup-node, actions/setup-python, actions/upload-artifact, dtolnay/rust-toolchain | pinned |
| `container-boot-evidence.yml` | workflow_dispatch | 3 | actions/checkout, actions/setup-python, actions/upload-artifact | pinned |
| `docker-runtime-evidence.yml` | workflow_dispatch | 4 | actions/checkout, actions/setup-node, actions/setup-python, dtolnay/rust-toolchain | pinned |
| `founderos-demo.yml` | workflow_dispatch | 4 | actions/checkout, actions/setup-node, actions/upload-artifact | pinned |
| `goal-to-run-in-job.yml` | workflow_dispatch | 6 | Swatinem/rust-cache, actions/checkout, actions/setup-node, actions/setup-python, actions/upload-artifact, dtolnay/rust-toolchain | pinned |
| `goal-to-run.yml` | workflow_dispatch | 7 | Swatinem/rust-cache, actions/checkout, actions/setup-node, actions/setup-python, dtolnay/rust-toolchain | pinned |
| `keepalive.yml` | schedule,workflow_dispatch | 1 | actions/checkout | pinned |
| `link-to-agent.yml` | workflow_dispatch | 4 | Swatinem/rust-cache, actions/checkout, actions/setup-node, dtolnay/rust-toolchain | pinned |
| `mms-run.yml` | push,workflow_dispatch | 3 | actions/checkout, actions/upload-artifact | pinned |
| `nightly-random.yml` | schedule,workflow_dispatch | 2 | actions/checkout, actions/setup-node | pinned |
| `pilot.yml` | schedule,workflow_dispatch | 4 | Swatinem/rust-cache, actions/checkout, actions/upload-artifact, dtolnay/rust-toolchain | pinned |
| `publish-rg-image.yml` | workflow_dispatch | 3 | actions/checkout, dtolnay/rust-toolchain | pinned |
| `repo-analyze-evidence.yml` | workflow_dispatch | 3 | actions/checkout, actions/setup-node, actions/upload-artifact | pinned |
| `runner-evidence.yml` | schedule,workflow_dispatch | 5 | actions/checkout, actions/setup-node, actions/setup-python, dtolnay/rust-toolchain | pinned |
| `schedule-heartbeat.yml` | schedule,workflow_dispatch | 0 | none | pinned |
| `schedule-probe.yml` | schedule,workflow_dispatch | 0 | none | pinned |
| `scout-boot-check.yml` | pull_request | 3 | Swatinem/rust-cache, actions/checkout, dtolnay/rust-toolchain | pinned |
| `scout-guard.yml` | schedule,workflow_dispatch | 0 | none | pinned |
| `scout.yml` | schedule,workflow_dispatch | 4 | Swatinem/rust-cache, actions/checkout, actions/setup-node, dtolnay/rust-toolchain | pinned |
| `third-party-run.yml` | workflow_dispatch | 4 | actions/checkout, actions/upload-artifact | pinned |

`state` is `pinned` once every `uses:` in the file carries a 40-hex sha. The section below is the run verification.

## Verification: one real run per workflow (2026-12-09, branch `audit/security-pins`)

Every row is an actual run of that workflow after the pinning, not a YAML parse. `dispatch` means a `workflow_dispatch` against the branch.

| workflow | event | run | conclusion | note |
|---|---|---|---|---|
| `agentverse-isolation.yml` | workflow_dispatch | 48409304439 | success | - |
| `analysis-dispatch.yml` | workflow_dispatch | 48409524878 | success | - |
| `capability-dispatch.yml` | - | - | not run | no run observed on the branch |
| `capability-run.yml` | - | - | not run | no run observed on the branch |
| `ci.yml` | pull_request | 48409239867 | success | - |
| `container-boot-evidence.yml` | workflow_dispatch | 48409310463 | success | - |
| `docker-runtime-evidence.yml` | workflow_dispatch | 48409315548 | failure | - |
| `founderos-demo.yml` | workflow_dispatch | 48409321328 | success | - |
| `goal-to-run-in-job.yml` | workflow_dispatch | 48409326065 | success | - |
| `goal-to-run.yml` | workflow_dispatch | 48409331406 | failure | - |
| `keepalive.yml` | workflow_dispatch | 48409336312 | success | - |
| `link-to-agent.yml` | workflow_dispatch | 48409531176 | failure | - |
| `mms-run.yml` | workflow_dispatch | 48409342663 | success | - |
| `nightly-random.yml` | workflow_dispatch | 48409347417 | failure | - |
| `pilot.yml` | workflow_dispatch | 48409351453 | success | - |
| `publish-rg-image.yml` | workflow_dispatch | 48409356038 | success | - |
| `repo-analyze-evidence.yml` | workflow_dispatch | 48409359566 | failure | - |
| `runner-evidence.yml` | workflow_dispatch | 48409364116 | failure | - |
| `schedule-heartbeat.yml` | workflow_dispatch | 48409368507 | success | - |
| `schedule-probe.yml` | workflow_dispatch | 48409373458 | success | - |
| `scout-boot-check.yml` | pull_request | 48409239443 | success | - |
| `scout-guard.yml` | workflow_dispatch | 48409378329 | success | - |
| `scout.yml` | workflow_dispatch | 48409382857 | success | - |
| `third-party-run.yml` | workflow_dispatch | 48409389205 | success | - |
