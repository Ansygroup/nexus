# Evidence: first real capability (repo.analyze), 2026-12-01
`repo-analyze-e2e-2026-12-01.json` is the output of `services/gateway/tests/e2e_repo_analyze.mjs` (13/13 checks). Command:
`PIN=<commit> NEXUS_GH_TOKEN_FILE=<token file> node services/gateway/tests/e2e_repo_analyze.mjs OUTDIR`
It runs for real: a commit (parent = PIN) is pushed as branch `cap/<execution-id>`, the `capability-run` workflow executes `services/analyzer/capability-entry.mjs` on a GitHub-hosted runner without secrets, the result artifact is downloaded, validated against the output schema, logged, and the branch is deleted.
Limits: owner's own project only; the runner is GitHub-hosted (isolated per job, no NEXUS secrets); registry is file-backed JSON, not yet the Rust/Postgres registry; the token is needed only by the gateway to create the branch and read the run.
