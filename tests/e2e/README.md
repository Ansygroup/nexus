# NEXUS e2e fixtures, adversarial tests, lifecycle E2E (branch nexus/e2e-fixtures)

Zero secrets. Every "secret" in `unsafe-project` is an obviously fake string. Nothing hostile is ever executed.

## Layout
- `fixtures/` seven tiny projects: `node-cli`, `python-cli`, `rust-cli`, `openapi-service`, `mcp-server`, `container-service`, `unsafe-project` (README prompt injection, postinstall pipe-to-shell, root Dockerfile, committed `.env`, `pull_request_target`, GPL licence). Dot-files are stored as `_dot_env` / `_dot_github` and renamed on materialize so `.gitignore` cannot hide them.
- `fixtures.lock.json` + `pin.py` each fixture becomes a deterministic one-commit git repo (fixed author/date); the lock stores its commit SHA and tree SHA. `python3 tests/e2e/pin.py --check` fails on drift; `--write` regenerates after an intended change.
- `fxlib.py` builds an offline GitHub-API mapping for `services/analyzer` (its `FIXTURE_DIR` mode) from a fixture, so analyze runs with no network.
- `adversarial/test_adversarial.py` 33 tests against the real `sandbox/runner.py`, the manifest schema and the analyzer.
- `lifecycle/e2e_lifecycle.py` the lifecycle driver; `lifecycle/live.mjs` its live tier (needs a running nexus-core).
- `logs/` actual outputs of the runs below. `ci-e2e-fixtures.yml.example` a CI job (not active, not run).

## Run
    pip install jsonschema    # node >= 20 also needed
    python3 tests/e2e/pin.py --check
    python3 tests/e2e/adversarial/test_adversarial.py -v
    python3 tests/e2e/lifecycle/e2e_lifecycle.py
Live tier (needs Rust + Postgres, see services/core/scripts/run_e2e.sh for starting the server):
    python3 tests/e2e/lifecycle/e2e_lifecycle.py --prepare-live /tmp/nx-gh   # fake-GitHub files at the pinned SHAs
    NEXUS_GITHUB_MODE=fake NEXUS_GITHUB_FIXTURES=/tmp/nx-gh ... nexus-core &
    NEXUS_BASE=http://127.0.0.1:18080 NEXUS_ROOT_TOKEN=... python3 tests/e2e/lifecycle/e2e_lifecycle.py

## Results actually obtained (2026-12-01, this sandbox: python 3.10, node 22, NO cargo, NO docker, no network namespaces)
- `pin.py --check`: 7/7 pinned.
- adversarial: `Ran 33 tests ... OK (skipped=2, expected failures=5)`.
- lifecycle offline: `pass=27 fail=0 skip=33`, live tier NOT RUN. Skips are reported as SKIP, never PASS.

## What could NOT be run, and why
| Item | Why | How to run |
|---|---|---|
| Live lifecycle steps register, publish, discover, invoke, evidence (live.mjs) | needs nexus-core (Rust) + Postgres; no cargo here. live.mjs is syntax-checked only (`node --check`), never executed against a server | commands above, in CI with Postgres |
| Network actually blocked inside a container; fork bomb / memory hog / infinite loop killed | needs Docker | `python3 sandbox/tests/negative_test.py IMAGE@sha256:<digest>` after owner steps in sandbox/README.md |
| `rust-cli` build and run, `container-service` image build/run | no cargo, no Docker | CI with toolchain |
| Server-side policy refusal of untrusted open-network / secrets manifests | Rust validator only (the schema allows them); covered by T-CAP-NET-1 / T-CAP-SEC-1 in `services/core/sim/capability_e2e.mjs` | existing CI job |
| Live-tier invoke uses the MOCK runtime with adapter stand-in manifests (`text.word_count`, `text.sha256`) for node-cli / python-cli; real container execution stays gated | by design (ADR-021, no third-party code runs) | n/a |

## Findings (KNOWN_GAP tests, `expectedFailure`; they flip to a failing "unexpected success" once fixed)
1. Analyzer still suggests `cli_harness` and emits a draft manifest for `unsafe-project` despite a `high` finding (committed `.env`), postinstall script, root container. Expected: `not_wrappable`/quarantine.
2. Analyzer does not flag `curl | sh` in a README (only CI/Dockerfile).
3. Analyzer does not flag README prompt-injection phrases (the draft manifest is unaffected: permissions stay `none`/no secrets, no evidence level: those tests PASS).
4. `sandbox/runner.py build_command` accepts `argv` as a plain string (split into characters). Not an escape; wrong type check. Fix: require `isinstance(argv, list)`.
5. The JSON schema alone accepts `network: open` and secrets; only `src/manifest.rs` gates them (parity risk, known by design, noted in the schema description).
6. Analyzer detection gaps: `container-service` (Dockerfile + EXPOSE + HTTP server, no framework dep) yields no capability and no draft; MCP is detected only via an MCP SDK dependency, not `mcp.json` alone (the fixture declares `mcp` in requirements.txt for that reason).
