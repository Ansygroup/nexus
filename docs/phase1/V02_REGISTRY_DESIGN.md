# NEXUS v0.2 design: Core Foundation + GitHub Project Registry (draft, 2026-12-01)

Builds on M1/M2 (nexus-core, Axum + SQLx + PostgreSQL). Nothing tested is removed. Owner decisions (2026-12-01) are the master plan.

## Product definition of done (owner, 2026-12-01)
Task in, finished result out. A client sends a task to NEXUS; NEXUS discovers suitable project-agents, coordinates them, and returns the finished result. The client never searches for a project, clones it, or wires it into Claude Code or another tool. v0.2 to v0.3 deliver the registry and capability manifests that make this possible; v0.5 to v0.8 deliver orchestration, isolated execution, and the marketplace. Every milestone is judged against this end state.

## Principles (owner directives)
1. **GitHub is the nucleus.** Projects live in the owner's GitHub (and public repos he points at). NEXUS works with repos in place through the GitHub API.
2. **No code storage.** The registry stores references and pinned SHAs only: owner/repo, ref, commit SHA, tree SHA, file path + blob SHA for files that analysis reads, and derived metadata. No clones, no mirrors, no tarballs persisted. Analysis reads files through the API into memory, derives facts, discards content. (Short-lived in-memory buffers only; size caps per file.)
3. **Never run a project's code on add.** Registration and analysis perform no clone-and-execute, no install, no build, no test, no hook. No process spawn path exists in analysis (negative test: registration + analysis spawn zero child processes; enforced by a code-level check and a CI grep gate).
4. **Projects are agents.** Each registered project version can become an agent with a capability manifest. A client task goes to discovery; NEXUS selects suitable agents and coordinates them. Execution is a later phase (v0.5/v0.6, isolated containers); v0.2 only registers and prepares.
5. **API-first.** Every operation is an HTTP endpoint in the OpenAPI file before UI.
6. **Trust levels** on every capability: `claimed` (README/docs only) < `code_analyzed` < `test_proven` < `run_verified` (ran successfully in isolation). Marketplace shows only capabilities that reach the level a listing requires. README alone is never trusted.

## Data model (migration 0004 draft)
- `tenants(id, name, created_at)`; `organizations.tenant_id` (existing orgs map to a default tenant so M1/M2 tests keep passing). All new tables carry `tenant_id`; list endpoints are tenant-scoped.
- `projects(id, tenant_id, provider='github', owner, repo, repo_id bigint, default_branch, visibility, html_url, status, created_at)`; unique (tenant_id, provider, repo_id).
- `project_versions(id, project_id, ref_kind, ref_name, commit_sha, tree_sha, resolved_at, state)`; unique (project_id, commit_sha). Pin = branch resolved to SHA at registration time. Later analysis always uses the SHA, never the moving branch.
- `project_agents(project_id, agent_id)`: link to the existing agents registry once a manifest exists (project-as-agent).
- `analysis_outbox(id, tenant_id, project_version_id, kind, status, attempts, available_at, created_at)`: transactional outbox row written in the same transaction as the version; workers claim with SKIP LOCKED (same pattern as the settlement worker).
- `capability_manifests` (v0.3): `project_version_id, capability, trust_level, evidence jsonb` (file path + blob SHA + line ranges, not code).
- No column holds file contents. A CI check scans migrations for blob/bytea/text columns named content/code/source.

## API (OpenAPI additions)
- `POST /v1/projects` {github_url or owner/repo, ref?} -> resolves default branch, pins SHA, creates project + version + outbox row. 202.
- `GET /v1/projects`, `GET /v1/projects/{id}`, `GET /v1/projects/{id}/versions` (tenant-scoped).
- `POST /v1/projects/{id}/versions` {ref} -> new pin.
- `GET /v1/projects/{id}/versions/{vid}/analysis` (v0.3).
- GitHub access: read-only token from environment/vault, never logged, never returned; unauthenticated for public repos with rate-limit handling; webhook-free in v0.2.

## Discovery pipeline (v0.2 prepares, v0.3 analyzes)
registered -> pinned -> outbox -> (v0.3) analysis worker: file tree via API, manifests/lockfiles, README, CI files, Dockerfiles, license; produce capability manifest with trust levels. Runs without executing anything.

## Tests
- Rust unit: URL parsing, SHA pinning, tenant scoping, no-code-column guard.
- E2E (CI): register public repo from a recorded GitHub API fixture (no network in tests), pin SHA, list as tenant A/B (isolation), duplicate register idempotent, outbox row created in the same transaction, no child process spawned, invalid/private repo rejected cleanly.
- Smoke test script + Docker Compose (nexus-core + postgres) later in v0.2.
