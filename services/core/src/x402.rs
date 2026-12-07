//! x402 v2 HTTP transport, sandbox simulation only.
//!
//! The protocol is fixed in `docs/phase0/05_CAPABILITY_TASK_PROTOCOL.md` §6 (x402 v2) and the acceptance test in
//! `docs/phase0/07_TEST_PLAN.md` T-X402-SIM-2 (a)-(g). ADR-010 puts x402 behind a simulated adapter: no wallets,
//! no keys, no chain, and mainnet needs the G-LEGAL gate. So this adapter prices one mock paid resource in
//! `NXC_SANDBOX` credits on network `nexus:sandbox`, and its `PAYMENT-RESPONSE.transaction` is a NEXUS ledger
//! transaction id, never a chain hash.
//!
//! NEXUS's own API stays JSON: these headers exist only on this adapter's route.
//!
//! The four outcomes the test plan pins down, all of them here:
//!   (a) unpaid           -> 402 + PAYMENT-REQUIRED (base64 PaymentRequired, x402Version 2, an NXC_SANDBOX requirement)
//!   (b) valid payment    -> 200 + PAYMENT-RESPONSE success true, transaction = the ledger transaction id
//!   (c) malformed        -> 400, and no ledger posting
//!   (d) no funds         -> 402 + PAYMENT-RESPONSE success false, errorReason insufficient_funds, transaction ""
//!   (f) v1 header names  -> accepted only while NEXUS_X402_V1 is on
//!   (g) CORS             -> OPTIONS answers without payment; the 402 carries Allow-Origin, Vary: Origin, a
//!                           no-store cache header, and exposes PAYMENT-REQUIRED + PAYMENT-RESPONSE
use crate::auth::{self, MINT_WALLET};
use crate::canon::{b64_dec, b64url_dec, canonical};
use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::registry::S;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

pub const NETWORK: &str = "nexus:sandbox";
pub const ASSET: &str = "NXC_SANDBOX";
/// One paid call costs 1000 micro-credits (0.001 NXC_SANDBOX). Sandbox credits have no monetary value.
pub const PRICE_MICRO: i64 = 1_000;
pub const MAX_TIMEOUT_SECONDS: i64 = 60;
/// The mock paid resource this adapter serves. One route, one price: a price list would be a product decision.
pub const RESOURCE_PATH: &str = "/x402/sandbox/report";
const PAY_TO: &str = "nexus:sandbox:treasury";
const PAYMENT_PURPOSE: &str = "nexus-x402-payment";

/// `PaymentRequired` (x402Version 2) for this resource. `error` is set only on the failure path, where the spec
/// allows it to explain why the previous attempt did not settle.
pub fn payment_required(resource_url: &str, error: Option<&str>) -> Value {
    let mut v = json!({
        "x402Version": 2,
        "resource": {
            "url": resource_url,
            "description": "NEXUS sandbox paid resource (one report call)",
            "mimeType": "application/json",
        },
        "accepts": [{
            "scheme": "exact",
            "network": NETWORK,
            "amount": PRICE_MICRO.to_string(),
            "asset": ASSET,
            "payTo": PAY_TO,
            "maxTimeoutSeconds": MAX_TIMEOUT_SECONDS,
            // Reserved `extra` keys from the spec: this is a NEXUS ledger posting, not a chain transfer.
            "extra": {
                "assetTransferMethod": "nexus-ledger",
                "paymentFlow": "upfront",
                "note": "sandbox credits only: no wallet, no chain, no monetary value",
            },
        }],
    });
    if let Some(e) = error {
        v["error"] = json!(e);
    }
    v
}

/// `SettlementResponse` for a settled or failed payment. `transaction` is empty when nothing was posted, as the
/// spec requires for a failure.
pub fn settlement(success: bool, transaction: &str, payer: Option<&str>, error_reason: Option<&str>) -> Value {
    let mut v = json!({
        "success": success,
        "transaction": transaction,
        "network": NETWORK,
        "amount": PRICE_MICRO.to_string(),
    });
    if let Some(p) = payer { v["payer"] = json!(p); }
    if let Some(r) = error_reason {
        v["errorReason"] = json!(r);
        v["errorMessage"] = json!(format!("sandbox payment not settled: {}", r));
    }
    v
}

/// The bytes a payer signs: the `PaymentPayload` with its own `payload.signature` removed, in canonical form. The
/// adapter rebuilds exactly this, so a payload that was edited after signing fails to verify.
pub fn signing_payload(payload: &Value) -> Vec<u8> {
    let mut unsigned = payload.clone();
    if let Some(p) = unsigned.get_mut("payload").and_then(|p| p.as_object_mut()) {
        p.remove("signature");
    }
    canonical(&unsigned)
}

fn header_b64(v: &Value) -> String { crate::canon::b64(&canonical(v)) }

fn with_cors(mut r: Response, origin: Option<&HeaderValue>) -> Response {
    let h = r.headers_mut();
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.cloned().unwrap_or_else(|| HeaderValue::from_static("*")));
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    // The 402 must stay out of shared caches: a cached payment requirement is a stale price.
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        "access-control-expose-headers",
        HeaderValue::from_static("PAYMENT-REQUIRED, PAYMENT-RESPONSE"),
    );
    r
}

fn v1_enabled() -> bool {
    matches!(std::env::var("NEXUS_X402_V1").ok().as_deref().map(|v| v.trim()), Some("1") | Some("true"))
}

fn resource_url(uri: &Uri) -> String {
    format!("http://{}{}", std::env::var("NEXUS_PUBLIC_URL").unwrap_or_else(|_| {
        format!("{}", std::env::var("NEXUS_BIND").unwrap_or_else(|_| "127.0.0.1:8080".to_string()))
    }).trim_end_matches('/'), uri.path())
}

/// OPTIONS on a paid route is answered without payment, with the headers a browser needs to send one.
fn preflight(origin: Option<&HeaderValue>) -> Response {
    let mut allow = "PAYMENT-SIGNATURE, Content-Type".to_string();
    if v1_enabled() { allow.push_str(", X-PAYMENT"); }
    let r = (
        StatusCode::NO_CONTENT,
        [
            (header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("POST, OPTIONS")),
            (HeaderName::from_static("access-control-allow-headers"), HeaderValue::from_str(&allow).unwrap()),
            (HeaderName::from_static("access-control-max-age"), HeaderValue::from_static("600")),
        ],
    ).into_response();
    with_cors(r, origin)
}

fn bad(code: &str, detail: impl Into<String>) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({"code": code, "detail": detail.into(), "note": "no ledger posting was made"}))).into_response()
}

/// `POST /x402/sandbox/report` - the mock paid resource. Unpaid calls get the challenge; a signed sandbox payment
/// buys one report, and the price is posted to the ledger exactly once per nonce.
pub async fn sandbox_pay(State(st): S, method: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let origin = h.get(header::ORIGIN);
    if method == Method::OPTIONS {
        return Ok(preflight(origin));
    }
    let url = resource_url(&uri);

    // (f) v1 clients are served only while the flag is on; v2 is the only default.
    let sig_hdr = h.get("payment-signature").or_else(|| if v1_enabled() { h.get("x-payment") } else { None });
    let Some(raw) = sig_hdr.and_then(|v| v.to_str().ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
        // (a) unpaid: the challenge, and nothing else.
        let mut r = (StatusCode::PAYMENT_REQUIRED, Json(payment_required(&url, None))).into_response();
        r.headers_mut().insert("payment-required", HeaderValue::from_str(&header_b64(&payment_required(&url, None))).unwrap());
        return Ok(with_cors(r, origin));
    };

    // (c) malformed: 400 and no posting. Every rejection below is a 400 for the same reason.
    let Some(payload) = b64_dec(&raw).or_else(|| b64url_dec(&raw)) else {
        return Ok(with_cors(bad("BAD_PAYMENT_PAYLOAD", "PAYMENT-SIGNATURE is not base64"), origin));
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&payload) else {
        return Ok(with_cors(bad("BAD_PAYMENT_PAYLOAD", "PAYMENT-SIGNATURE does not decode to JSON"), origin));
    };
    if payload.get("x402Version").and_then(|v| v.as_i64()) != Some(2) {
        return Ok(with_cors(bad("UNSUPPORTED_VERSION", "x402Version must be 2"), origin));
    }
    let accepted = &payload["accepted"];
    if accepted.get("network").and_then(|v| v.as_str()) != Some(NETWORK)
        || accepted.get("asset").and_then(|v| v.as_str()) != Some(ASSET)
        || accepted.get("amount").and_then(|v| v.as_str()) != Some(PRICE_MICRO.to_string().as_str())
    {
        return Ok(with_cors(bad("REQUIREMENT_MISMATCH", format!("accepted must be the offered requirement: {} {} {}", NETWORK, ASSET, PRICE_MICRO)), origin));
    }
    let Some(agent_id) = payload["payload"]["agent_id"].as_str().and_then(|s| Uuid::parse_str(s).ok()) else {
        return Ok(with_cors(bad("BAD_PAYMENT_PAYLOAD", "payload.agent_id must be a uuid"), origin));
    };
    let Some(nonce) = payload["payload"]["nonce"].as_str().map(|s| s.trim().to_string()).filter(|s| s.len() >= 8 && s.len() <= 128) else {
        return Ok(with_cors(bad("BAD_PAYMENT_PAYLOAD", "payload.nonce must be 8..128 characters"), origin));
    };
    let Some(sig) = payload["payload"]["signature"].as_str() else {
        return Ok(with_cors(bad("BAD_PAYMENT_PAYLOAD", "payload.signature is required (signed with the agent's NEXUS key)"), origin));
    };
    // The signature is over the payload as it arrived minus its own signature field.
    if let Err(e) = auth::verify_agent_payload(&st.pool, agent_id, &signing_payload(&payload), sig).await {
        return Ok(with_cors(bad("PAYMENT_SIGNATURE_INVALID", e.detail), origin));
    }

    // Where the money would come from: the agent's org wallet. A sandbox agent that is not active has no wallet.
    let row = sqlx::query("SELECT org_id, status FROM agents WHERE id=$1").bind(agent_id).fetch_optional(&st.pool).await?
        .ok_or_else(|| ApiError::bad("UNKNOWN_AGENT", "no such agent"))?;
    let status: String = row.get("status");
    if status != "active" {
        return Ok(with_cors(bad("AGENT_NOT_ACTIVE", format!("agent status {}", status)), origin));
    }
    let org: Uuid = row.get("org_id");
    let mut tx = st.pool.begin().await?;
    let wallet = db::wallet(&mut tx, org, "org_available").await?;
    // The balance view, cast to bigint: a raw SUM() comes back NUMERIC and does not decode as i64.
    let balance: i64 = sqlx::query_scalar("SELECT balance_micro::bigint FROM wallet_balances WHERE wallet_id=$1")
        .bind(wallet).fetch_one(&mut *tx).await?;
    if balance < PRICE_MICRO {
        // (d) the payment failed: 402 with a SettlementResponse, no posting.
        let s = settlement(false, "", Some(&agent_id.to_string()), Some("insufficient_funds"));
        let mut r = (StatusCode::PAYMENT_REQUIRED, Json(s.clone())).into_response();
        r.headers_mut().insert("payment-response", HeaderValue::from_str(&header_b64(&s)).unwrap());
        r.headers_mut().insert("payment-required", HeaderValue::from_str(&header_b64(&payment_required(&url, Some("insufficient_funds")))).unwrap());
        return Ok(with_cors(r, origin));
    }
    // One posting per nonce: a retry with the same nonce returns the same transaction and charges nothing again.
    let key = format!("x402:{}", nonce);
    let t = db::post_txn(&mut tx, "x402_settle", None, &key, &[(wallet, -PRICE_MICRO), (MINT_WALLET, PRICE_MICRO)]).await?;
    db::audit(&mut tx, Some(org), "agent", &agent_id.to_string(), "x402.settle", &t.to_string(),
              json!({"purpose": PAYMENT_PURPOSE, "amount_micro": PRICE_MICRO, "network": NETWORK, "asset": ASSET, "nonce": nonce})).await?;
    tx.commit().await?;

    let s = settlement(true, &t.to_string(), Some(&agent_id.to_string()), None);
    let body = Json(json!({
        "report": {
            "resource": url,
            "network": NETWORK,
            "asset": ASSET,
            "amount_micro": PRICE_MICRO,
            "paid_by": agent_id,
            "transaction_id": t,
            "note": "sandbox credits only; this transaction id is a NEXUS ledger row, not a chain hash",
        },
        "body_bytes": body.len(),
    }));
    let mut r = (StatusCode::OK, body).into_response();
    r.headers_mut().insert("payment-response", HeaderValue::from_str(&header_b64(&s)).unwrap());
    if v1_enabled() {
        r.headers_mut().insert("x-payment-response", HeaderValue::from_str(&header_b64(&s)).unwrap());
    }
    Ok(with_cors(r, origin))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_challenge_carries_the_requirement_the_spec_names() {
        let pr = payment_required("http://127.0.0.1:8080/x402/sandbox/report", None);
        assert_eq!(pr["x402Version"].as_i64(), Some(2));
        assert_eq!(pr["resource"]["url"].as_str(), Some("http://127.0.0.1:8080/x402/sandbox/report"));
        let a = &pr["accepts"][0];
        assert_eq!(a["network"].as_str(), Some(NETWORK));
        assert_eq!(a["asset"].as_str(), Some(ASSET));
        assert_eq!(a["amount"].as_str(), Some("1000"));
        assert_eq!(a["scheme"].as_str(), Some("exact"));
        assert_eq!(a["payTo"].as_str(), Some(PAY_TO));
        assert_eq!(a["maxTimeoutSeconds"].as_i64(), Some(MAX_TIMEOUT_SECONDS));
        assert_eq!(a["extra"]["paymentFlow"].as_str(), Some("upfront"));
        assert!(pr.get("error").is_none(), "a first challenge carries no error");
        assert_eq!(payment_required("http://x/y", Some("insufficient_funds"))["error"].as_str(), Some("insufficient_funds"));
    }

    #[test]
    fn a_failed_settlement_reports_no_transaction() {
        let s = settlement(false, "", Some("agent-1"), Some("insufficient_funds"));
        assert_eq!(s["success"].as_bool(), Some(false));
        assert_eq!(s["transaction"].as_str(), Some(""));
        assert_eq!(s["errorReason"].as_str(), Some("insufficient_funds"));
        assert_eq!(s["network"].as_str(), Some(NETWORK));
        let ok = settlement(true, "tx-1", Some("agent-1"), None);
        assert_eq!(ok["success"].as_bool(), Some(true));
        assert_eq!(ok["transaction"].as_str(), Some("tx-1"));
        assert!(ok.get("errorReason").is_none());
    }

    #[test]
    fn the_signed_bytes_ignore_the_signature_field_and_nothing_else() {
        let p = json!({"x402Version": 2, "accepted": {"network": NETWORK}, "payload": {"agent_id": "a", "nonce": "n", "signature": "sig"}});
        let msg = signing_payload(&p);
        assert!(!String::from_utf8_lossy(&msg).contains("sig"), "the signature must not cover itself");
        let mut edited = p.clone();
        edited["payload"]["nonce"] = json!("n2");
        assert_ne!(signing_payload(&edited), msg, "changing the nonce must change the signed bytes");
        let mut resig = p.clone();
        resig["payload"]["signature"] = json!("other");
        assert_eq!(signing_payload(&resig), msg, "a different signature over the same payload signs the same bytes");
    }
}
