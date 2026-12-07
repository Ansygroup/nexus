//! Phase 1 M3: the human-approval queue (202 path). A gated action requested by an org agent returns
//! 202 Accepted with a pending approval record; a root decision (`approved`) executes the action in the
//! same transaction that records the decision. Pending approvals expire after 24h (applied lazily at
//! decision time). Every transition is audited; approvals are executable only by their registered kind.
use crate::auth::{self, AppState, NEXUS_ORG};
use crate::db::{self, idem_begin, idem_finish, idem_key};
use crate::error::{ApiError, ApiResult};
use crate::registry::{idem_tx, jbody, reply, s, S};
use axum::body::Bytes;
use axum::extract::{Path, Query};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::HashMap;
use uuid::Uuid;

/// The one action kind the queue can execute today: approving an isolated runtime adapter (ADR-020).
pub const ADAPTER_KIND: &str = "runtime.isolated_adapter_approve";
/// A source check files this when upstream HEAD moved away from a project's pinned SHA. Approving one records
/// the owner's decision ONLY: climbing back needs a manifest and fresh signed evidence at the new SHA.
pub const REPIN_KIND: &str = "registry.source_repinn";

/// File a pending approval. Own transaction; the caller answers 202 with the returned id.
pub async fn request_approval(st: &AppState, org: Option<Uuid>, kind: &str, payload: Value, by_type: &str, by: &str) -> ApiResult<Uuid> {
    let mut tx = st.pool.begin().await?;
    let id: Uuid = sqlx::query("INSERT INTO approvals(org_id, action_kind, action_payload, requested_by_type, requested_by) VALUES ($1,$2,$3,$4,$5) RETURNING id")
        .bind(org).bind(kind).bind(&payload).bind(by_type).bind(by).fetch_one(&mut *tx).await?.get(0);
    // approvals.requested_by_type allows agent|root while audit_logs.actor_type allows agent|human|system:
    // a root-filed request audits as the system acting with root authority (e.g. the automated source check).
    let audit_type = if by_type == "root" { "system" } else { by_type };
    db::audit(&mut tx, org, audit_type, by, "approval.request", &id.to_string(), json!({"action_kind": kind, "payload": payload})).await?;
    tx.commit().await?;
    // ADR-045: an approval waiting is the event that needs a human, so it goes out immediately; it is also
    // recorded so the digest keeps showing it until it is decided.
    crate::notify::record_event(&st.pool, org, "approval", &id.to_string(), "pending").await;
    crate::notify::report_approval(org, kind, id);
    Ok(id)
}

// A macro rather than a `const`: sqlx 0.9 refuses a string built at runtime unless it is explicitly asserted safe,
// and that check is only worth having if it stays on. `concat!` over literals gives every query below a
// `&'static str`, so the audit sqlx asks for is a fact about the code, not a promise in a comment.
macro_rules! cols { () => { "id, org_id, action_kind, action_payload, status, requested_by_type, requested_by, decided_by, decision_notes, created_at, decided_at, expires_at" }; }

fn row_json(r: &sqlx::postgres::PgRow) -> Value {
    json!({
        "approval_id": r.get::<Uuid, _>("id"),
        "org_id": r.get::<Option<Uuid>, _>("org_id"),
        "action_kind": r.get::<String, _>("action_kind"),
        "action_payload": r.get::<Value, _>("action_payload"),
        "status": r.get::<String, _>("status"),
        "requested_by_type": r.get::<String, _>("requested_by_type"),
        "requested_by": r.get::<String, _>("requested_by"),
        "decided_by": r.get::<Option<String>, _>("decided_by"),
        "decision_notes": r.get::<Option<String>, _>("decision_notes"),
        "created_at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
        "decided_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("decided_at").map(|d| d.to_rfc3339()),
        "expires_at": r.get::<chrono::DateTime<chrono::Utc>, _>("expires_at").to_rfc3339(),
    })
}

/// Root only: list approvals, newest first (200-row cap); optional ?status=pending|approved|denied|expired.
pub async fn list_approvals(st: S, h: HeaderMap, Query(q): Query<HashMap<String, String>>) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "approvals:decide").await?;
    let rows = match q.get("status") {
        Some(filter) => {
            if !["pending", "approved", "denied", "expired"].contains(&filter.as_str()) {
                return Err(ApiError::bad("BAD_FIELD", "status must be pending|approved|denied|expired"));
            }
            sqlx::query(concat!("SELECT ", cols!(), " FROM approvals WHERE status=$1 ORDER BY created_at DESC LIMIT 200")).bind(filter).fetch_all(&st.pool).await?
        }
        None => sqlx::query(concat!("SELECT ", cols!(), " FROM approvals ORDER BY created_at DESC LIMIT 200")).fetch_all(&st.pool).await?,
    };
    Ok(reply(StatusCode::OK, json!({"approvals": rows.iter().map(row_json).collect::<Vec<_>>()})))
}

/// Root only: decide a pending approval. `approved` executes the action in the same transaction; `denied`
/// only records the refusal. Expired or already-decided approvals refuse with 409.
pub async fn decide_approval(st: S, Path(id): Path<Uuid>, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "approvals:decide").await?;
    let b = jbody(&body)?;
    let decision = s(&b, "decision")?;
    if !["approved", "denied"].contains(&decision.as_str()) {
        return Err(ApiError::bad("BAD_FIELD", "decision must be approved|denied"));
    }
    let notes = b["notes"].as_str().unwrap_or("").to_string();
    let reviewer = b["reviewer"].as_str().unwrap_or("root").to_string();
    idem_tx!(st, NEXUS_ORG, h, uri, body, |tx| {
        let r = sqlx::query(concat!("SELECT ", cols!(), " FROM approvals WHERE id=$1 FOR UPDATE")).bind(id).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        let status: String = r.get("status");
        if status == "pending" && r.get::<chrono::DateTime<chrono::Utc>, _>("expires_at") < chrono::Utc::now() {
            sqlx::query("UPDATE approvals SET status='expired' WHERE id=$1").bind(id).execute(&mut *tx).await?;
            return Err(ApiError::conflict("APPROVAL_EXPIRED", "the approval expired undecided; file a fresh request"));
        }
        if status != "pending" {
            return Err(ApiError::conflict("APPROVAL_DECIDED", format!("approval already {status}")));
        }
        let org: Option<Uuid> = r.get("org_id");
        let kind: String = r.get("action_kind");
        let mut executed = false;
        if decision == "approved" {
            match kind.as_str() {
                ADAPTER_KIND => {
                    let adapter = r.get::<Value, _>("action_payload")["adapter"].as_str().unwrap_or("").to_string();
                    if adapter.is_empty() {
                        return Err(ApiError::bad("BAD_PAYLOAD", "approval payload lacks adapter"));
                    }
                    sqlx::query("INSERT INTO isolated_adapters(adapter, approved_by) VALUES ($1,$2) ON CONFLICT (adapter) DO NOTHING")
                        .bind(&adapter).bind(format!("approval:{id}")).execute(&mut *tx).await?;
                    db::audit(&mut tx, None, "system", "approval", "runtime.isolated_adapter_approve", &adapter, json!({"approval_id": id})).await?;
                    executed = true;
                }
                REPIN_KIND => {
                    // The approval records the owner's decision; it deliberately re-pins nothing. Re-registration
                    // at the new SHA plus a fresh signed runner-evidence run are still required before any climb.
                    let payload = r.get::<Value, _>("action_payload");
                    db::audit(&mut tx, org, "system", "approval", "registry.source_repinn", payload["project_id"].as_str().unwrap_or(""), json!({"approval_id": id, "old_sha": payload["old_sha"], "new_head_sha": payload["new_head_sha"], "note": "approved; re-registration at the new pin plus fresh signed evidence are still required"})).await?;
                    executed = false;
                }
                _ => return Err(ApiError::bad("UNKNOWN_ACTION_KIND", format!("no executor for action_kind {kind}"))),
            }
        }
        sqlx::query("UPDATE approvals SET status=$2, decided_by=$3, decided_at=now(), decision_notes=$4 WHERE id=$1")
            .bind(id).bind(&decision).bind(&reviewer).bind(&notes).execute(&mut *tx).await?;
        db::audit(&mut tx, org, "human", &reviewer, "approval.decide", &id.to_string(), json!({"decision": decision, "action_kind": kind, "executed": executed})).await?;
        (StatusCode::OK, json!({"approval_id": id, "status": decision, "executed": executed}))
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn adapter_kind_is_namespaced() {
        assert!(super::ADAPTER_KIND.starts_with("runtime."));
    }
}
