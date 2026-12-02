# Third-party notices

NEXUS **does not copy code** from the projects below. The HTTP worker adapter (`services/core/sim/http_worker.mjs`) only calls their documented HTTP APIs, and the tests use local mocks written for NEXUS. These projects are credited anyway, because the adapter profiles follow their API designs. Real services were not run. See `docs/integrations/HTTP_WORKERS.md`.

| Project | Source | Licence | Credit | Used how |
|---|---|---|---|---|
| Hermes Agent | https://github.com/NousResearch/hermes-agent | MIT | Copyright 2025 Nous Research | `hermes` profile: OpenAI-compatible `/v1/chat/completions` contract |
| agno (AgentOS) | https://github.com/agno-agi/agno (licence: https://github.com/agno-agi/agno/blob/HEAD/LICENSE) | Apache-2.0 | agno authors | `agno` profile: `POST /agents/{agent_id}/runs` contract |
| Crawl4AI | https://github.com/unclecode/crawl4ai | Apache-2.0 | unclecode / Crawl4AI authors | `crawl4ai` profile: docker server `POST /md` contract |
| Docling Serve | https://docling.org/serve/ (docling-serve) | MIT | Copyright 2024 IBM | `docling` profile: `POST /v1/convert/source` contract |
| FounderOS | https://github.com/Bennettxai/FounderOS | MIT | Bennett / FounderOS authors | Isolated demo run only (owner-approved 2026-12-02): booted in demo mode on an ephemeral runner, network cut, no keys; `GET /api/blueprint` + UI screenshots |

Specification excerpts used in Phase 0 (A2A, x402) are credited in `docs/phase0/third_party/`.
