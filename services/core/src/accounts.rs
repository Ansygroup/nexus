//! ADR-037: real accounts (signup / login) and API keys that can be listed, labelled and revoked.
//!
//! A password is the durable credential; an API key is disposable. Only the SHA-256 of a key and its
//! first 12 characters are stored, so a key is shown exactly once, at creation. Passwords are stored as
//! PBKDF2-HMAC-SHA256 (hex) with a per-user salt and a per-row iteration count, so the cost can be
//! raised later without invalidating existing hashes.
use crate::auth;
use crate::canon::sha256_hex;
use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::registry::{jbody, reply, s, S};
use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::Sha256;
use sqlx::Row;
use std::net::SocketAddr;
use std::time::Duration;
use uuid::Uuid;

/// Current PBKDF2 cost. `NEXUS_PBKDF2_ITERATIONS` exists so tests do not spend seconds per call; the
/// floor is the migration's own CHECK (100_000), so it cannot be lowered into uselessness.
fn iterations() -> u32 {
    std::env::var("NEXUS_PBKDF2_ITERATIONS").ok().and_then(|v| v.parse::<u32>().ok())
        .filter(|n| *n >= 100_000 && *n <= 2_000_000)
        .unwrap_or(210_000)
}

/// PBKDF2-HMAC-SHA256, one 32-byte block (the whole output we need).
fn pbkdf2(password: &[u8], salt: &[u8], iters: u32) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(password).expect("hmac takes any key length");
    mac.update(salt);
    mac.update(&1u32.to_be_bytes());
    let mut u: [u8; 32] = mac.finalize().into_bytes().into();
    let mut out = u;
    for _ in 1..iters {
        let mut m = <Hmac<Sha256> as Mac>::new_from_slice(password).expect("hmac takes any key length");
        m.update(&u);
        u = m.finalize().into_bytes().into();
        for i in 0..32 { out[i] ^= u[i]; }
    }
    out
}

/// Constant-time equality: never `==` on a secret, and never an early exit on the first differing byte.
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() { return false; }
    let mut diff = 0u8;
    for i in 0..a.len() { diff |= a[i] ^ b[i]; }
    diff == 0
}

fn hex32(raw: &[u8; 32]) -> String { hex::encode(raw) }

/// `nx_` + 32 random bytes as base64url without padding = 46 characters. The first 12 are the prefix.
fn new_key() -> (String, String) {
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    let plain = format!("nx_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw));
    let prefix = plain.chars().take(12).collect::<String>();
    (plain, prefix)
}

fn new_salt() -> String {
    let mut raw = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut raw);
    hex::encode(raw)
}

/// Deliberately loose: one `@`, plausible length. Rejecting addresses a real person can hold is worse
/// than accepting one that bounces, and nothing here sends mail yet.
fn check_email(email: &str) -> ApiResult<String> {
    let e = email.trim().to_lowercase();
    let ok = e.len() >= 3 && e.len() <= 320 && e.matches('@').count() == 1
        && !e.starts_with('@') && !e.ends_with('@') && !e.contains(char::is_whitespace);
    if !ok { return Err(ApiError::bad("BAD_EMAIL", "a valid email address is required")); }
    Ok(e)
}

/// ADR-038: the caller's address. `X-Forwarded-For` is attacker-controlled, so it is read only when the
/// deployment says a proxy sets it; otherwise one caller could present a new IP per request and turn the
/// limiter off. If nothing can be established, everyone shares one key rather than escaping the limit.
fn client_ip(h: &HeaderMap, addr: SocketAddr) -> String {
    let trust = std::env::var("NEXUS_TRUST_PROXY").map(|v| v == "1" || v.eq_ignore_ascii_case("true")).unwrap_or(false);
    if trust {
        if let Some(first) = h.get("x-forwarded-for").and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            return first;
        }
        if let Some(real) = h.get("x-real-ip").and_then(|v| v.to_str().ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            return real;
        }
    }
    addr.ip().to_string()
}

fn limit_env(k: &str, d: usize) -> usize { std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d) }

fn check_password(pw: &str) -> ApiResult<()> {
    if pw.chars().count() < 10 { return Err(ApiError::bad("WEAK_PASSWORD", "password must be at least 10 characters")); }
    if pw.chars().count() > 200 { return Err(ApiError::bad("BAD_PASSWORD", "password must be at most 200 characters")); }
    Ok(())
}

/// Insert one key for an org and return (plaintext, key_id, prefix). The plaintext leaves this function
/// exactly once.
async fn insert_key(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, org: Uuid, user: Option<Uuid>, label: &str) -> ApiResult<(String, Uuid, String)> {
    let (plain, prefix) = new_key();
    let id: Uuid = sqlx::query(
        "INSERT INTO org_tokens(token_sha256, org_id, label, prefix, user_id) VALUES ($1,$2,$3,$4,$5) RETURNING id")
        .bind(sha256_hex(plain.as_bytes())).bind(org).bind(label).bind(&prefix).bind(user)
        .fetch_one(&mut **tx).await?.get("id");
    Ok((plain, id, prefix))
}

/// `POST /v1/auth/signup` {email, password, org_name?} -> one API key, once.
pub async fn signup(State(st): S, ConnectInfo(addr): ConnectInfo<SocketAddr>, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    st.rate_key(format!("signup:{}", client_ip(&h, addr)), "signup", limit_env("NEXUS_RL_SIGNUP_PER_HOUR", 5), Duration::from_secs(3600))?;
    let b = jbody(&body)?;
    let email = check_email(&s(&b, "email")?)?;
    let password = s(&b, "password")?;
    check_password(&password)?;
    let org_name = b.get("org_name").and_then(|v| v.as_str()).map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty()).unwrap_or_else(|| email.split('@').next().unwrap_or("account").to_string());

    let salt = new_salt();
    let iters = iterations();
    let hash = hex32(&pbkdf2(password.as_bytes(), salt.as_bytes(), iters));

    let mut tx = st.pool.begin().await?;
    let org: Uuid = sqlx::query("INSERT INTO organizations(name, kind) VALUES ($1,'developer') RETURNING id")
        .bind(&org_name).fetch_one(&mut *tx).await?.get("id");
    let avail: Uuid = sqlx::query("INSERT INTO wallets(org_id, kind) VALUES ($1,'org_available') RETURNING id")
        .bind(org).fetch_one(&mut *tx).await?.get("id");
    let escrow: Uuid = sqlx::query("INSERT INTO wallets(org_id, kind) VALUES ($1,'org_escrow') RETURNING id")
        .bind(org).fetch_one(&mut *tx).await?.get("id");
    let user: Uuid = match sqlx::query(
        "INSERT INTO users(org_id, email, password_hash, salt, iterations) VALUES ($1,$2,$3,$4,$5) RETURNING id")
        .bind(org).bind(&email).bind(&hash).bind(&salt).bind(iters as i32)
        .fetch_one(&mut *tx).await
    {
        Ok(r) => r.get("id"),
        Err(e) => {
            // The org and its wallets were created in this transaction; rolling back leaves nothing behind.
            tx.rollback().await.ok();
            return Err(match &e {
                sqlx::Error::Database(d) if d.message().contains("users_email_key") =>
                    ApiError::conflict("EMAIL_TAKEN", "an account with this email already exists"),
                _ => e.into(),
            });
        }
    };
    let (key, key_id, prefix) = insert_key(&mut tx, org, Some(user), "first key").await?;
    db::audit(&mut tx, Some(org), "human", &user.to_string(), "auth.signup", &email, json!({"key_id": key_id})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::CREATED, json!({
        "org_id": org, "user_id": user, "email": email,
        "wallets": {"available": avail, "escrow": escrow},
        "api_key": key, "key_id": key_id, "key_prefix": prefix,
        "note": "this is the only time the key is shown; store it now"
    })))
}

/// `POST /v1/auth/login` {email, password} -> a fresh API key. The password stays the recovery path.
pub async fn login(State(st): S, ConnectInfo(addr): ConnectInfo<SocketAddr>, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    st.rate_key(format!("login:{}", client_ip(&h, addr)), "login", limit_env("NEXUS_RL_LOGIN_PER_15M", 20), Duration::from_secs(900))?;
    let b = jbody(&body)?;
    let email = check_email(&s(&b, "email")?)?;
    let password = s(&b, "password")?;
    // A second counter on the account, so one IP rotating addresses cannot grind a single password. It is
    // charged only on a WRONG password: charging it up front would lock a person out of their own account
    // for the rest of the window, which is the lockout this design refuses to build.
    let email_key = format!("login-email:{}", email);
    let row = sqlx::query(
        "SELECT id, org_id, password_hash, salt, iterations FROM users WHERE lower(email) = $1")
        .bind(&email).fetch_optional(&st.pool).await?;
    // One message for "no such user" and "wrong password": the difference is an account oracle.
    let refused = || ApiError::unauth("UNAUTHORIZED", "email or password is incorrect");
    let r = match row {
        Some(r) => r,
        None => {
            // Charge the same counter for an address that does not exist: otherwise the limiter itself would
            // answer "does this account exist" by refusing at different times.
            st.rate_key(email_key.clone(), "login-account", limit_env("NEXUS_RL_LOGIN_EMAIL_PER_15M", 10), Duration::from_secs(900))?;
            return Err(refused());
        }
    };
    let (user, org): (Uuid, Uuid) = (r.get("id"), r.get("org_id"));
    let (stored, salt, iters): (String, String, i32) = (r.get("password_hash"), r.get("salt"), r.get("iterations"));

    let candidate = hex32(&pbkdf2(password.as_bytes(), salt.as_bytes(), iters.max(100_000) as u32));
    if !ct_eq(candidate.as_bytes(), stored.as_bytes()) {
        st.rate_key(email_key.clone(), "login-account", limit_env("NEXUS_RL_LOGIN_EMAIL_PER_15M", 10), Duration::from_secs(900))?;
        return Err(refused());
    }

    let mut tx = st.pool.begin().await?;
    // Raise the cost on a successful login when the stored row predates the current setting.
    if (iters as u32) < iterations() {
        let cur = iterations();
        let nh = hex32(&pbkdf2(password.as_bytes(), salt.as_bytes(), cur));
        sqlx::query("UPDATE users SET password_hash = $1, iterations = $2 WHERE id = $3")
            .bind(&nh).bind(cur as i32).bind(user).execute(&mut *tx).await?;
    }
    sqlx::query("UPDATE users SET last_login_at = now() WHERE id = $1").bind(user).execute(&mut *tx).await?;
    let (key, key_id, prefix) = insert_key(&mut tx, org, Some(user), "login").await?;
    db::audit(&mut tx, Some(org), "human", &user.to_string(), "auth.login", &email, json!({"key_id": key_id})).await?;
    tx.commit().await?;
    // A person who mistyped twice is not punished for it later: a successful login clears the account counter.
    st.rate_key_clear(&email_key);
    Ok(reply(StatusCode::CREATED, json!({
        "org_id": org, "user_id": user, "api_key": key, "key_id": key_id, "key_prefix": prefix,
        "note": "this is the only time the key is shown; store it now"
    })))
}

/// `POST /v1/auth/password` {current_password, new_password} -> the password changes and every key of the org is
/// revoked in the same transaction.
///
/// #245 stage 2: a person's session holds one of these keys, so revoking them is what "signed out everywhere"
/// means. The old dashboard had a single password and a rotate script; with a real account per person, rotation
/// has to reach the sessions, and a session that survives a password change is the gap this closes. Revoking
/// the org's keys rather than only this person's is deliberate: the org is the security boundary here, and a
/// key minted before the change must not outlive it.
pub async fn change_password(State(st): S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let b = jbody(&body)?;
    let current = s(&b, "current_password")?;
    let new = s(&b, "new_password")?;
    check_password(&new)?;
    if current == new { return Err(ApiError::bad("SAME_PASSWORD", "the new password must be different from the current one")); }
    let (org, key_id) = auth::bearer_key(&st, &h).await?;
    let key_id = key_id.ok_or_else(|| ApiError::unauth("UNAUTHORIZED", "this key cannot change a password"))?;
    let mut tx = st.pool.begin().await?;
    // The key has to belong to a person: an org-wide key with no user has no password behind it.
    let row = sqlx::query(
        "SELECT u.id, u.password_hash, u.salt, u.iterations FROM org_tokens t \
         JOIN users u ON u.id = t.user_id \
         WHERE t.id = $1 AND t.org_id = $2 AND t.revoked_at IS NULL")
        .bind(key_id).bind(org).fetch_optional(&mut *tx).await?;
    let r = row.ok_or_else(|| ApiError::unauth("UNAUTHORIZED", "this key is not a person's key"))?;
    let (user, stored, salt, iters): (Uuid, String, String, i32) = (r.get("id"), r.get("password_hash"), r.get("salt"), r.get("iterations"));
    let candidate = hex32(&pbkdf2(current.as_bytes(), salt.as_bytes(), iters.max(100_000) as u32));
    // One message for a wrong password: the caller already holds a live key, so there is no account to protect
    // here, but a distinct message would still tell a stolen key whether the password it guesses is right.
    if !ct_eq(candidate.as_bytes(), stored.as_bytes()) {
        return Err(ApiError::unauth("UNAUTHORIZED", "current password is incorrect"));
    }
    let nsalt = new_salt();
    let niters = iterations();
    let nhash = hex32(&pbkdf2(new.as_bytes(), nsalt.as_bytes(), niters));
    sqlx::query("UPDATE users SET password_hash = $1, salt = $2, iterations = $3 WHERE id = $4")
        .bind(&nhash).bind(&nsalt).bind(niters as i32).bind(user).execute(&mut *tx).await?;
    let revoked = sqlx::query("UPDATE org_tokens SET revoked_at = now() WHERE org_id = $1 AND revoked_at IS NULL")
        .bind(org).execute(&mut *tx).await?.rows_affected();
    db::audit(&mut tx, Some(org), "human", &user.to_string(), "auth.password_change", "password", json!({"keys_revoked": revoked})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::OK, json!({
        "password_changed": true, "keys_revoked": revoked,
        "note": "every key and session minted from the old password has stopped working; sign in again"
    })))
}

/// `GET /v1/auth/keys` -> every key of the calling org, without any secret.
pub async fn list_keys(State(st): S, h: HeaderMap) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let rows = sqlx::query(
        "SELECT id, label, prefix, created_at, last_used_at, revoked_at FROM org_tokens \
         WHERE org_id = $1 ORDER BY created_at DESC")
        .bind(org).fetch_all(&st.pool).await?;
    let keys: Vec<Value> = rows.iter().map(|r| json!({
        "key_id": r.get::<Uuid, _>("id"),
        "label": r.get::<Option<String>, _>("label"),
        "prefix": r.get::<Option<String>, _>("prefix"),
        "created_at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at"),
        "last_used_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("last_used_at"),
        "revoked_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("revoked_at"),
    })).collect();
    Ok(reply(StatusCode::OK, json!({"keys": keys})))
}

/// `POST /v1/auth/keys` {label?} -> a new key for the calling org, shown once.
pub async fn mint_key(State(st): S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let (org, caller_key) = auth::bearer_key(&st, &h).await?;
    let b = jbody(&body)?;
    let label = b.get("label").and_then(|v| v.as_str()).map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty() && x.len() <= 64).unwrap_or_else(|| "api key".to_string());
    let mut tx = st.pool.begin().await?;
    let user: Option<Uuid> = sqlx::query("SELECT user_id FROM org_tokens WHERE id = $1")
        .bind(caller_key).fetch_optional(&mut *tx).await?
        .and_then(|r| r.get::<Option<Uuid>, _>("user_id"));
    let (key, key_id, prefix) = insert_key(&mut tx, org, user, &label).await?;
    db::audit(&mut tx, Some(org), "human", &org.to_string(), "auth.key.mint", &key_id.to_string(), json!({"label": label})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::CREATED, json!({
        "api_key": key, "key_id": key_id, "key_prefix": prefix, "label": label,
        "note": "this is the only time the key is shown; store it now"
    })))
}

/// `DELETE /v1/auth/keys/{key_id}` -> soft revoke. The row stays for the audit trail.
pub async fn revoke_key(State(st): S, h: HeaderMap, Path(key_id): Path<Uuid>) -> ApiResult<Response> {
    let (org, caller_key) = auth::bearer_key(&st, &h).await?;
    let mut tx = st.pool.begin().await?;
    let n = sqlx::query("UPDATE org_tokens SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL")
        .bind(key_id).bind(org).execute(&mut *tx).await?.rows_affected();
    if n == 0 {
        tx.rollback().await.ok();
        // Same answer for "no such key" and "already revoked": neither tells a caller about someone else's key.
        return Err(ApiError::not_found());
    }
    db::audit(&mut tx, Some(org), "human", &org.to_string(), "auth.key.revoke", &key_id.to_string(), json!({})).await?;
    tx.commit().await?;
    let mut out = json!({"key_id": key_id, "revoked": true});
    if caller_key == Some(key_id) {
        out["warning"] = json!("this is the key this request used; it will not authenticate again");
    }
    Ok(reply(StatusCode::OK, out))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 7914 / well-known PBKDF2-HMAC-SHA256 vector: P="password", S="salt", c=1, dkLen=32.
    /// A known answer, not just determinism: it proves the construction (HMAC-SHA256, big-endian block
    /// counter, XOR of the U chain), which a self-consistent wrong implementation would also pass.
    #[test]
    fn pbkdf2_known_answer() {
        let out = pbkdf2(b"password", b"salt", 1);
        assert_eq!(hex::encode(out), "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
    }

    #[test]
    fn pbkdf2_c2_known_answer() {
        let out = pbkdf2(b"password", b"salt", 2);
        assert_eq!(hex::encode(out), "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43");
    }

    #[test]
    fn pbkdf2_depends_on_salt_and_password() {
        assert_ne!(pbkdf2(b"password", b"salt", 2), pbkdf2(b"password", b"salt2", 2));
        assert_ne!(pbkdf2(b"password", b"salt", 2), pbkdf2(b"password2", b"salt", 2));
    }

    #[test]
    fn ct_eq_is_length_and_byte_exact() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"ab"));
        assert!(!ct_eq(b"", b"a"));
    }

    #[test]
    fn keys_are_46_chars_and_prefixes_are_12() {
        let (a, pa) = new_key();
        let (b, _) = new_key();
        assert_eq!(a.len(), 46);
        assert!(a.starts_with("nx_"));
        assert_eq!(pa, a.chars().take(12).collect::<String>());
        assert_eq!(pa.len(), 12);
        // The prefix must satisfy the CHECK in migration 0013, or the insert fails at runtime.
        assert!(pa[3..].chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
        assert_ne!(a, b, "two keys must never collide");
    }

    #[test]
    fn email_and_password_rules() {
        assert_eq!(check_email("  Owner@Example.TEST ").unwrap(), "owner@example.test");
        assert!(check_email("no-at-sign").is_err());
        assert!(check_email("two@@at.test").is_err());
        assert!(check_email("spaces in@mail.test").is_err());
        assert!(check_email("@leading.test").is_err());
        assert!(check_password("short").is_err());
        assert!(check_password("ten chars!").is_ok());
        assert!(check_password(&"x".repeat(201)).is_err());
    }

    #[test]
    fn salt_is_16_random_bytes() {
        let a = new_salt();
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, new_salt());
    }
}
