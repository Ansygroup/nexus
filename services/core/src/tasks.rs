//! Task lifecycle: create -> quote -> authorize (escrow) -> accept -> deliver -> independent verify -> settle (5% fee).
use crate::auth::{self, FEES_WALLET};
use crate::canon::{canonical, sha256_hex};
use crate::db::{self, money, parse_money, Tx};
use crate::error::{ApiError, ApiResult};
use crate::registry::{idem_tx, jbody, reply, s, uid, S};
use crate::db::{idem_begin, idem_finish, idem_key};
use axum::body::Bytes;
use axum::extract::Path;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

pub const MAX_ATTEMPTS: i32 = 3;

pub(crate) struct TaskRow { pub requester: Uuid, pub requester_org: Uuid, pub capability: String, pub input: Value, pub criteria: Value, pub budget: i64, pub state: String, pub version: i32, pub delegation: Option<Uuid> }

pub(crate) async fn load_task(tx: &mut Tx<'_>, id: Uuid) -> ApiResult<TaskRow> {
    let r = sqlx::query("SELECT t.requester_agent, a.org_id, t.capability_key, t.input, t.acceptance_criteria, t.budget_max_micro, t.state, t.state_version, t.delegation_id \
                         FROM task_requests t JOIN agents a ON a.id=t.requester_agent WHERE t.id=$1 FOR UPDATE OF t")
        .bind(id).fetch_optional(&mut **tx).await?.ok_or_else(ApiError::not_found)?;
    Ok(TaskRow { requester: r.get(0), requester_org: r.get(1), capability: r.get(2), input: r.get(3), criteria: r.get(4), budget: r.get(5), state: r.get(6), version: r.get(7), delegation: r.get(8) })
}

pub(crate) struct ContractRow { pub id: Uuid, pub provider: Uuid, pub provider_org: Uuid, pub verifier: Option<Uuid>, pub amount: i64, pub terms_hash: String }

pub(crate) async fn load_contract(tx: &mut Tx<'_>, task: Uuid) -> ApiResult<Option<ContractRow>> {
    Ok(sqlx::query("SELECT c.id, c.provider_agent, a.org_id, c.verifier_agent, c.amount_micro, c.terms_hash FROM task_contracts c JOIN agents a ON a.id=c.provider_agent WHERE c.task_id=$1")
        .bind(task).fetch_optional(&mut **tx).await?
        .map(|r| ContractRow { id: r.get(0), provider: r.get(1), provider_org: r.get(2), verifier: r.get(3), amount: r.get(4), terms_hash: r.get(5) }))
}

fn if_match(h: &HeaderMap, version: i32) -> ApiResult<()> {
    let v = h.get("if-match").and_then(|v| v.to_str().ok()).map(|s| s.trim_matches('"').to_string())
        .ok_or_else(|| ApiError::new(StatusCode::PRECONDITION_REQUIRED, "IF_MATCH_REQUIRED", "If-Match: <state_version> is required"))?;
    if v != version.to_string() {
        return Err(ApiError::new(StatusCode::PRECONDITION_FAILED, "STALE_STATE_VERSION", format!("task is at state_version {}", version)));
    }
    Ok(())
}

fn need_state(t: &TaskRow, allowed: &[&str]) -> ApiResult<()> {
    if allowed.contains(&t.state.as_str()) { Ok(()) } else { Err(ApiError::conflict("ILLEGAL_TRANSITION", format!("task is {}", t.state))) }
}

/// Signed payloads (clients rebuild these byte for byte; see sim/nexus_client.mjs).
pub fn quote_payload(task: Uuid, provider: Uuid, amount: i64, sla: i64, plan: &str, expires_at: &str) -> Value {
    json!({"purpose":"nexus-quote","task_id": task,"provider_agent_id": provider,"price": money(amount),"sla_seconds": sla,"plan": plan,"expires_at": expires_at})
}
pub fn terms(task: Uuid, quote: Uuid, provider: Uuid, verifier: Uuid, amount: i64, capability: &str, criteria: &Value) -> Value {
    json!({"purpose":"nexus-contract","task_id": task,"quote_id": quote,"provider_agent_id": provider,"verifier_agent_id": verifier,
           "price": money(amount),"capability": capability,"acceptance_criteria_sha256": sha256_hex(&canonical(criteria))})
}
pub fn verification_payload(deliverable: Uuid, verdict: &str, checks: &Value) -> Value {
    json!({"purpose":"nexus-verification","deliverable_id": deliverable,"verdict": verdict,"checks": checks})
}

/// GR-5: the site-analysis pilot only ever targets 127.0.0.1 / localhost.
fn check_target(capability: &str, input: &Value) -> ApiResult<()> {
    if capability == "site-analysis" {
        let u = input["target_url"].as_str().unwrap_or("");
        if !db::is_local_url(u) {
            return Err(ApiError::unprocessable("TARGET_NOT_PERMITTED", "site-analysis targets must be 127.0.0.1 or localhost in the sandbox (GR-5)"));
        }
    }
    Ok(())
}

pub async fn refund_escrow(tx: &mut Tx<'_>, task: Uuid) -> ApiResult<Option<Uuid>> {
    let c = match load_contract(tx, task).await? { Some(c) => c, None => return Ok(None) };
    let org: Uuid = sqlx::query("SELECT a.org_id FROM task_requests t JOIN agents a ON a.id=t.requester_agent WHERE t.id=$1").bind(task).fetch_one(&mut **tx).await?.get(0);
    let escrow = db::wallet(tx, org, "org_escrow").await?;
    let avail = db::wallet(tx, org, "org_available").await?;
    // Payment seam: every refund goes through the (simulated) provider and is audited.
    use crate::payments::PaymentProvider;
    let ext = crate::payments::SimulatedProvider.refund(&crate::payments::Intent { task_id: task.to_string(), currency: crate::payments::SANDBOX_CURRENCY.into(), amount_micro: c.amount, fee_micro: 0 })
        .map_err(|e| ApiError::conflict("PROVIDER_REFUSED", format!("{:?}", e)))?.external_ref;
    let txn = db::post_txn(tx, "refund", Some(task), &format!("task:{}:refund", task), &[(escrow, -c.amount), (avail, c.amount)]).await?;
    db::audit(tx, Some(org), "system", "payments", "payment.refund", &task.to_string(), json!({"provider": "simulated", "external_ref": ext, "amount": money(c.amount), "ledger_txn": txn})).await?;
    Ok(Some(txn))
}

fn task_json(id: Uuid, t: &TaskRow, state: &str, version: i32) -> Value {
    json!({"id": id, "state": state, "state_version": version, "request": {"capability": t.capability, "input": t.input, "acceptance_criteria": t.criteria, "budget_max": money(t.budget)}})
}

pub async fn create_task(st: S, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let cap = s(&b, "capability")?;
    let input = b["input"].clone();
    let criteria = b["acceptance_criteria"].clone();
    if !input.is_object() || !criteria.is_object() { return Err(ApiError::bad("MISSING_FIELD", "input and acceptance_criteria objects")); }
    check_target(&cap, &input)?;
    let budget = parse_money(&b["budget_max"])?;
    let deadline = chrono::DateTime::parse_from_rfc3339(&s(&b, "deadline")?).map_err(|_| ApiError::bad("BAD_FIELD", "deadline must be RFC 3339"))?.with_timezone(&chrono::Utc);
    if deadline <= chrono::Utc::now() { return Err(ApiError::bad("BAD_FIELD", "deadline is in the past")); }
    let delegation = b.get("delegation_id").and_then(|v| v.as_str()).map(Uuid::parse_str).transpose().map_err(|_| ApiError::bad("BAD_FIELD", "delegation_id"))?;
    // Provider discovery reads only committed data; run it BEFORE the tx begins. Calling it on the pool
    // from inside the tx would hold one connection while waiting for a second (M4 load tier: pool deadlock).
    let candidates = crate::registry::discover(&st.pool, &cap, Some(budget), Some(ctx.agent_id), 10).await?;
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        db::check_policy(&mut tx, ctx.org_id, ctx.agent_id, &cap, budget, delegation, None).await?;
        let id: Uuid = sqlx::query("INSERT INTO task_requests(requester_agent, delegation_id, capability_key, input, acceptance_criteria, budget_max_micro, deadline) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id")
            .bind(ctx.agent_id).bind(delegation).bind(&cap).bind(&input).bind(&criteria).bind(budget).bind(deadline).fetch_one(&mut *tx).await?.get("id");
        let v = db::transition(&mut tx, id, "DISCOVERING", &format!("agent:{}", ctx.agent_id)).await?;
        db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "task.create", &id.to_string(), json!({"capability": cap, "budget_max_micro": budget})).await?;
        let t = TaskRow { requester: ctx.agent_id, requester_org: ctx.org_id, capability: cap.clone(), input: input.clone(), criteria: criteria.clone(), budget, state: "DISCOVERING".into(), version: v, delegation };
        let mut out = task_json(id, &t, "DISCOVERING", v);
        out["contract_id"] = Value::Null;
        out["candidates"] = json!(candidates);
        (StatusCode::CREATED, out)
    })
}

/// Parties: requester org, any quoting provider org, the contract verifier org. Others get 404 (T-ISO-1).
async fn can_read(pool: &sqlx::PgPool, task: Uuid, org: Uuid) -> ApiResult<bool> {
    Ok(sqlx::query(
        "SELECT 1 FROM task_requests t JOIN agents a ON a.id=t.requester_agent WHERE t.id=$1 AND a.org_id=$2 \
         UNION SELECT 1 FROM task_quotes q JOIN agents a ON a.id=q.provider_agent WHERE q.task_id=$1 AND a.org_id=$2 \
         UNION SELECT 1 FROM task_contracts c JOIN agents a ON a.id=c.verifier_agent WHERE c.task_id=$1 AND a.org_id=$2",
    ).bind(task).bind(org).fetch_optional(pool).await?.is_some())
}

// Task listing for the ops dashboard. Read-only; newest first, capped at 200.
//
// ADR-054 (#245 stage 2): two callers, and the difference between them is the point. An admin token with the
// `read` scope sees every org, which is the ops view. A person's own org key sees only the tasks its org can
// read, by the same three-way rule as can_read: it requested the task, it quoted on it, or it verifies it.
// Before this, one shared cross-org token stood behind a login form, so every person behind that form saw
// every org's work.
pub async fn list_tasks(st: S, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    let all = auth::require_admin(&st, &h, "read").await.is_ok();
    let org = if all { None } else { Some(auth::bearer_org(&st, &h).await?) };
    let scope = if org.is_some() { "org" } else { "all" };
    let rows = match org {
        None => sqlx::query("SELECT id, state, capability_key, budget_max_micro, deadline, created_at, requester_agent FROM task_requests ORDER BY created_at DESC LIMIT 200")
            .fetch_all(&st.pool).await?,
        Some(org) => sqlx::query(
            "SELECT t.id, t.state, t.capability_key, t.budget_max_micro, t.deadline, t.created_at, t.requester_agent \
             FROM task_requests t WHERE \
               EXISTS (SELECT 1 FROM agents a WHERE a.id=t.requester_agent AND a.org_id=$1) \
               OR EXISTS (SELECT 1 FROM task_quotes q JOIN agents a ON a.id=q.provider_agent WHERE q.task_id=t.id AND a.org_id=$1) \
               OR EXISTS (SELECT 1 FROM task_contracts c JOIN agents a ON a.id=c.verifier_agent WHERE c.task_id=t.id AND a.org_id=$1) \
             ORDER BY t.created_at DESC LIMIT 200")
            .bind(org).fetch_all(&st.pool).await?,
    };
    let tasks: Vec<Value> = rows.iter().map(|r| json!({
        "id": r.get::<Uuid, _>("id"),
        "state": r.get::<String, _>("state"),
        "capability": r.get::<String, _>("capability_key"),
        "budget_max": money(r.get::<i64, _>("budget_max_micro")),
        "deadline": r.get::<chrono::DateTime<chrono::Utc>, _>("deadline").to_rfc3339(),
        "created_at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
        "requester_agent": r.get::<Uuid, _>("requester_agent"),
    })).collect();
    Ok(reply(StatusCode::OK, json!({"tasks": tasks, "scope": scope})))
}

pub async fn get_task(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    if !can_read(&st.pool, id, caller.org()).await? { return Err(ApiError::not_found()); }
    let mut tx = st.pool.begin().await?;
    let t = load_task(&mut tx, id).await?;
    let c = load_contract(&mut tx, id).await?;
    let mut out = task_json(id, &t, &t.state, t.version);
    out["contract_id"] = json!(c.as_ref().map(|c| c.id));
    let d = sqlx::query("SELECT d.id, d.attempt, d.inline_result, d.evidence, d.content_hash FROM task_deliverables d JOIN task_contracts c ON c.id=d.contract_id WHERE c.task_id=$1 ORDER BY attempt DESC LIMIT 1")
        .bind(id).fetch_optional(&mut *tx).await?;
    out["latest_deliverable"] = d.map(|d| json!({"id": d.get::<Uuid,_>(0), "attempt": d.get::<i32,_>(1), "inline_result": d.get::<Option<Value>,_>(2), "evidence": d.get::<Value,_>(3), "content_hash": d.get::<String,_>(4)})).unwrap_or(Value::Null);
    tx.commit().await?;
    Ok(reply(StatusCode::OK, out))
}

/// Terminal task states. The SSE stream closes after the transition that reaches one of them.
fn is_terminal_state(s: &str) -> bool {
    matches!(s, "SETTLED" | "REJECTED" | "EXPIRED" | "CANCELLED" | "FAILED" | "REFUNDED")
}

/// Tails `task_events` for one task: replays from `after`, then polls every 500ms, sends a `: ping`
/// comment every 15s, and closes after the terminal transition. A failed query or a disconnected
/// client ends the task instead of leaving it running.
fn events_sse(pool: sqlx::PgPool, task: Uuid, after: i64) -> Response {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<String, std::io::Error>>(64);
    tokio::spawn(async move {
        let mut last = after;
        let mut ticks: u32 = 0;
        loop {
            match sqlx::query("SELECT id, from_state, to_state, actor, at::text FROM task_events WHERE task_id=$1 AND id>$2 ORDER BY id LIMIT 200")
                .bind(task).bind(last).fetch_all(&pool).await {
                Ok(rows) => {
                    for r in rows {
                        let eid: i64 = r.get(0);
                        let to: String = r.get(2);
                        let frame = format!("id: {}\nevent: task_event\ndata: {}\n\n", eid,
                            json!({"id": eid, "from": r.get::<String,_>(1), "to": to, "actor": r.get::<String,_>(3), "at": r.get::<String,_>(4)}));
                        if tx.send(Ok(frame)).await.is_err() { return; }
                        last = eid;
                        if is_terminal_state(&to) {
                            let _ = tx.send(Ok("event: stream_end\ndata: {\"reason\":\"terminal\"}\n\n".to_string())).await;
                            return;
                        }
                    }
                }
                Err(_) => {
                    let _ = tx.send(Ok("event: stream_error\ndata: {\"reason\":\"query_failed\"}\n\n".to_string())).await;
                    return;
                }
            }
            ticks += 1;
            if ticks % 30 == 0 && tx.send(Ok(": ping\n\n".to_string())).await.is_err() { return; }
            if ticks >= 3600 {
                let _ = tx.send(Ok("event: stream_end\ndata: {\"reason\":\"max_duration\"}\n\n".to_string())).await;
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
    });
    let mut resp = Response::new(axum::body::Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)));
    resp.headers_mut().insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("text/event-stream"));
    resp.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-cache"));
    resp
}

/// GET /v1/tasks/{id}/events — the transition log. `Accept: text/event-stream` returns the Server-Sent
/// Events stream the OpenAPI contract already describes (resumable with `Last-Event-ID`); any other
/// Accept returns the JSON array the existing clients use. Both share the same read scope (can_read).
pub async fn events(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    if !can_read(&st.pool, id, caller.org()).await? { return Err(ApiError::not_found()); }
    let wants_sse = h.get(axum::http::header::ACCEPT).and_then(|v| v.to_str().ok()).map(|a| a.contains("text/event-stream")).unwrap_or(false);
    if wants_sse {
        let after = h.get("last-event-id").and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse::<i64>().ok()).unwrap_or(0);
        return Ok(events_sse(st.pool.clone(), id, after));
    }
    let rows = sqlx::query("SELECT id, from_state, to_state, actor, at::text FROM task_events WHERE task_id=$1 ORDER BY id").bind(id).fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!(rows.iter().map(|r| json!({"id": r.get::<i64,_>(0), "from": r.get::<String,_>(1), "to": r.get::<String,_>(2), "actor": r.get::<String,_>(3), "at": r.get::<String,_>(4)})).collect::<Vec<_>>())))
}

/// GET /v1/tasks/{id}/quotes — list the task's quotes. Same read scope as get_task (can_read); others get 404.
pub async fn list_quotes(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    if !can_read(&st.pool, id, caller.org()).await? { return Err(ApiError::not_found()); }
    let rows = sqlx::query("SELECT id, provider_agent, offer_id, amount_micro::bigint AS amount_micro, sla_seconds, plan, expires_at::text AS expires_at, status FROM task_quotes WHERE task_id=$1 ORDER BY id LIMIT 200").bind(id).fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!(rows.iter().map(|r| json!({"id": r.get::<Uuid,_>("id"), "provider_agent": r.get::<Uuid,_>("provider_agent"), "offer_id": r.get::<Option<Uuid>,_>("offer_id"), "amount_micro": r.get::<i64,_>("amount_micro"), "sla_seconds": r.get::<i32,_>("sla_seconds"), "plan": r.get::<Option<String>,_>("plan"), "expires_at": r.get::<String,_>("expires_at"), "status": r.get::<String,_>("status")})).collect::<Vec<_>>())))
}

pub async fn submit_quote(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let amount = parse_money(&b["price"])?;
    let sla = b["sla_seconds"].as_i64().filter(|x| *x > 0).ok_or_else(|| ApiError::bad("MISSING_FIELD", "sla_seconds"))?;
    let plan = b["plan"].as_str().unwrap_or("").to_string();
    let exp_s = s(&b, "expires_at")?;
    let exp = chrono::DateTime::parse_from_rfc3339(&exp_s).map_err(|_| ApiError::bad("BAD_FIELD", "expires_at must be RFC 3339"))?.with_timezone(&chrono::Utc);
    let sig = s(&b, "signature")?;
    if uid(&b, "provider_agent_id")? != ctx.agent_id { return Err(ApiError::forbidden("NOT_OWNER", "provider_agent_id must be the signing agent")); }
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let t = load_task(&mut tx, id).await?;
        need_state(&t, &["DISCOVERING", "QUOTED"])?;
        if t.requester_org == ctx.org_id { return Err(ApiError::forbidden("POLICY_DENIED", "an org cannot quote on its own task")); }
        check_target(&t.capability, &t.input)?;
        sqlx::query("SELECT 1 FROM agent_capabilities c JOIN service_offers o ON o.capability_id=c.id AND o.active WHERE c.agent_id=$1 AND c.capability_key=$2")
            .bind(ctx.agent_id).bind(&t.capability).fetch_optional(&mut *tx).await?
            .ok_or_else(|| ApiError::forbidden("NO_CAPABILITY", "provider has no active offer for this capability"))?;
        let payload = quote_payload(id, ctx.agent_id, amount, sla, &plan, &exp_s);
        auth::verify_agent_payload(&mut *tx, ctx.agent_id, &canonical(&payload), &sig).await?;
        let qid: Uuid = sqlx::query("INSERT INTO task_quotes(task_id, provider_agent, amount_micro, sla_seconds, plan, signature_jws, signed_payload, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id")
            .bind(id).bind(ctx.agent_id).bind(amount).bind(sla as i32).bind(&plan).bind(&sig).bind(&payload).bind(exp).fetch_one(&mut *tx).await?.get("id");
        let v = if t.state == "DISCOVERING" { db::transition(&mut tx, id, "QUOTED", &format!("agent:{}", ctx.agent_id)).await? } else { t.version };
        db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "quote.submit", &qid.to_string(), json!({"task": id, "amount_micro": amount})).await?;
        (StatusCode::CREATED, json!({"id": qid, "task_id": id, "provider_agent_id": ctx.agent_id, "price": money(amount), "sla_seconds": sla, "expires_at": exp_s, "state": "QUOTED", "state_version": v}))
    })
}

pub async fn authorize(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let qid = uid(&b, "quote_id")?;
    let verifier = uid(&b, "verifier_agent_id")?;
    let rsig = s(&b, "requester_signature")?;
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let t = load_task(&mut tx, id).await?;
        if t.requester != ctx.agent_id { return Err(ApiError::forbidden("NOT_REQUESTER", "only the requesting agent can authorize")); }
        if_match(&h, t.version)?;
        need_state(&t, &["QUOTED"])?;
        let q = sqlx::query("SELECT q.provider_agent, a.org_id, q.amount_micro, q.status, q.expires_at > now() FROM task_quotes q JOIN agents a ON a.id=q.provider_agent WHERE q.id=$1 AND q.task_id=$2")
            .bind(qid).bind(id).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
        let (provider, provider_org, amount, qstatus, live): (Uuid, Uuid, i64, String, bool) = (q.get(0), q.get(1), q.get(2), q.get(3), q.get(4));
        if qstatus != "open" || !live { return Err(ApiError::conflict("QUOTE_EXPIRED", "quote is not open or has expired")); }
        let vr = sqlx::query("SELECT org_id, status FROM agents WHERE id=$1").bind(verifier).fetch_optional(&mut *tx).await?
            .ok_or_else(|| ApiError::bad("BAD_VERIFIER", "unknown verifier"))?;
        let (vorg, vstatus): (Uuid, String) = (vr.get(0), vr.get(1));
        if verifier == provider || vorg == provider_org { return Err(ApiError::forbidden("SELF_VERIFICATION", "the verifier must not be the provider or from the provider's org (GR-2)")); }
        if vstatus != "active" { return Err(ApiError::bad("BAD_VERIFIER", "verifier is not active")); }
        // Policy re-check at the real amount. Over the cap => the task is REJECTED and nothing is reserved (E2E-6).
        if let Err(e) = db::check_policy(&mut tx, ctx.org_id, ctx.agent_id, &t.capability, amount, t.delegation, Some(provider_org)).await {
            if amount > t.budget || e.code == "BUDGET_EXCEEDED" || e.code == "POLICY_DENIED" {
                let v = db::transition(&mut tx, id, "REJECTED", "system:policy").await?;
                sqlx::query("UPDATE task_quotes SET status='declined' WHERE task_id=$1").bind(id).execute(&mut *tx).await?;
                db::audit(&mut tx, Some(ctx.org_id), "system", "policy", "task.reject", &id.to_string(), json!({"code": e.code, "amount_micro": amount})).await?;
                let mut body = e.body();
                body["state"] = json!("REJECTED"); body["state_version"] = json!(v);
                (e.status, body)
            } else { return Err(e); }
        } else {
            if amount > t.budget { return Err(ApiError::forbidden("BUDGET_EXCEEDED", "quote above the task budget")); }
            let terms = terms(id, qid, provider, verifier, amount, &t.capability, &t.criteria);
            let th = sha256_hex(&canonical(&terms));
            auth::verify_agent_payload(&mut *tx, ctx.agent_id, th.as_bytes(), &rsig).await?;
            let avail = db::wallet(&mut tx, ctx.org_id, "org_available").await?;
            let escrow = db::wallet(&mut tx, ctx.org_id, "org_escrow").await?;
            let txid = db::post_txn(&mut tx, "reserve", Some(id), &format!("task:{}:reserve", id), &[(avail, -amount), (escrow, amount)]).await?;
            let cid: Uuid = sqlx::query("INSERT INTO task_contracts(task_id, quote_id, provider_agent, verifier_agent, amount_micro, terms_hash, requester_sig) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id")
                .bind(id).bind(qid).bind(provider).bind(verifier).bind(amount).bind(&th).bind(&rsig).fetch_one(&mut *tx).await?.get("id");
            sqlx::query("UPDATE task_quotes SET status = CASE WHEN id=$2 THEN 'selected' ELSE 'declined' END WHERE task_id=$1").bind(id).bind(qid).execute(&mut *tx).await?;
            let v = db::transition(&mut tx, id, "AUTHORIZED", &format!("agent:{}", ctx.agent_id)).await?;
            db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "task.authorize", &id.to_string(), json!({"contract": cid, "escrow_txn": txid, "amount_micro": amount})).await?;
            (StatusCode::OK, json!({"id": cid, "task_id": id, "provider_agent_id": provider, "verifier_agent_id": verifier, "price": money(amount), "terms": terms,
                                     "terms_hash": th, "escrow_transaction_id": txid, "state": "AUTHORIZED", "state_version": v}))
        }
    })
}

pub async fn accept(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let psig = s(&b, "provider_signature")?;
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let t = load_task(&mut tx, id).await?;
        let c = load_contract(&mut tx, id).await?.ok_or_else(ApiError::not_found)?;
        if c.provider != ctx.agent_id { return Err(ApiError::forbidden("NOT_PROVIDER", "only the contracted provider can accept")); }
        if_match(&h, t.version)?;
        need_state(&t, &["AUTHORIZED"])?;
        auth::verify_agent_payload(&mut *tx, ctx.agent_id, c.terms_hash.as_bytes(), &psig).await?;
        sqlx::query("UPDATE task_contracts SET provider_sig=$2 WHERE id=$1").bind(c.id).bind(&psig).execute(&mut *tx).await?;
        let actor = format!("agent:{}", ctx.agent_id);
        db::transition(&mut tx, id, "ACCEPTED", &actor).await?;
        let v = db::transition(&mut tx, id, "RUNNING", &actor).await?;
        db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "contract.accept", &c.id.to_string(), json!({"task": id})).await?;
        (StatusCode::OK, json!({"contract_id": c.id, "state": "RUNNING", "state_version": v}))
    })
}

/// Shared by the native deliverable endpoint and the A2A status-update mapping (T-A2A-2: COMPLETED -> SUBMITTED only).
async fn insert_deliverable(tx: &mut Tx<'_>, ctx: &auth::AgentCtx, id: Uuid, d: &Value) -> ApiResult<(StatusCode, Value)> {
    let t = load_task(tx, id).await?;
    let c = load_contract(tx, id).await?.ok_or_else(ApiError::not_found)?;
    if c.provider != ctx.agent_id { return Err(ApiError::forbidden("NOT_PROVIDER", "only the contracted provider can deliver")); }
    need_state(&t, &["RUNNING"])?;
    let prev: i64 = sqlx::query("SELECT count(*) FROM task_deliverables WHERE contract_id=$1").bind(c.id).fetch_one(&mut **tx).await?.get(0);
    let attempt = d["attempt"].as_i64().ok_or_else(|| ApiError::bad("MISSING_FIELD", "attempt"))?;
    if attempt != prev + 1 || attempt > MAX_ATTEMPTS as i64 { return Err(ApiError::conflict("BAD_ATTEMPT", format!("next attempt must be {}", prev + 1))); }
    let result = d["inline_result"].clone();
    if !result.is_object() { return Err(ApiError::bad("MISSING_FIELD", "inline_result object")); }
    let evidence = d["evidence"].as_array().cloned().unwrap_or_default();
    for e in &evidence {
        let ok = e["url"].as_str().map(db::is_local_url).unwrap_or(false)
            && e["sha256"].as_str().map(|h| h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit())).unwrap_or(false)
            && e["fetched_at"].as_str().map(|x| chrono::DateTime::parse_from_rfc3339(x).is_ok()).unwrap_or(false);
        if !ok { return Err(ApiError::bad("BAD_EVIDENCE", "evidence items need a local url, fetched_at (RFC 3339) and a sha256 hex")); }
    }
    let ch = sha256_hex(&canonical(&result));
    if d["content_hash"].as_str() != Some(ch.as_str()) { return Err(ApiError::unprocessable("CONTENT_HASH_MISMATCH", "content_hash must be sha256 of the canonical inline_result")); }
    let sig = d["signature"].as_str().ok_or_else(|| ApiError::bad("MISSING_FIELD", "signature"))?;
    auth::verify_agent_payload(&mut **tx, ctx.agent_id, ch.as_bytes(), sig).await?;
    let did: Uuid = sqlx::query("INSERT INTO task_deliverables(contract_id, attempt, inline_result, evidence, content_hash, provider_sig) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id")
        .bind(c.id).bind(attempt as i32).bind(&result).bind(json!(evidence)).bind(&ch).bind(sig).fetch_one(&mut **tx).await?.get("id");
    let v = db::transition(tx, id, "SUBMITTED", &format!("agent:{}", ctx.agent_id)).await?;
    db::audit(tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "deliverable.submit", &did.to_string(), json!({"task": id, "attempt": attempt, "content_hash": ch})).await?;
    Ok((StatusCode::CREATED, json!({"deliverable_id": did, "attempt": attempt, "content_hash": ch, "state": "SUBMITTED", "state_version": v, "verification": "queued for the contract verifier"})))
}

pub async fn deliver(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| { insert_deliverable(&mut tx, &ctx, id, &b).await? })
}

/// Minimal A2A TaskStatusUpdate mapping (05 §6). COMPLETED carries the deliverable and moves the task to
/// SUBMITTED only; it never verifies or pays. WORKING is a no-op. Other states are not mapped yet.
pub async fn a2a_status(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let state = b["status"]["state"].as_str().unwrap_or("").to_string();
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        match state.as_str() {
            "TASK_STATE_COMPLETED" => {
                let d = b["metadata"]["nexus"]["deliverable"].clone();
                let (code, mut out) = insert_deliverable(&mut tx, &ctx, id, &d).await?;
                out["a2a_state"] = json!(state); out["maps_to"] = json!("SUBMITTED");
                (code, out)
            }
            "TASK_STATE_WORKING" => {
                let t = load_task(&mut tx, id).await?;
                (StatusCode::OK, json!({"a2a_state": state, "maps_to": t.state, "state": t.state, "state_version": t.version}))
            }
            _ => return Err(ApiError::unprocessable("A2A_STATE_UNMAPPED", "only TASK_STATE_WORKING and TASK_STATE_COMPLETED are mapped in M1")),
        }
    })
}

/// Deterministic checks NEXUS runs itself before accepting any verdict (05 §4): required fields present and,
/// when evidence is required, every finding cites a valid evidence index. A verifier "pass" that contradicts
/// these is refused (E2E-8: injected text can't talk its way past missing fields).
/// Server-side copy of verifier C's automated checks (M2 rubric). A `pass` verdict is refused if any fails:
/// 1. JSON-schema subset of `acceptance_criteria.output_schema` (type object, required keys, property types);
/// 2. required sections (`required_fields`) present;
/// 3. every finding (claim) cites evidence by index, and every evidence item is a page fetched from the task's
///    own local target (127.0.0.1/localhost, same origin) with a sha256;
/// 4. the report's `target` equals the task target (no non-local or foreign targets).
pub(crate) fn deterministic_checks(criteria: &Value, result: &Value, evidence: &Value, target: &str) -> (bool, Value) {
    let mut failures = vec![];
    let sch = &criteria["output_schema"];
    if sch.is_object() {
        if !result.is_object() { failures.push("schema: deliverable is not an object".to_string()); }
        for k in sch["required"].as_array().cloned().unwrap_or_default() {
            if let Some(k) = k.as_str() { if result.get(k).is_none() { failures.push(format!("schema: missing required `{}`", k)); } }
        }
        if let Some(props) = sch["properties"].as_object() {
            for (k, p) in props {
                if let (Some(v), Some(ty)) = (result.get(k), p["type"].as_str()) {
                    let ok = match ty { "object" => v.is_object(), "string" => v.is_string(), "array" => v.is_array(), "number" => v.is_number(), "boolean" => v.is_boolean(), _ => true };
                    if !ok { failures.push(format!("schema: `{}` must be {}", k, ty)); }
                }
            }
        }
    }
    for f in criteria["required_fields"].as_array().cloned().unwrap_or_default() {
        if let Some(k) = f.as_str() { if result.get(k).map(|v| v.is_null()).unwrap_or(true) { failures.push(format!("missing required field `{}`", k)); } }
    }
    let ev = evidence.as_array().cloned().unwrap_or_default();
    let origin = |u: &str| -> String { let r = u.splitn(4, '/').collect::<Vec<_>>(); if r.len() >= 3 { format!("{}//{}", r[0], r[2]) } else { String::new() } };
    for (i, e) in ev.iter().enumerate() {
        let u = e["url"].as_str().unwrap_or("");
        if !db::is_local_url(u) { failures.push(format!("evidence {} is not a local page", i)); }
        else if !target.is_empty() && origin(u) != origin(target) { failures.push(format!("evidence {} is not from the task target", i)); }
        if e["sha256"].as_str().map(|h| h.len() != 64).unwrap_or(true) { failures.push(format!("evidence {} has no sha256", i)); }
    }
    if let Some(rt) = result.get("target") {
        if rt.as_str() != Some(target) && !target.is_empty() { failures.push("report target differs from the task target".into()); }
    }
    if criteria["evidence_required"].as_bool().unwrap_or(true) {
        if ev.is_empty() { failures.push("no evidence".into()); }
        if let Some(obj) = result.as_object() {
            for (sect, v) in obj {
                for f in v["findings"].as_array().cloned().unwrap_or_default() {
                    let refs = f["evidence_refs"].as_array().cloned().unwrap_or_default();
                    if refs.is_empty() || refs.iter().any(|r| r.as_u64().map(|i| i as usize >= ev.len()).unwrap_or(true)) {
                        failures.push(format!("finding {}/{} has no valid evidence_refs", sect, f["id"].as_str().unwrap_or("?")));
                    }
                }
            }
        }
    }
    (failures.is_empty(), json!({"passed": failures.is_empty(), "failures": failures, "rubric": "m2-v1"}))
}

pub async fn verify(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
    st.rate(ctx.agent_id, "write")?;
    let b = jbody(&body)?;
    let did = uid(&b, "deliverable_id")?;
    let verdict = s(&b, "verdict")?;
    if !["pass", "fail", "inconclusive"].contains(&verdict.as_str()) { return Err(ApiError::bad("BAD_FIELD", "verdict must be pass|fail|inconclusive")); }
    let checks = b["checks"].clone();
    if !checks.is_object() { return Err(ApiError::bad("MISSING_FIELD", "checks object")); }
    let sig = s(&b, "signature")?;
    let score = b["score"].as_f64();
    idem_tx!(st, ctx.org_id, h, uri, body, |tx| {
        let t = load_task(&mut tx, id).await?;
        let c = load_contract(&mut tx, id).await?.ok_or_else(ApiError::not_found)?;
        if ctx.agent_id == c.provider || ctx.org_id == c.provider_org {
            db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "verification.self_attempt_blocked", &id.to_string(), json!({})).await?;
            tx.commit().await?;
            return Err(ApiError::forbidden("SELF_VERIFICATION", "the provider (or its org) can never verify its own deliverable"));
        }
        if Some(ctx.agent_id) != c.verifier { return Err(ApiError::forbidden("NOT_VERIFIER", "only the contract's verifier can post a verdict")); }
        need_state(&t, &["SUBMITTED"])?;
        let d = sqlx::query("SELECT id, attempt, inline_result, evidence FROM task_deliverables WHERE contract_id=$1 ORDER BY attempt DESC LIMIT 1").bind(c.id).fetch_one(&mut *tx).await?;
        let (latest, attempt, result, evidence): (Uuid, i32, Option<Value>, Value) = (d.get(0), d.get(1), d.get(2), d.get(3));
        if latest != did { return Err(ApiError::conflict("STALE_DELIVERABLE", "verify the latest attempt")); }
        auth::verify_agent_payload(&mut *tx, ctx.agent_id, &canonical(&verification_payload(did, &verdict, &checks)), &sig).await?;
        let (det_ok, det) = deterministic_checks(&t.criteria, &result.clone().unwrap_or(json!({})), &evidence, t.input["target_url"].as_str().unwrap_or(""));
        if verdict == "pass" && !det_ok {
            return Err(ApiError::unprocessable("VERDICT_CONFLICTS_WITH_CHECKS", format!("deterministic checks failed: {}", det["failures"])));
        }
        let mut all_checks = checks.clone();
        all_checks["nexus_deterministic"] = det;
        let vid: Uuid = sqlx::query("INSERT INTO verification_results(deliverable_id, verifier_kind, verifier_agent, verdict, checks, score, verifier_sig) VALUES ($1,'agent',$2,$3,$4,($5::float8)::numeric(5,4),$6) RETURNING id")
            .bind(did).bind(ctx.agent_id).bind(&verdict).bind(&all_checks).bind(score).bind(&sig).fetch_one(&mut *tx).await?.get("id");
        let sys = "system:verification";
        let mut txns: Vec<Uuid> = vec![];
        let (state, v) = match verdict.as_str() {
            // M2: a pass no longer settles here. The task waits in VERIFIED for the recorded Muse review
            // (POST /v1/tasks/{id}/review); an approve queues the settlement for the background worker.
            "pass" => ("VERIFIED", db::transition(&mut tx, id, "VERIFIED", &format!("agent:{}", ctx.agent_id)).await?),
            "fail" if attempt < MAX_ATTEMPTS => ("RUNNING", db::transition(&mut tx, id, "RUNNING", &format!("agent:{}", ctx.agent_id)).await?),
            "fail" => {
                db::transition(&mut tx, id, "FAILED", &format!("agent:{}", ctx.agent_id)).await?;
                if let Some(r) = refund_escrow(&mut tx, id).await? { txns.push(r); }
                sqlx::query("INSERT INTO reputation_events(agent_id, task_id, kind, evidence_ref) VALUES ($1,$2,'task_fail',$3) ON CONFLICT DO NOTHING")
                    .bind(c.provider).bind(id).bind(vid.to_string()).execute(&mut *tx).await?;
                ("REFUNDED", db::transition(&mut tx, id, "REFUNDED", sys).await?)
            }
            // GR-3: inconclusive never pays; the task waits in SUBMITTED for Muse review, then the owner.
            _ => ("SUBMITTED", t.version),
        };
        db::audit(&mut tx, Some(ctx.org_id), "agent", &ctx.agent_id.to_string(), "verification.record", &vid.to_string(),
                  json!({"task": id, "verdict": verdict, "attempt": attempt, "result_state": state, "routed_to_review": verdict == "inconclusive"})).await?;
        (StatusCode::CREATED, json!({"verification_id": vid, "verdict": verdict, "attempt": attempt, "state": state, "state_version": v,
                                     "ledger_transaction_ids": txns, "review": match verdict.as_str() { "inconclusive" => json!("muse_review_then_owner"), "pass" => json!("awaiting_muse_review"), _ => Value::Null }}))
    })
}

/// Requester cancel (or sandbox-root admin refund, E2E-9). Escrow, if any, goes back to the requester.
pub async fn cancel(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    // ADR-041: cancelling someone else's task is an admin action that refunds escrow, so it takes the
    // `settlement:write` scope. The env root token still passes (it carries every scope); a minted admin
    // token can now do this too, which is what lets the suites run without the root token.
    let root = auth::is_root(&st, &h);
    let admin = root || auth::require_admin(&st, &h, "settlement:write").await.is_ok();
    let (org, actor) = if admin {
        (auth::NEXUS_ORG, if root { "admin:sandbox-root".to_string() } else { "admin:scoped-token".to_string() })
    } else {
        let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
        st.rate(ctx.agent_id, "write")?;
        (ctx.org_id, format!("agent:{}", ctx.agent_id))
    };
    idem_tx!(st, org, h, uri, body, |tx| {
        let t = load_task(&mut tx, id).await?;
        if !admin {
            if Some(t.requester) != actor.strip_prefix("agent:").and_then(|a| Uuid::parse_str(a).ok()) { return Err(ApiError::forbidden("NOT_REQUESTER", "only the requester can cancel")); }
            if_match(&h, t.version)?;
        }
        need_state(&t, &["CREATED", "DISCOVERING", "QUOTED", "AUTHORIZED", "ACCEPTED", "RUNNING"])?;
        let mut v = db::transition(&mut tx, id, "CANCELLED", &actor).await?;
        let refund = refund_escrow(&mut tx, id).await?;
        if refund.is_some() { v = db::transition(&mut tx, id, "REFUNDED", &actor).await?; }
        let actor_type = if root { "human" } else if admin { "system" } else { "agent" };
        db::audit(&mut tx, Some(t.requester_org), actor_type, &actor, "task.cancel", &id.to_string(), json!({"refund_txn": refund})).await?;
        (StatusCode::OK, json!({"task_id": id, "state": if refund.is_some() { "REFUNDED" } else { "CANCELLED" }, "state_version": v, "refund_transaction_id": refund}))
    })
}

pub async fn receipt(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    if !can_read(&st.pool, id, caller.org()).await? { return Err(ApiError::not_found()); }
    let mut tx = st.pool.begin().await?;
    let t = load_task(&mut tx, id).await?;
    let txs = sqlx::query("SELECT id, kind FROM transactions WHERE task_id=$1 ORDER BY created_at, kind").bind(id).fetch_all(&mut *tx).await?;
    let fee: i64 = sqlx::query("SELECT coalesce(sum(e.amount_micro),0)::bigint FROM ledger_entries e JOIN transactions x ON x.id=e.transaction_id WHERE x.task_id=$1 AND e.wallet_id=$2")
        .bind(id).bind(FEES_WALLET).fetch_one(&mut *tx).await?.get(0);
    let c = load_contract(&mut tx, id).await?;
    let paid = if t.state == "SETTLED" { c.as_ref().map(|c| c.amount).unwrap_or(0) } else { 0 };
    let ver: Option<Uuid> = sqlx::query("SELECT v.id FROM verification_results v JOIN task_deliverables d ON d.id=v.deliverable_id JOIN task_contracts c ON c.id=d.contract_id WHERE c.task_id=$1 ORDER BY v.created_at DESC LIMIT 1")
        .bind(id).fetch_optional(&mut *tx).await?.map(|r| r.get(0));
    tx.commit().await?;
    let mut r = json!({"task_id": id, "state": t.state, "paid": money(paid), "fee": money(fee), "provider_received": money(paid - fee),
                       "verification_id": ver, "ledger_transaction_ids": txs.iter().map(|x| x.get::<Uuid,_>(0)).collect::<Vec<_>>(),
                       "fee_note": "placeholder flat 5% in sandbox credits (hypothesis)", "nexus_kid": st.nexus_kid});
    let sig = st.nexus_key.sign_b64url(&canonical(&r));
    r["nexus_signature"] = json!(sig);
    Ok(reply(StatusCode::OK, r))
}
