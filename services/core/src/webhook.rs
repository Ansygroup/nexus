//! GitHub-style webhook signature check (`X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`).
//! Constant-time comparison via `hmac::Mac::verify_slice`. The webhook only records an outbox event; it never
//! fetches or runs the pushed code.
use hmac::{Hmac, Mac};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

pub fn verify_signature(secret: &[u8], body: &[u8], header: &str) -> bool {
    let Some(hexsig) = header.strip_prefix("sha256=") else { return false };
    let Ok(sig) = hex::decode(hexsig.trim()) else { return false };
    if sig.len() != 32 { return false; }
    let Ok(mut mac) = HmacSha256::new_from_slice(secret) else { return false };
    mac.update(body);
    mac.verify_slice(&sig).is_ok()
}

#[cfg(test)]
pub fn sign(secret: &[u8], body: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).unwrap();
    mac.update(body);
    format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 4231 test case 2 (key "Jefe").
    #[test]
    fn rfc4231_vector() {
        let body = b"what do ya want for nothing?";
        let h = "sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";
        assert_eq!(sign(b"Jefe", body), h);
        assert!(verify_signature(b"Jefe", body, h));
    }

    #[test]
    fn rejects_bad_signatures() {
        let body = br#"{"after":"x"}"#;
        let good = sign(b"test-secret", body);
        assert!(verify_signature(b"test-secret", body, &good));
        assert!(!verify_signature(b"other-secret", body, &good));
        assert!(!verify_signature(b"test-secret", br#"{"after":"y"}"#, &good));
        assert!(!verify_signature(b"test-secret", body, &good.replace("sha256=", "sha1=")));
        assert!(!verify_signature(b"test-secret", body, "sha256=zz"));
        assert!(!verify_signature(b"test-secret", body, "sha256="));
        assert!(!verify_signature(b"test-secret", body, &good[..good.len() - 2]));
    }
}
