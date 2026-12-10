//! Registry handlers: sandbox bootstrap (orgs, credits), policies, delegations, agents, keys, endpoints,
//! capabilities, offers, discovery, wallets, audit.
use crate::auth::{self, AppState, NEXUS_ORG, MINT_WALLET};
use crate::canon::{canonical, jwk_to_key, sha256_hex, verify, b64url_dec};
use crate::db::{self, idem_begin, idem_finish, idem_key, money, parse_money};
use crate::error::{ApiError, ApiResult};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rand::RngCore;
use serde_json::{json, Value};
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

pub type S = State<Arc<AppState>>;

pub fn jbody(b: &[u8]) -> ApiResult<Value> {
    if b.is_empty() { return Ok(json!({})); }
    let v: Value = serde_json::from_slice(b).map_err(|_| ApiError::bad("BAD_JSON", "body must be JSON"))?;
    if !v.is_object() { return Err(ApiError::bad("BAD_JSON", "body must be a JSON object")); }
    Ok(v)
}
pub fn s(v: &Value, k: &str) -> ApiResult<String> {
    v.get(k).and_then(|x| x.as_str()).map(|x| x.to_string()).ok_or_else(|| ApiError::bad("MISSING_FIELD", format!("field `{}` is required", k)))
}
pub fn uid(v: &Value, k: &str) -> ApiResult<Uuid> {
    Uuid::parse_str(&s(v, k)?).map_err(|_| ApiError::bad("BAD_FIELD", format!("`{}` must be a uuid", k)))
}
fn dbmap(e: sqlx::Error, dup: Option<(&'static str, &'static str)>, bad: (&'static str, &'static str)) -> ApiError {
    let m = match &e { sqlx::Error::Database(d) => Some(d.message().to_string()), _ => None };
    match (m, dup) {
        (Some(m), Some(d)) if m.contains("duplicate") => ApiError::conflict(d.0, d.1),
        (Some(_), _) => ApiError::bad(bad.0, bad.1),
        _ => e.into(),
    }
}
pub fn reply(code: StatusCode, v: Value) -> Response { (code, Json(v)).into_response() }

/// Runs `$work` (which must evaluate to ApiResult<(StatusCode, Value)>) inside one DB transaction guarded by
/// the Idempotency-Key. Same key + same body => stored reply; same key + other body => 409.
macro_rules! idem_tx {
    ($st:expr, $org:expr, $headers:expr, $uri:expr, $body:expr, |$tx:ident| $work:block) => {{
        let key = idem_key(&$headers)?;
        let mut $tx = $st.pool.begin().await?;
        if let Some((c, v)) = idem_begin(&mut $tx, $org, &key, "POST", $uri.path(), &$body).await? {
            $tx.commit().await?;
            return Ok(reply(c, v));
        }
        let (code, out): (StatusCode, Value) = $work;
        idem_finish(&mut $tx, $org, &key, code, &out).await?;
        $tx.commit().await?;
        Ok(reply(code, out))
    }};
}
pub(crate) use idem_tx;

pub async fn health() -> Json<Value> {
    Json(json!({"status":"ok","mode":"sandbox","currency":"NXC_SANDBOX","real_payments":"blocked (gate G-LEGAL)"}))
}

pub async fn nexus_key(State(st): S) -> Json<Value> {
    Json(json!({"kid": st.nexus_kid, "alg": st.nexus_key.alg(), "jwk": st.nexus_key.public_jwk(),
                "note": "ephemeral per server start; signs receipts only"}))
}

/// GET /v1/nexus/keys — ADR-039: the active receipt key, the whole chain (retired keys stay published so
/// old receipts keep verifying) and the 90-day rotation date. Public material only, never a private key.
pub async fn nexus_keys(State(st): S) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("SELECT kid, alg, public_jwk, created_at::text AS created_at, \
                            EXTRACT(EPOCH FROM created_at)::bigint AS created_epoch, \
                            retired_at::text AS retired_at, attestation \
                            FROM nexus_keys ORDER BY created_at, kid").fetch_all(&st.pool).await?;
    let chain: Vec<Value> = rows.iter().map(|r| json!({
        "kid": r.get::<String,_>("kid"),
        "alg": r.get::<String,_>("alg"),
        "jwk": r.get::<Value,_>("public_jwk"),
        "created_at": r.get::<String,_>("created_at"),
        "created_at_epoch": r.get::<i64,_>("created_epoch"),
        "retired_at": r.get::<Option<String>,_>("retired_at"),
        "attestation": r.get::<Option<Value>,_>("attestation"),
    })).collect();
    // Walk the chain: every key after the genesis one must be attested by its predecessor. A key whose
    // attestation does not rebuild and verify is reported, never silently accepted. The walk itself lives in
    // auth::first_broken_link so `rotate-receipt-key` refuses to append to a chain this handler would report.
    let links: Vec<auth::ChainLink> = rows.iter().map(|r| auth::ChainLink {
        kid: r.get("kid"),
        alg: r.get("alg"),
        jwk: r.get("public_jwk"),
        created_epoch: r.get("created_epoch"),
        attestation: r.get("attestation"),
    }).collect();
    let broken_at: Option<String> = auth::first_broken_link(&links);
    let active = rows.iter().find(|r| r.get::<String,_>("kid") == st.nexus_kid).map(|r| {
        let epoch: i64 = r.get("created_epoch");
        json!({"kid": st.nexus_kid, "created_at_epoch": epoch, "rotation_due_epoch": epoch + 90 * 86_400})
    });
    Ok(Json(json!({"active_kid": st.nexus_kid, "active": active, "chain_ok": broken_at.is_none(), "broken_at": broken_at, "chain": chain})))
}

// ---------- sandbox bootstrap (root token; local dev stand-in for an admin console) ----------
pub async fn sandbox_org(State(st): S, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "registry:write").await?;
    let b = jbody(&body)?;
    let name = s(&b, "name")?;
    idem_tx!(st, NEXUS_ORG, h, uri, body, |tx| {
        let org: Uuid = sqlx::query("INSERT INTO organizations(name, kind) VALUES ($1,'developer') RETURNING id")
            .bind(&name).fetch_one(&mut *tx).await?.get("id");
        let avail: Uuid = sqlx::query("INSERT INTO wallets(org_id, kind) VALUES ($1,'org_available') RETURNING id").bind(org).fetch_one(&mut *tx).await?.get("id");
        let escrow: Uuid = sqlx::query("INSERT INTO wallets(org_id, kind) VALUES ($1,'org_escrow') RETURNING id").bind(org).fetch_one(&mut *tx).await?.get("id");
        let mut raw = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw);
        let token = format!("nxs_dev_{}", hex::encode(raw));
        sqlx::query("INSERT INTO org_tokens(token_sha256, org_id) VALUES ($1,$2)").bind(sha256_hex(token.as_bytes())).bind(org).execute(&mut *tx).await?;
        db::audit(&mut tx, Some(org), "system", "sandbox-root", "org.create", &org.to_string(), json!({"name": name})).await?;
        // The dev token is returned once and only its sha256 is stored. A replay of this call returns it again
        // from the idempotency store, which is acceptable for the local sandbox only.
        (StatusCode::CREATED, json!({"org_id": org, "wallets": {"available": avail, "escrow": escrow}, "dev_token": token}))
    })
}

pub async fn sandbox_credits(State(st): S, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "registry:write").await?;
    let b = jbody(&body)?;
    let org = uid(&b, "org_id")?;
    let amt = b["amount_micro"].as_i64().filter(|a| *a >= 1 && *a <= 1_000_000_000)
        .ok_or_else(|| ApiError::bad("BAD_AMOUNT", "amount_micro 1..1e9"))?;
    let key = idem_key(&h)?;
    idem_tx!(st, NEXUS_ORG, h, uri, body, |tx| {
        let w = db::wallet(&mut tx, org, "org_available").await?;
        let t = db::post_txn(&mut tx, "mint", None, &format!("mint:{}", key), &[(MINT_WALLET, -amt), (w, amt)]).await?;
        db::audit(&mut tx, Some(org), "system", "sandbox-root", "credits.mint", &w.to_string(), json!({"amount_micro": amt})).await?;
        (StatusCode::CREATED, json!({"transaction_id": t, "wallet_id": w, "granted": money(amt), "note": "sandbox credits, no monetary value"}))
    })
}

/// Root: expire tasks past their deadline and refund escrow (stand-in for the background worker; E2E-5).
pub async fn sandbox_sweep(State(st): S, h: HeaderMap) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "registry:write").await?;
    let mut tx = st.pool.begin().await?;
    let rows = sqlx::query("SELECT id, state FROM task_requests WHERE deadline < now() AND state IN ('DISCOVERING','QUOTED','AUTHORIZED','RUNNING') FOR UPDATE")
        .fetch_all(&mut *tx).await?;
    let mut out = vec![];
    for r in rows {
        let id: Uuid = r.get("id");
        let state: String = r.get("state");
        db::transition(&mut tx, id, "EXPIRED", "system:deadline").await?;
        if state == "RUNNING" {
            if let Some(p) = sqlx::query("SELECT provider_agent FROM task_contracts WHERE task_id=$1").bind(id).fetch_optional(&mut *tx).await? {
                sqlx::query("INSERT INTO reputation_events(agent_id, task_id, kind, evidence_ref) VALUES ($1,$2,'late',$3) ON CONFLICT DO NOTHING")
                    .bind(p.get::<Uuid, _>("provider_agent")).bind(id).bind(format!("deadline:{}", id)).execute(&mut *tx).await?;
            }
        }
        let refunded = crate::tasks::refund_escrow(&mut tx, id).await?;
        if refunded.is_some() { db::transition(&mut tx, id, "REFUNDED", "system:deadline").await?; }
        db::audit(&mut tx, None, "system", "deadline-sweeper", "task.expire", &id.to_string(), json!({"from": state, "refund_txn": refunded})).await?;
        out.push(json!({"task_id": id, "from": state, "refund_transaction_id": refunded}));
    }
    tx.commit().await?;
    Ok(reply(StatusCode::OK, json!({"expired": out})))
}

// ---------- policy ----------
pub async fn create_policy(State(st): S, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let b = jbody(&body)?;
    let per = parse_money(&b["per_task_max"])?;
    let day = parse_money(&b["daily_max"])?;
    let month = parse_money(&b["monthly_max"])?;
    let agent = b.get("agent_id").and_then(|v| v.as_str()).map(Uuid::parse_str).transpose().map_err(|_| ApiError::bad("BAD_FIELD", "agent_id"))?;
    let caps: Option<Vec<String>> = b.get("allowed_capabilities").and_then(|v| serde_json::from_value(v.clone()).ok());
    let cps: Option<Vec<Uuid>> = b.get("allowed_counterparty_orgs").and_then(|v| serde_json::from_value(v.clone()).ok());
    idem_tx!(st, org, h, uri, body, |tx| {
        if let Some(a) = agent {
            sqlx::query("SELECT 1 FROM agents WHERE id=$1 AND org_id=$2").bind(a).bind(org).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        }
        let id: Uuid = sqlx::query("INSERT INTO budget_policies(org_id, agent_id, per_task_max_micro, daily_max_micro, monthly_max_micro, allowed_capabilities, allowed_counterparty_orgs) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id")
            .bind(org).bind(agent).bind(per).bind(day).bind(month).bind(&caps).bind(&cps).fetch_one(&mut *tx).await
            .map_err(|e| dbmap(e, None, ("BAD_POLICY", "caps must satisfy per_task <= daily <= monthly")))?.get("id");
        db::audit(&mut tx, Some(org), "human", "org-admin", "policy.create", &id.to_string(), json!({"per_task_max_micro": per})).await?;
        (StatusCode::CREATED, json!({"id": id}))
    })
}

pub fn delegation_payload(org: Uuid, grantee: Uuid, policy: Uuid, scope: &Value, not_after: &str) -> Vec<u8> {
    canonical(&json!({"purpose":"nexus-delegation","org_id": org,"grantee_agent_id": grantee,"policy_id": policy,"scope": scope,"not_after": not_after}))
}

pub async fn create_delegation(State(st): S, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let b = jbody(&body)?;
    let grantee = uid(&b, "grantee_agent_id")?;
    let policy = uid(&b, "policy_id")?;
    let scope = b.get("scope").cloned().filter(|v| v.is_object()).ok_or_else(|| ApiError::bad("MISSING_FIELD", "scope"))?;
    let not_after = s(&b, "not_after")?;
    let na = chrono::DateTime::parse_from_rfc3339(&not_after).map_err(|_| ApiError::bad("BAD_FIELD", "not_after must be RFC 3339"))?;
    let sig = s(&b, "signature")?;
    idem_tx!(st, org, h, uri, body, |tx| {
        sqlx::query("SELECT 1 FROM agents WHERE id=$1 AND org_id=$2").bind(grantee).bind(org).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        sqlx::query("SELECT 1 FROM budget_policies WHERE id=$1 AND org_id=$2").bind(policy).bind(org).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        // The grantee countersigns the grant with its registered key, so a delegation can't be pinned on an agent silently.
        auth::verify_agent_payload(&mut *tx, grantee, &delegation_payload(org, grantee, policy, &scope, &not_after), &sig).await?;
        let id: Uuid = sqlx::query("INSERT INTO delegations(org_id, grantee_agent, policy_id, scope, granted_by, signature_jws, not_after) VALUES ($1,$2,$3,$4,'org-admin',$5,$6) RETURNING id")
            .bind(org).bind(grantee).bind(policy).bind(&scope).bind(&sig).bind(na.with_timezone(&chrono::Utc)).fetch_one(&mut *tx).await?.get("id");
        db::audit(&mut tx, Some(org), "human", "org-admin", "delegation.create", &id.to_string(), json!({"grantee": grantee})).await?;
        (StatusCode::CREATED, json!({"id": id}))
    })
}

// ---------- identity ----------
pub fn key_proof_payload(org: Uuid, handle: &str, kid: &str) -> Vec<u8> {
    canonical(&json!({"purpose":"nexus-key-registration","org_id": org,"handle": handle,"kid": kid}))
}

pub async fn register_agent(State(st): S, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let b = jbody(&body)?;
    let handle = s(&b, "handle")?;
    let name = s(&b, "name")?;
    let version = s(&b, "version")?;
    let keys = b["keys"].as_array().filter(|a| !a.is_empty()).ok_or_else(|| ApiError::bad("MISSING_FIELD", "keys[] (>=1)"))?.clone();
    let eps = b["endpoints"].as_array().filter(|a| !a.is_empty()).ok_or_else(|| ApiError::bad("MISSING_FIELD", "endpoints[] (>=1)"))?.clone();
    // Validate every key before touching the DB: public OKP Ed25519 only, plus proof of possession.
    for k in &keys {
        let kid = s(k, "kid")?;
        if k["jwk"].get("d").is_some() {
            return Err(ApiError::bad("PRIVATE_KEY_MATERIAL", "never send private key material to NEXUS"));
        }
        if s(k, "alg")? != "EdDSA" {
            return Err(ApiError::bad("ALG_NOT_SUPPORTED", "Phase 1 M1 supports EdDSA (Ed25519) only; ES256 is unbuilt"));
        }
        let vk = jwk_to_key(&k["jwk"]).ok_or_else(|| ApiError::bad("BAD_JWK", "jwk must be a public OKP/Ed25519 key"))?;
        let proof = b64url_dec(&s(k, "proof")?).ok_or_else(|| ApiError::bad("BAD_PROOF", "proof must be base64url"))?;
        if !verify(&vk, &key_proof_payload(org, &handle, &kid), &proof) {
            return Err(ApiError::unprocessable("KEY_PROOF_INVALID", "key proof-of-possession does not verify"));
        }
    }
    idem_tx!(st, org, h, uri, body, |tx| {
        let id: Uuid = sqlx::query("INSERT INTO agents(org_id, handle, name, version, description) VALUES ($1,$2,$3,$4,$5) RETURNING id")
            .bind(org).bind(&handle).bind(&name).bind(&version).bind(b["description"].as_str()).fetch_one(&mut *tx).await
            .map_err(|e| dbmap(e, Some(("HANDLE_TAKEN", "handle already registered")), ("BAD_HANDLE", "handle must match ^[a-z0-9][a-z0-9._-]{2,62}$")))?.get("id");
        for k in &keys {
            sqlx::query("INSERT INTO agent_credentials(agent_id, kid, alg, public_jwk) VALUES ($1,$2,'EdDSA',$3)")
                .bind(id).bind(k["kid"].as_str()).bind(&k["jwk"]).execute(&mut *tx).await?;
        }
        let mut out_eps = vec![];
        for e in &eps {
            let proto = s(e, "protocol")?;
            let url = s(e, "url")?;
            let eid: Uuid = sqlx::query("INSERT INTO agent_endpoints(agent_id, protocol_id, url) VALUES ($1,$2,$3) RETURNING id")
                .bind(id).bind(&proto).bind(&url).fetch_one(&mut *tx).await
                .map_err(|e| dbmap(e, None, ("BAD_ENDPOINT", "protocol must be known and url must start with https://")))?.get("id");
            out_eps.push(json!({"id": eid, "protocol": proto, "url": url, "status": "unverified"}));
        }
        db::audit(&mut tx, Some(org), "human", "org-admin", "agent.register", &id.to_string(), json!({"handle": handle, "keys": keys.len()})).await?;
        (StatusCode::CREATED, json!({"id": id, "org_id": org, "handle": handle, "name": name, "version": version, "status": "pending_verification", "endpoints": out_eps}))
    })
}

/// The fields a public caller may see on an agent. The public answer is built by walking this list, so a field
/// that is not named here is not returned - a new column cannot leak by being added to the query. Owner decision
/// (via main, 2026-12-10): `org_id` came back to unauthenticated callers and that is a leak, so the answer is an
/// allowlist and not a deny of the one field that was noticed.
pub const PUBLIC_AGENT_FIELDS: [&str; 8] =
    ["id", "handle", "name", "version", "status", "keys", "endpoints", "trust"];

pub async fn get_agent(State(st): S, Path(id): Path<Uuid>) -> ApiResult<Response> {
    let r = sqlx::query("SELECT id, org_id, handle, name, version, status FROM agents WHERE id=$1").bind(id).fetch_optional(&st.pool).await?.ok_or_else(|| ApiError::not_found())?;
    let keys = sqlx::query("SELECT kid, alg, public_jwk, status FROM agent_credentials WHERE agent_id=$1 ORDER BY kid").bind(id).fetch_all(&st.pool).await?;
    let eps = sqlx::query("SELECT id, protocol_id, url, status, verify_method FROM agent_endpoints WHERE agent_id=$1").bind(id).fetch_all(&st.pool).await?;
    let mut all = serde_json::Map::new();
    all.insert("id".to_string(), json!(r.get::<Uuid, _>("id")));
    all.insert("org_id".to_string(), json!(r.get::<Uuid, _>("org_id")));
    all.insert("handle".to_string(), json!(r.get::<String, _>("handle")));
    all.insert("name".to_string(), json!(r.get::<String, _>("name")));
    all.insert("version".to_string(), json!(r.get::<String, _>("version")));
    all.insert("status".to_string(), json!(r.get::<String, _>("status")));
    all.insert("keys".to_string(), json!(keys.iter().map(|k| json!({"kid": k.get::<String,_>("kid"), "alg": k.get::<String,_>("alg"), "jwk": k.get::<Value,_>("public_jwk"), "status": k.get::<String,_>("status")})).collect::<Vec<_>>()));
    all.insert("endpoints".to_string(), json!(eps.iter().map(|e| json!({"id": e.get::<Uuid,_>("id"), "protocol": e.get::<String,_>("protocol_id"), "url": e.get::<String,_>("url"), "status": e.get::<String,_>("status"), "method": e.get::<Option<String>,_>("verify_method")})).collect::<Vec<_>>()));
    all.insert("trust".to_string(), db::trust(&st.pool, id).await?);
    let out: serde_json::Map<String, Value> =
        PUBLIC_AGENT_FIELDS.iter().filter_map(|k| all.get(*k).map(|v| (k.to_string(), v.clone()))).collect();
    Ok(reply(StatusCode::OK, Value::Object(out)))
}

/// M3: reputation detail beyond the bare aggregate in get_agent — per-kind totals (with weight sums), a
/// 30-day window, and the most recent events. Open read like get_agent: reputation is discovery-public.
pub async fn get_reputation(State(st): S, Path(id): Path<Uuid>) -> ApiResult<Response> {
    sqlx::query("SELECT 1 FROM agents WHERE id=$1").bind(id).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let trust = db::trust(&st.pool, id).await?;
    let kinds = sqlx::query("SELECT kind, count(*) AS n, sum(weight)::float8 AS w FROM reputation_events WHERE agent_id=$1 GROUP BY kind ORDER BY kind").bind(id).fetch_all(&st.pool).await?;
    let w30 = sqlx::query("SELECT count(*) FILTER (WHERE kind IN ('task_success','task_fail')) AS n, count(*) FILTER (WHERE kind='task_success') AS ok FROM reputation_events WHERE agent_id=$1 AND at >= now() - interval '30 days'").bind(id).fetch_one(&st.pool).await?;
    let recent = sqlx::query("SELECT kind, task_id, evidence_ref, weight::float8 AS wt, at FROM reputation_events WHERE agent_id=$1 ORDER BY at DESC, id DESC LIMIT 20").bind(id).fetch_all(&st.pool).await?;
    let n30: i64 = w30.get("n");
    let ok30: i64 = w30.get("ok");
    Ok(reply(StatusCode::OK, json!({
        "agent_id": id,
        "trust": trust,
        "by_kind": kinds.iter().map(|k| json!({"kind": k.get::<String, _>("kind"), "count": k.get::<i64, _>("n"), "weight_sum": k.get::<f64, _>("w")})).collect::<Vec<_>>(),
        "last_30d": {"sample_size": n30, "success_rate": if n30 > 0 { json!(ok30 as f64 / n30 as f64) } else { Value::Null }},
        "recent_events": recent.iter().map(|e| json!({"kind": e.get::<String, _>("kind"), "task_id": e.get::<Option<Uuid>, _>("task_id"), "evidence_ref": e.get::<String, _>("evidence_ref"), "weight": e.get::<f64, _>("wt"), "at": e.get::<chrono::DateTime<chrono::Utc>, _>("at").to_rfc3339()})).collect::<Vec<_>>(),
    })))
}

pub async fn revoke_key(State(st): S, Path((id, kid)): Path<(Uuid, String)>, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let b = jbody(&body)?;
    idem_tx!(st, org, h, uri, body, |tx| {
        let n = sqlx::query("UPDATE agent_credentials c SET status='revoked', revoked_at=now(), revoke_reason=$3 FROM agents a WHERE a.id=c.agent_id AND a.org_id=$4 AND c.agent_id=$1 AND c.kid=$2")
            .bind(id).bind(&kid).bind(b["reason"].as_str()).bind(org).execute(&mut *tx).await?.rows_affected();
        if n == 0 { return Err(ApiError::not_found()); }
        db::audit(&mut tx, Some(org), "human", "org-admin", "key.revoke", &format!("{}:{}", id, kid), json!({})).await?;
        (StatusCode::OK, json!({"agent_id": id, "kid": kid, "status": "revoked"}))
    })
}

/// Sandbox endpoint check: the agent signs this request with its registered key (proves key control).
/// Real domain proof (well-known file / signed Agent Card fetched over HTTPS) is unbuilt.
pub async fn verify_endpoint(State(st): S, Path((id, eid)): Path<(Uuid, Uuid)>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let ctx = auth::agent(&st, &m, &uri, &h, &body, true).await?;
    if ctx.agent_id != id { return Err(ApiError::forbidden("NOT_OWNER", "only the agent itself can verify its endpoint")); }
    st.rate(ctx.agent_id, "write")?;
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let n = sqlx::query("UPDATE agent_endpoints SET status='verified', verified_at=now(), verify_method='sandbox_key_proof' WHERE id=$1 AND agent_id=$2")
            .bind(eid).bind(id).execute(&mut *tx).await?.rows_affected();
        if n == 0 { return Err(ApiError::not_found()); }
        sqlx::query("UPDATE agents SET status='active', updated_at=now() WHERE id=$1 AND status='pending_verification'").bind(id).execute(&mut *tx).await?;
        db::audit(&mut tx, Some(ctx.org_id), "agent", &id.to_string(), "endpoint.verify", &eid.to_string(), json!({"method": "sandbox_key_proof"})).await?;
        (StatusCode::OK, json!({"status": "verified", "method": "sandbox_key_proof", "checked_at": chrono::Utc::now().to_rfc3339(),
                                "note": "proves key control only; domain proof is unbuilt"}))
    })
}

// ---------- registry ----------
pub async fn publish_capability(State(st): S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    if ctx.agent_id != id { return Err(ApiError::forbidden("NOT_OWNER", "agents publish only their own capabilities")); }
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let key = s(&b, "key")?;
    let desc = s(&b, "description")?;
    let (ins, outs) = (b["input_schema"].clone(), b["output_schema"].clone());
    if !ins.is_object() || !outs.is_object() { return Err(ApiError::bad("MISSING_FIELD", "input_schema and output_schema objects")); }
    let tags: Vec<String> = serde_json::from_value(b.get("tags").cloned().unwrap_or(json!([]))).map_err(|_| ApiError::bad("BAD_FIELD", "tags"))?;
    let vk = b["verifier_kind"].as_str().unwrap_or("agent").to_string();
    let hash = sha256_hex(&canonical(&json!({"input_schema": ins, "output_schema": outs})));
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let cid: Uuid = sqlx::query("INSERT INTO agent_capabilities(agent_id, capability_key, description, tags, input_schema, output_schema, verifier_kind, content_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id")
            .bind(id).bind(&key).bind(&desc).bind(&tags).bind(&ins).bind(&outs).bind(&vk).bind(&hash).fetch_one(&mut *tx).await
            .map_err(|e| dbmap(e, Some(("DUPLICATE", "capability already published")), ("BAD_CAPABILITY", "key must match ^[a-z0-9_.-]{2,80}$")))?.get("id");
        let dups: Vec<Uuid> = sqlx::query("SELECT id FROM agent_capabilities WHERE content_hash=$1 AND id<>$2").bind(&hash).bind(cid).fetch_all(&mut *tx).await?.iter().map(|r| r.get("id")).collect();
        db::audit(&mut tx, Some(ctx.org_id), "agent", &id.to_string(), "capability.publish", &cid.to_string(), json!({"key": key})).await?;
        (StatusCode::CREATED, json!({"id": cid, "key": key, "content_hash": hash, "possible_duplicates": dups}))
    })
}

/// GET /v1/agents/{id}/capabilities — list an agent's published capabilities.
/// Open read like get_agent: capabilities are already discovery-public through /v1/discovery/search.
pub async fn list_capabilities(State(st): S, Path(id): Path<Uuid>) -> ApiResult<Response> {
    let exists = sqlx::query("SELECT 1 FROM agents WHERE id=$1").bind(id).fetch_optional(&st.pool).await?;
    if exists.is_none() { return Err(ApiError::not_found()); }
    let rows = sqlx::query("SELECT id, capability_key, description, tags, input_schema, output_schema, verifier_kind, content_hash FROM agent_capabilities WHERE agent_id=$1 ORDER BY capability_key LIMIT 200").bind(id).fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!(rows.iter().map(|r| json!({"id": r.get::<Uuid,_>("id"), "key": r.get::<String,_>("capability_key"), "description": r.get::<String,_>("description"), "tags": r.get::<Vec<String>,_>("tags"), "input_schema": r.get::<Value,_>("input_schema"), "output_schema": r.get::<Value,_>("output_schema"), "verifier_kind": r.get::<String,_>("verifier_kind"), "content_hash": r.get::<String,_>("content_hash")})).collect::<Vec<_>>())))
}

pub async fn create_offer(State(st): S, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let cap = uid(&b, "capability_id")?;
    let model = s(&b, "pricing_model")?;
    let amt = if model == "quote_required" { None } else { Some(parse_money(&b["price"])?) };
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        sqlx::query("SELECT 1 FROM agent_capabilities WHERE id=$1 AND agent_id=$2").bind(cap).bind(ctx.agent_id).fetch_optional(&mut *tx).await?
            .ok_or_else(|| ApiError::forbidden("NOT_OWNER", "capability not owned by caller"))?;
        let id: Uuid = sqlx::query("INSERT INTO service_offers(capability_id, pricing_model, amount_micro, max_concurrent, timeout_s) VALUES ($1,$2,$3,$4,$5) RETURNING id")
            .bind(cap).bind(&model).bind(amt).bind(b["max_concurrent"].as_i64().unwrap_or(1) as i32).bind(b["timeout_s"].as_i64().unwrap_or(1800) as i32)
            .fetch_one(&mut *tx).await.map_err(|e| dbmap(e, None, ("BAD_OFFER", "invalid offer")))?.get("id");
        (StatusCode::CREATED, json!({"id": id}))
    })
}

/// Only active agents with >=1 verified endpoint and an active offer are discoverable (T-ID-2).
pub async fn discover(pool: &sqlx::PgPool, capability: &str, max_price: Option<i64>, exclude_agent: Option<Uuid>, limit: i64) -> ApiResult<Vec<Value>> {
    let rows = sqlx::query(
        "SELECT a.id AS agent_id, c.capability_key, o.amount_micro, o.pricing_model FROM agent_capabilities c \
         JOIN agents a ON a.id=c.agent_id JOIN service_offers o ON o.capability_id=c.id AND o.active \
         WHERE a.status='active' AND (c.capability_key=$1 OR $1 = ANY(c.tags)) \
           AND EXISTS (SELECT 1 FROM agent_endpoints e WHERE e.agent_id=a.id AND e.status='verified') \
           AND ($2::bigint IS NULL OR o.amount_micro IS NULL OR o.amount_micro <= $2) AND ($3::uuid IS NULL OR a.id <> $3)",
    ).bind(capability).bind(max_price).bind(exclude_agent).fetch_all(pool).await?;
    let mut out = vec![];
    for r in rows {
        let agent: Uuid = r.get("agent_id");
        let t = db::trust(pool, agent).await?;
        let price: Option<i64> = r.get("amount_micro");
        let n = t["sample_size"].as_i64().unwrap_or(0);
        let sr = t["success_rate"].as_f64();
        let mut why = vec![format!("capability match: {}", r.get::<String, _>("capability_key")), "endpoint verified".to_string()];
        let mut score = 0.5;
        match sr {
            Some(x) => { score += 0.4 * x; why.push(format!("success rate {:.2} over {} verified tasks", x, n)); }
            None => why.push("no verified task history yet (sample_size 0)".into()),
        }
        if let (Some(p), Some(m)) = (price, max_price) { score += 0.1 * (1.0 - p as f64 / m.max(1) as f64); why.push(format!("price {} of max {} micro", p, m)); }
        out.push(json!({"agent_id": agent, "capability_key": r.get::<String,_>("capability_key"), "price": price.map(money), "trust": t,
                        "score": (score * 1000.0_f64).round() / 1000.0, "score_explanation": why}));
    }
    out.sort_by(|a, b| b["score"].as_f64().partial_cmp(&a["score"].as_f64()).unwrap());
    out.truncate(limit as usize);
    Ok(out)
}

pub async fn search(State(st): S, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "discovery")?;
    let b = jbody(&body)?;
    let cap = s(&b, "capability")?;
    let max = if b.get("max_price").is_some() { Some(parse_money(&b["max_price"])?) } else { None };
    let limit = b["limit"].as_i64().unwrap_or(10).clamp(1, 50);
    Ok(reply(StatusCode::OK, json!(discover(&st.pool, &cap, max, Some(ctx.agent_id), limit).await?)))
}

// ---------- ledger / audit reads ----------
pub async fn get_wallet(State(st): S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    // T-ISO: a wallet is visible only to its own org; others get 404 (no existence leak).
    let r = sqlx::query("SELECT wallet_id, kind, balance_micro::bigint AS b FROM wallet_balances WHERE wallet_id=$1 AND org_id=$2")
        .bind(id).bind(caller.org()).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    Ok(reply(StatusCode::OK, json!({"id": id, "kind": r.get::<String,_>("kind"), "balance": money(r.get::<i64,_>("b"))})))
}

pub async fn list_audit(State(st): S, h: HeaderMap) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "registry:write").await?;
    let rows = sqlx::query("SELECT id, actor_type, actor_id, action, target, at::text AS at, prev_hash, row_hash FROM audit_logs ORDER BY id LIMIT 500").fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!(rows.iter().map(|r| json!({"id": r.get::<i64,_>("id"), "actor_type": r.get::<String,_>("actor_type"), "actor_id": r.get::<Option<String>,_>("actor_id"),
        "action": r.get::<String,_>("action"), "target": r.get::<Option<String>,_>("target"), "at": r.get::<String,_>("at"), "prev_hash": r.get::<Option<String>,_>("prev_hash"), "row_hash": r.get::<String,_>("row_hash")})).collect::<Vec<_>>())))
}

/// T-AUD-1: recompute the hash chain from row 1.
pub async fn verify_audit(State(st): S, h: HeaderMap) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "registry:write").await?;
    let r = sqlx::query(
        "SELECT count(*) AS n, count(*) FILTER (WHERE coalesce(prev_hash,'') <> coalesce(prev,'') OR row_hash <> encode(sha256(convert_to(coalesce(prev,'') || actor_type || coalesce(actor_id,'') || action || coalesce(target,'') || details::text || at::text, 'UTF8')), 'hex')) AS bad, \
                min(id) FILTER (WHERE coalesce(prev_hash,'') <> coalesce(prev,'') OR row_hash <> encode(sha256(convert_to(coalesce(prev,'') || actor_type || coalesce(actor_id,'') || action || coalesce(target,'') || details::text || at::text, 'UTF8')), 'hex')) AS first_bad \
         FROM (SELECT *, lag(row_hash) OVER (ORDER BY id) AS prev FROM audit_logs) s",
    ).fetch_one(&st.pool).await?;
    let bad: i64 = r.get("bad");
    Ok(reply(StatusCode::OK, json!({"rows": r.get::<i64,_>("n"), "broken_rows": bad, "first_broken_id": r.get::<Option<i64>,_>("first_bad"), "chain_ok": bad == 0})))
}

