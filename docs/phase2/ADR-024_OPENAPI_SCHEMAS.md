# ADR-024 Real input schemas in drafts from OpenAPI specs

- **Status:** Implemented (2026-12-02). Accepted by the owner via the main agent (2026-12-02: "Proceed with ADR-024 on your own judgment, same gates, no spending/secrets").
- **Date:** 2026-12-02
- **Author:** NEXUS development agent (autonomous Phase-2 work, relayed through the main agent)

## Context
ADR-023 connects the static analyzer to the draft path, but every draft capability still ships a
generic `{ "type": "object" }` input/output schema: the sidecar says "schemas are generic until
extracted". A generic schema means the runtime can validate nothing, so the draft is closer to a
label than a contract. The gateway already solves this problem for live adapters: the MCP and
OpenAPI adapters sanitize server-supplied schemas into the enforced 13-keyword subset
(`sanitizeSchema` in `services/gateway/mcp_adapter.mjs`), record dropped keywords on the
description, and build one capability per operation. The analyzer had no equivalent extraction.

## Decision
Extract the operation surface statically and reuse the same sanitizer at the draft boundary.

1. `services/analyzer/analyze.mjs` (report `0.5-ref`): when a project carries an OpenAPI/Swagger
   **JSON** spec, each path operation is extracted into `openapi_operations` (bounded: 2 spec
   files, 50 operations, 20 parameters per operation): op id, HTTP method, path, parameters
   (in:name, required, raw schema, description) and the JSON request-body schema, each with
   path + blob-sha evidence. YAML specs (v0.5.2) parse through `yaml_subset.mjs`, a bounded
   dependency-free subset parser (block mappings/sequences, plain and quoted scalars, comments,
   quoted keys); a construct outside the subset - anchors, tags, flow collections, block scalars,
   tabs, multi-document - fails honestly into `openapi_operations.notes` with generic schemas.
   Spec files beyond the 2-file cap are named in the notes. Static text parsing only; nothing is
   installed, built or run.
2. `services/analyzer/manifest.mjs`: an `openapi_api` capability with extracted operations becomes
   one draft capability per operation (`api.<operation>`, keys matching the manifest schema
   pattern, deduped). Input schemas are the extracted parameter/body schemas passed through the
   gateway's own `sanitizeSchema`, so drafts live inside the exact subset the core enforces, with
   dropped keywords named on the description (`[schema weakened: dropped ...]`). Parameter naming
   follows the gateway OpenAPI adapter convention (`in:name` properties, `body` for the JSON body).
3. Output schemas (v0.5.1): when the operation declares a 2xx JSON response schema, it becomes the
   output schema after the same sanitization; without a declared schema the output stays honestly
   generic (`{ "type": "object" }`) - a response contract we did not derive would be a mock. GET
   operations are marked idempotent.
4. No extraction, no change: a project without a parseable JSON spec keeps the single generic
   `api.call` draft (the YAML note is carried into the sidecar). Trust ladder, validation, and the
   dispatch gates are unchanged: every capability still starts at `claimed`, and the analysis
   dispatch path (ADR-023) is untouched.

## Consequences
- Drafts for JSON-spec projects now carry enforceable input contracts; the runtime schema gate can
  actually check calls made against them.
- One sanitizer implementation serves adapters and drafts, so the subset can never drift between
  the two paths.
- Honest weakening is visible: YAML specs, unparseable specs and dropped keywords are all named in
  notes/descriptions instead of silently producing a generic or stronger schema.

## Honest v0 limits
- YAML support is a subset (v0.5.2): anchors, tags, flow collections and block scalars fall back
  to the generic draft with a note; this repo's own `docs/phase0/03_openapi.yaml` is excluded as
  a docs path regardless.
- `$ref` resolution is not attempted; a schema that is only a `$ref` sanitizes to `{type:object}`
  (the `dropped` record shows it happened).
- Output schemas exist only where the spec declares a 2xx JSON response schema; everything else
  stays generic. Error responses (4xx/5xx) are not modelled.
- Operations are capped (2 files / 50 ops / 20 params); anything beyond the cap is absent, not
  approximated.

## Verification
- `services/analyzer/tests/openapi_schemas_test.mjs` (offline fixtures): extraction from a JSON
  spec (params, body, evidence, YAML skip), per-operation draft capabilities with real sanitized
  schemas, declared-2xx output schemas (sanitized, generic when undeclared), key-pattern
  compliance, subset-only keywords, idempotency, YAML-subset extraction and honest fallback,
  generic fallback. 28/28.
- Existing analyzer suites unchanged: analyze_test 18/18, manifest_io_test 10/10,
  manifest parity 43/43, validate_drafts 13 valid / 0 invalid.
