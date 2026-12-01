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
