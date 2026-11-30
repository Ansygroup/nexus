# EXCERPT: x402 `specs/x402-specification-v2.md` (Protocol Version 2)

- **Source:** https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md (raw: https://raw.githubusercontent.com/x402-foundation/x402/main/specs/x402-specification-v2.md)
- **Licence:** Apache-2.0 (x402-foundation/x402). Copyright belongs to its authors.
- **Fetched by Ansy on 2026-11-30** and pasted into chat as data.
- **This is an EXCERPT, not the full file.** The quoted parts are copied **unmodified** from the paste. Sections left out are listed at the end. Example JSON payloads, which contain sample wallet addresses and signatures, are deliberately not copied.

---

**Protocol Version**: 2

> x402 is made up of three core components:
>
> 1. **Types**: Core data structures (e.g., `PaymentRequirements`, `PaymentPayload`, `SettlementResponse`) that are independent of both transport mechanism and payment scheme
> 2. **Logic**: Payment formation and verification logic that depends on the payment scheme (e.g., exact, upto, batch-settlement) and network (e.g., evm, solana, etc.)
> 3. **Representation**: How payment data is transmitted and signaled, which depends on the transport mechanism (e.g., HTTP, MCP, A2A)

### §5.1.1 (excerpt)
> When a resource server requires payment, it responds with a payment required signal containing the `PaymentRequired` object. The transport defines where this object is carried. For HTTP, the canonical wire location is the base64-encoded `PAYMENT-REQUIRED` response header, see [HTTP Payment Required Signaling](./transports-v2/http.md#payment-required-signaling).

The example `error` string in the same section reads: `"PAYMENT-SIGNATURE header is required"`.

### §5.1.2 PaymentRequired
| Field Name | Type | Required | Description |
| ------------- | -------- | -------- | ---------------------------------------------------------------------- |
| `x402Version` | `number` | Required | Protocol version identifier (must be 2) |
| `error` | `string` | Optional | Human-readable error message explaining why payment is required |
| `resource` | `object` | Required | ResourceInfo object describing the protected resource |
| `accepts` | `array` | Required | Array of payment requirement objects defining acceptable payment methods |
| `extensions` | `object` | Optional | Protocol extensions data |

PaymentRequirements (`accepts[]`):
| Field Name | Type | Required | Description |
| ------------------- | -------- | -------- |---------------------------------------------------------------------------------------------------------------------------|
| `scheme` | `string` | Required | Payment scheme identifier (e.g., "exact") |
| `network` | `string` | Required | Blockchain network identifier in CAIP-2 format (e.g., "eip155:84532") |
| `amount` | `string` | Required | Required payment amount in atomic token units |
| `asset` | `string` | Required | Token contract address or ISO 4217 currency code for fiat |
| `payTo` | `string` | Required | Recipient wallet address or role constant (e.g., "merchant") |
| `maxTimeoutSeconds` | `number` | Required | Maximum time allowed for payment completion |
| `extra` | `object` | Optional | Additional information. Reserved protocol keys: `assetTransferMethod`, `paymentFlow` (section 6.1); other keys are scheme-specific |

ResourceInfo: `url` (required), and the optional `description`, `mimeType`, `serviceName` (printable ASCII, max 32 characters), `tags` (max 5 entries) and `iconUrl`. The Extensions map values carry `info` and `schema`, both required.

### §5.2.2 PaymentPayload
| Field Name | Type | Required | Description |
| ------------- | -------- | -------- | ------------------------------------------------------------------- |
| `x402Version` | `number` | Required | Protocol version identifier |
| `resource` | `object` | Optional | ResourceInfo object describing the resource being accessed |
| `accepted` | `object` | Required | PaymentRequirements object indicating the payment method chosen |
| `payload` | `object` | Required | Scheme-specific payment data |
| `extensions` | `object` | Optional | Protocol extensions data |

For the exact EVM scheme, `payload` carries a `signature` (EIP-712) and an `authorization` (EIP-3009: `from`, `to`, `value`, `validAfter`, `validBefore`, `nonce`).

### §5.3.2 SettleResponse
| Field Name | Type | Required | Description |
| ------------- | --------- | -------- | --------------------------------------------------------------------- |
| `success` | `boolean` | Required | Indicates whether the payment settlement was successful |
| `errorReason` | `string` | Optional | Error reason if settlement failed (omitted if successful) |
| `errorMessage` | `string` | Optional | Human-readable explanation of `errorReason` |
| `payer` | `string` | Optional | Address of the payer's wallet |
| `transaction` | `string` | Required | Blockchain transaction hash (empty string if no transaction was broadcast; MUST be non-empty when `errorReason` is `settlement_pending` — see §9 Error Handling) |
| `network` | `string` | Required | Blockchain network identifier in CAIP-2 format |
| `amount` | `string` | Optional | The actual amount settled in atomic units (omitted if not applicable) |
| `extensions` | `object` | Optional | Protocol extensions data |

VerifyResponse (§5.4.2): `isValid` (required), and the optional `invalidReason`, `invalidMessage`, `payer`, `extensions` and `extra`.

### §6.1 Payment flows
| Flow | Ordering | Description |
| --------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `authorization` (default) | verify → resource → settle → respond | Read-only verify before the resource executes; funds move only after it completes successfully. |
| `upfront` | settle → resource → respond | Payment is durably committed before the resource executes, giving the server finality first. Facilitator `/verify` is not part of this ordering; validity is established by settle. Required by networks with no pull-settlement primitive. |
| `escrow` | settle → resource → settle → respond | A first settle commits a deposit or ceiling, the resource executes, and a second settle records the final charge. Facilitator `/verify` is not part of this ordering; the first settle is the pre-resource check. |

> Invariant: at least one check — a verify or settle before the resource — MUST run before the resource executes. The resource never executes with nothing checked.

### §7 Facilitator interface (summary)
- `POST /verify`: read-only. It "MUST NOT commit payment state or write onchain state".
- `POST /settle`: durably commits payment state. It MAY be invoked more than once for one payment, as in escrow.
- `GET /supported`: returns `kinds`, `extensions` and `signers`.
- Extension outcomes travel in an `EXTENSION-RESPONSES` HTTP header, which is never forwarded to buyers.

### §8 Discovery
`GET /discovery/resources` (filters: type, payTo, scheme, network, extensions, limit 1–100, offset) and `GET /discovery/search` (defined in `specs/extensions/bazaar.md`). The marketplace concept is called the "Bazaar".

### §9 Error handling (excerpt)
> **`settlement_pending`**: The settlement transaction was broadcast but its confirmation could not be established (e.g. a node/RPC error or timeout while waiting for the receipt). Facilitators MAY return this **non-terminal** code — the transaction may still confirm on chain.

Clients must match on the `invalidReason`/`errorReason` codes, never on the message text.

### §10.1 Replay (summary)
Protection comes from the EIP-3009 32-byte nonce, contract-level prevention of nonce reuse, `validAfter`/`validBefore` windows, and payer signatures.

### Version history (from the file)
v2.0 is dated 2025-12-9, v0.2 2025-10-3 and v0.1 2025-8-29.

---
**Not excerpted:** the §1–4 prose, the example JSON blocks, the §7.1–7.3 request/response examples, §8.5, the §9 full error list (apart from `settlement_pending`), §10.2, §11 (network IDs, assets) and §12 (use cases).

**Not in this file:** the HTTP header that carries the SettleResponse. The spec refers to the transport document `specs/transports-v2/http.md`, which was not fetched. The **`PAYMENT-RESPONSE` header therefore stays TODO-VERIFY.** *(Update 2026-11-30: closed by the transport file, see `x402_transports-v2_http.EXCERPT.md`.)*
