# NEXUS v0.3 Intelligence Engine: reference analyzer

`analyze.mjs owner/repo [ref]` turns a GitHub reference into an analysis report. Static analysis only.

Rules (owner, 2026-12-01): works in place through the GitHub API (HTTPS GET only); stores references and the pinned commit SHA, never code; never clones, installs, builds, tests or runs anything. The report records evidence as path + blob SHA, not file contents. Files are read in memory with caps (40 files, 200 KiB each).

Trust per finding: `claimed` (README text) < `detected` (manifest/code analysis). `tested` and `executed` are always 0 here; they need CI test evidence or an isolated run (v0.6).

Detects: languages, dependencies (npm, pypi, crates, go), frameworks, architecture (container, CI, tests, OpenAPI, monorepo), capabilities (cli, http_service, mcp, library), runtime hints (GPU deps), security flags (install scripts, pipe-to-shell, root user, pull_request_target, committed .env, secrets names), license.

`results/` holds the reports for the first 10 repos (2026-12-01). Not yet done: write the report into the registry (analysis_jobs worker in Rust), emit a manifest that passes `src/manifest.rs`, read packages deeper than 3 levels, parse OpenAPI/MCP tool lists for real input/output schemas.
