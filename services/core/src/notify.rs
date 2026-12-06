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

/// One short line per outcome: what ran, how it ended, and the id to look up. No input, no output, no
/// secrets - the report is a pointer, not a copy of the data.
pub fn execution_report(org: Uuid, capability_key: &str, status: &str, execution_id: Uuid) -> String {
    let mark = if status == "succeeded" { "[ok]" } else { "[failed]" };
    format!("{} execution {}\ncapability: {}\norg: {}\nexecution: {}", mark, status, capability_key, org, execution_id)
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

/// Fire and forget on a worker thread: reporting never slows down or fails the work it reports on.
pub fn report_execution(org: Uuid, capability_key: &str, status: &str, execution_id: Uuid) {
    let Some(cfg) = Telegram::from_env() else { return };
    let text = execution_report(org, capability_key, status, execution_id);
    std::thread::spawn(move || {
        if let Err(e) = cfg.send(&text) {
            eprintln!("report channel: execution {} not reported: {}", execution_id, e);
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
    fn adr045_the_report_is_a_pointer_not_a_copy() {
        let t = execution_report(Uuid::from_u128(5), "text.container_wc", "succeeded", Uuid::from_u128(9));
        assert!(t.starts_with("[ok] execution succeeded"));
        assert!(t.contains("text.container_wc"));
        assert!(!t.contains("input"));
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

    #[test]
    fn adr045_an_approval_report_says_what_is_waiting() {
        let t = approval_report(Some(Uuid::from_u128(3)), "runtime.isolated_adapter_approve", Uuid::from_u128(11));
        assert!(t.starts_with("[action needed] approval waiting"));
        assert!(t.contains("runtime.isolated_adapter_approve"));
        assert!(t.contains(&Uuid::from_u128(11).to_string()));
        let anon = approval_report(None, "registry.source_repinn", Uuid::from_u128(12));
        assert!(anon.contains("org: -"));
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
