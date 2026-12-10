//! Shared state, caller authentication (RFC 9421-subset request signatures for agents, bearer for orgs/root),
//! and the in-memory rate limiter.
use crate::canon::{b64_dec, jwk_to_key, sha256_b64, sha256_hex, verify};
use crate::error::{ApiError, ApiResult};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use ed25519_dalek::SigningKey;
use sqlx::{PgPool, Row};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use serde_json::Value;
use uuid::Uuid;

pub struct AppState {
    pub pool: PgPool,
    /// ADR-041 step 3: `None` when no root token is configured (the deployment case).
    pub root_token_sha: Option<String>,
    pub nexus_key: ReceiptSigner,
    pub nexus_kid: String,
    pub fee_bps: i64,
    pub payments: crate::payments::PaymentsConfig,
    pub rl_writes_per_min: usize,
    pub rl_discovery_per_min: usize,
    pub rl: Mutex<HashMap<(Uuid, &'static str), VecDeque<Instant>>>,
    /// ADR-038: sliding-window counters for endpoints that have no caller yet (signup / login), keyed by
    /// client IP or by email. Bounded by `rl_max_keys` so an open signup cannot grow it without limit.
    pub rl_key: Mutex<HashMap<String, VecDeque<Instant>>>,
    pub rl_max_keys: usize,
    /// Capability layer (ADR-017): mock runtime enabled, every other adapter a refusing stub.
    pub runtimes: crate::runtime::Registry,
    /// Directory of local manifest fixtures used by `POST /projects/{id}/analyze`.
    pub fixture_dir: String,
    /// HMAC secret for the push webhook; `None` disables the route (503).
    pub webhook_secret: Option<String>,
    /// v0.2 GitHub metadata client: local fake by default, live only with the `live-github` feature + env flag.
    pub github: Box<dyn crate::github::GitHubClient>,
    /// Trusted-runner public keys (Ed25519 or ECDSA P-256/ES256) allowed to sign imported run evidence
    /// (ADR-020 import path). Multiple keys = rotation window: old and new both verify until the old is removed.
    /// Empty = the import endpoint refuses everything.
    pub evidence_import_keys: Vec<crate::canon::TrustedKey>,
    /// ADR-028: in-flight analysis dispatches, project_id -> (pinned_sha, provider_execution_id). A
    /// concurrent analyze-dispatch for the same project at the same pin attaches to the running
    /// analysis instead of dispatching a second one. Entries are removed when the run goes terminal;
    /// in-memory only (a restart simply allows one fresh dispatch).
    pub analysis_inflight: tokio::sync::Mutex<HashMap<Uuid, (String, String)>>,
}

pub const NEXUS_ORG: Uuid = Uuid::from_u128(0x0000_0000_0000_0000_0000_0000_0000_00f1);
pub const MINT_WALLET: Uuid = Uuid::from_u128(0x0000_0000_0000_0000_0000_0000_0000_f001);
pub const FEES_WALLET: Uuid = Uuid::from_u128(0x0000_0000_0000_0000_0000_0000_0000_f002);

#[derive(Clone, Debug)]
pub struct AgentCtx {
    pub agent_id: Uuid,
    pub org_id: Uuid,
}

/// Who is calling: a signed agent, an org admin (bearer token), or the sandbox root.
#[derive(Clone, Debug)]
pub enum Caller {
    Agent(AgentCtx),
    Org(Uuid),
}
impl Caller {
    pub fn org(&self) -> Uuid {
        match self { Caller::Agent(a) => a.org_id, Caller::Org(o) => *o }
    }
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    let v = headers.get("authorization")?.to_str().ok()?;
    v.strip_prefix("Bearer ").map(|s| s.trim().to_string())
}

pub fn is_root(st: &AppState, headers: &HeaderMap) -> bool {
    match (&st.root_token_sha, bearer(headers)) {
        (Some(sha), Some(t)) => sha256_hex(t.as_bytes()) == *sha,
        _ => false,
    }
}

/// ADR-041: what an admin token may do. The env root token (local dev only since step 3) carries every
/// scope; a database token carries only the scopes it was minted with.
// 2026-12-10: `settlement:read` is its own scope. Reading the settlement configuration does not need the scope that
// changes it, and the public route that used to answer this question is behind auth now.
pub const ADMIN_SCOPES: [&str; 7] = ["registry:write", "settlement:write", "settlement:read", "approvals:decide", "capabilities:write", "tokens:admin", "read"];

/// ADR-041: admin auth. Either the env root token (every scope) or a live row in `admin_tokens` that
/// carries `scope`. A revoked token, an expired token and an unknown token all get the same 401, so the
/// answer never confirms that a token existed. `last_used_at` advances here, which is how a stale token
/// becomes visible in `GET /v1/admin/tokens`.
pub async fn require_admin(st: &AppState, headers: &HeaderMap, scope: &str) -> ApiResult<()> {
    if is_root(st, headers) { return Ok(()); }
    let t = bearer(headers).ok_or_else(|| ApiError::unauth("UNAUTHORIZED", "admin token required"))?;
    let row = sqlx::query(
        "UPDATE admin_tokens SET last_used_at = now() \
         WHERE token_sha256 = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) \
         RETURNING scopes")
        .bind(sha256_hex(t.as_bytes()))
        .fetch_optional(&st.pool).await?;
    let row = row.ok_or_else(|| ApiError::unauth("UNAUTHORIZED", "admin token required"))?;
    let scopes: Vec<String> = row.get("scopes");
    if scopes.iter().any(|s| s == scope) { Ok(()) }
    else { Err(ApiError::forbidden("SCOPE_REQUIRED", format!("this admin token does not carry the scope {scope}"))) }
}

pub async fn bearer_org(st: &AppState, headers: &HeaderMap) -> ApiResult<Uuid> {
    bearer_key(st, headers).await.map(|(org, _)| org)
}

/// ADR-037: the same check, also returning which key was used (for `DELETE /v1/auth/keys/{id}` warnings).
/// A revoked key and an unknown key get the identical answer on purpose: telling a caller that a key
/// exists but was revoked leaks that it was once valid. `last_used_at` advances here, so a stale key is
/// visible in `GET /v1/auth/keys`.
pub async fn bearer_key(st: &AppState, headers: &HeaderMap) -> ApiResult<(Uuid, Option<Uuid>)> {
    let t = bearer(headers).ok_or_else(|| ApiError::unauth("UNAUTHORIZED", "bearer token required"))?;
    let row = sqlx::query(
        "UPDATE org_tokens SET last_used_at = now() \
         WHERE token_sha256 = $1 AND revoked_at IS NULL RETURNING org_id, id")
        .bind(sha256_hex(t.as_bytes()))
        .fetch_optional(&st.pool)
        .await?;
    row.map(|r| (r.get::<Uuid, _>("org_id"), r.get::<Option<Uuid>, _>("id")))
        .ok_or_else(|| ApiError::unauth("UNAUTHORIZED", "unknown token"))
}

/// Parsed `Signature-Input: sig1=("@method" "@target-uri" "content-digest");created=..;nonce="..";keyid="<agent>:<kid>";alg="ed25519"`
#[derive(Debug, PartialEq)]
pub struct SigInput {
    pub params_raw: String,
    pub components: Vec<String>,
    pub created: i64,
    pub nonce: String,
    pub keyid: String,
    pub alg: String,
}

pub fn parse_sig_input(v: &str) -> Option<SigInput> {
    let raw = v.strip_prefix("sig1=")?.to_string();
    let open = raw.find('(')?;
    let close = raw.find(')')?;
    let components: Vec<String> = raw[open + 1..close].split_whitespace().map(|c| c.trim_matches('"').to_string()).collect();
    let (mut created, mut nonce, mut keyid, mut alg) = (None, None, None, None);
    for p in raw[close + 1..].split(';').filter(|s| !s.is_empty()) {
        let (k, val) = p.split_once('=')?;
        let val = val.trim_matches('"').to_string();
        match k {
            "created" => created = val.parse::<i64>().ok(),
            "nonce" => nonce = Some(val),
            "keyid" => keyid = Some(val),
            "alg" => alg = Some(val),
            _ => {}
        }
    }
    Some(SigInput { params_raw: raw, components, created: created?, nonce: nonce?, keyid: keyid?, alg: alg? })
}

pub const COMPONENTS: [&str; 3] = ["@method", "@target-uri", "content-digest"];

pub fn signature_base(method: &str, target_uri: &str, content_digest: &str, params_raw: &str) -> String {
    format!(
        "\"@method\": {}\n\"@target-uri\": {}\n\"content-digest\": {}\n\"@signature-params\": {}",
        method, target_uri, content_digest, params_raw
    )
}

pub fn content_digest(body: &[u8]) -> String {
    format!("sha-256=:{}:", sha256_b64(body))
}

/// Verify an agent-signed request. `allow_pending` lets a pending agent prove key control (endpoint verify).
pub async fn agent(
    st: &AppState, method: &Method, uri: &Uri, headers: &HeaderMap, body: &[u8], allow_pending: bool,
) -> ApiResult<AgentCtx> {
    let h = |n: &str| headers.get(n).and_then(|v| v.to_str().ok()).map(|s| s.to_string());
    let si = h("signature-input").and_then(|v| parse_sig_input(&v))
        .ok_or_else(|| ApiError::unauth("SIGNATURE_REQUIRED", "missing or malformed Signature-Input"))?;
    if si.components != COMPONENTS || si.alg != "ed25519" {
        return Err(ApiError::unauth("SIGNATURE_INVALID", "covered components must be @method @target-uri content-digest, alg ed25519"));
    }
    let now = chrono::Utc::now().timestamp();
    if now - si.created > 300 || si.created - now > 60 {
        return Err(ApiError::unauth("SIGNATURE_STALE", "created outside the 300 s window"));
    }
    if si.nonce.len() < 16 || si.nonce.len() > 128 {
        return Err(ApiError::unauth("SIGNATURE_INVALID", "nonce must be 16-128 chars"));
    }
    let cd = h("content-digest").ok_or_else(|| ApiError::unauth("SIGNATURE_INVALID", "missing Content-Digest"))?;
    if cd != content_digest(body) {
        return Err(ApiError::unauth("DIGEST_MISMATCH", "Content-Digest does not match body"));
    }
    let sig_hdr = h("signature").ok_or_else(|| ApiError::unauth("SIGNATURE_REQUIRED", "missing Signature"))?;
    let sig = sig_hdr.strip_prefix("sig1=:").and_then(|s| s.strip_suffix(':')).and_then(b64_dec)
        .ok_or_else(|| ApiError::unauth("SIGNATURE_INVALID", "malformed Signature"))?;
    let (agent_s, kid) = si.keyid.split_once(':').ok_or_else(|| ApiError::unauth("SIGNATURE_INVALID", "keyid must be <agent_id>:<kid>"))?;
    let agent_id = Uuid::parse_str(agent_s).map_err(|_| ApiError::unauth("SIGNATURE_INVALID", "bad agent id"))?;
    let row = sqlx::query(
        "SELECT a.org_id, a.status AS astatus, c.status AS kstatus, c.public_jwk FROM agents a \
         JOIN agent_credentials c ON c.agent_id = a.id WHERE a.id = $1 AND c.kid = $2",
    ).bind(agent_id).bind(kid).fetch_optional(&st.pool).await?
        .ok_or_else(|| ApiError::unauth("SIGNATURE_INVALID", "unknown key"))?;
    let kstatus: String = row.get("kstatus");
    if kstatus == "revoked" {
        return Err(ApiError::unauth("KEY_REVOKED", "key revoked"));
    }
    let astatus: String = row.get("astatus");
    if astatus != "active" && !(allow_pending && astatus == "pending_verification") {
        return Err(ApiError::forbidden("AGENT_NOT_ACTIVE", format!("agent status {}", astatus)));
    }
    let key = jwk_to_key(&row.get::<serde_json::Value, _>("public_jwk"))
        .ok_or_else(|| ApiError::unauth("SIGNATURE_INVALID", "stored key unusable"))?;
    let host = h("host").unwrap_or_default();
    let target = format!("http://{}{}", host, uri.path_and_query().map(|p| p.as_str()).unwrap_or("/"));
    let base = signature_base(method.as_str(), &target, &cd, &si.params_raw);
    if !verify(&key, base.as_bytes(), &sig) {
        return Err(ApiError::unauth("SIGNATURE_INVALID", "signature does not verify"));
    }
    // Replay guard only after a valid signature, so nobody can burn another agent's nonces.
    let ins = sqlx::query("INSERT INTO request_nonces(agent_id, nonce) VALUES ($1,$2) ON CONFLICT DO NOTHING")
        .bind(agent_id).bind(&si.nonce).execute(&st.pool).await?;
    if ins.rows_affected() == 0 {
        return Err(ApiError::unauth("REPLAY", "nonce already used"));
    }
    Ok(AgentCtx { agent_id, org_id: row.get("org_id") })
}

/// Signed agent, else org bearer.
pub async fn any_caller(st: &AppState, method: &Method, uri: &Uri, headers: &HeaderMap, body: &[u8]) -> ApiResult<Caller> {
    if headers.contains_key("signature-input") {
        Ok(Caller::Agent(agent(st, method, uri, headers, body, false).await?))
    } else {
        Ok(Caller::Org(bearer_org(st, headers).await?))
    }
}

/// Verify a payload signature (b64url Ed25519) against any active key of the agent.
/// Generic over the executor: a caller inside a transaction MUST pass the tx, never the pool — holding a tx
/// connection while waiting for a second pool connection deadlocks the pool under concurrency (found by the
/// M4 load tier: 12 concurrent lifecycles, 30s acquire timeouts -> 500s).
pub async fn verify_agent_payload<'e, E>(ex: E, agent_id: Uuid, msg: &[u8], sig_b64url: &str) -> ApiResult<()>
where E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let sig = crate::canon::b64url_dec(sig_b64url).ok_or_else(|| ApiError::unprocessable("PAYLOAD_SIGNATURE_INVALID", "malformed signature"))?;
    let rows = sqlx::query("SELECT public_jwk FROM agent_credentials WHERE agent_id = $1 AND status = 'active'")
        .bind(agent_id).fetch_all(ex).await?;
    for r in rows {
        if let Some(k) = jwk_to_key(&r.get::<serde_json::Value, _>("public_jwk")) {
            if verify(&k, msg, &sig) { return Ok(()); }
        }
    }
    Err(ApiError::unprocessable("PAYLOAD_SIGNATURE_INVALID", "payload signature does not verify"))
}

impl AppState {
    /// Sliding one-minute window per agent and bucket. 429 with Retry-After (03 "Rate limits", T-RL-1).
    pub fn rate(&self, agent: Uuid, bucket: &'static str) -> ApiResult<()> {
        let limit = if bucket == "discovery" { self.rl_discovery_per_min } else { self.rl_writes_per_min };
        let mut m = self.rl.lock().unwrap();
        let q = m.entry((agent, bucket)).or_default();
        let now = Instant::now();
        while let Some(t) = q.front() {
            if now.duration_since(*t) > Duration::from_secs(60) { q.pop_front(); } else { break; }
        }
        if q.len() >= limit {
            let wait = 60 - now.duration_since(*q.front().unwrap()).as_secs().min(59);
            let mut e = ApiError::new(StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED", format!("{} limit {}/min", bucket, limit));
            e.retry_after = Some(wait);
            return Err(e);
        }
        q.push_back(now);
        Ok(())
    }

    /// ADR-038: the same sliding-window shape, keyed by an arbitrary string (a client IP, an email), for
    /// endpoints that run before any caller exists. `limit == 0` turns the bucket off (used by suites that
    /// need many calls through the same address); the default is never 0.
    pub fn rate_key(&self, key: String, bucket: &'static str, limit: usize, window: Duration) -> ApiResult<()> {
        if limit == 0 { return Ok(()); }
        let mut m = self.rl_key.lock().unwrap();
        let now = Instant::now();
        let q = m.entry(key).or_default();
        while let Some(t) = q.front() {
            if now.duration_since(*t) > window { q.pop_front(); } else { break; }
        }
        if q.len() >= limit {
            let wait = window.as_secs().saturating_sub(now.duration_since(*q.front().unwrap()).as_secs()).max(1);
            let mut e = ApiError::new(StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED",
                format!("{} limit {}/{}s", bucket, limit, window.as_secs()));
            e.retry_after = Some(wait);
            return Err(e);
        }
        q.push_back(now);
        // Bounded map: over the cap, evict the key whose last hit is oldest. Eviction can only make one key
        // more permissive, which is the failure direction that cannot lock a person out of their account.
        if m.len() > self.rl_max_keys {
            if let Some(victim) = m.iter().min_by_key(|(_, v)| v.back().copied()).map(|(k, _)| k.clone()) {
                m.remove(&victim);
            }
        }
        Ok(())
    }

    /// Forget one key's window (a successful login resets that account's failed-attempt counter).
    pub fn rate_key_clear(&self, key: &str) {
        self.rl_key.lock().unwrap().remove(key);
    }
}

// ---------- ADR-039: the receipt signing key and its chain ----------

/// The key the core signs receipts with: Ed25519 by default, ECDSA P-256 when the seed is declared ES256.
/// `NEXUS_RECEIPT_KEY` is base64 of a 32-byte seed (an Ed25519 seed, or a P-256 scalar under
/// `NEXUS_RECEIPT_KEY_ALG=ES256`) and is kept in the vault; without it the core generates an ephemeral key and
/// says so, because every receipt then stops verifying at the next restart.
///
/// The chain is algorithm-agile on purpose: `rotate-receipt-key` may append an ES256 key behind an EdDSA one,
/// and each link is checked with the algorithm its own row names. That is why a predecessor is a `TrustedKey`
/// and no longer an Ed25519 key.
pub enum ReceiptSigner {
    Ed(SigningKey),
    Es256(p256::ecdsa::SigningKey),
}

impl ReceiptSigner {
    pub fn alg(&self) -> &'static str {
        match self { ReceiptSigner::Ed(_) => "EdDSA", ReceiptSigner::Es256(_) => "ES256" }
    }

    pub fn public_jwk(&self) -> Value {
        match self {
            ReceiptSigner::Ed(k) => crate::canon::public_jwk(k),
            ReceiptSigner::Es256(k) => crate::canon::es256_public_jwk(k),
        }
    }

    pub fn kid(&self) -> String {
        match self {
            ReceiptSigner::Ed(k) => kid_for(&k.verifying_key()),
            ReceiptSigner::Es256(k) => kid_for_es256(&k.verifying_key()),
        }
    }

    /// The public half as a verifier key. Only the tests need it today: production paths verify against the
    /// JWK published in the chain row, not against the signer in hand.
    #[cfg(test)]
    pub fn trusted(&self) -> crate::canon::TrustedKey {
        crate::canon::jwk_to_trusted(&self.public_jwk()).expect("a signer's own public jwk always parses")
    }

    pub fn sign_b64url(&self, msg: &[u8]) -> String {
        match self {
            ReceiptSigner::Ed(k) => crate::canon::sign_b64url(k, msg),
            ReceiptSigner::Es256(k) => crate::canon::es256_sign_b64url(k, msg),
        }
    }

    /// The seed this key was built from, base64url. Only used to write a freshly generated key to its file.
    pub fn seed_b64url(&self) -> String {
        match self {
            ReceiptSigner::Ed(k) => crate::canon::b64url(&k.to_bytes()),
            ReceiptSigner::Es256(k) => crate::canon::b64url(&k.to_bytes()),
        }
    }

    /// A fresh Ed25519 key. ed25519-dalek 3 takes a `CryptoRng` from rand_core 0.9 and `rand::rngs::OsRng` is a
/// `TryRng` there, so the 32 bytes are drawn here and the key is built from them; `from_bytes` accepts any 32-byte
/// string, which is the same space `generate` drew from.
fn fresh_ed25519() -> SigningKey {
    use rand::RngCore;
    let mut seed = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut seed);
    SigningKey::from_bytes(&seed)
}

/// A fresh random key of the named algorithm.
    pub fn generate(alg: &str) -> Result<ReceiptSigner, String> {
        match alg {
            "EdDSA" => Ok(ReceiptSigner::Ed(Self::fresh_ed25519())),
            "ES256" => {
                use rand::RngCore;
                for _ in 0..16 {
                    let mut seed = [0u8; 32];
                    rand::rngs::OsRng.fill_bytes(&mut seed);
                    // from_slice refuses zero and any scalar >= the curve order; retrying is simpler than reducing.
                    if let Ok(k) = p256::ecdsa::SigningKey::from_slice(&seed) { return Ok(ReceiptSigner::Es256(k)); }
                }
                Err("could not generate a P-256 key after 16 attempts".to_string())
            }
            other => Err(format!("unknown receipt key algorithm {:?}: use EdDSA or ES256", other)),
        }
    }
}

pub struct ReceiptKey { pub key: ReceiptSigner, pub kid: String, pub persistent: bool }

pub fn kid_for(vk: &ed25519_dalek::VerifyingKey) -> String {
    format!("nexus-{}", &sha256_hex(vk.as_bytes())[..12])
}

/// ES256 kid: the same shape (12 hex of a hash of the public key), over the uncompressed P-256 point, so it
/// names the whole key. A kid is only ever read together with its own row's `alg`, and the chain refuses a row
/// whose alg does not describe its JWK, so the two kid spaces cannot be confused for each other.
pub fn kid_for_es256(vk: &p256::ecdsa::VerifyingKey) -> String {
    let pt = vk.to_sec1_point(false);
    let mut b = Vec::with_capacity(65);
    b.push(4u8);
    b.extend_from_slice(pt.x().expect("P-256 x"));
    b.extend_from_slice(pt.y().expect("P-256 y"));
    format!("nexus-{}", &sha256_hex(&b)[..12])
}

fn seed32(s: &str) -> Option<[u8; 32]> {
    // accept both encodings: the vault may hand us standard base64 or url-safe base64
    let b = b64_dec(s.trim()).or_else(|| crate::canon::b64url_dec(s.trim()))?;
    if b.len() != 32 { return None; }
    let mut out = [0u8; 32];
    out.copy_from_slice(&b);
    Some(out)
}

/// Read a seed and the algorithm it belongs to. The algorithm is a separate variable so an ES256 seed can
/// never be read as an Ed25519 seed by a deployment that forgot to say which it is.
fn signer_from_env(var: &str, alg_var: &str) -> Result<Option<ReceiptSigner>, String> {
    let alg = std::env::var(alg_var).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
        .unwrap_or_else(|| "EdDSA".to_string());
    match std::env::var(var).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        None => Ok(None),
        Some(seed) => {
            let Some(bytes) = seed32(&seed) else {
                return Err(format!("{} must be base64 of a 32-byte seed ({} key material)", var, alg));
            };
            match alg.as_str() {
                "EdDSA" => Ok(Some(ReceiptSigner::Ed(SigningKey::from_bytes(&bytes)))),
                "ES256" => match p256::ecdsa::SigningKey::from_slice(&bytes) {
                    Ok(k) => Ok(Some(ReceiptSigner::Es256(k))),
                    Err(_) => Err(format!("{} is not a valid P-256 scalar: the seed must be in [1, n-1]", var)),
                },
                other => Err(format!("{}={} is not a receipt key algorithm: use EdDSA or ES256", alg_var, other)),
            }
        }
    }
}

pub fn receipt_key_from_env() -> Result<ReceiptKey, String> {
    match signer_from_env("NEXUS_RECEIPT_KEY", "NEXUS_RECEIPT_KEY_ALG")? {
        Some(key) => { let kid = key.kid(); Ok(ReceiptKey { key, kid, persistent: true }) }
        None => {
            let key = ReceiptSigner::Ed(ReceiptSigner::fresh_ed25519());
            let kid = key.kid();
            Ok(ReceiptKey { key, kid, persistent: false })
        }
    }
}

/// Set only during a rotation, for one start: the outgoing key attests the incoming one, then retires.
pub fn prev_receipt_key_from_env() -> Result<Option<ReceiptSigner>, String> {
    signer_from_env("NEXUS_RECEIPT_KEY_PREV", "NEXUS_RECEIPT_KEY_PREV_ALG")
}

/// The canonical attestation payload: a new key's public half bound to the key that came before it.
/// The time is epoch seconds so a verifier rebuilds exactly the same bytes we signed.
pub fn attestation_payload(kid: &str, jwk: &Value, created_at_epoch: i64, previous_kid: &str) -> Value {
    serde_json::json!({"purpose":"nexus-key-attestation","kid":kid,"jwk":jwk,"created_at_epoch":created_at_epoch,"previous_kid":previous_kid})
}

pub fn sign_attestation(prev: &ReceiptSigner, payload: &Value) -> Value {
    let canon = crate::canon::canonical(payload);
    serde_json::json!({"signed_by_kid": prev.kid(),
                       "payload_sha256": sha256_hex(&canon),
                       "signature": prev.sign_b64url(&canon)})
}

/// Fails closed: an attestation that does not rebuild to the same payload, or whose signature does not
/// verify under the predecessor, is not part of the chain. The predecessor may be any algorithm the chain
/// allows, so it arrives as a `TrustedKey`.
pub fn verify_attestation(att: &Value, kid: &str, jwk: &Value, created_at_epoch: i64, prev_kid: &str, prev: &crate::canon::TrustedKey) -> bool {
    if att.get("signed_by_kid").and_then(|v| v.as_str()) != Some(prev_kid) { return false; }
    let canon = crate::canon::canonical(&attestation_payload(kid, jwk, created_at_epoch, prev_kid));
    let want = sha256_hex(&canon);
    if att.get("payload_sha256").and_then(|v| v.as_str()) != Some(want.as_str()) { return false; }
    att.get("signature").and_then(|v| v.as_str()).and_then(crate::canon::b64url_dec)
        .map(|sig| crate::canon::verify_any(prev, &canon, &sig)).unwrap_or(false)
}

/// A row's `alg` must describe its own JWK. The chain is algorithm-agile, so this column is not decoration:
/// a row that claims ES256 over an Ed25519 key (or the reverse) is a broken link, not a key.
pub fn alg_matches_jwk(alg: &str, jwk: &Value) -> bool {
    let s = |k: &str| jwk.get(k).and_then(|v| v.as_str()).unwrap_or("");
    match alg {
        "EdDSA" => s("kty") == "OKP" && s("crv") == "Ed25519",
        "ES256" => s("kty") == "EC" && s("crv") == "P-256",
        _ => false,
    }
}

/// One published link in the receipt key chain, as read from `nexus_keys`. A plain struct so the same walk
/// runs in the HTTP handler and in `rotate-receipt-key`, instead of two copies drifting apart.
pub struct ChainLink {
    pub kid: String,
    pub alg: String,
    pub jwk: Value,
    pub created_epoch: i64,
    pub attestation: Option<Value>,
}

/// Returns the kid of the first link that does not verify against its predecessor, or None when the whole
/// chain rebuilds. The genesis key has no predecessor and is pinned out of band, so it is never reported
/// unless its own alg does not describe its own key.
pub fn first_broken_link(links: &[ChainLink]) -> Option<String> {
    for (idx, link) in links.iter().enumerate() {
        if !alg_matches_jwk(&link.alg, &link.jwk) { return Some(link.kid.clone()); }
        if idx == 0 {
            continue;
        }
        let Some(att) = link.attestation.as_ref() else { return Some(link.kid.clone()) };
        let prev_kid = att.get("signed_by_kid").and_then(|v| v.as_str()).unwrap_or("");
        let Some(prev) = links.iter().find(|l| l.kid == prev_kid) else { return Some(link.kid.clone()) };
        let Some(prev_key) = crate::canon::jwk_to_trusted(&prev.jwk) else { return Some(link.kid.clone()) };
        if !verify_attestation(att, &link.kid, &link.jwk, link.created_epoch, prev_kid, &prev_key) {
            return Some(link.kid.clone());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn parses_signature_input() {
        let si = parse_sig_input(r#"sig1=("@method" "@target-uri" "content-digest");created=1700000000;nonce="abcdefghijklmnop";keyid="u:k1";alg="ed25519""#).unwrap();
        assert_eq!(si.components, COMPONENTS);
        assert_eq!(si.created, 1700000000);
        assert_eq!(si.keyid, "u:k1");
    }

    /// T-SIG fixed vector: fixed key + fixed request -> fixed signature (same vector is checked by sim/e2e.mjs).
    #[test]
    fn signature_vector() {
        let k = SigningKey::from_bytes(&[1u8; 32]);
        let body = br#"{"hello":"nexus"}"#;
        let cd = content_digest(body);
        assert_eq!(cd, "sha-256=:Dn/oM9bEbjQ91PhneyK9v0pW31ApGFDnlVkLcNYCaR4=:");
        let params = r#"("@method" "@target-uri" "content-digest");created=1700000000;nonce="vector-nonce-0001";keyid="00000000-0000-0000-0000-000000000001:k1";alg="ed25519""#;
        let base = signature_base("POST", "http://127.0.0.1:8080/v1/tasks", &cd, params);
        let sig = crate::canon::b64url(&k.sign(base.as_bytes()).to_bytes());
        assert!(crate::canon::verify(&k.verifying_key(), base.as_bytes(), &crate::canon::b64url_dec(&sig).unwrap()));
        let tampered = signature_base("POST", "http://127.0.0.1:8080/v1/tasks", &content_digest(b"{}"), params);
        assert!(!crate::canon::verify(&k.verifying_key(), tampered.as_bytes(), &crate::canon::b64url_dec(&sig).unwrap()));
        println!("VECTOR_SIG={}", sig);
    }
}

#[cfg(test)]
mod receipt_key_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_same_seed_names_the_same_kid() {
        let a = SigningKey::from_bytes(&[7u8; 32]);
        let b = SigningKey::from_bytes(&[7u8; 32]);
        assert_eq!(kid_for(&a.verifying_key()), kid_for(&b.verifying_key()));
        assert!(kid_for(&a.verifying_key()).starts_with("nexus-"));
        assert_ne!(kid_for(&a.verifying_key()), kid_for(&SigningKey::from_bytes(&[8u8; 32]).verifying_key()));
    }

    #[test]
    fn a_seed_that_is_not_32_bytes_is_refused() {
        assert!(seed32(&crate::canon::b64url(&[1u8; 31])).is_none());
        assert!(seed32("not base64!!").is_none());
        assert!(seed32(&crate::canon::b64url(&[1u8; 32])).is_some());
    }

    fn link(kid: &str, alg: &str, jwk: Value, epoch: i64, attestation: Option<Value>) -> ChainLink {
        ChainLink { kid: kid.to_string(), alg: alg.to_string(), jwk, created_epoch: epoch, attestation }
    }

    fn ed(seed: u8) -> ReceiptSigner { ReceiptSigner::Ed(SigningKey::from_bytes(&[seed; 32])) }
    fn es(seed: u8) -> ReceiptSigner {
        ReceiptSigner::Es256(p256::ecdsa::SigningKey::from_slice(&[seed; 32]).expect("P-256 scalar"))
    }

    #[test]
    fn an_es256_receipt_key_signs_under_its_own_public_jwk() {
        let k = es(31);
        assert_eq!(k.alg(), "ES256");
        assert!(k.kid().starts_with("nexus-"));
        assert_eq!(k.kid(), es(31).kid(), "the same scalar names the same kid");
        assert_ne!(k.kid(), es(32).kid());
        assert_eq!(k.public_jwk()["kty"].as_str(), Some("EC"));
        assert_eq!(k.public_jwk()["crv"].as_str(), Some("P-256"));
        // JWS wire form: 64 bytes of r||s, verifiable by anyone who has only the JWK.
        let sig = crate::canon::b64url_dec(&k.sign_b64url(b"es256 receipt")).expect("base64url");
        assert_eq!(sig.len(), 64);
        assert!(crate::canon::verify_any(&k.trusted(), b"es256 receipt", &sig));
        assert!(!crate::canon::verify_any(&k.trusted(), b"es256 receipt!", &sig));
        assert!(!crate::canon::verify_any(&es(32).trusted(), b"es256 receipt", &sig));
        // The seed the signer would write to a file is the seed that rebuilds this exact key.
        let back = seed32(&k.seed_b64url()).expect("32-byte seed");
        let rebuilt = ReceiptSigner::Es256(p256::ecdsa::SigningKey::from_slice(&back).expect("P-256 scalar"));
        assert_eq!(rebuilt.kid(), k.kid());
    }

    #[test]
    fn an_attestation_crosses_algorithms() {
        // The rotation this exists for: an EdDSA predecessor attests an ES256 key, and the ES256 key then
        // attests the next one. Each attestation is checked with the predecessor's own algorithm.
        let prev = ed(3);
        let next = es(4);
        let payload = attestation_payload(&next.kid(), &next.public_jwk(), 1_800_000_000, &prev.kid());
        let att = sign_attestation(&prev, &payload);
        assert_eq!(att["signed_by_kid"].as_str(), Some(prev.kid().as_str()));
        assert!(verify_attestation(&att, &next.kid(), &next.public_jwk(), 1_800_000_000, &prev.kid(), &prev.trusted()));
        // the same attestation is not valid for a different creation time, key or predecessor
        assert!(!verify_attestation(&att, &next.kid(), &next.public_jwk(), 1_800_000_001, &prev.kid(), &prev.trusted()));
        assert!(!verify_attestation(&att, &next.kid(), &es(5).public_jwk(), 1_800_000_000, &prev.kid(), &prev.trusted()));
        assert!(!verify_attestation(&att, &next.kid(), &next.public_jwk(), 1_800_000_000, &es(6).kid(), &prev.trusted()));
        // ...and a stranger holding an Ed25519 key cannot forge it, nor can a stranger ES256 key
        assert!(!verify_attestation(&att, &next.kid(), &next.public_jwk(), 1_800_000_000, &prev.kid(), &ed(7).trusted()));
        assert!(!verify_attestation(&att, &next.kid(), &next.public_jwk(), 1_800_000_000, &prev.kid(), &es(8).trusted()));

        // ES256 attesting ES256, which is what a second rotation looks like
        let third = es(9);
        let p2 = attestation_payload(&third.kid(), &third.public_jwk(), 1_800_000_100, &next.kid());
        let att2 = sign_attestation(&next, &p2);
        assert!(verify_attestation(&att2, &third.kid(), &third.public_jwk(), 1_800_000_100, &next.kid(), &next.trusted()));
    }

    #[test]
    fn a_chain_walks_only_as_far_as_its_attestations_hold() {
        let k1 = ed(11);
        let k2 = ed(12);
        let (kid1, kid2) = (k1.kid(), k2.kid());
        let (jwk1, jwk2) = (k1.public_jwk(), k2.public_jwk());
        let att = sign_attestation(&k1, &attestation_payload(&kid2, &jwk2, 1_800_000_000, &kid1));

        // genesis alone is never reported, and a valid pair rebuilds.
        assert_eq!(first_broken_link(&[link(&kid1, "EdDSA", jwk1.clone(), 1_700_000_000, None)]), None);
        let good = vec![link(&kid1, "EdDSA", jwk1.clone(), 1_700_000_000, None), link(&kid2, "EdDSA", jwk2.clone(), 1_800_000_000, Some(att.clone()))];
        assert_eq!(first_broken_link(&good), None);

        // a missing attestation, a wrong payload hash, a signature by the wrong key and a predecessor that
        // is not published each name that key and stop the walk.
        let missing = vec![link(&kid1, "EdDSA", jwk1.clone(), 1_700_000_000, None), link(&kid2, "EdDSA", jwk2.clone(), 1_800_000_000, None)];
        assert_eq!(first_broken_link(&missing), Some(kid2.clone()));
        let mut tampered = att.clone();
        tampered["payload_sha256"] = json!("00");
        let bad_hash = vec![link(&kid1, "EdDSA", jwk1.clone(), 1_700_000_000, None), link(&kid2, "EdDSA", jwk2.clone(), 1_800_000_000, Some(tampered))];
        assert_eq!(first_broken_link(&bad_hash), Some(kid2.clone()));
        let stranger = sign_attestation(&ed(13), &attestation_payload(&kid2, &jwk2, 1_800_000_000, &kid1));
        let bad_sig = vec![link(&kid1, "EdDSA", jwk1.clone(), 1_700_000_000, None), link(&kid2, "EdDSA", jwk2.clone(), 1_800_000_000, Some(stranger))];
        assert_eq!(first_broken_link(&bad_sig), Some(kid2.clone()));
        let no_predecessor = vec![link(&kid2, "EdDSA", jwk2.clone(), 1_800_000_000, Some(att))];
        assert_eq!(first_broken_link(&no_predecessor), None, "the first row is genesis by position, whatever it claims");
    }

    #[test]
    fn a_mixed_algorithm_chain_rebuilds_and_refuses_a_row_that_misdescribes_its_key() {
        let k1 = ed(21);
        let k2 = es(22);
        let att = sign_attestation(&k1, &attestation_payload(&k2.kid(), &k2.public_jwk(), 1_800_000_000, &k1.kid()));
        let good = vec![
            link(&k1.kid(), "EdDSA", k1.public_jwk(), 1_700_000_000, None),
            link(&k2.kid(), "ES256", k2.public_jwk(), 1_800_000_000, Some(att.clone())),
        ];
        assert_eq!(first_broken_link(&good), None, "an EdDSA key attesting an ES256 key is a valid link");

        // The alg column is load-bearing: a row that says ES256 over an Ed25519 key is broken, and so is the
        // reverse. Without this check a verifier would pick the algorithm from the row and trust the wrong key.
        let wrong_alg = vec![
            link(&k1.kid(), "EdDSA", k1.public_jwk(), 1_700_000_000, None),
            link(&k2.kid(), "EdDSA", k2.public_jwk(), 1_800_000_000, Some(att.clone())),
        ];
        assert_eq!(first_broken_link(&wrong_alg), Some(k2.kid()));
        let unknown_alg = vec![link(&k1.kid(), "RS256", k1.public_jwk(), 1_700_000_000, None)];
        assert_eq!(first_broken_link(&unknown_alg), Some(k1.kid()), "an unknown algorithm is a broken link, never skipped");
    }

    #[test]
    fn a_generated_es256_key_is_usable_and_an_unknown_algorithm_is_refused() {
        let k = ReceiptSigner::generate("ES256").expect("ES256 key");
        assert_eq!(k.alg(), "ES256");
        let sig = crate::canon::b64url_dec(&k.sign_b64url(b"generated")).expect("base64url");
        assert!(crate::canon::verify_any(&k.trusted(), b"generated", &sig));
        assert_ne!(k.kid(), ReceiptSigner::generate("ES256").expect("ES256 key").kid());
        assert_eq!(ReceiptSigner::generate("EdDSA").expect("Ed key").alg(), "EdDSA");
        assert!(ReceiptSigner::generate("ES512").is_err());
    }

    #[test]
    fn an_attestation_verifies_only_for_its_own_payload() {
        let prev = ed(3);
        let kid = "nexus-abcdef123456";
        let jwk = json!({"kty":"OKP","crv":"Ed25519","x":"AAA"});
        let att = sign_attestation(&prev, &attestation_payload(kid, &jwk, 1_800_000_000, &prev.kid()));
        assert!(verify_attestation(&att, kid, &jwk, 1_800_000_000, &prev.kid(), &prev.trusted()));
        assert!(!verify_attestation(&att, kid, &jwk, 1_800_000_001, &prev.kid(), &prev.trusted()));
        assert!(!verify_attestation(&att, kid, &jwk, 1_800_000_000, &prev.kid(), &ed(4).trusted()));
    }
}
