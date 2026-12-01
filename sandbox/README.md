# NEXUS sandbox runner (ADR-021)

Foundation only. No third-party code has been run.

## Use (dry-run, prints the docker command)
    python sandbox/runner.py 'IMAGE@sha256:<digest>' ./code python3 main.py

## Tests
    python sandbox/tests/policy_test.py          # no Docker, must print ALL POLICY TESTS PASSED
    python sandbox/tests/negative_test.py IMAGE@sha256:<digest>   # needs Docker, writes tests/logs/

## Open steps before any real run
1. Safe Docker host (not the owner's PC, no secrets on it). Prefer rootless Docker or gVisor.
2. Add a verified image digest to `images.allowlist`.
3. Run negative_test.py and commit the passing log.
4. Owner creates `sandbox/OWNER_APPROVED` (contains the approved commit hash) and sets `NEXUS_SANDBOX_ENABLE=1`.

Approval binding (2026-12-01): `sandbox/OWNER_APPROVED` must list the exact 40-hex commit sha of the code to run (one per line, `#` comments allowed) and `run(..., commit_sha=...)` must pass it. A file that merely exists, or a different sha, approves nothing. Source commit change = new approval needed.
