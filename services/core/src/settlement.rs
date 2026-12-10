//! Phase 1 M2: Muse review state, the idempotent settlement worker, refund/dispute hooks (simulated),
//! reconciliation against a provider statement, and the locked real-payments surface.
//!
//! Flow: verifier pass -> VERIFIED ("awaiting_muse_review") -> POST /review approve -> payment_settlements row
//! (pending) -> worker: SimulatedProvider.capture (may answer settlement_pending; reconciled on a later round)
//! -> one idempotent settle txn (5% placeholder fee) -> SETTLED. Inconclusive never pays.
use crate::auth::{self, AppState, FEES_WALLET, NEXUS_ORG};
use crate::canon::sha256_hex;
use crate::db::{self, idem_begin, idem_finish, idem_key, money, Tx};
use crate::error::{ApiError, ApiResult};
use crate::payments::{self, AmlNotConfigured, Intent, PaymentProvider, ProviderStatus, SimulatedProvider, StatementLine};
use crate::registry::{idem_tx, jbody, reply, s, S};
use crate::tasks::{load_contract, load_task, refund_escrow};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::{json, Value};
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

fn intent(task: Uuid, amount: i64, fee: i64) -> Intent {
    Intent { task_id: task.to_string(), currency: payments::SANDBOX_CURRENCY.into(), amount_micro: amount, fee_micro: fee }
}

/// Audit one payment-path call (every provider call and every refused real-money attempt lands here).
async fn audit_pay(tx: &mut Tx<'_>, org: Option<Uuid>, actor: &str, action: &str, target: &str, details: Value) -> ApiResult<()> {
    db::audit(tx, org, "system", actor, action, target, details).await
}

/// Refund through the provider seam (tasks::refund_escrow calls SimulatedProvider.refund and audits it).
async fn refund_via_provider(tx: &mut Tx<'_>, task: Uuid, _amount: i64, _actor: &str) -> ApiResult<Option<Uuid>> {
    refund_escrow(tx, task).await
}

// ---------- Muse review (root token = the sandbox stand-in for the Muse reviewer console) ----------
pub async fn review(st: S, Path(id): Path<Uuid>, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "settlement:write").await?;
    let b = jbody(&body)?;
    let reviewer = s(&b, "reviewer")?;
    if reviewer.is_empty() || reviewer.len() > 80 { return Err(ApiError::bad("BAD_FIELD", "reviewer 1..80 chars")); }
    let verdict = s(&b, "verdict")?;
    if !["approve", "reject", "escalate_owner"].contains(&verdict.as_str()) { return Err(ApiError::bad("BAD_FIELD", "verdict must be approve|reject|escalate_owner")); }
    let notes = b["notes"].as_str().unwrap_or("").to_string();
    let pending_rounds = b["simulate_pending_rounds"].as_i64().unwrap_or(0);
    if !(0..=10).contains(&pending_rounds) { return Err(ApiError::bad("BAD_FIELD", "simulate_pending_rounds 0..10")); }
    idem_tx!(st, NEXUS_ORG, h, uri, body, |tx| {
        let t = load_task(&mut tx, id).await?;
        let c = load_contract(&mut tx, id).await?.ok_or_else(ApiError::not_found)?;
        let actor = format!("reviewer:{}", reviewer);
        // Inconclusive (task still SUBMITTED with an inconclusive verdict) can be rejected or escalated, never approved.
        let last_verdict: Option<String> = sqlx::query("SELECT v.verdict FROM verification_results v JOIN task_deliverables d ON d.id=v.deliverable_id WHERE d.contract_id=$1 ORDER BY v.created_at DESC LIMIT 1")
            .bind(c.id).fetch_optional(&mut *tx).await?.map(|r| r.get(0));
        let reviewable = t.state == "VERIFIED" || (t.state == "SUBMITTED" && last_verdict.as_deref() == Some("inconclusive"));
        if !reviewable { return Err(ApiError::conflict("NOT_REVIEWABLE", format!("task is {} (review needs VERIFIED, or SUBMITTED after an inconclusive verdict)", t.state))); }
        if t.state == "SUBMITTED" && verdict == "approve" {
            db::audit(&mut tx, None, "human", &actor, "review.approve_inconclusive_refused", &id.to_string(), json!({})).await?;
            tx.commit().await?;
            return Err(ApiError::conflict("INCONCLUSIVE_NEVER_PAYS", "an inconclusive verification can't be approved for payment; reject it or escalate to the owner (GR-3)"));
        }
        let open_dispute: bool = sqlx::query("SELECT 1 FROM disputes WHERE task_id=$1 AND status='open'").bind(id).fetch_optional(&mut *tx).await?.is_some();
        if open_dispute { return Err(ApiError::conflict("DISPUTE_OPEN", "resolve the open dispute first")); }
        let already: bool = sqlx::query("SELECT 1 FROM payment_settlements WHERE task_id=$1").bind(id).fetch_optional(&mut *tx).await?.is_some();
        if already && verdict == "approve" { return Err(ApiError::conflict("ALREADY_APPROVED", "a settlement is already queued for this task")); }
        let rid: Uuid = sqlx::query("INSERT INTO task_reviews(task_id, reviewer, verdict, notes, at_state) VALUES ($1,$2,$3,$4,$5) RETURNING id")
            .bind(id).bind(&reviewer).bind(&verdict).bind(&notes).bind(&t.state).fetch_one(&mut *tx).await?.get(0);
        let mut out = json!({"review_id": rid, "task_id": id, "verdict": verdict, "reviewer": reviewer});
        match verdict.as_str() {
            "approve" => {
                let fee = payments::fee_for(c.amount, st.fee_bps);
                let q = SimulatedProvider.quote(&intent(id, c.amount, fee)).map_err(|e| ApiError::conflict("PROVIDER_REFUSED", format!("{:?}", e)))?;
                audit_pay(&mut tx, None, &actor, "payment.quote", &id.to_string(), q).await?;
                let sid: Uuid = sqlx::query("INSERT INTO payment_settlements(task_id, amount_micro, fee_micro, pending_rounds) VALUES ($1,$2,$3,$4) RETURNING id")
                    .bind(id).bind(c.amount).bind(fee).bind(pending_rounds as i32).fetch_one(&mut *tx).await?.get(0);
                audit_pay(&mut tx, None, &actor, "payment.settlement_queued", &sid.to_string(), json!({"task": id, "amount": money(c.amount), "fee": money(fee)})).await?;
                out["state"] = json!("VERIFIED");
                out["settlement"] = json!({"id": sid, "status": "pending", "amount": money(c.amount), "fee": money(fee), "provider_receives": money(c.amount - fee)});
            }
            "reject" => {
                let mid = if t.state == "VERIFIED" { "DISPUTED" } else { "FAILED" };
                db::transition(&mut tx, id, mid, &actor).await?;
                let r = refund_via_provider(&mut tx, id, c.amount, &actor).await?;
                sqlx::query("INSERT INTO reputation_events(agent_id, task_id, kind, evidence_ref) VALUES ($1,$2,'task_fail',$3) ON CONFLICT DO NOTHING")
                    .bind(c.provider).bind(id).bind(rid.to_string()).execute(&mut *tx).await?;
                let v = db::transition(&mut tx, id, "REFUNDED", &actor).await?;
                out["state"] = json!("REFUNDED");
                out["state_version"] = json!(v);
                out["refund_transaction_id"] = json!(r);
            }
            _ => { out["state"] = json!(t.state); out["note"] = json!("escalated to the owner; nothing pays until a later approve"); }
        }
        db::audit(&mut tx, None, "human", &actor, "review.record", &rid.to_string(), json!({"task": id, "verdict": verdict, "at_state": t.state})).await?;
        (StatusCode::CREATED, out)
    })
}

// ---------- settlement worker ----------
/// One pass over queued settlements. Idempotent: each row is locked (SKIP LOCKED), the ledger post is keyed
/// `task:{id}:settle`, and a `settlement_pending` provider answer is retried on the next pass, never re-posted.
pub async fn run_settlements_once(st: &AppState) -> ApiResult<Vec<Value>> {
    let ids: Vec<Uuid> = sqlx::query("SELECT id FROM payment_settlements WHERE status IN ('pending','settlement_pending') ORDER BY created_at LIMIT 50")
        .fetch_all(&st.pool).await?.iter().map(|r| r.get(0)).collect();
    let mut out = vec![];
    for sid in ids {
        let mut tx = st.pool.begin().await?;
        let row = sqlx::query("SELECT task_id, amount_micro, fee_micro, pending_rounds, attempts FROM payment_settlements WHERE id=$1 AND status IN ('pending','settlement_pending') FOR UPDATE SKIP LOCKED")
            .bind(sid).fetch_optional(&mut *tx).await?;
        let Some(row) = row else { continue };
        let (task, amount, fee, rounds, attempts): (Uuid, i64, i64, i32, i32) = (row.get(0), row.get(1), row.get(2), row.get(3), row.get(4));
        let t = load_task(&mut tx, task).await?;
        let open_dispute = sqlx::query("SELECT 1 FROM disputes WHERE task_id=$1 AND status='open'").bind(task).fetch_optional(&mut *tx).await?.is_some();
        if open_dispute || !(t.state == "VERIFIED" || t.state == "DISPUTED") {
            tx.commit().await?;
            continue;
        }
        let actor = "system:settlement-worker";
        let res = SimulatedProvider.capture(&intent(task, amount, fee), rounds > 0);
        match res {
            Err(e) => {
                sqlx::query("UPDATE payment_settlements SET status='failed', attempts=attempts+1 WHERE id=$1").bind(sid).execute(&mut *tx).await?;
                audit_pay(&mut tx, None, actor, "payment.capture_failed", &sid.to_string(), json!({"task": task, "error": format!("{:?}", e)})).await?;
                out.push(json!({"settlement_id": sid, "task_id": task, "status": "failed"}));
            }
            Ok(r) if r.status == ProviderStatus::Pending => {
                sqlx::query("UPDATE payment_settlements SET status='settlement_pending', attempts=attempts+1, pending_rounds=pending_rounds-1, external_ref=$2 WHERE id=$1")
                    .bind(sid).bind(&r.external_ref).execute(&mut *tx).await?;
                audit_pay(&mut tx, None, actor, "payment.capture", &sid.to_string(), json!({"task": task, "provider": "simulated", "status": "settlement_pending", "external_ref": r.external_ref, "attempt": attempts + 1})).await?;
                out.push(json!({"settlement_id": sid, "task_id": task, "status": "settlement_pending"}));
            }
            Ok(r) => {
                let c = load_contract(&mut tx, task).await?.ok_or_else(ApiError::not_found)?;
                let escrow = db::wallet(&mut tx, t.requester_org, "org_escrow").await?;
                let pay = db::wallet(&mut tx, c.provider_org, "org_available").await?;
                let txn = db::post_txn(&mut tx, "settle", Some(task), &format!("task:{}:settle", task), &[(escrow, -amount), (pay, amount - fee), (FEES_WALLET, fee)]).await?;
                // A settle after a dispute counts as dispute_won for the provider; otherwise task_success.
                let kind = if t.state == "DISPUTED" { "dispute_won" } else { "task_success" };
                sqlx::query("INSERT INTO reputation_events(agent_id, task_id, kind, evidence_ref) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING")
                    .bind(c.provider).bind(task).bind(kind).bind(sid.to_string()).execute(&mut *tx).await?;
                let v = db::transition(&mut tx, task, "SETTLED", actor).await?;
                sqlx::query("UPDATE payment_settlements SET status='settled', attempts=attempts+1, external_ref=$2, ledger_txn=$3, settled_at=now() WHERE id=$1")
                    .bind(sid).bind(&r.external_ref).bind(txn).execute(&mut *tx).await?;
                audit_pay(&mut tx, None, actor, "payment.capture", &sid.to_string(), json!({"task": task, "provider": "simulated", "status": "settled", "external_ref": r.external_ref, "ledger_txn": txn, "attempt": attempts + 1})).await?;
                out.push(json!({"settlement_id": sid, "task_id": task, "status": "settled", "state_version": v, "ledger_transaction_id": txn}));
            }
        }
        tx.commit().await?;
    }
    Ok(out)
}

/// Background loop (NEXUS_SETTLE_INTERVAL_MS, default 500; 0 = off, use the sandbox endpoint).
pub fn spawn_worker(st: Arc<AppState>, interval_ms: u64) {
    if interval_ms == 0 { return; }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(interval_ms)).await;
            if let Err(e) = run_settlements_once(&st).await { eprintln!("settlement worker: {}", e.code); }
        }
    });
}

pub async fn sandbox_run_settlements(State(st): S, h: HeaderMap) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "settlement:write").await?;
    Ok(reply(StatusCode::OK, json!({"processed": run_settlements_once(&st).await?})))
}

pub async fn get_settlement(State(st): S, Path(id): Path<Uuid>, h: HeaderMap) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "settlement:write").await?;
    let r = sqlx::query("SELECT id, status, amount_micro, fee_micro, attempts, external_ref, ledger_txn, provider, currency FROM payment_settlements WHERE task_id=$1")
        .bind(id).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    Ok(reply(StatusCode::OK, json!({"id": r.get::<Uuid,_>(0), "task_id": id, "status": r.get::<String,_>(1), "amount_micro": r.get::<i64,_>(2), "fee_micro": r.get::<i64,_>(3),
        "attempts": r.get::<i32,_>(4), "external_ref": r.get::<Option<String>,_>(5), "ledger_transaction_id": r.get::<Option<Uuid>,_>(6), "provider": r.get::<String,_>(7), "currency": r.get::<String,_>(8)})))
}

// ---------- disputes (simulated) ----------
/// The requester can dispute a VERIFIED task before it settles. It blocks settlement until resolved.
pub async fn open_dispute(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let reason = s(&b, "reason")?;
    if reason.is_empty() || reason.len() > 2000 { return Err(ApiError::bad("BAD_FIELD", "reason 1..2000 chars")); }
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let t = load_task(&mut tx, id).await?;
        if t.requester != ctx.agent_id { return Err(ApiError::forbidden("NOT_REQUESTER", "only the requester can open a dispute")); }
        if t.state != "VERIFIED" { return Err(ApiError::conflict("ILLEGAL_TRANSITION", format!("disputes can be opened while VERIFIED (task is {})", t.state))); }
        let v = db::transition(&mut tx, id, "DISPUTED", &format!("agent:{}", ctx.agent_id)).await?;
        let did: Uuid = sqlx::query("INSERT INTO disputes(task_id, opened_by_agent, reason) VALUES ($1,$2,$3) RETURNING id")
            .bind(id).bind(ctx.agent_id).bind(&reason).fetch_one(&mut *tx).await?.get(0);
        let held = sqlx::query("UPDATE payment_settlements SET status='cancelled' WHERE task_id=$1 AND status IN ('pending','settlement_pending') RETURNING id")
            .bind(id).fetch_optional(&mut *tx).await?.is_some();
        db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "dispute.open", &did.to_string(), json!({"task": id, "settlement_held": held})).await?;
        // ADR-045: an open dispute is the thing the owner must hear about, so it is one digest line of its own.
        let dorg = db::task_org(&mut tx, id).await?;
        db::report_event(&mut tx, dorg, "dispute", &did.to_string(), "open").await?;
        (StatusCode::CREATED, json!({"dispute_id": did, "task_id": id, "state": "DISPUTED", "state_version": v, "settlement_held": held}))
    })
}

// ---------- dispute evidence (M3) ----------
macro_rules! dispute_cols { () => { "d.id, d.task_id, d.opened_by_agent, d.reason, d.status, d.resolution_notes, d.created_at, d.resolved_at, d.evidence_deadline_at, t.requester_agent, c.provider_agent" }; }
macro_rules! dispute_join { () => { "FROM disputes d JOIN task_requests t ON t.id=d.task_id LEFT JOIN task_contracts c ON c.task_id=t.id" }; }

/// A party to an open dispute (requester or provider) submits evidence until the evidence deadline.
pub async fn submit_dispute_evidence(st: S, Path(did): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let kind = s(&b, "kind")?;
    if !["log", "artifact", "message", "other"].contains(&kind.as_str()) { return Err(ApiError::bad("BAD_FIELD", "kind must be log|artifact|message|other")); }
    let evbody = s(&b, "body")?;
    if evbody.is_empty() || evbody.len() > 10000 { return Err(ApiError::bad("BAD_FIELD", "body 1..10000 chars")); }
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let d = sqlx::query(concat!("SELECT ", dispute_cols!(), " ", dispute_join!(), " WHERE d.id=$1 FOR UPDATE OF d")).bind(did).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        let status: String = d.get("status");
        if status != "open" && status != "appealed" { return Err(ApiError::conflict("DISPUTE_CLOSED", "evidence only while the dispute is open or under arbitration")); }
        let (req, prov): (Uuid, Option<Uuid>) = (d.get("requester_agent"), d.get("provider_agent"));
        if ctx.agent_id != req && Some(ctx.agent_id) != prov { return Err(ApiError::forbidden("NOT_PARTY", "only the requester or the provider can submit evidence")); }
        if d.get::<chrono::DateTime<chrono::Utc>, _>("evidence_deadline_at") < chrono::Utc::now() { return Err(ApiError::conflict("EVIDENCE_CLOSED", "the evidence deadline has passed")); }
        // (an appeal resets the deadline to a fresh 24h arbitration window, so no special case is needed here)
        let eid: i64 = sqlx::query("INSERT INTO dispute_evidence(dispute_id, submitted_by, kind, body) VALUES ($1,$2,$3,$4) RETURNING id")
            .bind(did).bind(ctx.agent_id).bind(&kind).bind(&evbody).fetch_one(&mut *tx).await?.get(0);
        db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "dispute.evidence", &eid.to_string(), json!({"dispute": did, "kind": kind})).await?;
        (StatusCode::CREATED, json!({"evidence_id": eid, "dispute_id": did, "kind": kind}))
    })
}

/// A party (signed) or root reads the dispute with its evidence trail, newest first.
pub async fn get_dispute(st: S, Path(did): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let root = auth::require_admin(&st, &h, "settlement:write").await.is_ok();
    let d = sqlx::query(concat!("SELECT ", dispute_cols!(), " ", dispute_join!(), " WHERE d.id=$1")).bind(did).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    if !root {
        let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
        let (req, prov): (Uuid, Option<Uuid>) = (d.get("requester_agent"), d.get("provider_agent"));
        if ctx.agent_id != req && Some(ctx.agent_id) != prov { return Err(ApiError::forbidden("NOT_PARTY", "only a party or root can read a dispute")); }
    }
    let ev = sqlx::query("SELECT id, submitted_by, kind, body, created_at FROM dispute_evidence WHERE dispute_id=$1 ORDER BY created_at DESC, id DESC LIMIT 100").bind(did).fetch_all(&st.pool).await?;
    let ap = sqlx::query("SELECT appealed_by_agent, original_resolution, reason, arbitration_notes, arbitrated_at, created_at FROM dispute_appeals WHERE dispute_id=$1").bind(did).fetch_optional(&st.pool).await?;
    let appeal = match ap {
        Some(a) => json!({
            "appealed_by_agent": a.get::<Uuid, _>("appealed_by_agent"), "original_resolution": a.get::<String, _>("original_resolution"),
            "reason": a.get::<String, _>("reason"), "arbitration_notes": a.get::<Option<String>, _>("arbitration_notes"),
            "arbitrated_at": a.get::<Option<chrono::DateTime<chrono::Utc>>, _>("arbitrated_at").map(|t| t.to_rfc3339()),
            "created_at": a.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
        }),
        None => Value::Null,
    };
    Ok(reply(StatusCode::OK, json!({
        "appeal": appeal,
        "dispute_id": d.get::<Uuid, _>("id"), "task_id": d.get::<Uuid, _>("task_id"), "opened_by_agent": d.get::<Uuid, _>("opened_by_agent"),
        "reason": d.get::<String, _>("reason"), "status": d.get::<String, _>("status"),
        "resolution_notes": d.get::<Option<String>, _>("resolution_notes"),
        "created_at": d.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
        "resolved_at": d.get::<Option<chrono::DateTime<chrono::Utc>>, _>("resolved_at").map(|t| t.to_rfc3339()),
        "evidence_deadline_at": d.get::<chrono::DateTime<chrono::Utc>, _>("evidence_deadline_at").to_rfc3339(),
        "evidence": ev.iter().map(|e| json!({"evidence_id": e.get::<i64, _>("id"), "submitted_by": e.get::<Uuid, _>("submitted_by"), "kind": e.get::<String, _>("kind"), "body": e.get::<String, _>("body"), "created_at": e.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339()})).collect::<Vec<_>>(),
    })))
}

/// Root (Muse reviewer / owner stand-in): resolve with `refund` (escrow back) or `settle` (worker pays).
pub async fn resolve_dispute(st: S, Path(did): Path<Uuid>, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "settlement:write").await?;
    let b = jbody(&body)?;
    let resolution = s(&b, "resolution")?;
    if !["refund", "settle"].contains(&resolution.as_str()) { return Err(ApiError::bad("BAD_FIELD", "resolution must be refund|settle")); }
    let reviewer = s(&b, "reviewer")?;
    let notes = b["notes"].as_str().unwrap_or("").to_string();
    idem_tx!(st, NEXUS_ORG, h, uri, body, |tx| {
        let r = sqlx::query("SELECT task_id, status FROM disputes WHERE id=$1 FOR UPDATE").bind(did).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        let (task, status): (Uuid, String) = (r.get(0), r.get(1));
        if status != "open" { return Err(ApiError::conflict("DISPUTE_CLOSED", "dispute already resolved")); }
        let t = load_task(&mut tx, task).await?;
        let c = load_contract(&mut tx, task).await?.ok_or_else(ApiError::not_found)?;
        let actor = format!("reviewer:{}", reviewer);
        let mut out = json!({"dispute_id": did, "task_id": task, "resolution": resolution});
        sqlx::query("UPDATE disputes SET status=$2, resolution_notes=$3, resolved_at=now() WHERE id=$1")
            .bind(did).bind(if resolution == "refund" { "resolved_refund" } else { "resolved_settle" }).bind(&notes).execute(&mut *tx).await?;
        if resolution == "refund" {
            let rf = refund_via_provider(&mut tx, task, c.amount, &actor).await?;
            sqlx::query("INSERT INTO reputation_events(agent_id, task_id, kind, evidence_ref) VALUES ($1,$2,'dispute_lost',$3) ON CONFLICT DO NOTHING")
                .bind(c.provider).bind(task).bind(did.to_string()).execute(&mut *tx).await?;
            let v = db::transition(&mut tx, task, "REFUNDED", &actor).await?;
            sqlx::query("UPDATE payment_settlements SET status='cancelled' WHERE task_id=$1 AND status<>'settled'").bind(task).execute(&mut *tx).await?;
            out["state"] = json!("REFUNDED"); out["state_version"] = json!(v); out["refund_transaction_id"] = json!(rf);
        } else {
            let fee = payments::fee_for(c.amount, st.fee_bps);
            sqlx::query("INSERT INTO payment_settlements(task_id, amount_micro, fee_micro) VALUES ($1,$2,$3) ON CONFLICT (task_id) DO UPDATE SET status='pending' WHERE payment_settlements.status='cancelled'")
                .bind(task).bind(c.amount).bind(fee).execute(&mut *tx).await?;
            audit_pay(&mut tx, None, &actor, "payment.settlement_queued", &task.to_string(), json!({"task": task, "after": "dispute_resolved_settle"})).await?;
            out["state"] = json!(t.state); out["settlement"] = json!("pending");
        }
        db::audit(&mut tx, None, "human", &actor, "dispute.resolve", &did.to_string(), json!({"task": task, "resolution": resolution})).await?;
        let dorg = db::task_org(&mut tx, task).await?;
        db::report_event(&mut tx, dorg, "dispute", &did.to_string(), "resolved").await?;
        (StatusCode::OK, out)
    })
}

// ---------- dispute appeals + arbitration (M3) ----------
const APPEAL_WINDOW_HOURS: i64 = 48;

/// A party appeals a resolved dispute once, within 48h of resolution. The appeal re-opens the dispute
/// for arbitration with a fresh 24h evidence window. Money is never reversed silently: an appealed
/// `settle` puts the still-pending settlement back on hold; an executed refund is final and is only
/// recorded for arbitration (arbitration can then uphold, never re-charge the client).
pub async fn appeal_dispute(st: S, Path(did): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let reason = s(&b, "reason")?;
    if reason.is_empty() || reason.len() > 2000 { return Err(ApiError::bad("BAD_FIELD", "reason 1..2000 chars")); }
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let d = sqlx::query(concat!("SELECT ", dispute_cols!(), " ", dispute_join!(), " WHERE d.id=$1 FOR UPDATE OF d")).bind(did).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        let exists: bool = sqlx::query("SELECT EXISTS(SELECT 1 FROM dispute_appeals WHERE dispute_id=$1)").bind(did).fetch_one(&mut *tx).await?.get(0);
        if exists { return Err(ApiError::conflict("APPEAL_EXISTS", "this dispute was already appealed")); }
        let status: String = d.get("status");
        if status != "resolved_refund" && status != "resolved_settle" { return Err(ApiError::conflict("DISPUTE_NOT_RESOLVED", "only a resolved dispute can be appealed")); }
        let (req, prov): (Uuid, Option<Uuid>) = (d.get("requester_agent"), d.get("provider_agent"));
        if ctx.agent_id != req && Some(ctx.agent_id) != prov { return Err(ApiError::forbidden("NOT_PARTY", "only the requester or the provider can appeal")); }
        let resolved_at = d.get::<Option<chrono::DateTime<chrono::Utc>>, _>("resolved_at").ok_or_else(ApiError::not_found)?;
        if resolved_at + chrono::Duration::hours(APPEAL_WINDOW_HOURS) < chrono::Utc::now() { return Err(ApiError::conflict("APPEAL_CLOSED", "the 48h appeal window has passed")); }
        let aid: Uuid = sqlx::query("INSERT INTO dispute_appeals(dispute_id, appealed_by_agent, original_resolution, reason) VALUES ($1,$2,$3,$4) RETURNING id")
            .bind(did).bind(ctx.agent_id).bind(&status).bind(&reason).fetch_one(&mut *tx).await?.get(0);
        let deadline = chrono::Utc::now() + chrono::Duration::hours(24);
        sqlx::query("UPDATE disputes SET status='appealed', evidence_deadline_at=$2 WHERE id=$1").bind(did).bind(deadline).execute(&mut *tx).await?;
        let mut held = false;
        if status == "resolved_settle" {
            let task: Uuid = d.get("task_id");
            held = sqlx::query("UPDATE payment_settlements SET status='cancelled' WHERE task_id=$1 AND status IN ('pending','settlement_pending') RETURNING id")
                .bind(task).fetch_optional(&mut *tx).await?.is_some();
        }
        db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "dispute.appeal", &aid.to_string(), json!({"dispute": did, "original_resolution": status})).await?;
        let dorg = db::task_org(&mut tx, d.get::<Uuid, _>("task_id")).await?;
        db::report_event(&mut tx, dorg, "dispute", &did.to_string(), "appealed").await?;
        (StatusCode::CREATED, json!({"appeal_id": aid, "dispute_id": did, "status": "appealed", "original_resolution": status,
            "refund_executed_final": status == "resolved_refund", "settlement_held": held, "evidence_deadline_at": deadline.to_rfc3339()}))
    })
}

/// Root arbitration of an appealed dispute: the final ruling. `uphold` (or a ruling equal to the original
/// resolution) restores the original outcome and re-queues a held settlement. `refund` on an appealed
/// settle executes the real refund path (provider refund, REFUNDED, dispute_lost). An executed refund
/// can never be reversed: ruling `settle` on an appealed refund is refused (409 REFUND_FINAL).
pub async fn arbitrate_dispute(st: S, Path(did): Path<Uuid>, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "settlement:write").await?;
    let b = jbody(&body)?;
    let ruling = s(&b, "ruling")?;
    if !["uphold", "refund", "settle"].contains(&ruling.as_str()) { return Err(ApiError::bad("BAD_FIELD", "ruling must be uphold|refund|settle")); }
    let reviewer = s(&b, "reviewer")?;
    let notes = b["notes"].as_str().unwrap_or("").to_string();
    idem_tx!(st, NEXUS_ORG, h, uri, body, |tx| {
        let r = sqlx::query("SELECT task_id, status FROM disputes WHERE id=$1 FOR UPDATE").bind(did).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        let (task, status): (Uuid, String) = (r.get(0), r.get(1));
        if status != "appealed" { return Err(ApiError::conflict("NOT_APPEALED", "only an appealed dispute can be arbitrated")); }
        let a = sqlx::query("SELECT id, original_resolution FROM dispute_appeals WHERE dispute_id=$1 FOR UPDATE").bind(did).fetch_one(&mut *tx).await?;
        let (appeal_id, original): (Uuid, String) = (a.get(0), a.get(1));
        if ruling == "settle" && original == "resolved_refund" {
            return Err(ApiError::conflict("REFUND_FINAL", "the refund was already executed; re-charging the client is not supported, only uphold is possible"));
        }
        let actor = format!("reviewer:{}", reviewer);
        let mut out = json!({"dispute_id": did, "task_id": task, "appeal_id": appeal_id, "ruling": ruling});
        let final_status;
        if ruling == "refund" && original == "resolved_settle" {
            // The settlement is still held (cancelled at appeal), so the escrow can go back for real.
            let c = load_contract(&mut tx, task).await?.ok_or_else(ApiError::not_found)?;
            let rf = refund_via_provider(&mut tx, task, c.amount, &actor).await?;
            sqlx::query("INSERT INTO reputation_events(agent_id, task_id, kind, evidence_ref) VALUES ($1,$2,'dispute_lost',$3) ON CONFLICT DO NOTHING")
                .bind(c.provider).bind(task).bind(did.to_string()).execute(&mut *tx).await?;
            let v = db::transition(&mut tx, task, "REFUNDED", &actor).await?;
            sqlx::query("UPDATE payment_settlements SET status='cancelled' WHERE task_id=$1 AND status<>'settled'").bind(task).execute(&mut *tx).await?;
            final_status = "resolved_refund";
            out["state"] = json!("REFUNDED"); out["state_version"] = json!(v); out["refund_transaction_id"] = json!(rf);
        } else {
            // uphold (or a ruling equal to the original resolution): the original outcome stands.
            final_status = if original == "resolved_refund" { "resolved_refund" } else { "resolved_settle" };
            if final_status == "resolved_settle" {
                let c = load_contract(&mut tx, task).await?.ok_or_else(ApiError::not_found)?;
                let fee = payments::fee_for(c.amount, st.fee_bps);
                sqlx::query("INSERT INTO payment_settlements(task_id, amount_micro, fee_micro) VALUES ($1,$2,$3) ON CONFLICT (task_id) DO UPDATE SET status='pending' WHERE payment_settlements.status='cancelled'")
                    .bind(task).bind(c.amount).bind(fee).execute(&mut *tx).await?;
                audit_pay(&mut tx, None, &actor, "payment.settlement_queued", &task.to_string(), json!({"task": task, "after": "appeal_upheld"})).await?;
                out["settlement"] = json!("pending");
            }
            out["state"] = json!("unchanged");
        }
        sqlx::query("UPDATE disputes SET status=$2 WHERE id=$1").bind(did).bind(final_status).execute(&mut *tx).await?;
        sqlx::query("UPDATE dispute_appeals SET arbitrated_at=now(), arbitration_notes=$2 WHERE id=$1").bind(appeal_id).bind(&notes).execute(&mut *tx).await?;
        db::audit(&mut tx, None, "human", &actor, "dispute.arbitrate", &did.to_string(), json!({"task": task, "ruling": ruling, "final": final_status})).await?;
        let dorg = db::task_org(&mut tx, task).await?;
        db::report_event(&mut tx, dorg, "dispute", &did.to_string(), "resolved").await?;
        out["status"] = json!(final_status);
        (StatusCode::OK, out)
    })
}

// ---------- real-payments surface (locked) ----------
pub fn status_json(st: &AppState) -> Value {
    let cfg = &st.payments;
    let aml = { use payments::AmlScreen; AmlNotConfigured.screen("") };
    json!({"provider": cfg.provider, "providers_available": ["simulated"], "real_provider_slot": "real_provider_stub (refuses every call)",
           "real_payments": {"enabled": false, "compiled_in": payments::REAL_PAYMENTS_COMPILED_IN, "locked": true},
           "g_legal": {"passed": payments::G_LEGAL.passed(), "legal_review_ref": Value::Null, "owner_approval_ref": Value::Null},
           "aml": aml, "kyc_default": "not_configured", "real_money_caps": cfg.caps.to_json(),
           "sandbox_currency": payments::SANDBOX_CURRENCY, "fee_bps_placeholder": st.fee_bps, "config_source": cfg.source})
}

/// Owner decision (via main, 2026-12-10): the settlement configuration is not public information. Provider, the
/// real-payments lock, the caps and the fee answer to an admin token with `settlement:read`.
pub async fn payments_status(State(st): S, h: HeaderMap) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "settlement:read").await?;
    Ok(reply(StatusCode::OK, status_json(&st)))
}

/// Root: runtime config. Any attempt to turn on real payments, raise a real-money cap or pick another provider
/// is refused (403 REAL_PAYMENTS_LOCKED) and audited. There is no code path that changes the lock.
pub async fn sandbox_payments_config(State(st): S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "settlement:write").await?;
    let b = jbody(&body)?;
    let wants_real = b["real_payments"].as_bool() == Some(true) || b["real_payments"]["enabled"].as_bool() == Some(true);
    let wants_provider = b["provider"].as_str().map(|p| p != "simulated").unwrap_or(false);
    let wants_caps = b["real_money_caps"].as_object().map(|o| o.values().any(|v| v.as_i64().unwrap_or(0) != 0)).unwrap_or(false);
    let mut tx = st.pool.begin().await?;
    if wants_real || wants_provider || wants_caps {
        audit_pay(&mut tx, None, "sandbox-root", "payments.config.enable_refused", "payments", json!({"real_payments": wants_real, "provider_change": wants_provider, "caps_change": wants_caps})).await?;
        tx.commit().await?;
        return Err(ApiError::forbidden("REAL_PAYMENTS_LOCKED", "real payments are hard-locked OFF until gate G-LEGAL passes (legal review + owner approval); see docs/phase1/PAYMENTS_ACTIVATION_PREP.md"));
    }
    audit_pay(&mut tx, None, "sandbox-root", "payments.config.read", "payments", json!({})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::OK, status_json(&st)))
}

/// Org: ask for a payment intent. NXC_SANDBOX -> simulated quote. Any other currency is a real-money request:
/// refused with every blocking gate listed (lock, G-LEGAL, KYC, AML, caps, provider), and audited.
pub async fn create_intent(State(st): S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let b = jbody(&body)?;
    let currency = s(&b, "currency")?;
    let amount = b["amount_micro"].as_i64().filter(|a| *a > 0).ok_or_else(|| ApiError::bad("BAD_AMOUNT", "amount_micro > 0"))?;
    let kyc: String = sqlx::query("SELECT kyc_status FROM organizations WHERE id=$1").bind(org).fetch_one(&st.pool).await?.get(0);
    let mut tx = st.pool.begin().await?;
    if currency != payments::SANDBOX_CURRENCY {
        let blockers = payments::real_money_blockers(&st.payments, &kyc, &AmlNotConfigured, &org.to_string(), amount);
        let stub = payments::provider_for("real");
        let stub_answer = format!("{:?}", stub.quote(&Intent { task_id: String::new(), currency: currency.clone(), amount_micro: amount, fee_micro: 0 }).err());
        audit_pay(&mut tx, Some(org), "payments-gate", "payments.intent.refused", &org.to_string(), json!({"currency": currency, "amount_micro": amount, "blockers": blockers, "kyc_status": kyc, "stub": stub_answer})).await?;
        tx.commit().await?;
        return Err(ApiError::forbidden("REAL_PAYMENTS_LOCKED", format!("real-money intents are refused; blocking gates: {} (kyc_status={})", blockers.join(", "), kyc)));
    }
    let q = SimulatedProvider.quote(&Intent { task_id: String::new(), currency, amount_micro: amount, fee_micro: payments::fee_for(amount, st.fee_bps) })
        .map_err(|e| ApiError::bad("PROVIDER_REFUSED", format!("{:?}", e)))?;
    audit_pay(&mut tx, Some(org), "payments-gate", "payment.quote", &org.to_string(), q.clone()).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::OK, json!({"provider": "simulated", "quote": q, "real_money": false})))
}

/// Webhook seam: the simulated provider has no webhooks; every inbound call is rejected and audited.
pub async fn provider_webhook(State(st): S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let hv: Vec<(String, String)> = h.iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string())).collect();
    let res = SimulatedProvider.verify_webhook(&hv, &body);
    let mut tx = st.pool.begin().await?;
    audit_pay(&mut tx, None, "webhook", "payment.webhook_rejected", "simulated", json!({"body_sha256": sha256_hex(&body), "bytes": body.len()})).await?;
    tx.commit().await?;
    match res { Ok(_) => Ok(reply(StatusCode::OK, json!({}))), Err(_) => Err(ApiError::unauth("WEBHOOK_REJECTED", "no provider webhooks are accepted in the sandbox")) }
}

// ---------- reconciliation ----------
/// Root: the simulated provider's statement (what the provider says it captured), as a JSON file body.
pub async fn sandbox_statement(State(st): S, h: HeaderMap) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "settlement:write").await?;
    let rows = sqlx::query("SELECT external_ref, task_id, amount_micro, currency FROM payment_settlements WHERE status='settled' ORDER BY settled_at").fetch_all(&st.pool).await?;
    let lines: Vec<Value> = rows.iter().map(|r| json!({"external_ref": r.get::<Option<String>,_>(0), "task_id": r.get::<Uuid,_>(1), "amount_micro": r.get::<i64,_>(2), "currency": r.get::<String,_>(3)})).collect();
    Ok(reply(StatusCode::OK, json!({"provider": "simulated", "statement": lines})))
}

/// Root: compare a provider statement with the internal settled records. Flags mismatches; NEVER writes the ledger.
pub async fn sandbox_reconcile(State(st): S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    auth::require_admin(&st, &h, "settlement:write").await?;
    let b = jbody(&body)?;
    let parse = |v: &Value| -> Option<StatementLine> {
        Some(StatementLine { external_ref: v["external_ref"].as_str()?.to_string(), task_id: v["task_id"].as_str()?.to_string(),
                             amount_micro: v["amount_micro"].as_i64()?, currency: v["currency"].as_str()?.to_string() })
    };
    let stmt: Vec<StatementLine> = b["statement"].as_array().ok_or_else(|| ApiError::bad("MISSING_FIELD", "statement array"))?
        .iter().map(|v| parse(v).ok_or_else(|| ApiError::bad("BAD_FIELD", "statement line needs external_ref, task_id, amount_micro, currency"))).collect::<ApiResult<_>>()?;
    let scope: Option<Vec<String>> = b.get("scope_task_ids").and_then(|v| serde_json::from_value(v.clone()).ok());
    let rows = sqlx::query("SELECT external_ref, task_id::text, amount_micro, currency FROM payment_settlements WHERE status='settled'").fetch_all(&st.pool).await?;
    let internal: Vec<StatementLine> = rows.iter().map(|r| StatementLine { external_ref: r.get::<Option<String>,_>(0).unwrap_or_default(), task_id: r.get(1), amount_micro: r.get(2), currency: r.get(3) })
        .filter(|l| scope.as_ref().map(|s| s.contains(&l.task_id)).unwrap_or(true)).collect();
    let (matched, items) = payments::reconcile(&internal, &stmt);
    let mut tx = st.pool.begin().await?;
    let rid: Uuid = sqlx::query("INSERT INTO reconciliation_runs(provider, statement_sha256, matched, mismatched, items) VALUES ('simulated',$1,$2,$3,$4) RETURNING id")
        .bind(sha256_hex(&body)).bind(matched as i32).bind(items.len() as i32).bind(json!(items)).fetch_one(&mut *tx).await?.get(0);
    audit_pay(&mut tx, None, "reconciler", "payment.reconcile", &rid.to_string(), json!({"matched": matched, "mismatched": items.len()})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::OK, json!({"run_id": rid, "matched": matched, "mismatched": items.len(), "items": items, "auto_fixed": 0,
                                    "note": "mismatches are flagged for a person; the ledger is never edited by reconciliation"})))
}
