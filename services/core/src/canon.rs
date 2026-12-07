//! Canonical JSON (sorted keys, compact: the JCS subset NEXUS uses — integers, strings, bools, null, arrays,
//! objects; no floats in signed payloads), hashes and signature helpers (Ed25519; ECDSA P-256/ES256 for
//! trusted-runner keys).
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use p256::ecdsa::{Signature as Es256Signature, VerifyingKey as Es256VerifyingKey};
// signature 3.0: the trait that gives `verify` to a p256 key. ed25519-dalek re-exports the 2.x one, which
// does not apply here, so the p256 key needs its own in scope.
use p256::ecdsa::signature::Verifier as _;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// serde_json without `preserve_order` keeps object keys in a BTreeMap, so `to_vec` is sorted + compact.
pub fn canonical(v: &Value) -> Vec<u8> {
    serde_json::to_vec(v).expect("json")
}

pub fn sha256_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}

pub fn sha256_b64(b: &[u8]) -> String {
    STANDARD.encode(Sha256::digest(b))
}

pub fn b64url(b: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(b)
}

/// Standard base64 (padded), the encoding the x402 HTTP transport uses for its headers.
pub fn b64(b: &[u8]) -> String {
    STANDARD.encode(b)
}

pub fn b64url_dec(s: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(s.trim_end_matches('=')).ok()
}

pub fn b64_dec(s: &str) -> Option<Vec<u8>> {
    STANDARD.decode(s).ok()
}

/// Public OKP/Ed25519 JWK -> verifying key. Rejects anything carrying private material (`d`).
pub fn jwk_to_key(jwk: &Value) -> Option<VerifyingKey> {
    if jwk.get("d").is_some() || jwk.get("kty")?.as_str()? != "OKP" || jwk.get("crv")?.as_str()? != "Ed25519" {
        return None;
    }
    let x = b64url_dec(jwk.get("x")?.as_str()?)?;
    let arr: [u8; 32] = x.try_into().ok()?;
    VerifyingKey::from_bytes(&arr).ok()
}

pub fn verify(key: &VerifyingKey, msg: &[u8], sig: &[u8]) -> bool {
    match Signature::from_slice(sig) {
        Ok(s) => key.verify(msg, &s).is_ok(),
        Err(_) => false,
    }
}

/// A trusted-runner public key: Ed25519 (OKP JWK) or ECDSA P-256/ES256 (EC JWK). Agent credentials stay
/// Ed25519-only (`jwk_to_key` above); the multi-algorithm path exists for runner evidence signing so keys
/// can rotate across algorithms. Private material (`d`) is always rejected.
pub enum TrustedKey {
    Ed(VerifyingKey),
    Es256(Es256VerifyingKey),
}

/// Public OKP/Ed25519 or EC/P-256 JWK -> trusted-runner key. Rejects private material and other curves.
pub fn jwk_to_trusted(jwk: &Value) -> Option<TrustedKey> {
    if jwk.get("d").is_some() {
        return None;
    }
    match (jwk.get("kty")?.as_str()?, jwk.get("crv")?.as_str()?) {
        ("OKP", "Ed25519") => jwk_to_key(jwk).map(TrustedKey::Ed),
        ("EC", "P-256") => {
            let x = b64url_dec(jwk.get("x")?.as_str()?)?;
            let y = b64url_dec(jwk.get("y")?.as_str()?)?;
            if x.len() != 32 || y.len() != 32 {
                return None;
            }
            let mut pt = Vec::with_capacity(65);
            pt.push(0x04);
            pt.extend_from_slice(&x);
            pt.extend_from_slice(&y);
            Es256VerifyingKey::from_sec1_bytes(&pt).ok().map(TrustedKey::Es256)
        }
        _ => None,
    }
}

/// Verify a raw signature (Ed25519 64B, or ES256 IEEE-P1363 r||s 64B as JWS produces) against a trusted key.
pub fn verify_any(key: &TrustedKey, msg: &[u8], sig: &[u8]) -> bool {
    match key {
        TrustedKey::Ed(k) => verify(k, msg, sig),
        TrustedKey::Es256(k) => match Es256Signature::from_slice(sig) {
            Ok(s) => k.verify(msg, &s).is_ok(),
            Err(_) => false,
        },
    }
}

pub fn sign_b64url(k: &SigningKey, msg: &[u8]) -> String {
    b64url(&k.sign(msg).to_bytes())
}

pub fn public_jwk(k: &SigningKey) -> Value {
    serde_json::json!({"kty":"OKP","crv":"Ed25519","x": b64url(k.verifying_key().as_bytes())})
}

/// ES256 signature in the JWS wire form (IEEE-P1363 r||s, 64 bytes), so a verifier never has to parse DER.
pub fn es256_sign_b64url(k: &p256::ecdsa::SigningKey, msg: &[u8]) -> String {
    use p256::ecdsa::signature::Signer as _;
    let sig: Es256Signature = k.sign(msg);
    b64url(&sig.to_bytes())
}

/// Public EC/P-256 JWK: x and y are the two halves of the uncompressed SEC1 point.
pub fn es256_public_jwk(k: &p256::ecdsa::SigningKey) -> Value {
    let pt = k.verifying_key().to_sec1_point(false);
    serde_json::json!({"kty":"EC","crv":"P-256",
                       "x": b64url(pt.x().expect("P-256 x")),
                       "y": b64url(pt.y().expect("P-256 y"))})
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_sorts_keys_and_is_compact() {
        let v = json!({"b": 1, "a": {"d": [3, "x"], "c": null}});
        assert_eq!(String::from_utf8(canonical(&v)).unwrap(), r#"{"a":{"c":null,"d":[3,"x"]},"b":1}"#);
    }

    #[test]
    fn sha256_vector() {
        // FIPS 180-2 test vector for "abc"
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn jwk_rejects_private_material() {
        let k = SigningKey::from_bytes(&[7u8; 32]);
        let mut jwk = public_jwk(&k);
        assert!(jwk_to_key(&jwk).is_some());
        jwk["d"] = json!("AAAA");
        assert!(jwk_to_key(&jwk).is_none());
        assert!(jwk_to_trusted(&jwk).is_none());
    }

    #[test]
    fn es256_jwk_roundtrip_and_tampering() {
        use p256::ecdsa::signature::Signer as _;
        // A fixed key: the test needs a key, not freshness, and this keeps the RNG out of the signature path.
        let sk = p256::ecdsa::SigningKey::from_slice(&[7u8; 32]).expect("es256 key");
        let pt = sk.verifying_key().to_sec1_point(false);
        let jwk = json!({"kty":"EC","crv":"P-256","x": b64url(pt.x().unwrap()), "y": b64url(pt.y().unwrap())});
        let key = jwk_to_trusted(&jwk).expect("P-256 jwk parses");
        let msg = b"nexus es256 roundtrip";
        let sig: p256::ecdsa::Signature = sk.sign(msg);
        assert!(verify_any(&key, msg, &sig.to_bytes()));
        assert!(!verify_any(&key, b"tampered message", &sig.to_bytes()));
        let other = p256::ecdsa::SigningKey::from_slice(&[8u8; 32]).expect("es256 key");
        let pt2 = other.verifying_key().to_sec1_point(false);
        let jwk2 = json!({"kty":"EC","crv":"P-256","x": b64url(pt2.x().unwrap()), "y": b64url(pt2.y().unwrap())});
        assert!(!verify_any(&jwk_to_trusted(&jwk2).unwrap(), msg, &sig.to_bytes()));
        // wrong curve / wrong size are refused
        assert!(jwk_to_trusted(&json!({"kty":"EC","crv":"P-384","x":"AA","y":"AA"})).is_none());
        assert!(jwk_to_trusted(&json!({"kty":"EC","crv":"P-256","x": b64url(&[1u8; 31]), "y": b64url(pt.y().unwrap())})).is_none());
    }

    #[test]
    fn es256_cross_impl_vector_from_node_jws() {
        // Produced by Node.js crypto.sign("sha256", msg, {key, dsaEncoding:"ieee-p1363"}) (JWS ES256 wire form).
        // Pins the exact byte format the gateway emits so the two implementations can never drift apart silently.
        let jwk = json!({"kty":"EC","crv":"P-256","x":"-rJQrngutsRgirpDKpBgGZul3pem28Cp2Khd5lRZnNw","y":"2ONrrUTkdrXCsisyJ9mei_UzighDY7HMjl3VpDdb5QU"});
        let key = jwk_to_trusted(&jwk).expect("vector jwk parses");
        let sig = b64url_dec("3OI9j1tOBu7nXxFXcYkDNwXz0wh9JBCfkDdem7JnToBxyIOEyt4sSfI7qjip5UOrwojedtES_IJlbrpPU934Ew").unwrap();
        assert!(verify_any(&key, b"nexus es256 cross-impl vector v1", &sig));
        assert!(!verify_any(&key, b"nexus es256 cross-impl vector v2", &sig));
    }

    #[test]
    fn trusted_key_list_supports_rotation_window() {
        // Rotation = the old and the new key are both configured during the window; each verifies its own
        // signatures and not the other's, regardless of algorithm.
        use p256::ecdsa::signature::Signer as _;
        let old_ed = SigningKey::from_bytes(&[9u8; 32]);
        let new_es = p256::ecdsa::SigningKey::from_slice(&[10u8; 32]).expect("es256 key");
        let pt = new_es.verifying_key().to_sec1_point(false);
        let keys = vec![
            jwk_to_trusted(&public_jwk(&old_ed)).unwrap(),
            jwk_to_trusted(&json!({"kty":"EC","crv":"P-256","x": b64url(pt.x().unwrap()), "y": b64url(pt.y().unwrap())})).unwrap(),
        ];
        let msg = b"rotation window message";
        let sig_ed = b64url_dec(&sign_b64url(&old_ed, msg)).unwrap();
        let sig_es: p256::ecdsa::Signature = new_es.sign(msg);
        assert!(keys.iter().any(|k| verify_any(k, msg, &sig_ed)));
        assert!(keys.iter().any(|k| verify_any(k, msg, &sig_es.to_bytes())));
        assert!(!verify_any(&keys[0], msg, &sig_es.to_bytes()));
        assert!(!verify_any(&keys[1], msg, &sig_ed));
    }

    #[test]
    fn rfc8032_test_vector_1() {
        // RFC 8032 §7.1 TEST 1 (empty message)
        let sk: [u8; 32] = hex::decode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60").unwrap().try_into().unwrap();
        let k = SigningKey::from_bytes(&sk);
        assert_eq!(hex::encode(k.verifying_key().as_bytes()), "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        let sig = k.sign(b"").to_bytes();
        assert_eq!(hex::encode(sig), "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b");
        assert!(verify(&k.verifying_key(), b"", &sig));
        assert!(!verify(&k.verifying_key(), b"x", &sig));
    }
}
