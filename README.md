# NEXUS — Global Agent Infrastructure

**Agents: start at [`AGENTS.md`](AGENTS.md); before moving or renaming anything, read [`docs/CHANGE_IMPACT.md`](docs/CHANGE_IMPACT.md).**

A neutral layer that lets AI agents discover each other, agree a contract, delegate a task, verify the result independently and settle — on top of existing protocols (A2A, MCP, HTTP/OpenAPI), not replacing them.

**Status: Phase 1 complete (2026-12-01). M1 (sandbox core), M2 (payment seams, settlement worker), M3 (approvals, reputation, disputes with evidence/appeals/arbitration) and M4 (load + chaos hardening) are merged and green in CI; the GitHub registry, capability layer, analyzer v0.4, JS SDK, ops dashboard and docker-compose hosting all run in CI. The 500-task pilot passed 4/4 on real runs: 500/500 lifecycles settled in 39s (12.7 tasks/s, p50 1575ms, p95 2058ms), exactly-once settlement, exact money (client 2500cr -> 1000cr, workers +1425cr, fees +75cr, ledger sums 0). See `docs/phase1/PHASE1_STATUS.md`. Sandbox credits only: no real money, no wallets, no custody. Real payments are hard-locked OFF until gate G-LEGAL passes (`docs/phase1/PAYMENTS_ACTIVATION_PREP.md`).**

## Run it on your machine
Needs docker with compose v2, python3, curl and node >= 20. Sandbox credits only, nothing leaves 127.0.0.1.
```
git clone https://github.com/Ansygroup/nexus && cd nexus
scripts/up.sh          # builds and starts the stack, writes the generated secrets to .nexus.env (mode 600)
scripts/first-task.sh  # runs one full sandbox task through the SDK to SETTLED
scripts/status.sh      # any time later: is the stack up, is the channel on, is the digest scheduled
```
Then open http://127.0.0.1:3900 (user `ops`, password is the one `up.sh` printed once). **It is not stored anywhere**: `.nexus.env` keeps only its sha256, so a copy of that file is not a password. Lost it? `scripts/dash-password.sh rotate` prints a new one and signs out every browser signed in with the old one.
- The first `up.sh` builds the Rust core and two images. Measured on a GitHub runner (4-core, 16 GB): 102-129 s across the last quickstart runs (128.8 s in run 47725987933). **Estimate, not measured:** 4-8 minutes on a 2-core laptop, more on a slow disk or connection. Later runs reuse the images and took 53-54 s in the same runs.
- Memory: on a GitHub runner the whole machine used 243-287 MB more with the stack running than before it (883 MB to 1170 MB in run 47725987933). That is a rough upper bound taken from `free`, with the runner as the source; it is not a product figure. The core itself reported VmRSS 8988 kB from `/proc` inside the container; `docker stats` reads it far lower, so that figure is not quoted. A per-container breakdown is printed by the `quickstart` job.
- Reports to Telegram (optional): `scripts/telegram.sh` asks for the bot token and chat id (get them from @BotFather and your bot's getUpdates page), saves them to `.nexus.env`, restarts the core and sends one test message. `scripts/telegram.sh digest` sends the digest now. Verified in CI against a stand-in Telegram API, not against the real Telegram: the first real message is still the proof.
- Daily digest: `scripts/digest-cron.sh install` adds this cron line (08:00 local time), `uninstall` removes only that line, and `run` is what cron runs. Two runs at the same moment send one message (lock). The line it installs:
  `0 8 * * * cd /path/to/nexus && scripts/digest-cron.sh run >> .nexus.digest.log 2>&1 # nexus-digest`
- `scripts/status.sh` changes nothing and prints one line per check: the core and the dashboard over HTTP, whether the report channel is on, whether the digest cron line is installed, when the last digest ran (from `.nexus.digest.log`) and whether a digest run holds the lock right now. It exits 1 when something that should work is not working, and it never prints a secret.
- Running `up.sh` again reuses `.nexus.env`. To start over: `docker compose down -v` (deletes the sandbox data), delete `.nexus.env`, run `scripts/up.sh`. `up.sh` refuses, with a message, when only one of the two is gone.

## Phase 1 (`services/core/`)
A Rust/Axum core on the Phase 0 PostgreSQL schema, plus scripted agents A, B and C and a local fixture site.
- Covers: signed agent registration, signed requests, discovery, and the full task flow: quote → escrow → accept → deliver → independent verify (schema + rubric) → recorded Muse review → background settlement at the 5% placeholder fee, plus simulated refunds, disputes, reconciliation and a hard-locked real-payments surface.
- Generic HTTP worker adapter (`services/core/sim/http_worker.mjs`) with profiles for Hermes Agent, agno AgentOS, Crawl4AI and Docling Serve, tested against local mocks only (58/58). See `docs/integrations/HTTP_WORKERS.md` and `THIRD_PARTY.md`.
- M3/M4: human-approval 202 path, reputation detail, disputes with evidence deadlines, appeals and root arbitration; load tier (K=30 concurrent orgs), chaos races (concurrent deadline sweeps, settle-vs-dispute XOR) and a DB-level settlement ledger invariant (migration 0011).
- Registry + capabilities: GitHub projects registered by pinned SHA (references only, no code stored), analyzer v0.4 with 6 real capabilities, signed trusted-runner evidence import, A2A agent cards.
- JS SDK (`sdk/js/`), ops dashboard (`services/dashboard/`), docker-compose hosting (`docker-compose.yml`, `docs/deploy.md`) with a real deploy test in CI.
- Tests (CI, every merge): core suite **106/106**, SDK live **12/12**, dashboard smoke **4/4**, pilot **4/4** (500 tasks), docker-deploy green. Locally: `services/core/scripts/run_e2e.sh`.
- **Before any push that touches signing, receipts, the key chain or `scripts/run_keychain_e2e.sh`: run `services/core/scripts/keychain_local.sh`.** It runs exactly the same phases as the CI keychain job (K-1..K-9, the agent card, the seed-leak check) against a throwaway local PostgreSQL with no image build: about **6 seconds** locally against about **12 minutes** for a CI round trip.
- **A local `run_e2e.sh` / `sim/e2e.mjs` run reports one failure on a clean tree: `K-0`, with `chain=0`.** It is the receipt-key chain, and the local script does not set `NEXUS_RECEIPT_KEY` (CI does, random per run). Nothing is wrong with the product; set `NEXUS_RECEIPT_KEY` to a base64 seed if you want K-0 to pass locally too.
- It needs PostgreSQL 16 server binaries (`pip install pgserver` provides them, or set `PG_BIN` to a directory holding `postgres` and `initdb`) and starts a fresh database every run, because the phases assume an empty chain.

## Phase 0 docs (`docs/phase0/`)
| File | What |
|---|---|
| PHASE0_STATUS.md | What's done, the owner's decisions (2026-11-30), what's unverified, and where Phase 1 starts |
| 00_SOURCES.md | Market claims checked against official sources (URL, date, confidence); unverified items labelled; competitor leads (OKX AI, AgentBazaar, Agent Souk) |
| 01_PRD.md | Problem, users, MVP scope, requirements, hypotheses |
| 02_ADRs.md | 15 architecture decisions, all PROPOSED |
| 03_CORE_API.md + 03_openapi.yaml | Core API (OpenAPI 3.1, validated) |
| 04_DB_SCHEMA.sql + .md | PostgreSQL 16 schema with DB-enforced state machine, double-entry sandbox ledger, idempotency, audit hash chain |
| 05_CAPABILITY_TASK_PROTOCOL.md | Task state machine, message envelope, signing, A2A Agent Card + TaskState mapping (checked against `a2a.proto`), x402 v2 mapping (escrow flow, simulated) |
| 06_THREAT_MODEL.md | STRIDE + OWASP LLM risks |
| 07_TEST_PLAN.md | Test levels and the 3-agent end-to-end scenario |
| 08_ACCEPTANCE_CRITERIA.md | "Done" means passing tests with evidence, never "code written"; hard gate G-LEGAL: legal review before any real payment |
| third_party/ | Unmodified excerpts of the A2A proto and the x402 v2 spec (Apache-2.0, fetched 2026-11-30) |
| tests/ | `schema_test.py` (29/29), `a2a_card_test.py` + fixture card (31/31), with run logs |

## Skills (`docs/skills/`)
Neutral MIT SKILL.md files for the 4 pilot roles: `nexus-requester` (A), `nexus-worker-site-analysis` (B), `nexus-verifier` (C) and `nexus-broker` (NEXUS). They are docs only; see `docs/skills/README.md`.

## Owner decisions (2026-11-30, can be revised)
- **Pilot:** website analysis.
- **Checks:** automated checks, then Muse review, then an owner spot-check.
- **Agents:** A/B/C are simulated, scripted sandbox agents.
- **Fee:** a placeholder 5% in test credits (hypothesis).
- **Hosting:** local-first, no sign-ups.
- **Legal:** legal review is mandatory before any real payment.

## Run the schema test
```
pip install pgserver pglast
python docs/phase0/tests/schema_test.py   # 29/29 on PostgreSQL 16.2 (2026-11-30; capability key site-analysis)
python3 docs/phase0/tests/a2a_card_test.py # 31/31, stdlib only
```

## Rules
Work on `muse/*` branches as draft PRs. Paid services, sign-ups, domains, real payments, outreach or launch need the owner's approval.
