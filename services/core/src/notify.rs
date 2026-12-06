//! ADR-045: the core's own report channel, so an outcome reaches the owner without anyone opening the
//! dashboard. Telegram is the first transport. Fail-closed and honest: with no configuration the channel
//! reports itself disabled and refuses to pretend a message was sent; a send failure is returned as a
//! failure, never swallowed. The bot token is a secret - it is never logged, never echoed in a response
//! and never stored; only the base URL (without the token) is ever shown.
use crate::auth;
use crate::error::{ApiError, ApiResult};
use crate::registry::{reply, S};
use axum::body::Bytes;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct Telegram {
    token: String,
    chat_id: String,
    base: String,
}

/// A real bot token only ever travels over TLS. Plain http is allowed only to a local stand-in receiver,
/// which is how the test suite exercises the send path without a live bot.
fn allowed_base(base: &str) -> bool {
    base.starts_with("https://") || base.starts_with("http://127.0.0.1") || base.starts_with("http://localhost")
}

impl Telegram {
    /// `None` means the channel is off (no token or no chat id, or a base URL the token may not travel to).
    pub fn from_env() -> Option<Telegram> {
        let token = std::env::var("NEXUS_TELEGRAM_BOT_TOKEN").ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty())?;
        let chat_id = std::env::var("NEXUS_TELEGRAM_CHAT_ID").ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty())?;
        let base = std::env::var("NEXUS_TELEGRAM_API_BASE").unwrap_or_else(|_| "https://api.telegram.org".to_string());
        let base = base.trim_end_matches('/').to_string();
        if !allowed_base(&base) {
            return None;
        }
        Some(Telegram { token, chat_id, base })
    }

    /// The request URL. Contains the token: never log it, never return it.
    fn url(&self) -> String {
        format!("{}/bot{}/sendMessage", self.base, self.token)
    }

    fn payload(&self, text: &str) -> Value {
        json!({"chat_id": self.chat_id, "text": text, "disable_web_page_preview": true})
    }

    /// Blocking on purpose: called from a worker thread, never from the request path.
    pub fn send(&self, text: &str) -> Result<Value, String> {
        let resp = ureq::post(&self.url())
            .set("content-type", "application/json")
            .timeout(std::time::Duration::from_secs(10))
            .send_string(&self.payload(text).to_string());
        match resp {
            Ok(r) => r.into_json::<Value>().map_err(|e| format!("the channel returned a non-JSON body: {}", e)),
            Err(ureq::Error::Status(code, r)) => {
                let desc = r.into_json::<Value>().ok().and_then(|v| v["description"].as_str().map(str::to_string)).unwrap_or_default();
                Err(format!("the channel refused the message (HTTP {}): {}", code, desc))
            }
            // The transport error's Display can carry the request URL, and the URL carries the token.
            Err(ureq::Error::Transport(t)) => Err(format!("the channel was unreachable: {:?}", t.kind())),
        }
    }
}

/// One reportable event, recorded instead of sent: the digest is what reaches the owner.
pub struct DigestItem { pub kind: String, pub subject_id: String, pub status: Option<String> }

pub async fn record_event(pool: &sqlx::PgPool, org: Option<Uuid>, kind: &str, subject_id: &str, status: &str) {
    if let Err(e) = sqlx::query("INSERT INTO report_events(org_id, kind, subject_id, status) VALUES ($1,$2,$3,$4)")
        .bind(org).bind(kind).bind(subject_id).bind(status).execute(pool).await
    {
        // Recording must never fail the work it describes; it only loses one line of the digest.
        eprintln!("report channel: could not record {} {}: {}", kind, subject_id, e);
    }
}

/// One line per thing, at its last state: a task cancelled and then refunded is one task, not two events.
/// The rows arrive oldest first, so a later row for the same subject replaces the earlier one.
pub fn dedupe(items: &[DigestItem]) -> Vec<&DigestItem> {
    let mut latest: Vec<&DigestItem> = Vec::new();
    for i in items.iter() {
        match latest.iter_mut().find(|l| l.kind == i.kind && l.subject_id == i.subject_id) {
            Some(slot) => *slot = i,
            None => latest.push(i),
        }
    }
    latest
}

/// The digest is one message for everything that happened, plus the things that still need a decision.
/// Pure so the shape is unit-tested; the counts come from the rows, never from a guess.
pub fn digest_text(items: &[DigestItem], pending_approvals: &[String]) -> String {
    if items.is_empty() && pending_approvals.is_empty() {
        return String::new();
    }
    let latest = dedupe(items);
    let count = |k: &str| latest.iter().filter(|i| i.kind == k).count();
    // The states are the rows' own status column, counted, never a number worked out somewhere else.
    let states = |k: &str| -> String {
        let mut seen: Vec<(&str, usize)> = Vec::new();
        for i in latest.iter().filter(|i| i.kind == k) {
            let st = i.status.as_deref().unwrap_or("unknown");
            match seen.iter_mut().find(|(n, _)| *n == st) {
                Some((_, c)) => *c += 1,
                None => seen.push((st, 1)),
            }
        }
        seen.sort();
        seen.iter().map(|(n, c)| format!("{} {}", n, c)).collect::<Vec<_>>().join(", ")
    };
    let not_ok: Vec<&DigestItem> = latest.iter().copied().filter(|i| match i.kind.as_str() {
        "execution" => i.status.as_deref() != Some("succeeded"),
        "task" => i.status.as_deref() == Some("failed"),
        _ => false,
    }).collect();
    let mut out = format!("nexus digest - {} event(s)", latest.len());
    out.push_str(&format!("\nexecutions: {} ({} ok, {} not ok)", count("execution"),
        latest.iter().filter(|i| i.kind == "execution" && i.status.as_deref() == Some("succeeded")).count(),
        latest.iter().filter(|i| i.kind == "execution" && i.status.as_deref() != Some("succeeded")).count()));
    if count("approval") > 0 {
        out.push_str(&format!("\napproval: {}", count("approval")));
    }
    if count("task") > 0 {
        out.push_str(&format!("\ntasks: {} ({})", count("task"), states("task")));
    }
    if count("dispute") > 0 {
        out.push_str(&format!("\ndisputes: {} ({})", count("dispute"), states("dispute")));
    }
    for f in not_ok.iter().take(5) {
        out.push_str(&format!("\nnot ok: {}", f.subject_id));
    }
    if !pending_approvals.is_empty() {
        out.push_str(&format!("\nwaiting for a decision ({}):", pending_approvals.len()));
        for a in pending_approvals.iter().take(10) {
            out.push_str(&format!("\n - {}", a));
        }
    }
    out
}

/// A pending approval is the one event that needs a human, so it is the one the owner must not miss.
pub fn approval_report(org: Option<Uuid>, kind: &str, approval_id: Uuid) -> String {
    format!("[action needed] approval waiting\nkind: {}\norg: {}\napproval: {}",
        kind, org.map(|o| o.to_string()).unwrap_or_else(|| "-".to_string()), approval_id)
}

pub fn report_approval(org: Option<Uuid>, kind: &str, approval_id: Uuid) {
    let Some(cfg) = Telegram::from_env() else { return };
    let text = approval_report(org, kind, approval_id);
    std::thread::spawn(move || {
        if let Err(e) = cfg.send(&text) {
            eprintln!("report channel: approval {} not reported: {}", approval_id, e);
        }
    });
}

/// GET /v1/sandbox/notifications/status - what the channel is, without the secret.
pub async fn status(st: S, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "capabilities:write").await?;
    let on = Telegram::from_env();
    Ok(reply(StatusCode::OK, json!({
        "telegram": {
            "enabled": on.is_some(),
            "chat_id_set": std::env::var("NEXUS_TELEGRAM_CHAT_ID").map(|v| !v.trim().is_empty()).unwrap_or(false),
            "token_set": std::env::var("NEXUS_TELEGRAM_BOT_TOKEN").map(|v| !v.trim().is_empty()).unwrap_or(false),
            "api_base": on.as_ref().map(|t| t.base.clone()).unwrap_or_else(|| std::env::var("NEXUS_TELEGRAM_API_BASE").unwrap_or_else(|_| "https://api.telegram.org".into())),
        }
    })))
}

/// POST /v1/sandbox/notifications/test - send one real message and report what the channel answered.
pub async fn test_channel(st: S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "capabilities:write").await?;
    let cfg = Telegram::from_env().ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "TELEGRAM_NOT_CONFIGURED",
        "the report channel is off: set NEXUS_TELEGRAM_BOT_TOKEN and NEXUS_TELEGRAM_CHAT_ID"))?;
    let text = if body.is_empty() {
        "nexus: report channel test".to_string()
    } else {
        let v: Value = serde_json::from_slice(&body).map_err(|_| ApiError::bad("BAD_FIELD", "body must be JSON"))?;
        v["text"].as_str().filter(|t| !t.trim().is_empty() && t.len() <= 4000).unwrap_or("nexus: report channel test").to_string()
    };
    let sent = tokio::task::spawn_blocking(move || cfg.send(&text)).await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TELEGRAM_JOIN", format!("report thread: {}", e)))?;
    match sent {
        Ok(v) => Ok(reply(StatusCode::OK, json!({"enabled": true, "delivered": true, "channel_response": v}))),
        Err(e) => Err(ApiError::new(StatusCode::BAD_GATEWAY, "TELEGRAM_SEND_FAILED", e)),
    }
}

/// POST /v1/sandbox/notifications/digest - one message for everything recorded since the last digest.
/// The caller is whoever owns the schedule (a cron, or the owner by hand); the core has no timer.
pub async fn digest(st: S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "capabilities:write").await?;
    let cfg = Telegram::from_env().ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "TELEGRAM_NOT_CONFIGURED",
        "the report channel is off: set NEXUS_TELEGRAM_BOT_TOKEN and NEXUS_TELEGRAM_CHAT_ID"))?;
    let limit: i64 = if body.is_empty() { 500 } else {
        let v: Value = serde_json::from_slice(&body).map_err(|_| ApiError::bad("BAD_FIELD", "body must be JSON"))?;
        v["limit"].as_i64().filter(|n| (1..=2000).contains(n)).unwrap_or(500)
    };
    let rows = sqlx::query("SELECT id, kind, subject_id, status FROM report_events WHERE notified_at IS NULL ORDER BY id LIMIT $1")
        .bind(limit).fetch_all(&st.pool).await?;
    let items: Vec<DigestItem> = rows.iter().map(|r| DigestItem {
        kind: r.get::<String, _>("kind"), subject_id: r.get::<String, _>("subject_id"), status: r.get::<Option<String>, _>("status"),
    }).collect();
    let pending: Vec<String> = sqlx::query("SELECT action_kind || ' ' || id::text AS label FROM approvals WHERE status='pending' ORDER BY created_at LIMIT 20")
        .fetch_all(&st.pool).await?
        .iter().map(|r| r.get::<String, _>("label")).collect();
    let text = digest_text(&items, &pending);
    if text.is_empty() {
        return Ok(reply(StatusCode::OK, json!({"events": 0, "sent": false, "reason": "nothing to report"})));
    }
    let ids: Vec<i64> = rows.iter().map(|r| r.get::<i64, _>("id")).collect();
    let for_send = text.clone();
    let sent = tokio::task::spawn_blocking(move || cfg.send(&for_send)).await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TELEGRAM_JOIN", format!("report thread: {}", e)))?;
    let sent = sent.map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, "TELEGRAM_SEND_FAILED", e))?;
    // Only a delivered digest marks its events as reported.
    if !ids.is_empty() {
        sqlx::query("UPDATE report_events SET notified_at=now() WHERE id = ANY($1)").bind(&ids).execute(&st.pool).await?;
    }
    // `events` is what the message said (one per thing); `rows` is how many report rows that came from.
    let reported = dedupe(&items).len();
    Ok(reply(StatusCode::OK, json!({"events": reported, "rows": ids.len(), "sent": true, "text": text, "channel_response": sent})))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(base: &str) -> Telegram {
        Telegram { token: "test-token".into(), chat_id: "-100123".into(), base: base.into() }
    }

    #[test]
    fn adr045_the_token_only_travels_over_tls_or_to_a_local_stand_in() {
        assert!(allowed_base("https://api.telegram.org"));
        assert!(allowed_base("http://127.0.0.1:8080"));
        assert!(allowed_base("http://localhost:9"));
        assert!(!allowed_base("http://api.telegram.org"));
        assert!(!allowed_base("http://example.com"));
    }

    #[test]
    fn adr045_the_payload_carries_the_chat_and_the_text() {
        let p = cfg("https://api.telegram.org").payload("hello");
        assert_eq!(p["chat_id"], json!("-100123"));
        assert_eq!(p["text"], json!("hello"));
        assert_eq!(p["disable_web_page_preview"], json!(true));
    }

    #[test]
    fn adr045_a_digest_is_one_message_with_the_counts() {
        let items = vec![
            DigestItem { kind: "execution".into(), subject_id: "e1".into(), status: Some("succeeded".into()) },
            DigestItem { kind: "execution".into(), subject_id: "e2".into(), status: Some("failed".into()) },
            DigestItem { kind: "approval".into(), subject_id: "a1".into(), status: None },
        ];
        let t = digest_text(&items, &["runtime.isolated_adapter_approve 4a".to_string()]);
        assert!(t.starts_with("nexus digest - 3 event(s)"));
        assert!(t.contains("executions: 2 (1 ok, 1 not ok)"));
        assert!(t.contains("approval: 1"));
        assert!(t.contains("not ok: e2"));
        assert!(t.contains("waiting for a decision (1)"));
        assert!(!t.contains("dispute: 0"));
    }

    #[test]
    fn adr045_tasks_and_disputes_report_the_states_their_rows_carry() {
        let items = vec![
            DigestItem { kind: "task".into(), subject_id: "t1".into(), status: Some("settled".into()) },
            DigestItem { kind: "task".into(), subject_id: "t2".into(), status: Some("failed".into()) },
            DigestItem { kind: "dispute".into(), subject_id: "d1".into(), status: Some("open".into()) },
            DigestItem { kind: "dispute".into(), subject_id: "d2".into(), status: Some("resolved".into()) },
        ];
        let t = digest_text(&items, &[]);
        assert!(t.starts_with("nexus digest - 4 event(s)"), "{}", t);
        assert!(t.contains("tasks: 2 (failed 1, settled 1)"), "{}", t);
        assert!(t.contains("disputes: 2 (open 1, resolved 1)"), "{}", t);
        assert!(t.contains("not ok: t2"), "{}", t);
        assert!(!t.contains("not ok: t1"), "a settled task is not a failure: {}", t);
        assert!(!t.contains("approval:"), "{}", t);
    }

    #[test]
    fn adr045_one_task_reported_twice_counts_once_at_its_last_state() {
        let items = vec![
            DigestItem { kind: "task".into(), subject_id: "t1".into(), status: Some("cancelled".into()) },
            DigestItem { kind: "task".into(), subject_id: "t1".into(), status: Some("refunded".into()) },
        ];
        let t = digest_text(&items, &[]);
        assert!(t.starts_with("nexus digest - 1 event(s)"), "{}", t);
        assert!(t.contains("tasks: 1 (refunded 1)"), "{}", t);
        assert!(!t.contains("cancelled"), "the superseded state is not counted: {}", t);
    }

    #[test]
    fn adr045_an_empty_digest_sends_nothing() {
        assert_eq!(digest_text(&[], &[]), "");
    }

    #[test]
    fn adr045_an_approval_report_says_what_is_waiting() {
        let t = approval_report(Some(Uuid::from_u128(3)), "runtime.isolated_adapter_approve", Uuid::from_u128(11));
        assert!(t.starts_with("[action needed] approval waiting"));
        assert!(t.contains("runtime.isolated_adapter_approve"));
        assert!(t.contains(&Uuid::from_u128(11).to_string()));
        let anon = approval_report(None, "registry.source_repinn", Uuid::from_u128(12));
        assert!(anon.contains("org: -"));
    }

    /// Read one whole HTTP request: headers, then exactly Content-Length bytes of body. A single read() is
    /// not enough - the body can arrive in a second segment, which made this test flaky once.
    fn read_request(s: &mut std::net::TcpStream) -> String {
        use std::io::Read;
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let n = s.read(&mut chunk).unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buf[..pos]).to_string();
                let len = head
                    .lines()
                    .find_map(|l| {
                        let low = l.to_ascii_lowercase();
                        low.strip_prefix("content-length:").map(|v| v.trim().to_string())
                    })
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(0);
                let mut have = buf.len() - (pos + 4);
                while have < len {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    have += n;
                }
                break;
            }
        }
        String::from_utf8_lossy(&buf).to_string()
    }

    /// The real send path against a stand-in receiver on loopback: a genuine HTTP request, parsed back.
    #[test]
    fn adr045_a_send_reaches_the_receiver() {
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let req = read_request(&mut s);
            let body = r#"{"ok":true,"result":{"message_id":7}}"#;
            let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", body.len(), body);
            let _ = s.write_all(resp.as_bytes());
            req
        });
        let out = cfg(&format!("http://127.0.0.1:{}", port)).send("hello from the core").expect("send");
        let req = h.join().unwrap();
        assert_eq!(out["ok"], json!(true));
        assert_eq!(out["result"]["message_id"], json!(7));
        assert!(req.starts_with("POST /bottest-token/sendMessage"), "request line was {:?}", req.lines().next());
        // Parse the body as JSON instead of looking for substrings: a substring check passed on a
        // half-read request once, and failed on another run for the same reason.
        let body = req.split("\r\n\r\n").nth(1).unwrap_or("");
        let sent: Value = serde_json::from_str(body).expect("the request body is JSON");
        assert_eq!(sent["chat_id"], json!("-100123"));
        assert_eq!(sent["text"], json!("hello from the core"));
    }
}
