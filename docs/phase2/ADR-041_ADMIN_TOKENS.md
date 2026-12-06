# ADR-041 — Scoped admin tokens instead of one static root token

Status: accepted, 2026-12-05. Sandbox only; real payments stay hard-locked (G-LEGAL).

## Context

`services/core/src/auth.rs` compared every admin call against one value: `NEXUS_ROOT_TOKEN`, hashed at
startup into `root_token_sha`. One string opened the registry, settlement, the approvals queue, the
capability layer and the dashboard's task list (`tasks.rs:130`). Three consequences:

1. **No least privilege.** A script that only needs to read the task list carries a credential that can
   also mint orgs and settle tasks.
2. **No individual revocation.** Rotating the one token logs everyone out at once, and nothing records
   who used it, so a leaked token cannot be traced to a caller.
3. **No expiry.** The value lives until someone remembers to change it.

## Decision

Admin auth accepts two things: the env `NEXUS_ROOT_TOKEN` (unchanged, carrying every scope), and a row
in `admin_tokens` (migration `0015_admin_tokens.sql`) that carries the scope the route needs.

`auth::require_admin(&st, &h, "scope")` replaces `require_root` at every admin call site:

| scope | routes |
|---|---|
| `registry:write` | sandbox orgs and credits, agents, policies, delegations, the GitHub registry |
| `settlement:write` | settlement, disputes and their evidence |
| `approvals:decide` | the human-approval queue |
| `capabilities:write` | the capability layer's admin actions |
| `read` | the dashboard's task list |
| `tokens:admin` | minting, listing and revoking admin tokens |

`POST /v1/admin/tokens` returns the plaintext once and stores only its sha256; `GET` lists metadata;
`DELETE /v1/admin/tokens/{id}` revokes. A revoked, expired and unknown token all get the same 401, so the
endpoint never confirms that a token existed. `last_used_at` advances on use.

## The part this ADR does not fix, and says so

**The env root token still carries every scope.** While it is set in a deployment, scoped tokens buy
less than they look like they buy: one all-powerful credential sits beside them, and whoever holds it is
not constrained, not individually revocable and does not expire.

It stays for now because the dashboard, the compose stack, the SDK examples and the CI suites all use
it, and removing it in the same change would mean rewriting all of them at once. The retirement order:

1. ~~Mint a `read` token for the dashboard and a `tokens:admin` token for the operator; switch the
   dashboard to its scoped token.~~ **Done 2026-12-06.** The dashboard reads `NEXUS_DASHBOARD_TOKEN`
   (a minted `read` token) and falls back to the root token with a log line until step 4. The
   `docker-deploy` CI job mints a `read` token, proves it is refused (403) on a write route,
   recreates the dashboard on it, and checks the task list still answers.
2. Switch the CI suites and the SDK examples to minted tokens. **Partly done 2026-12-06.** The JS SDK
   takes `adminToken` and `live_e2e.mjs` passes `NEXUS_ADMIN_TOKEN` (#148). `sim/e2e.mjs` now mints its
   own `e2e-suite-ops` (five scopes, no `tokens:admin`) and `e2e-suite-mint` (`tokens:admin` only) at
   start and runs every admin call on them; the root token is used once, to mint, and check `ADM-2`
   fails the run if the ops token is the root value or can mint. That migration exposed one handler
   still keyed on the root token itself: `POST /v1/tasks/{id}/cancel` used `auth::is_root`, so a minted
   token could not cancel and refund another org's task. It now takes the `settlement:write` scope (the
   root token still passes), and the audit row records `human` for the root token and `system` for a
   minted one. The other `sim/*` suites have since moved the same way: each one calls
   `mintSuiteTokens()` at start and runs its admin calls on the minted ops token, so a suite only ever
   uses the root token to mint (18 files). CI keeps `NEXUS_ALLOW_ROOT_TOKEN=1` on purpose: the core job
   drops and recreates the database between suite groups, which would invalidate any minted token, so the
   dev root token is the one credential that survives a reset. No deployment path does that.
3. Make `NEXUS_ROOT_TOKEN` optional, and refuse to start with it set unless `NEXUS_ALLOW_ROOT_TOKEN` is
   explicitly on (local dev only). **Done 2026-12-06.** `root_token_sha` is `Option<String>` and `is_root`
   is false without it; the core panics at startup if the root token is set without the allow flag. The
   first admin token in a deployment comes from `nexus-core mint-admin-token`, a subcommand with no HTTP
   route that writes to `admin_tokens` over `NEXUS_DB_URL`, applies the migration ledger first, prints the
   value once, and refuses to mint while a live admin token exists unless `--force` (which is logged and
   recorded in `created_by`). The job surface takes `NEXUS_CORE_TOKEN` (minted: `registry:write`, `read`,
   `capabilities:write`) plus its own `NEXUS_JOBS_TOKEN`, and compose no longer passes a root token to any
   service.
4. Remove the fallback entirely, leaving only `admin_tokens`. **Done 2026-12-06.** The dashboard reads
   `NEXUS_DASHBOARD_TOKEN` and nothing else; without it the process exits with an error, the compose
   service no longer receives `NEXUS_ROOT_TOKEN`, and the `docker-deploy` job proves both: the image
   refuses to start without the token, it contains no fallback line, the dashboard container has no
   root token in its environment, and the full stack boots and serves on the minted `read` token.

All four steps are done. A deployment holds no root credential: the core has none, and the dashboard, the
job surface and CI each hold a minted token with the scopes they need. The only way to create the first one
is a local subcommand that already requires the database credential.

## Final state (2026-12-06)

All four steps are done and the CI proves each one:

| Where | Credential | Evidence |
|---|---|---|
| core | none (root token local-dev only, behind `NEXUS_ALLOW_ROOT_TOKEN=1`) | `docker-deploy`: no service receives `NEXUS_ROOT_TOKEN` |
| dashboard | minted `read` token; exits without it | `docker-deploy`: refuses to start without the token, no fallback line, no root token in the container |
| job surface | minted `registry:write`+`read`+`capabilities:write` token, plus its own random bearer | `docker-deploy` boots it on both |
| first token in a deployment | `nexus-core mint-admin-token`, a local subcommand with no HTTP route | `docker-deploy` bootstraps with it and proves a second mint is refused without `--force` |
| CI suites | minted tokens for the admin calls; the dev root token only mints | `sim/e2e.mjs` ADM-2 plus `mintSuiteTokens()` in 18 suites |

What is left on purpose: the CI core job keeps `NEXUS_ALLOW_ROOT_TOKEN=1` because it drops and recreates
the database between suite groups, which invalidates any minted token. No deployment path resets its
database under a live credential.

## Consequences

- A leaked scoped token is revocable on its own and dies at its expiry (default 90 days, max 3650).
- Minting needs `tokens:admin`, so a scoped token cannot widen the set.
- The list is metadata only: a value cannot be read back, so a lost token is replaced, not recovered.
- One extra query per admin request (`UPDATE ... RETURNING scopes`), which also records last use.
