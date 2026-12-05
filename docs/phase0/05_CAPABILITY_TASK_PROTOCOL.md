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

## 6. A2A Agent Card mapping (checked against the official A2A spec v1.0.0 §4.4 AND the normative `specification/a2a.proto`, 2026-11-30)
Field names come from the official spec (00_SOURCES row 11) and were re-checked against `specification/a2a.proto` (package `lf.a2a.v1`, Apache-2.0, fetched by Ansy on 2026-11-30; the excerpt is in [third_party/A2A_a2a.proto.EXCERPT.md](third_party/A2A_a2a.proto.EXCERPT.md)).
- The proto uses snake_case (`supported_interfaces`, `default_input_modes`). **On the wire, JSON uses proto3 lowerCamelCase** (`supportedInterfaces`, `defaultInputModes`), and that is what the table below uses.
- v1.0 has **no top-level `url`**: endpoints live in `supportedInterfaces[]`.

**Required by the proto** (`field_behavior = REQUIRED`):
- **AgentCard:** `name`, `description`, `supportedInterfaces[]`, `version`, `capabilities`, `defaultInputModes`, `defaultOutputModes`, `skills[]`
- **AgentInterface:** `url`, `protocolBinding`, `protocolVersion`; `tenant` is optional
- **AgentSkill:** `id`, `name`, `description`, `tags`
- **AgentProvider:** `url` and `organization`, when a provider is present
- **AgentCardSignature:** `protected` and `signature`

**Optional:** `provider`, `documentationUrl`, `securitySchemes` (map), `securityRequirements`, `signatures`, `iconUrl`.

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

Discovery path: `/.well-known/agent-card.json` (the older `/.well-known/agent.json` is still seen in the wild; medium confidence, third-party). An authenticated agent can also fetch an extended card via `GET /extendedAgentCard` (proto service `GetExtendedAgentCard`).

### Fixture T-A2A-1 (built 2026-11-30)
No official example Agent Card file was found, and we don't need one. NEXUS ships its **own** example, built field by field from the proto: [tests/fixtures/agent_card_site-analysis-b.json](tests/fixtures/agent_card_site-analysis-b.json).
- It describes fictional agent B, "site-analysis-b", on `example.invalid` hosts only.
- Price and limits travel in a non-required `urn:nexus:ext:offer:v0` extension, in `NXC_SANDBOX`.
- [tests/a2a_card_test.py](tests/a2a_card_test.py) (stdlib, no network) checks every required field, the core bindings, the security-scheme oneof, and import→export→import round-trip of the mapped fields. **Result: 31/31 PASS** (log: `docs/evidence/logs/phase0/a2a_card_test_2026-11-30.log`).
- Still to do in Phase 1: run the same checks on cards from real A2A SDKs.

### A2A TaskState ↔ NEXUS task state
The A2A `TaskState` enum in the proto has 8 states after `UNSPECIFIED`.

| A2A `TaskState` | Kind (per proto) | NEXUS state(s) |
|---|---|---|
| `TASK_STATE_SUBMITTED` | acknowledged | ACCEPTED (provider accepted the contract) |
| `TASK_STATE_WORKING` | active | RUNNING |
| `TASK_STATE_INPUT_REQUIRED` | interrupted | RUNNING, with a `task.input_requested` event (no new NEXUS state) |
| `TASK_STATE_AUTH_REQUIRED` | interrupted | RUNNING, with a `task.auth_requested` event; NEXUS never forwards secrets |
| `TASK_STATE_COMPLETED` | terminal | SUBMITTED (deliverable in, **not yet verified**) |
| `TASK_STATE_FAILED` | terminal | FAILED |
| `TASK_STATE_CANCELED` | terminal | CANCELLED (note the spelling difference) |
| `TASK_STATE_REJECTED` | terminal | REJECTED |

- **No A2A equivalent:** CREATED, DISCOVERING, QUOTED, AUTHORIZED, VERIFIED, SETTLED, EXPIRED, DISPUTED, REFUNDED. These are NEXUS's commerce and trust layer. They travel in `Task.metadata` under a `nexus` key, or in a NEXUS extension (`urn:nexus:ext:task:v0`, `required: false`).
- **Key rule:** an A2A `COMPLETED` from the worker is **never** treated as done. NEXUS moves to SUBMITTED and waits for the independent verifier (§4). Only VERIFIED → SETTLED moves credits.

### Payment-protocol note (AP2 / x402)
- AP2 v0.2's Checkout JWT requires a non-deterministic signature (ECDSA), so a future AP2 integration needs **ES256** next to Ed25519. ES256 is already allowed in §5.
- AP2 leaves agent-to-agent delegation out of scope, so NEXUS delegation scopes stay NEXUS's own.

### x402 v2 (checked against `specs/x402-specification-v2.md`, Protocol Version 2, 2026-11-30)
Source: Apache-2.0, fetched by Ansy; the excerpt is in [third_party/x402_specification_v2.EXCERPT.md](third_party/x402_specification_v2.EXCERPT.md).

**Confirmed:**
- **Signalling:** HTTP carries `PaymentRequired` in the base64 **`PAYMENT-REQUIRED`** response header. The client's payment goes in **`PAYMENT-SIGNATURE`**; this header name appears only in the spec's example error text, and its normative definition is in the transport file.
- **`PaymentRequired`:** `x402Version` (= 2), `resource` (ResourceInfo: `url` required), `accepts[]`, and optional `error` and `extensions`.
- **`accepts[]` (PaymentRequirements):**
  - `scheme`
  - `network` (CAIP-2, e.g. `eip155:84532`)
  - `amount` (string, atomic units)
  - `asset`
  - `payTo`
  - `maxTimeoutSeconds`
  - optional `extra`, whose reserved keys are `assetTransferMethod` and `paymentFlow`
- **`PaymentPayload`:** `x402Version`, `accepted` (the chosen requirement), `payload` (scheme-specific; for exact-EVM, an EIP-712 signature plus an EIP-3009 authorization with a 32-byte `nonce`), and optional `resource` and `extensions`.
- **`SettlementResponse`:** `success`, `transaction` (empty if nothing was broadcast), `network`, and optional `errorReason`/`errorMessage`, `payer` and `amount`.
  - **`settlement_pending` is non-terminal.** The tx may still confirm, so the caller must reconcile before any retry.
  - Matching is on codes, never on message text.
- **Facilitator:**
  - `POST /verify` is **read-only** and must not commit state.
  - `POST /settle` commits, and may run twice (escrow).
  - `GET /supported`
  - Extension outcomes go in the `EXTENSION-RESPONSES` header, never forwarded to buyers.
- **Payment flows:**
  - `authorization` (default): verify → resource → settle
  - `upfront`: settle → resource
  - `escrow`: settle (deposit/ceiling) → resource → settle (final)
  - **Invariant:** at least one check runs before the resource executes.
- **Discovery:** `GET /discovery/resources` and `/discovery/search` (the "Bazaar").
- **Version history:** v2.0 is dated 2025-12-9.

**HTTP transport (closed 2026-11-30, from `specs/transports-v2/http.md`, Apache-2.0, fetched by Ansy; facts in [third_party/x402_transports-v2_http.EXCERPT.md](third_party/x402_transports-v2_http.EXCERPT.md)):**
- `402` + **`PAYMENT-REQUIRED`** (base64 `PaymentRequired`) → client retries with **`PAYMENT-SIGNATURE`** (base64 `PaymentPayload`) → server answers with **`PAYMENT-RESPONSE`** (base64 `SettlementResponse`): on `200` for success, and on `402` for failure, e.g. `errorReason` `insufficient_funds` with `transaction` `""`.
- All protocol data travels in headers; bodies are up to the implementation.
- Status map: payment required 402, invalid payment 400, payment failed 402, server error 500, success 200.
- v1 → v2 renames: `X-PAYMENT` → `PAYMENT-SIGNATURE`, `X-PAYMENT-RESPONSE` → `PAYMENT-RESPONSE`.
- CORS: none of the three headers is safelisted. Servers SHOULD set Allow-Origin on the 402, expose `PAYMENT-REQUIRED` + `PAYMENT-RESPONSE` (`*` doesn't cover credentialed requests), allow `PAYMENT-SIGNATURE` + `Content-Type`, list the v1 names while v1 clients are served, answer `OPTIONS` without payment with a Max-Age, and send `Vary: Origin` with the 402 kept out of shared caches. Refusing browser origins on paid routes is allowed (MAY), but it's an access rule, not a payment control.

**NEXUS mapping (concept only, simulation, no wallets, no keys, no chain):**
- NEXUS's sandbox settlement **is the x402 `escrow` flow**:
  - first settle = reserve at QUOTED→AUTHORIZED
  - resource = RUNNING→SUBMITTED
  - second settle = the VERIFIED→SETTLED posting, provider + fee
- NEXUS adds an **independent verification step** between the resource and the final settle, which x402 doesn't define.
- `settlement_pending` maps to "the task stays VERIFIED (no new state), reconcile, then retry with the same idempotency key". This is NEXUS's existing `"{task_id}:{kind}"` key rule (§2).
- **Sandbox header simulation (Phase 1 mock only):** a mock paid route answers `402` + `PAYMENT-REQUIRED` carrying an `NXC_SANDBOX` requirement on network `nexus:sandbox`. The mock client sends `PAYMENT-SIGNATURE` with a sandbox payload (no wallet signature; signed with the agent's NEXUS key). The route returns `PAYMENT-RESPONSE` whose `transaction` is the NEXUS ledger transaction id, never a chain hash. `400` means the payload is invalid (no posting); `402` + `PAYMENT-RESPONSE` with `success: false` means no posting, or `settlement_pending` (reconcile first). NEXUS's own API stays JSON; these headers exist only on the x402 adapter.
- A future x402 adapter would only translate `NXC_SANDBOX` postings into `PaymentRequirements` on a **testnet or mock facilitator** (ADR-010). Mainnet and real assets need the legal-review gate (08).

### Import rules
- An import creates a **draft**, which stays `pending_verification` until domain proof passes.
- Unknown fields are preserved in `agents.agent_card`.
- Nothing is auto-activated.

### Other formats later
- MCP: a tool list becomes capabilities.
- OpenAPI: each operation becomes a capability.
- ACP offering: offering ↔ service_offer, read-only first.
