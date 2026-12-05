# NEXUS — generic HTTP worker adapter (Phase 1, 2026-11-30)

**Real services were NOT run. Every test ran against local mocks only.** Nothing was installed, no account was created and no API key was used. All value is `NXC_SANDBOX` test credits, and real payments stay hard-locked OFF (G-LEGAL). **Any real run later happens in an isolated container with NO marketplace keys**: no NEXUS root, org or agent tokens and no payment credentials. The only credential in that container is the one for the worker service itself.

## What it is
There is one adapter, `services/core/sim/http_worker.mjs` (class `HttpWorker`), with thin per-service profiles. It takes an **accepted** NEXUS task, calls the configured HTTP service, builds a deliverable and submits it through the normal flow: submit → independent verifier C (schema + rubric + evidence re-hash) → recorded Muse review → background settlement worker (5% placeholder fee in test credits).

Each profile runs as its own sandbox worker agent with its own Ed25519 key: `hermes-worker`, `agno-worker`, `crawl4ai-worker` and `docling-worker`. They register like the scripted agents.

### Rules the adapter enforces
- **Config from env per profile.** The base URL must be local (`127.0.0.1`/`localhost`) in the sandbox. The key travels only in the auth header. It is a non-enumerable property, so it is never logged, serialised or stored by the mocks (HW-*-10, HW-ALL-INV).
- **Per-call timeout** (default 20 s).
- **Bounded retry** with exponential backoff: at most 2 retries (hard max 4), and only on timeouts, network errors, 429 and 5xx. 401/403 and other 4xx are never retried.
- **`Idempotency-Key` per task attempt** (`nexus-<task>-a<attempt>`, plus `-p<i>` per page for page converters). The same key is sent on every retry. The NEXUS deliverable submit uses its own key derived from it. Re-running the same attempt re-sends the identical deliverable, so NEXUS replays it and nothing is submitted twice (HW-*-7).
- **Response size cap** (default 256 KiB, streamed). Anything bigger fails with `oversized_response`.
- **Only the task text is sent.** That is the capability, the local target URL, the page list and the requested sections (`taskText()`). Page converters get only the page URL. No org, agent, wallet, ledger, budget or user data is sent. Tests assert the exact body each mock received (HW-*-2).
- **Clean failure.** Auth rejected, timeout, malformed, empty or oversized response, or a non-local target → `{ok:false, code}`. **Nothing is submitted and nothing pays.** The task stays RUNNING until the requester cancels or the deadline sweep refunds the escrow (tested: cancel → REFUNDED, worker paid 0).
- **The worker never verifies its own work.** There is no verify path in the adapter, and the API refuses a self-verification with 403 `SELF_VERIFICATION` (HW-*-8).
- **Non-local targets** are rejected before any call (`target_not_local`, HW-*-9). This is the GR-5 rule, and it applies to crawl4ai and docling as well as the LLM profiles.

## Profiles

### 1. `hermes`: Hermes Agent by Nous Research
- **Source:** https://github.com/NousResearch/hermes-agent. Only the NousResearch repo counts; look-alike mirrors are ignored. Site: https://hermes-agent.nousresearch.com/open-source-ai-agent. API server docs: https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server. Programmatic integration (ACP over stdio, MCP): https://hermes-agent.nousresearch.com/docs/developer-guide/programmatic-integration. The latest release seen (relayed by main) is v0.23.5 (2026-11-27).
- **Licence:** MIT, Copyright 2025 Nous Research. Credit to Nous Research.
- **Call:** `POST {HERMES_BASE_URL}/v1/chat/completions`, `Authorization: Bearer $HERMES_API_KEY`, body `{"model":"hermes-agent","messages":[{"role":"user","content":<task text>}]}`. The adapter reads `choices[0].message.content` and expects a JSON report (`performance`, `seo`, `accessibility` → `findings[{id, summary, evidence_refs}]`).
- **Env:** `HERMES_BASE_URL` (default `http://127.0.0.1:8642`), `HERMES_API_KEY`.
- **How an operator would connect a real Hermes host** (not done here):
  1. Install Hermes on an isolated host or container yourself. Its installer is `curl | bash`, which we did not run.
  2. Set `API_SERVER_ENABLED=true` and `API_SERVER_KEY=<key>` in `~/.hermes/.env` and configure an LLM provider.
  3. Run `hermes gateway`. It listens on `http://127.0.0.1:8642/v1`.
  4. Give the NEXUS worker `HERMES_BASE_URL` and `HERMES_API_KEY`.
- **Not used yet:** `/v1/responses` and `/v1/runs`, even though both support `Idempotency-Key`. ACP and MCP are not used either.
- **Cost:** Hermes itself is free. You pay the configured LLM provider's API, or the optional paid Nous Portal. **The cost is unknown until the owner picks a provider.**

### 2. `agno`: agno AgentOS
- **Source:** https://docs.agno.com/agent-os/using-the-api and https://docs.agno.com/tutorials/product-agents/serve-as-an-api. **Licence:** Apache-2.0 (https://github.com/agno-agi/agno/blob/HEAD/LICENSE). Credit to the agno authors.
- **Call:** `POST {AGNO_BASE_URL}/agents/{AGNO_AGENT_ID}/runs`, multipart form `message` (task text), `user_id` (fixed constant `nexus-worker`, not a person), `session_id` (the attempt's idempotency key). `Authorization: Bearer $AGNO_OS_SECURITY_KEY` (OS_SECURITY_KEY). The response is `{run_id, session_id, user_id, agent_id, status:"COMPLETED", content}`. `content` must be a JSON report.
- Multipart encoding turns newlines in `message` into CRLF (HTML form rules). The test compares the message with the line endings restored.

### 3. `crawl4ai`: Crawl4AI docker server
- **Source:** `deploy/docker/server.py` and `schemas.py` in https://github.com/unclecode/crawl4ai. **Licence:** Apache-2.0. Credit to unclecode / the Crawl4AI authors.
- **Call:** `POST {CRAWL4AI_BASE_URL}/md` once per local page, body `{"url": <page>}`, `Authorization: Bearer $CRAWL4AI_API_TOKEN`. The default port is 11235. The adapter builds a measured report from the Markdown: length, top-level heading present, images without alt text. Each finding cites its page.
- `POST /crawl` with `{urls, browser_config, crawler_config}` exists but **is not used yet**.

### 4. `docling`: Docling Serve
- **Source:** https://docling.org/serve/ and `docs/usage.md` in docling-serve. **Licence:** MIT, Copyright 2024 IBM. Credit to IBM / the Docling project.
- **Call:** `POST {DOCLING_BASE_URL}/v1/convert/source` once per HTML page, body `{"sources":[{"kind":"http","url":<page>}],"options":{"to_formats":["md"],"do_ocr":false}}`. The default port is 5001. The report is built from the Markdown the same way as crawl4ai.

## UNCONFIRMED fields (from docs snippets relayed by main; not checked against a running service)
| Profile | Field | Status |
|---|---|---|
| hermes | Output beyond the OpenAI-compatible contract: whether Hermes returns a clean JSON report when asked, plus its tool use and latency | UNCONFIRMED (needs a Hermes host + an LLM provider key) |
| agno | Default port `7777` used as the adapter default | UNCONFIRMED — not in the snippet |
| agno | Type of `content` (string vs object; the adapter accepts both) and the other `status` values | UNCONFIRMED — from docs snippet |
| agno | Whether other form fields (e.g. `stream`) are needed for a non-streaming JSON reply | UNCONFIRMED — not sent |
| crawl4ai | `/md` body field name `url` (and the optional filter fields) | UNCONFIRMED — from docs snippet |
| crawl4ai | `/md` response fields `markdown` (string) and `success` | UNCONFIRMED — from docs snippet |
| crawl4ai | `/crawl` response shape | UNCONFIRMED — not used |
| docling | Response fields `document.md_content` and `status` (`success`) | UNCONFIRMED — from docs snippet |
| docling | Auth header (`X-Api-Key` is used by the adapter and mock; the server may run without auth) | UNCONFIRMED — not in the snippet |

The mocks (`sim/mocks/http_worker_mocks.mjs`) implement exactly these assumed shapes. If a real service differs, only that profile's `requests()`/`parse()` needs to change.

## Tests (local, preliminary: VM /dev/null not a device)
`E2E_SUITE=http_workers scripts/run_e2e.sh` → `sim/http_workers_e2e.mjs`. **58/58 PASS: hermes 14/14, agno 14/14, crawl4ai 14/14, docling 14/14, global 2/2.** Log: `docs/evidence/logs/core/http_workers_2026-11-30.log`.

Per profile:
1. happy path → C pass → Muse review → settled (worker +2.85 test credits);
2. exact body received = task text only;
3. wrong key → 401 handled (clean fail), with no retry (3b);
4. timeout → clean fail, after 3 tries with one Idempotency-Key (4b);
5. malformed JSON, and 5b empty content → clean fail;
6. oversized → capped, clean fail;
7. timeout once, then ok, and a re-run → no double submit; 7b settles exactly once;
8. self-verification refused;
9. non-local target / non-local base URL refused;
10. key never logged or serialised.

Global: REAL_PAYMENTS still refused (status, config API, real-currency intent, `NEXUS_REAL_PAYMENTS=true` → exit 3); ledger sums to 0; no key in any log.

Negative control: a planted extra body field plus a disabled size cap → 5 checks failed (HW-HERMES-2, HW-*-6), then reverted. Log: `docs/evidence/logs/core/negative_control_http_workers_2026-11-30.log`.

## Not verified
- Real behaviour and output format of Hermes Agent, agno AgentOS, Crawl4AI and Docling Serve. Only the documented request/response contracts were mimicked.
- The real auth error bodies, rate limits and timeouts of each service.
- Cost: Hermes and agno need an LLM provider (unknown until the owner picks one). Crawl4AI and Docling are self-hosted (compute cost only, not measured).
- Hermes `/v1/responses`, `/v1/runs`, ACP and MCP; crawl4ai `/crawl` — not used.
