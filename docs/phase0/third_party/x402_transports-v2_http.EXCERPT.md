# EXCERPT: x402 `specs/transports-v2/http.md` (HTTP transport, Protocol Version 2)

- **Source:** https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/http.md (raw: https://raw.githubusercontent.com/x402-foundation/x402/main/specs/transports-v2/http.md)
- **Licence:** Apache-2.0 (x402-foundation/x402). Copyright belongs to its authors.
- **Fetched by Ansy on 2026-11-30.** The facts reached NEXUS as data, relayed through main.
- **What this file is:** a fact list in NEXUS's own words. It contains **no verbatim quotes**, because the full text never reached this agent; only the relayed facts did. Replace it with unmodified excerpts if the raw text gets pasted later.
- **Deliberately not copied:** the example wallet addresses, the signatures and the base64 header values.

---

## Headers (v2)
| Direction | Header | Carries |
|---|---|---|
| Server → client | `PAYMENT-REQUIRED`, sent with HTTP **402** | base64 `PaymentRequired`. This is the canonical location. |
| Client → server | `PAYMENT-SIGNATURE` | base64 `PaymentPayload` |
| Server → client | `PAYMENT-RESPONSE` | base64 `SettlementResponse`, sent on **200** for success and on **402** for failure (e.g. `errorReason` `insufficient_funds`, `transaction` `""`) |

- All protocol information travels in headers. The response body is left to the implementation.
- **v1 names:** `X-PAYMENT` became `PAYMENT-SIGNATURE`, and `X-PAYMENT-RESPONSE` became `PAYMENT-RESPONSE`.

## Status codes
| Situation | HTTP |
|---|---|
| Payment required | 402 |
| Invalid payment | 400 |
| Payment failed | 402 |
| Server error | 500 |
| Success | 200 |

## Browser / CORS (SHOULD, unless marked MAY)
None of the three headers is CORS-safelisted, so servers SHOULD:
- set `Access-Control-Allow-Origin` on the 402 response itself;
- expose `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` via `Access-Control-Expose-Headers` (the `*` wildcard doesn't cover credentialed requests);
- allow `PAYMENT-SIGNATURE` plus `Content-Type` in `Access-Control-Allow-Headers`;
- also list the v1 spellings `X-PAYMENT` / `X-PAYMENT-RESPONSE` if v1 clients are still served;
- answer `OPTIONS` preflight without requiring payment, and set `Access-Control-Max-Age`;
- send `Vary: Origin` and keep the 402 out of shared caches.

Servers **MAY** refuse browser origins on paid routes. That limits who can call the route; it is not a payment control.
