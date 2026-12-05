# Repository audit

Audit date: 2026-12-01. Audited integration snapshot: `a8ef5e5ada01cb366102c625cf7680f65d2a96bc`.
Repository: https://github.com/Ansygroup/nexus

> Update 2026-12-01 10:04 (after this audit snapshot a8ef5e5): the first acceptance scenario now runs for real. `repo.analyze` was registered at a pinned commit, contract-tested and invoked through an MCP client on GitHub Actions (runs 46603423792 and 46603474663, 13/13 checks, see docs/evidence/). The Rust registry/Postgres is still not connected to it (file-backed gateway), and no third-party code has been run. Statements below about acceptance reflect the snapshot, not the current tip.

## Scope and evidence limits

This report supplements, rather than replaces, BRANCH_COMPARISON.md, IMPLEMENTATION_MATRIX.md, DEPENDENCY_MAP.md and SECURITY_FINDINGS.md already present at the audited snapshot. It is a point-in-time report, not a production-readiness certificate.

The repository was cloned and its remote branches and history inspected. Important source files were then read at the fixed snapshot through GitHub. A subsequent execution-environment outage prevented additional local tests and a commit by this reviewer. No test pass is claimed by this report. Earlier CI totals in the existing matrix are historical claims, not independently rerun or independently validated CI evidence in this review.

Files directly inspected for this supplement:

- `.github/workflows/ci.yml`
- `services/core/Cargo.toml`
- `services/core/src/main.rs`, `auth.rs`, `github.rs`, `github_registry.rs`
- `services/core/src/runtime.rs`, `capabilities.rs`, `manifest.rs`, `payments.rs`
- `services/analyzer/analyze.mjs`, `validate_drafts.py`
- `sandbox/runner.py`, `sandbox/tests/policy_test.py`
- The four existing audit reports and `docs/integrations/MERGE_LEDGER.md`

The tree and history inventory was inspected, but not every source file, migration, fixture, dependency lock entry or documentation page was read line by line. No dependency advisory scan, secret scan, Docker adversarial test, deployment test or load test was executed. Phase A must not be represented as an exhaustive independent verification on the strength of this supplement alone.

## Executive assessment

NEXUS has a substantial local sandbox-credit backend and useful static-analysis and registry foundations. It does not yet satisfy the requested acceptance criterion of taking one real GitHub project through an automatically connected, invocable capability lifecycle.

The main missing seams are concrete:

1. The Node analyzer is not called by the Rust project-analysis route.
2. The Rust route consumes an inline manifest or a local fixture. It does not fetch and analyze source.
3. Wrapper output is a suggestion, not a runnable generated adapter.
4. The capability runtime enables built-in mock handlers. The container, local and GPU adapters are refusing stubs; the GitHub Actions adapter is a real dispatch adapter (ADR-022) but only when booted with NEXUS_ACTIONS_DISPATCH=1 + a token, otherwise it is a refusing stub too.
5. The standalone Docker command builder is not connected to the core execution route. Its gates are not sufficient authorization or isolation for untrusted production workloads.

These are implementation gaps, not failures of the useful existing work. Preserve the backend, manifest validator, fixtures, CI suites, policy builder and analyzer evidence model while connecting the missing seams.

## Repository and branch inventory

`main` was `7cc95ed6df02d1ad7717d6d88393f10d6f89ff62`, the initial commit. The fetched remote refs were:

| Remote branch | Observed short head | Commits ahead of main |
|---|---|---:|
| muse/phase0-docs | aea5dc0 | 12 |
| nexus/ci-workflow | 96c8764 | 14 |
| nexus/v02-design | 1dde7af | 14 |
| nexus/v02-registry | 46b867b | 17 |
| nexus/v03-analyzer | 2a4123b | 25 |
| nexus/v03-dogfood | e026724 | 20 |
| nexus/sandbox-runner | abffbd6 | 24 |
| nexus/auto-wrapper-design | 91108e7 | 21 |
| integration/nexus-platform | a8ef5e5 | 38 |

The existing integration history contains merge commits for v02-design, v03-dogfood, sandbox-runner and auto-wrapper-design above the analyzer lineage. The integration snapshot already has the four audit reports and merge ledger. No reset or rewrite is needed. Branch counts describe this snapshot only. Tags and exhaustive per-branch added/modified/deleted-file accounting were not completed in this supplemental review.

Top-level implementation areas include `services/core`, `services/analyzer`, `sandbox`, `.github/workflows`, `docs/phase0`, `docs/phase1`, `docs/skills`, and integration documentation. Core simulation scripts are under `services/core/sim`.

## Implementation inventory and interfaces

| Area | Status for the whole requested subsystem | Entry points / dependencies | Observed behavior and integration requirement |
|---|---|---|---|
| Core API and sandbox accounting | PARTIALLY_IMPLEMENTED | `main.rs`; Axum, Tokio, SQLx/PostgreSQL | Local HTTP service with task, registry, wallet, audit and settlement routes. Historical tests exist; production operation is not verified here. |
| Authentication | IMPLEMENTED_BUT_UNVERIFIED | `auth.rs`; Ed25519, digest helpers, DB nonces | Agent signatures, organization/root bearer authentication, nonce replay guard and in-memory rate limiter exist. No new security tests run. |
| GitHub project registry | PARTIALLY_IMPLEMENTED | `github_registry.rs`, `github.rs` | Registration, branch resolution, project versions and analysis-job records exist. Fake fixtures are the default; live GitHub needs an explicit Cargo feature and runtime mode. |
| Static analyzer | PARTIALLY_IMPLEMENTED | `analyze.mjs`; Node built-ins and GitHub HTTP GETs | Text-pattern detectors, evidence paths/SHAs, wrapper suggestions and trust labels exist. Not an autonomous execution or verification engine. |
| Manifest contract | IMPLEMENTED_BUT_UNVERIFIED | `manifest.rs`; schema/contract tests | Validator checks pinned SHA, allowed fields, schema subset, runtime/permissions and entrypoints. Existing test source is not a fresh executed result. |
| Draft emission | PARTIALLY_IMPLEMENTED | `manifest.mjs`, `validate_drafts.py` | Existing draft fixtures and JSON Schema validation path exist. Shape validity does not prove adapter correctness or callable I/O. Emitter source not deeply reviewed here. |
| Generated adapters | DESIGN_ONLY | `docs/phase1/AUTO_WRAPPER_DESIGN.md` | Analyzer chooses a wrapper category. No connected generated-adapter lifecycle found in the reviewed paths. |
| Capability runtime | PARTIALLY_IMPLEMENTED | `runtime.rs`, `capabilities.rs` | Routing checks constraints and availability. Only built-in mock handlers are enabled. Other providers refuse execution. |
| Isolated runner | SECURITY_BLOCKED | `sandbox/runner.py`; Python and Docker | Dry-run command builder with restrictive Docker flags. Real untrusted execution must remain blocked until the findings below are fixed and adversarial tests run. |
| Trust/evidence | PARTIALLY_IMPLEMENTED | `github_registry.rs`; capability evidence table | Root can add evidence and raise levels after evidence exists. This is a sandbox assertion mechanism, not independent verification. |
| Orchestration | PARTIALLY_IMPLEMENTED | task routes; runtime selection | Task protocol and single-execution plumbing exist. Multi-capability planning and a real execution fallback chain are not established by this review. |
| Payment provider | SECURITY_BLOCKED for real money | `payments.rs`; configuration | Simulated provider exists. RealProviderStub refuses calls; configuration refuses activation of real payments. Preserve the lock. |
| CI | PARTIALLY_IMPLEMENTED | `.github/workflows/ci.yml` | Locked Cargo tests/build, DB-backed suites, manifest parity and draft fixture validation are configured. No run result was independently checked in this supplement. |

Statuses above apply to this supplemental review and the full subsystem scope. They do not silently replace historical test-backed statuses for narrower components. Reconcile status scope and evidence before publishing a single combined matrix.

## Dependency and configuration map

- Rust crate: `services/core`, edition 2021, `publish = false`, UNLICENSED. Dependencies include Axum 0.8, Tokio 1, SQLx 0.8/PostgreSQL, Serde, UUID, Chrono, ed25519-dalek, rand, sha2, base64, hex, async-trait and hmac. `ureq` 2.12 is optional behind `live-github`; default features are empty.
- Node analyzer uses `node:crypto`, `node:fs` and global fetch. No npm dependency installation is shown for it in CI.
- Python draft validation uses `jsonschema`. CI installs it without a version pin.
- CI uses PostgreSQL 16 and a stable Rust toolchain. Actions use mutable version tags; the Rust toolchain is not date-pinned. The analyzer job does not explicitly set up Node, although its checks require Node.
- Docker is a runtime prerequisite only for the standalone runner. A policy-string test does not establish Docker availability or kernel isolation.
- Main initializes five embedded SQL migrations. The workflow creates a fresh DB per major suite and passes the migration flag at startup. Upgrade from a nonempty prior schema was not tested here.
- Core binds only to a loopback address by a startup string check. Public exposure, TLS, proxy authentication, production keys, backup/restore and deployment hardening are not established.
- Important configuration includes database URL, root token, loopback bind, migrations flag, write/discovery limits, payment configuration, GitHub mode/fixtures, webhook secret and mock-runtime disable flag.

Observed flow:

`GitHub metadata -> project/version + analysis-job rows`

`Node static analyzer -> report -> draft manifest -> manual handoff`

`inline/local fixture manifest -> Rust validation -> capability rows -> runtime routing -> built-in mock`

`standalone sandbox policy builder -> dry-run Docker command`

These paths are not yet one connected real-project execution pipeline.

## Security findings added or corrected

### A-01: Host memory is not bounded by the runner output cap

Severity: High before enabling untrusted execution; currently gated.

`runner.py` calls `subprocess.run(..., capture_output=True, timeout=t + 5)` and slices stdout/stderr only after the child exits. The 64 KiB returned-output cap is not a cap on host-side buffering. A noisy container can cause much larger host allocation before truncation. Container memory limits do not bound the Docker client's captured output in the parent process.

Required before activation: bounded streaming capture, kill on byte budget, truncation metadata and a hostile-output regression test. Do not describe MAX_OUT as a memory bound.

### A-02: Host mount source is not confined to project staging

Severity: High before enabling untrusted execution; currently gated.

`build_command` resolves the supplied code directory and rejects colon/comma characters, but does not require a directory under an approved staging root, check symlink escapes, or reject sensitive roots. Read-only mounting protects integrity, not confidentiality. Passing a sensitive host directory could expose it at `/work`.

Required before activation: canonical staging-root containment, directory/type/ownership checks and traversal/symlink/sensitive-path tests. Never route a user-controlled host path directly to this argument.

### A-03: Execution gates are writable local assertions

Severity: Medium, release blocker for untrusted workloads.

The gate checks an enable environment variable, a nonempty OWNER_APPROVED file, and the latest negative-test log containing a success marker with a recent enough timestamp. Neither approval nor test evidence is cryptographically bound to the runner, image, project commit and policy. Timestamps and success text can be recreated by anything with write access to the gate directory.

Required: externally controlled approval record and content-addressed test evidence bound to the exact execution policy and image. This review did not create, edit or bypass any gate.

### A-04: Analyzer byte limits are post-download character truncation

Severity: Medium availability issue.

`get` reads `r.text()` in full, follows redirects, and supplies no AbortSignal timeout. `file` then slices a JavaScript string to MAX_FILE. This is not a transport byte limit; API/tree responses are not covered by that file-content slice either. A slow or oversized response can consume time or memory before the advertised cap applies.

Required: streaming byte limits, total request/body deadlines, bounded tree processing, redirect target validation and timeout/oversize tests. Current hardcoded GitHub API/raw origins reduce the direct arbitrary-URL attack surface; no arbitrary-URL SSRF exploit was demonstrated.

### A-05: License enforcement exists, but license provenance is not proved

Correction to existing SECURITY_FINDINGS item 5: `capabilities.rs::analyze_project` does enforce a permissive-license condition for public visibility, using `manifest::license_permissive`. Therefore claiming there is no registry enforcement is too broad.

Remaining gap: the manifest can be supplied inline by the caller, and the reviewed route checks the manifest license value rather than independently proving it against the pinned repository's license file. The check enforces a declared label, not established license provenance. Preserve default-private behavior and bind public-listing decisions to source evidence.

### A-06: Evidence levels are not independent proof

Severity: Medium before public trust claims.

Root-only add_evidence and set_level routes enforce stored evidence existence, but trusted root can insert records directly. `runnable` is reported from the executed label. That label should not be sold as independent real-project execution verification until the actual runner produces integrity-checked evidence bound to project version, image, adapter and result.

### A-07: Existing safety controls worth preserving

- `payments.rs` refuses real-payment activation and real-provider calls.
- The enabled capability runtime handles built-in mock operations, not repository code.
- GitHub live access is opt-in; default registry reads use fixtures.
- The runner passes argv as a list, not through shell=True, and specifies no network, non-root UID, read-only filesystem, capability drop, no-new-privileges, memory/CPU/PID limits and a read-only work mount.
- Source comments are implementation descriptions, not authenticated owner instructions. No owner authority is inferred from repository comments.

These controls reduce risk but do not erase A-01 through A-06 or prove production readiness.

## CI/test assessment and reporting corrections

The current workflow configures Cargo tests and build with --locked, then independent fresh-DB E2E/registry/capability suites and mock-disabled checks. Analyzer CI syntax-checks analyze.mjs and manifest.mjs, runs Python contract parity and validates checked-in draft fixtures. It does not regenerate drafts in that job, so the fixture validation alone cannot catch every emitter regression. The validator also counts manifest=null drafts as skipped, not failed, and does not fail solely because the glob is empty.

Sandbox policy tests are not invoked by this workflow. Docker negative tests, dependency/secret scans, formatting/lint, migration-upgrade tests and performance measurements are not shown in it. Existing test source and previously reported green runs should be retained, with actual CI links and logs attached by the integration owner.

The current IMPLEMENTATION_MATRIX has 17 data rows but its footer says IV=3, IU=1, PI=11, DO=1, MI=2, which totals 18. Counting the actual row labels gives IV=2, IU=1, PI=11, DO=1, MI=2, totaling 17; SB overlaps the sandbox row. Correct the footer or add the omitted component with evidence. Do not invent a third verified component.

## Integration order and release gates

1. Preserve the existing integration history and tests. Add this report and reconcile the four companion reports rather than replacing them.
2. Fix runner mount confinement and bounded capture before connecting it to remotely supplied workloads.
3. Add offline timeout/oversize analyzer tests, safe extraction boundaries and source-provenance checks.
4. Connect analyzer reports and version-pinned manifests to the registry through a durable job interface, without turning README text into instructions.
5. Generate one adapter for a deliberately selected, license-checked project. Test I/O contracts separately from schema shape.
6. Run the isolated adapter under controlled infrastructure with adversarial tests and content-addressed evidence. Keep real payments locked.
7. Prove the end-to-end lifecycle with a real pinned project and real structured result; then add observability, upgrade tests, concurrency/backpressure measurements and deployment checks.

This report completes the missing audit document as a supplement. It does not assert that Phase A's exhaustive file review, all subsequent engineering phases, or the final product acceptance criterion is complete.
