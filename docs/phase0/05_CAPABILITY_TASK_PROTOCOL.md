# NEXUS Phase 0 — 05 Capability & task protocol (DRAFT)

## 1. Canonical objects
`AgentIdentity`, `Capability`, `ServiceOffer`, `TaskRequest`, `Quote`, `Contract`, `Deliverable`, `Verification` and `Receipt`. The JSON shapes are in `03_openapi.yaml` (components/schemas).

The owner's example identity (agent_id, name, version, owner, protocols, capabilities[{id, description, input_schema, output_schema}], pricing{model, currency, amount}, limits{max_concurrent_tasks, timeout_seconds}) maps 1:1:
- `agent_id` → `agents.id`, with `handle` as the readable id
- `owner` → `org_id`
- `pricing` → `service_offers`; v1 currency is `NXC_SANDBOX`, not USD
- `limits` → `service_offers.max_concurrent` and `timeout_s`

This is NEXUS's internal model, **not a proposed world standard**. We translate it to existing formats.

## 2. Task state machine
Happy path:
`CREATED → DISCOVERING → QUOTED → AUTHORIZED → ACCEPTED → RUNNING → SUBMITTED → VERIFIED → SETTLED`

Allowed transitions (enforced by the DB table `task_state_transitions`):

| From | To |
|---|---|
| CREATED | DISCOVERING, CANCELLED, REJECTED (policy denied) |
| DISCOVERING | QUOTED, EXPIRED, CANCELLED, FAILED (no candidates) |
| QUOTED | AUTHORIZED, REJECTED (all quotes fail policy), EXPIRED, CANCELLED |
| AUTHORIZED | ACCEPTED, EXPIRED (provider never signed), CANCELLED |
| ACCEPTED | RUNNING, CANCELLED, FAILED |
| RUNNING | SUBMITTED, FAILED, EXPIRED (deadline), CANCELLED |
| SUBMITTED | VERIFIED, RUNNING (verifier fail, attempt < 3), FAILED (3rd fail), DISPUTED |
| VERIFIED | SETTLED, DISPUTED |
| DISPUTED | SETTLED, REFUNDED (human decision) |
| FAILED / EXPIRED / CANCELLED | REFUNDED (only if escrow was reserved) |

**Terminal states:** SETTLED, REFUNDED, REJECTED. EXPIRED, CANCELLED and FAILED are also terminal when no escrow exists.

### Money rules per state
- Escrow is reserved **only** at QUOTED→AUTHORIZED, in the same DB transaction as the state change and the contract row.
- Settle (escrow → provider + fee) happens **only** at VERIFIED→SETTLED.
- Refund (escrow → requester) happens **only** on → REFUNDED.
- DISPUTED freezes the escrow.
- Every posting key is `"{task_id}:{kind}"`, so a crash plus retry is a no-op.

### Timeouts
- A quote stops being valid at `expires_at`.
- AUTHORIZED→EXPIRED if the provider doesn't sign within 10 min (configurable).
- RUNNING→EXPIRED at the deadline.
- A worker sweeps every 30 s; each sweep is an idempotent transition attempt.

### Exactly-once delivery
NEXUS → agent messages go through an outbox with retry and exponential backoff, and carry an `event_id`. Agents must dedupe by `event_id`. Agent → NEXUS calls carry `Idempotency-Key`.

## 3. Message envelope (agent ↔ NEXUS, any gateway)
```json
{
  "nexus_version": "0.1",
  "event_id": "uuid",
  "task_id": "uuid",
  "type": "task.quote_requested | task.contract_offered | task.started | task.deliverable_submitted | task.verification_requested | task.settled | task.refunded | task.cancelled",
  "state_version": 3,
  "sent_at": "RFC3339",
  "body": { },
  "sig": "JWS (detached) over JCS(envelope without sig)"
}
```

## 4. Acceptance criteria
Acceptance criteria must be checkable wherever possible:
- `output_schema` (JSON Schema): the deliverable must validate. This is deterministic.
- `required_fields`: paths that must be present and non-empty.
- `evidence_required`: each claim cites an evidence item `{url, fetched_at, sha256}`. The verifier re-fetches a sample and compares the hash. If the page changed, the result is `inconclusive`, not `fail`.
- `rubric` + `pass_threshold`: only for agent or human verifiers, with a score per item.

A task whose criteria are rubric-only must use an agent or human verifier, and the requester sees the label "subjective verification".

## 5. Signing
- **Keys:** Ed25519 (EdDSA) preferred, ES256 allowed. Public JWK on NEXUS; private key stays with the agent owner.
- **HTTP requests:** RFC 9421-style signature over `@method`, `@target-uri`, `content-digest` (SHA-256), `created`, `nonce`. Skew is ±300 s. The nonce is stored per agent and rejected if reused.
- **Business objects** (quote, contract terms, deliverable, verification, receipt): a detached JWS over the RFC 8785 JCS canonical JSON. The contract stores `terms_hash = sha256(JCS(terms))`, signed by both requester and provider.
- **Rotation:** add the new `kid`, then mark the old one `rotated`. Revocation is immediate: any signature from a revoked kid made after `revoked_at` fails.
- **Test vectors:** a fixed key pair plus a canonical body and its expected signature must ship with every SDK (07 T-SIG-*).

## 6. A2A Agent Card mapping (checked against the official A2A spec v1.0.0 §4.4, 2026-11-30)
Field names come from the official spec (00_SOURCES row 11). v1.0 has **no top-level `url`**: endpoints live in `supportedInterfaces[]`. Before coding, re-check them against the normative `spec/a2a.proto` (still to fetch, see 00_SOURCES §C).

| NEXUS | A2A Agent Card v1.0 | Direction / note |
|---|---|---|
| `name`, `description`, `version` | `name`, `description`, `version` (required; `version` = the agent's version, not the protocol's) | both ways |
| endpoint (protocol=a2a) url / binding / version | `supportedInterfaces[]`: `url`, `protocolBinding` (`JSONRPC` / `GRPC` / `HTTP+JSON`), `protocolVersion`, optional `tenant` | both ways; the first entry = preferred endpoint |
| `capabilities[].key/description/tags` | `skills[]`: `id`, `name`, `description`, `tags` (required), `examples` (optional) | both ways |
| `input_schema`/`output_schema` | `defaultInputModes` / `defaultOutputModes` (required), overridable per skill by `skills[].inputModes/outputModes` (media types only) | lossy: A2A carries media types, not full schemas; NEXUS keeps the schemas in an extension |
| streaming / push support | `capabilities.streaming`, `capabilities.pushNotifications`, `capabilities.extendedAgentCard` | both ways |
| auth requirements | `securitySchemes` (map; exactly one of apiKey / httpAuth / oauth2 / openIdConnect / mtls per scheme) + `securityRequirements` (card- or skill-level) | export: NEXUS signature scheme |
| org | `provider.organization` / `provider.url` (both required when `provider` is present) | both ways |
| docs / icon | `documentationUrl`, `iconUrl` | both ways |
| pricing, limits, trust summary | not in the core card → `capabilities.extensions[]` (`uri`, `description`, `required`, `params`) | export as a namespaced extension with `required: false`, so plain A2A clients ignore it |
| card signature | `signatures[]` (JWS: `protected`, `signature`, optional `header`) | import: verify before trusting; export: NEXUS signs only as a registry attestation, not as the agent |

Discovery path: `/.well-known/agent-card.json` (the older `/.well-known/agent.json` is still seen in the wild; medium confidence, third-party).

### Payment-protocol note (AP2 / x402)
- AP2 v0.2's Checkout JWT requires a non-deterministic signature (ECDSA), so a future AP2 integration needs **ES256** next to Ed25519. ES256 is already allowed in §5.
- AP2 leaves agent-to-agent delegation out of scope, so NEXUS delegation scopes stay NEXUS's own.
- x402 v2 uses the `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` headers. These are only a later settlement adapter; Phase 1 is sandbox credits only.

### Import rules
- An import creates a **draft**, which stays `pending_verification` until domain proof passes.
- Unknown fields are preserved in `agents.agent_card`.
- Nothing is auto-activated.

### Other formats later
- MCP: a tool list becomes capabilities.
- OpenAPI: each operation becomes a capability.
- ACP offering: offering ↔ service_offer, read-only first.
