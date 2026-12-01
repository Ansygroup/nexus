# Nexus Registry design

Status: draft. Decisions: fully compatible with the official MCP `server.json`; phase 1 is registry only (hosting is phase 2).

## Principle
Do not invent a new format. The official MCP Registry (registry.modelcontextprotocol.io) uses `server.json`: reverse-DNS names (`io.github.user/name` or `com.domain/name`), namespace ownership proven by GitHub OAuth/OIDC or DNS/HTTP verification. Nexus extends it with a `nexus.json` that references or embeds a valid `server.json` and adds capability contracts.

## Publish
`nexus publish` inside a project repo:
1. Reads `nexus.json` (and `server.json`).
2. Verifies namespace (GitHub OIDC from Actions needs no keys; DNS for domains).
3. Runs contract tests (the capability `examples`) in a sandbox.
4. Signs the package (sigstore / GitHub OIDC) and uploads the metadata.

## Discover and pull
- `GET /v1/search?capability=pdf.extract_text&input=application/pdf&max_cost=0.01` returns agents ranked by contract test pass rate, trust level and price.
- `nexus pull <name>@<version>` fetches the manifest, installs the package (npm / pypi / oci) or registers the remote URL.
- The registry also exposes itself as an MCP server with a `find_agent` tool, so any agent can discover others without an SDK.
- Automatic pulling is restricted by user policy: allowlist, max cost, verified-only.

## nexus.json
```json
{
  "$schema": "https://nexus.example/schema/nexus.schema.json",
  "name": "io.github.ansygroup/pdf-agent",
  "version": "1.2.0",
  "description": "Extract text and tables from PDFs",
  "server": "./server.json",
  "runtime": {
    "type": "mcp",
    "packages": [{ "registry": "npm", "id": "pdf-agent", "version": "1.2.0" }],
    "remote": { "url": "https://example.com/mcp" }
  },
  "capabilities": [{
    "id": "pdf.extract_text",
    "input_schema": { "type": "object" },
    "output_schema": { "type": "object" },
    "side_effects": "none",
    "idempotent": true,
    "latency_p95_ms": 2000,
    "examples": [{ "input": {}, "output": {} }]
  }],
  "requirements": { "secrets": ["OPENAI_API_KEY"], "network": ["api.example.com"], "permissions": ["fs:read"] },
  "pricing": { "model": "free", "per_call_usd": 0 },
  "trust": { "signature": "...", "verified_namespace": true, "tests_passed": "12/12", "sbom": "..." },
  "compat": { "mcp": "2025-06", "a2a": true }
}
```
`runtime.type` is one of `mcp`, `http`, `a2a`, `cli`. `side_effects` is one of `none`, `read`, `write`, `external`.

## Capability contracts
Core idea. Each capability has a taxonomy id, JSON Schema input and output, and a declared side-effect level. The registry runs the `examples` as automated tests at publish time and periodically; failing capabilities drop in ranking. This separates Nexus from plain listings.

## Trust and safety
Signed packages, verified namespaces, permissions shown before pull, dependency scan, sandboxed test runs. The main risk is an agent auto-pulling unknown code, so automatic pulls obey user policy.

## Roadmap
- v0: manifest JSON Schema, CLI publish/pull, search API on Postgres, auto-index of GitHub projects (generate `nexus.json` from existing `server.json`).
- v1: contract tests, signing, MCP discovery endpoint.
- v2 (phase 2): hosting and billing.

## Known risks
Official registry is free and competes on discovery. Differentiation must be tested contracts, trust, and later hosting and billing.
