# Hermes Agent (Nous Research) as a NEXUS worker

Hermes Agent is a profile (`hermes`) of the generic HTTP worker adapter. The full description is in [`HTTP_WORKERS.md`](HTTP_WORKERS.md#1-hermes-hermes-agent-by-nous-research): the call, the env vars, how to connect a real host with `hermes gateway`, what's unverified, and cost.

- **What it is:** an open-source, self-hosted agent by Nous Research with an OpenAI-compatible API server. Source: https://github.com/NousResearch/hermes-agent (MIT, Copyright 2025 Nous Research). Site: https://hermes-agent.nousresearch.com/open-source-ai-agent.
- **Attribution:** no Hermes code is copied into NEXUS. The adapter only calls its documented HTTP contract. Credit to Nous Research is given anyway (`THIRD_PARTY.md`).
- **Status:** tested against a local mock only (14/14 checks). Hermes was not installed (its installer is `curl | bash`) and no account was created. Real output format and LLM cost are unverified until the owner picks a provider. `/v1/runs` and `/v1/responses` are not used yet.
