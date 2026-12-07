# ADR-047: an x402 v2 header adapter, simulated only

Status: accepted (2026-12-07). Trigger: the Phase 1 backlog's second item after the ES256 receipt chain - the
x402 v2 transport from `docs/phase0/05_CAPABILITY_TASK_PROTOCOL.md` §6, proven by `T-X402-SIM-2` (a)-(g).

## Decision
1. One route, one price. `POST /x402/sandbox/report` is the mock paid resource: `1000` micro-credits of
   `NXC_SANDBOX` on network `nexus:sandbox`, scheme `exact`, flow `upfront`. A price list would be a product
   decision, so there is exactly one.
2. ADR-010 stands: no wallet, no key, no chain. `PAYMENT-RESPONSE.transaction` is a NEXUS ledger transaction
   id, never a chain hash, and the requirement says so in its reserved `extra` keys
   (`assetTransferMethod: nexus-ledger`, `paymentFlow: upfront`).
3. The payer signs with its own NEXUS key: the signed bytes are the `PaymentPayload` with
   `payload.signature` removed, in canonical JSON - the same `auth::verify_agent_payload` path every other
   agent call uses. A payload edited after signing fails; a payload that verifies but names an agent of
   another org cannot, because the wallet is looked up from the agent's own org.
4. Status map from the transport file, exactly: unpaid `402` + `PAYMENT-REQUIRED`, invalid payment `400`
   (and nothing posted), payment failed `402` + `PAYMENT-RESPONSE success:false` with
   `errorReason: insufficient_funds` and `transaction: ""`, success `200` + `PAYMENT-RESPONSE success:true`.
5. One posting per nonce. The idempotency key is `x402:<nonce>`, so a retried payment returns the same
   transaction id and charges nothing twice.
6. The posting gets its own transaction kind, `x402_settle` (migration 0018). Keeping it as `settle` would
   break the payment-path invariant `M2-AUD-1` asserts (settled `payment_settlements` = `settle`
   transactions) and would put every x402 row into one group in `pilot_500`'s double-settle query, because
   they all have `task_id NULL`.
7. v1 header names (`X-PAYMENT`, `X-PAYMENT-RESPONSE`) are served only while `NEXUS_X402_V1` is on. v2 is
   the only default.
8. CORS: `OPTIONS` answers without payment (204, `Max-Age` 600, allows `PAYMENT-SIGNATURE` + `Content-Type`),
   and the `402` carries `Allow-Origin` (echoed, `*` otherwise), `Vary: Origin`, `Cache-Control: no-store`,
   and exposes `PAYMENT-REQUIRED` + `PAYMENT-RESPONSE`.
9. NEXUS's own API stays JSON. These headers exist only on this adapter's route.

## Proof
- Rust unit tests in `src/x402.rs` (3): the challenge carries the requirement the spec names, a failed
  settlement reports no transaction, and the signed bytes ignore only the signature field.
- `sim/x402_sim_e2e.mjs` against the live core: 18 checks, run twice in CI - once with the v1 flag off
  (`X-PAYMENT` must buy nothing) and once with it on (`X-PAYMENT` accepted, `X-PAYMENT-RESPONSE` present).
  Every rejection check also asserts the ledger did not move, and `X402-6` proves the challenge assertions
  reject a v1 challenge, a wrong asset and a wrong amount, so `X402-0` can fail.
- `(e) settlement_pending` is a task-settlement case, not a header case: it stays with `M2-WRK-1/2`.

## Not done
No facilitator (`/verify`, `/settle`, `/supported`), no `/discovery/*`, no testnet, no real asset. Mainnet
needs the legal-review gate (G-LEGAL) and the owner's decision, and neither exists yet.
