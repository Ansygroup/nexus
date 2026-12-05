//! ADR-041: several admin tokens instead of one static root token.
//! A token is minted with a name, a set of scopes and an expiry; only its sha256 is stored and the
//! plaintext is returned exactly once. The env root token keeps working with every scope, so nothing
//! that used it breaks; a database token carries only what it was minted with.
use crate::auth;
use crate::canon::sha256_hex;
use crate::error::{ApiError, ApiResult};
use crate::registry::{jbody, reply, s, S};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use rand::RngCore;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

/// Mint a token. Requires the `tokens:admin` scope itself, so a scoped token cannot widen the set.
pub async fn create_token(State(st): S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "tokens:admin").await?;
    let b = jbody(&body)?;
    let name = s(&b, "name")?;
    let scopes: Vec<String> = b["scopes"].as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    if scopes.is_empty() { return Err(ApiError::bad("BAD_SCOPES", "at least one scope is required")); }
    for sc in &scopes {
        if !auth::ADMIN_SCOPES.contains(&sc.as_str()) {
            return Err(ApiError::bad("BAD_SCOPE", format!("unknown scope {sc}; known: {}", auth::ADMIN_SCOPES.join(", "))));
        }
    }
    let days = b["expires_in_days"].as_i64().unwrap_or(90);
    if !(1..=3650).contains(&days) { return Err(ApiError::bad("BAD_EXPIRY", "expires_in_days must be 1..3650")); }
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    let token = format!("nxs_admin_{}", hex::encode(raw));
    let id: Uuid = sqlx::query(
        "INSERT INTO admin_tokens(name, token_sha256, scopes, expires_at, created_by) \
         VALUES ($1,$2,$3, now() + ($4 * interval '1 day'), 'admin') RETURNING id")
        .bind(&name).bind(sha256_hex(token.as_bytes())).bind(&scopes).bind(days)
        .fetch_one(&st.pool).await?.get("id");
    // The plaintext is in this response and nowhere else: only the sha256 above is stored.
    Ok(reply(StatusCode::CREATED, json!({
        "id": id, "name": name, "scopes": scopes, "expires_in_days": days, "token": token,
        "note": "shown once; only its sha256 is stored"
    })))
}

/// Metadata only, never a value: name, scopes, expiry, revocation and last use.
pub async fn list_tokens(State(st): S, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "tokens:admin").await?;
    let rows = sqlx::query(
        "SELECT id, name, scopes, created_at::text AS created_at, expires_at::text AS expires_at, \
         revoked_at::text AS revoked_at, last_used_at::text AS last_used_at \
         FROM admin_tokens ORDER BY created_at DESC LIMIT 200")
        .fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!(rows.iter().map(|r| json!({
        "id": r.get::<Uuid, _>("id"),
        "name": r.get::<String, _>("name"),
        "scopes": r.get::<Vec<String>, _>("scopes"),
        "created_at": r.get::<Option<String>, _>("created_at"),
        "expires_at": r.get::<Option<String>, _>("expires_at"),
        "revoked_at": r.get::<Option<String>, _>("revoked_at"),
        "last_used_at": r.get::<Option<String>, _>("last_used_at")
    })).collect::<Vec<Value>>())))
}

/// Revoke. The row stays, so `list` still shows what existed and when it was killed.
pub async fn revoke_token(State(st): S, Path(id): Path<Uuid>, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "tokens:admin").await?;
    let row = sqlx::query("UPDATE admin_tokens SET revoked_at = now() WHERE id=$1 AND revoked_at IS NULL RETURNING id")
        .bind(id).fetch_optional(&st.pool).await?;
    if row.is_none() { return Err(ApiError::not_found()); }
    Ok(reply(StatusCode::OK, json!({"id": id, "revoked": true})))
}
