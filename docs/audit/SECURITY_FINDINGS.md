# Security findings (static review, 2026-12-01)

1. [Info] No process spawn in services/core/src (verified by grep in the earlier audit); the analyzer performs HTTPS GET only and never writes project code.
2. [Medium, FIXED] sandbox/OWNER_APPROVED gate accepted any non-empty file; it did not bind the approval to a commit hash. Fix planned: verify hash and an external approval record. Fixed; the code path and its tests are recorded under 13.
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
13. [High, FIXED] OWNER_APPROVED / approval gates are not bound to a commit SHA (finding 2). The gate now accepts only a 40-hex commit sha that appears literally in sandbox/OWNER_APPROVED: sandbox/runner.py `_approved_shas()` keeps only lines whose token matches `^[0-9a-f]{40}$` after stripping comments, and `_check_gates()` refuses a missing list, a free-text file, an unlisted sha, a short sha and a missing sha. sandbox/run_third_party.py:15 applies the same check before it builds any docker command. Tests: sandbox/tests/policy_test.py "free-text OWNER_APPROVED (no sha) approves nothing", "listed sha passes the approval gate", "a different sha is refused", "no sha is refused", "short sha refused". Real runs stay disabled (no Docker host, empty image allowlist).
    Note: `require_approval="image"` (ADR-025) does not consult OWNER_APPROVED at all; the approval surface there is the digest pinned in sandbox/images.allowlist. Any line added to that file is an authorization to execute code and needs human review.
14. [Info] The Actions runner (services/gateway/runtime_actions.mjs) pushes a temporary branch cap/<id> to the owner's repo; the workflow has contents:read only and no NEXUS secrets (the job token is read-only and used for API rate limits). Branches are deleted after each run.
