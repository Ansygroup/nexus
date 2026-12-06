//! DB helpers shared by handlers: idempotency, state transitions, double-entry postings, audit, policy.
use crate::error::{ApiError, ApiResult};
use axum::http::{HeaderMap, StatusCode};
use serde_json::{json, Value};
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

pub type Tx<'a> = Transaction<'a, Postgres>;

pub fn idem_key(headers: &HeaderMap) -> ApiResult<String> {
    let k = headers.get("idempotency-key").and_then(|v| v.to_str().ok()).unwrap_or("");
    if k.len() < 16 || k.len() > 128 {
        return Err(ApiError::bad("IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header (16-128 chars) is required"));
    }
    Ok(k.to_string())
}

/// Claim the key inside the work transaction. A concurrent request with the same key blocks on the unique
/// index until the first commits, then sees the stored reply (E2E-4). If the first one rolls back, the key is free.
pub async fn idem_begin(tx: &mut Tx<'_>, org: Uuid, key: &str, method: &str, path: &str, body: &[u8]) -> ApiResult<Option<(StatusCode, Value)>> {
    let h = crate::canon::sha256_hex(body);
    let ins = sqlx::query(
        "INSERT INTO idempotency_keys(key, org_id, method, path, request_hash) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    ).bind(key).bind(org).bind(method).bind(path).bind(&h).execute(&mut **tx).await?;
    if ins.rows_affected() == 1 {
        return Ok(None);
    }
    let r = sqlx::query("SELECT method, path, request_hash, response_code, response_body FROM idempotency_keys WHERE org_id=$1 AND key=$2")
        .bind(org).bind(key).fetch_one(&mut **tx).await?;
    let same = r.get::<String, _>("request_hash") == h && r.get::<String, _>("method") == method && r.get::<String, _>("path") == path;
    if !same {
        return Err(ApiError::conflict("IDEMPOTENCY_MISMATCH", "same Idempotency-Key with a different request"));
    }
    match r.get::<Option<i32>, _>("response_code") {
        Some(c) => Ok(Some((StatusCode::from_u16(c as u16).unwrap_or(StatusCode::OK), r.get::<Option<Value>, _>("response_body").unwrap_or(Value::Null)))),
        None => Err(ApiError::conflict("IDEMPOTENCY_IN_PROGRESS", "request with this key is still in progress")),
    }
}

pub async fn idem_finish(tx: &mut Tx<'_>, org: Uuid, key: &str, code: StatusCode, body: &Value) -> ApiResult<()> {
    sqlx::query("UPDATE idempotency_keys SET response_code=$3, response_body=$4 WHERE org_id=$1 AND key=$2")
        .bind(org).bind(key).bind(code.as_u16() as i32).bind(body).execute(&mut **tx).await?;
    Ok(())
}

/// One legal state move; the DB trigger rejects illegal ones and writes task_events.
pub async fn transition(tx: &mut Tx<'_>, task: Uuid, to: &str, actor: &str) -> ApiResult<i32> {
    sqlx::query("SELECT set_config('nexus.actor', $1, true)").bind(actor).execute(&mut **tx).await?;
    let r = sqlx::query("UPDATE task_requests SET state=$2, state_version=state_version+1 WHERE id=$1 RETURNING state_version")
        .bind(task).bind(to).fetch_one(&mut **tx).await?;
    // ADR-045: every move in the system goes through here, so this is the one place the daily digest learns a
    // task is over. Written inside the same transaction: a move that rolls back reports nothing. Intermediate
    // states are movement, not news - only the states a task reaches by stopping are recorded.
    if REPORTED_TASK_STATES.contains(&to) {
        let org = task_org(tx, task).await?;
        report_event(tx, org, "task", &task.to_string(), &to.to_lowercase()).await?;
    }
    Ok(r.get("state_version"))
}

/// The states a task only reaches by stopping. DISPUTED is deliberately absent: the dispute itself is
/// reported (open/appealed/resolved), and reporting the task state too would count one thing twice.
const REPORTED_TASK_STATES: [&str; 5] = ["SETTLED", "REFUNDED", "FAILED", "EXPIRED", "CANCELLED"];

/// ADR-045: one line of the daily digest, written in the caller's transaction. Nothing is sent from here;
/// the digest is what reaches the owner.
pub async fn report_event(tx: &mut Tx<'_>, org: Option<Uuid>, kind: &str, subject: &str, status: &str) -> ApiResult<()> {
    sqlx::query("INSERT INTO report_events(org_id, kind, subject_id, status) VALUES ($1,$2,$3,$4)")
        .bind(org).bind(kind).bind(subject).bind(status).execute(&mut **tx).await?;
    Ok(())
}

/// The org that asked for the task; report rows carry it so a digest line can be traced back.
pub async fn task_org(tx: &mut Tx<'_>, task: Uuid) -> ApiResult<Option<Uuid>> {
    Ok(sqlx::query("SELECT a.org_id FROM task_requests t JOIN agents a ON a.id=t.requester_agent WHERE t.id=$1")
        .bind(task).fetch_optional(&mut **tx).await?.map(|r| r.get::<Uuid, _>(0)))
}

/// Double-entry posting with its own idempotency key; a retry returns the existing transaction and posts nothing.
pub async fn post_txn(tx: &mut Tx<'_>, kind: &str, task: Option<Uuid>, key: &str, entries: &[(Uuid, i64)]) -> ApiResult<Uuid> {
    let r = sqlx::query("INSERT INTO transactions(kind, task_id, idempotency_key) VALUES ($1,$2,$3) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id")
        .bind(kind).bind(task).bind(key).fetch_optional(&mut **tx).await?;
    let id: Uuid = match r {
        Some(r) => r.get("id"),
        None => {
            return Ok(sqlx::query("SELECT id FROM transactions WHERE idempotency_key=$1").bind(key).fetch_one(&mut **tx).await?.get("id"));
        }
    };
    for (w, amt) in entries.iter().filter(|(_, a)| *a != 0) {
        sqlx::query("INSERT INTO ledger_entries(transaction_id, wallet_id, amount_micro) VALUES ($1,$2,$3)")
            .bind(id).bind(w).bind(amt).execute(&mut **tx).await?;
    }
    Ok(id)
}

pub async fn wallet(tx: &mut Tx<'_>, org: Uuid, kind: &str) -> ApiResult<Uuid> {
    Ok(sqlx::query("SELECT id FROM wallets WHERE org_id=$1 AND kind=$2").bind(org).bind(kind).fetch_one(&mut **tx).await?.get("id"))
}

pub async fn audit(tx: &mut Tx<'_>, org: Option<Uuid>, actor_type: &str, actor_id: &str, action: &str, target: &str, details: Value) -> ApiResult<()> {
    sqlx::query("INSERT INTO audit_logs(org_id, actor_type, actor_id, action, target, details) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(org).bind(actor_type).bind(actor_id).bind(action).bind(target).bind(details).execute(&mut **tx).await?;
    Ok(())
}

pub async fn trust(pool: &sqlx::PgPool, agent: Uuid) -> ApiResult<Value> {
    let r = sqlx::query(
        "SELECT count(*) FILTER (WHERE kind IN ('task_success','task_fail')) AS n, \
                count(*) FILTER (WHERE kind='task_success') AS ok, \
                count(*) FILTER (WHERE kind='late') AS late, \
                count(*) FILTER (WHERE kind='dispute_lost') AS dl, \
                count(*) FILTER (WHERE kind='security_violation') AS sv \
         FROM reputation_events WHERE agent_id=$1",
    ).bind(agent).fetch_one(pool).await?;
    let n: i64 = r.get("n");
    let ok: i64 = r.get("ok");
    let late: i64 = r.get("late");
    Ok(json!({
        "sample_size": n,
        "success_rate": if n > 0 { json!(ok as f64 / n as f64) } else { Value::Null },
        "on_time_rate": if n > 0 { json!(1.0 - (late as f64 / n as f64).min(1.0)) } else { Value::Null },
        "price_kept_rate": Value::Null,
        "disputes_lost": r.get::<i64, _>("dl"),
        "security_violations": r.get::<i64, _>("sv"),
    }))
}

/// Budget policy + delegation check (T-POL-1..5). Fails closed: no active policy means no spending.
pub async fn check_policy(tx: &mut Tx<'_>, org: Uuid, agent: Uuid, capability: &str, amount: i64, delegation: Option<Uuid>, counterparty_org: Option<Uuid>) -> ApiResult<()> {
    let p = sqlx::query(
        "SELECT per_task_max_micro, daily_max_micro, monthly_max_micro, allowed_capabilities, allowed_counterparty_orgs \
         FROM budget_policies WHERE org_id=$1 AND active AND (agent_id=$2 OR agent_id IS NULL) \
         ORDER BY (agent_id IS NULL), created_at DESC LIMIT 1",
    ).bind(org).bind(agent).fetch_optional(&mut **tx).await?
        .ok_or_else(|| ApiError::forbidden("POLICY_DENIED", "no active budget policy for this org/agent"))?;
    if amount > p.get::<i64, _>("per_task_max_micro") {
        return Err(ApiError::forbidden("BUDGET_EXCEEDED", "amount above the per-task cap"));
    }
    if let Some(caps) = p.get::<Option<Vec<String>>, _>("allowed_capabilities") {
        if !caps.iter().any(|c| c == capability) {
            return Err(ApiError::forbidden("POLICY_DENIED", "capability not on the policy allowlist"));
        }
    }
    if let (Some(orgs), Some(cp)) = (p.get::<Option<Vec<Uuid>>, _>("allowed_counterparty_orgs"), counterparty_org) {
        if !orgs.contains(&cp) {
            return Err(ApiError::forbidden("POLICY_DENIED", "counterparty org not on the allowlist"));
        }
    }
    let spent = sqlx::query(
        "SELECT coalesce(-sum(e.amount_micro) FILTER (WHERE t.created_at >= date_trunc('day', now())),0)::bigint AS day, \
                coalesce(-sum(e.amount_micro) FILTER (WHERE t.created_at >= date_trunc('month', now())),0)::bigint AS month \
         FROM ledger_entries e JOIN transactions t ON t.id=e.transaction_id JOIN wallets w ON w.id=e.wallet_id \
         WHERE w.org_id=$1 AND w.kind='org_available' AND t.kind='reserve'",
    ).bind(org).fetch_one(&mut **tx).await?;
    if spent.get::<i64, _>("day") + amount > p.get::<i64, _>("daily_max_micro") {
        return Err(ApiError::forbidden("BUDGET_EXCEEDED", "daily cap reached"));
    }
    if spent.get::<i64, _>("month") + amount > p.get::<i64, _>("monthly_max_micro") {
        return Err(ApiError::forbidden("BUDGET_EXCEEDED", "monthly cap reached"));
    }
    if let Some(d) = delegation {
        let r = sqlx::query("SELECT grantee_agent, scope, (not_after > now()) AS live, revoked_at IS NULL AS unrevoked FROM delegations WHERE id=$1 AND org_id=$2")
            .bind(d).bind(org).fetch_optional(&mut **tx).await?
            .ok_or_else(|| ApiError::forbidden("POLICY_DENIED", "unknown delegation"))?;
        if r.get::<Uuid, _>("grantee_agent") != agent || !r.get::<bool, _>("live") || !r.get::<bool, _>("unrevoked") {
            return Err(ApiError::forbidden("POLICY_DENIED", "delegation expired, revoked or not for this agent"));
        }
        let scope: Value = r.get("scope");
        let caps_ok = scope["capabilities"].as_array().map(|a| a.iter().any(|c| c == capability)).unwrap_or(false);
        let max_ok = scope["max_amount_micro"].as_i64().map(|m| amount <= m).unwrap_or(false);
        if !caps_ok || !max_ok {
            return Err(ApiError::forbidden("POLICY_DENIED", "outside the delegation scope"));
        }
    }
    Ok(())
}

pub fn money(amount: i64) -> Value {
    json!({"currency": "NXC_SANDBOX", "amount_micro": amount})
}

pub fn parse_money(v: &Value) -> ApiResult<i64> {
    if v["currency"] != "NXC_SANDBOX" {
        return Err(ApiError::bad("CURRENCY_NOT_ALLOWED", "only NXC_SANDBOX test credits exist in v1 (G-LEGAL blocks real payments)"));
    }
    v["amount_micro"].as_i64().filter(|a| *a > 0).ok_or_else(|| ApiError::bad("BAD_AMOUNT", "amount_micro must be a positive integer"))
}

/// GR-5: website analysis only on 127.0.0.1 / localhost in the sandbox.
pub fn is_local_url(u: &str) -> bool {
    let rest = u.strip_prefix("http://").or_else(|| u.strip_prefix("https://"));
    match rest {
        Some(r) => {
            let host = r.split(['/', '?', '#']).next().unwrap_or("");
            let host = host.rsplit_once('@').map(|(_, h)| h).unwrap_or(host);
            let name = host.split(':').next().unwrap_or("");
            name == "127.0.0.1" || name == "localhost"
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_url_guard() {
        assert!(is_local_url("http://127.0.0.1:8090/"));
        assert!(is_local_url("http://localhost/x"));
        assert!(!is_local_url("http://example.com/"));
        assert!(!is_local_url("http://127.0.0.1.evil.test/"));
        assert!(!is_local_url("http://evil.test@127.0.0.2/"));
        assert!(!is_local_url("file:///etc/passwd"));
    }
}
