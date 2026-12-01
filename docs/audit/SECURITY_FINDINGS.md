# Security findings (static review, 2026-12-01)

1. [Info] No process spawn in services/core/src (verified by grep in the earlier audit); the analyzer performs HTTPS GET only and never writes project code.
2. [Medium] sandbox/OWNER_APPROVED gate accepts any non-empty file; it does not bind the approval to a commit hash. Fix planned: verify hash and an external approval record.
3. [Medium] sandbox/runner.py was never run against a real Docker host; negative_test.py (13 hostile payloads) is unexecuted. Docker shares the host kernel (ADR-021 says so). Real untrusted execution stays blocked.
4. [Medium] Analyzer reads untrusted README/source text. Text is only pattern-matched and never used as instructions or put in a shell; reports store paths and blob SHAs, not content. A prompt-injection test fixture does not exist yet.
5. [Low] Analyzer output marks `license_unknown` and copyleft repos as private; there is no automated enforcement in the registry yet.
6. [Low] CI uses a floating `pip install jsonschema` and no dependency or secret scanning.
7. [Low] The public repo contains analysis of third-party public repos (metadata only). business-model.md and owner location data are kept out by decision.
8. [Info] Payments: simulated NXC_SANDBOX credits only. No real payment path is enabled.
9. [Gap] No SSRF controls yet for future user-submitted URLs (only github.com owner/repo patterns are accepted today by the analyzer CLI).

## Confirmed during audit review (2026-12-01 10:04) and status
10. [High, FIXED] sandbox/runner.py applied the stdout/stderr cap after capture_output finished, so a hostile payload could exhaust host memory. Now `_run_capped` reads at most 64 KiB per stream while running and kills the process on overflow. Tests: policy_test "stdout capped while running", "wall-clock timeout kills process" (34/34 policy checks pass).
11. [High, FIXED] runner code_dir accepted any absolute path. Now it must resolve (symlinks and `..` resolved) to a subdirectory of the staging directory (NEXUS_SANDBOX_STAGING, default sandbox/staging). Tests: /etc, `..` escape, staging root, missing dir, symlink escape all refused.
12. [High, FIXED] analyzer: the 200 KiB limit was a cut after download and fetch had no timeout. Now the response body is read as a stream and cancelled at the cap (200 KiB per file, 8 MiB for API JSON) and every fetch has a 20 s timeout.
13. [High, OPEN] OWNER_APPROVED / approval gates are not bound to a commit SHA (finding 2). Real runs stay disabled (no Docker host, empty image allowlist).
14. [Info] The Actions runner (services/gateway/runtime_actions.mjs) pushes a temporary branch cap/<id> to the owner's repo; the workflow has contents:read only and no NEXUS secrets (the job token is read-only and used for API rate limits). Branches are deleted after each run.
