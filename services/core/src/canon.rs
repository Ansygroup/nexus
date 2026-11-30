//! Canonical JSON (sorted keys, compact: the JCS subset NEXUS uses — integers, strings, bools, null, arrays,
//! objects; no floats in signed payloads), hashes and Ed25519 helpers.
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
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

pub fn sign_b64url(k: &SigningKey, msg: &[u8]) -> String {
    b64url(&k.sign(msg).to_bytes())
}

pub fn public_jwk(k: &SigningKey) -> Value {
    serde_json::json!({"kty":"OKP","crv":"Ed25519","x": b64url(k.verifying_key().as_bytes())})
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
