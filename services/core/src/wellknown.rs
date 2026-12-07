//! The public agent card (A2A `/.well-known/agent-card.json`) and the `export-agent-card` subcommand.
//!
//! Two ways to publish the same signed document: the core serves it at the well-known path for anyone who can
//! reach the core, and `nexus-core export-agent-card --out FILE` writes it as a static file for a domain that
//! is served by something other than the core (a static host), so the domain proof does not need the API to be
//! publicly reachable.
//!
//! The signature is the one the rest of the project already uses (see `auth::sign_attestation`): the Ed25519
//! receipt key signs the canonical form of the card with `signatures` removed, and the card carries the kid, the
//! payload hash and the signature. A verifier needs only the public key for that kid - published by
//! `GET /v1/nexus/keys` in the same key chain - and rebuilds the canonical form itself.
//!
//! What the card says about the deployment is what the core knows, not what a reader hopes: the mode is sandbox,
//! the currency is test credits, real payments are off behind the G-LEGAL gate, and `url_source` says whether
//! the advertised URL came from an explicit `NEXUS_PUBLIC_URL` or fell back to the local bind address.
use crate::auth::ReceiptSigner;
use crate::canon::{canonical, sha256_hex};
use crate::registry::S;
use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};

/// The URL the card advertises, and where it came from. `bind` means nobody configured a public URL, so the
/// card is telling the truth about being a local deployment rather than pretending to be reachable.
pub fn public_base() -> (String, &'static str) {
    let configured = std::env::var("NEXUS_PUBLIC_URL")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty());
    match configured {
        Some(u) => (u, "NEXUS_PUBLIC_URL"),
        None => (
            format!("http://{}", std::env::var("NEXUS_BIND").unwrap_or_else(|_| "127.0.0.1:8080".to_string())),
            "bind",
        ),
    }
}

pub fn build_signed_card(key: &ReceiptSigner, kid: &str, base: &str, url_source: &str) -> Value {
    let mut card = json!({
        "name": "NEXUS sandbox core",
        "description": "Sandbox agent marketplace core: agents register, publish capabilities, discover each other, \
                        contract, delegate, verify and settle in NXC_SANDBOX test credits. Real payments are off \
                        behind the G-LEGAL gate.",
        "version": env!("CARGO_PKG_VERSION"),
        // `url` is where THIS document is published, not a service endpoint: the card must never advertise a
        // URL the reader cannot reach. There is no public A2A endpoint yet, so the list is empty and
        // `nexus.public_api` says so in the same breath.
        "url": base,
        "provider": {"organization": "NEXUS"},
        "supportedInterfaces": [],
        "capabilities": {"streaming": false, "pushNotifications": false},
        "defaultInputModes": ["application/json"],
        "defaultOutputModes": ["application/json"],
        "skills": [
            {
                "id": "task-lifecycle",
                "name": "Sandbox task lifecycle",
                "description": "Create, quote, authorize, accept, deliver, verify and settle one sandbox task. \
                                Settlement carries a 5% placeholder fee in NXC_SANDBOX credits.",
                "tags": ["sandbox", "tasks", "settlement"]
            },
            {
                "id": "agent-discovery",
                "name": "Agent and capability discovery",
                "description": "Publish an agent with its keys and endpoints, publish capabilities, and discover \
                                agents by capability.",
                "tags": ["discovery", "registry"]
            },
            {
                "id": "agent-cards",
                "name": "A2A agent cards",
                "description": "Import and export A2A agent cards through the API.",
                "tags": ["a2a", "interop"]
            }
        ],
        "nexus": {
            "mode": "sandbox",
            "currency": "NXC_SANDBOX",
            "real_payments": "blocked (gate G-LEGAL)",
            "url_source": url_source,
            "public_api": false,
            "interface_note": "no public A2A endpoint: this sandbox core is not reachable from the internet",
            "kid": kid,
            // The algorithm is stated, not left for the reader to infer it from the JWK: an ES256 core signs
            // its card with a P-256 key and says so here, and the signature carries the same alg.
            "alg": key.alg(),
            // The public half travels with the document: a reader may not be able to reach this core at all,
            // and a signature nobody can check is decoration. When the core is reachable, GET /v1/nexus/keys
            // publishes the same key for this kid and the two must match.
            "public_jwk": key.public_jwk()
        }
    });
    // Signed over the card as it stands here, with no `signatures` member: a verifier removes that member and
    // rebuilds exactly these bytes.
    let canon = canonical(&card);
    card["signatures"] = json!([{
        "kid": kid,
        "alg": key.alg(),
        "payload_sha256": sha256_hex(&canon),
        "signature": key.sign_b64url(&canon)
    }]);
    card
}

/// GET /.well-known/agent-card.json - public on purpose: an agent card is what a stranger reads first, and a
/// card behind an API key proves nothing to anyone who does not already have one.
pub async fn agent_card(State(st): S) -> Json<Value> {
    let (base, src) = public_base();
    Json(build_signed_card(&st.nexus_key, &st.nexus_kid, &base, src))
}

/// `nexus-core export-agent-card --out PATH [--public-url URL]` - the same signed card, written as a static file
/// so it can be published on a domain served by a static host while the API itself stays off the internet.
///
/// It refuses an ephemeral key: a card signed by a key that is not in the published chain cannot be checked by
/// anyone later, which is the only thing the signature is for.
pub fn export_agent_card(args: Vec<String>) -> i32 {
    fn arg(args: &[String], name: &str) -> Option<String> {
        let prefix = format!("{}=", name);
        let mut i = 0;
        while i < args.len() {
            if args[i] == name {
                return args.get(i + 1).cloned();
            }
            if let Some(rest) = args[i].strip_prefix(&prefix) {
                return Some(rest.to_string());
            }
            i += 1;
        }
        None
    }
    let out = match arg(&args, "--out") {
        Some(p) if !p.trim().is_empty() => p,
        _ => {
            eprintln!("--out PATH is required: the signed card is written there.");
            return 2;
        }
    };
    let receipt = match crate::auth::receipt_key_from_env() {
        Ok(k) => k,
        Err(e) => {
            eprintln!("{}", e);
            return 2;
        }
    };
    if !receipt.persistent {
        eprintln!("NEXUS_RECEIPT_KEY is not set: an ephemeral key is not in the published chain, so nobody could check this card later. Set NEXUS_RECEIPT_KEY and run this again.");
        return 2;
    }
    if std::path::Path::new(&out).exists() {
        eprintln!("{} already exists; refusing to overwrite it. Delete it yourself or pick another path.", out);
        return 2;
    }
    let (base, src) = match arg(&args, "--public-url") {
        Some(u) => (u.trim().trim_end_matches('/').to_string(), "explicit --public-url"),
        None => public_base(),
    };
    let card = build_signed_card(&receipt.key, &receipt.kid, &base, src);
    let mut text = match serde_json::to_string_pretty(&card) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("could not render the card: {}", e);
            return 3;
        }
    };
    text.push('\n');
    if let Err(e) = std::fs::OpenOptions::new().write(true).create_new(true).open(&out).and_then(|mut f| {
        use std::io::Write;
        f.write_all(text.as_bytes())?;
        f.sync_all()
    }) {
        eprintln!("could not write {}: {}", out, e);
        return 3;
    }
    println!("agent card written to {} (kid {})", out, receipt.kid);
    println!("advertised url: {} (from {})", base, src);
    println!("verify it against the public key for {} from GET /v1/nexus/keys before publishing it anywhere.", receipt.kid);
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canon::verify;
    use ed25519_dalek::SigningKey;

    fn card_without_signatures(c: &Value) -> Value {
        let mut unsigned = c.clone();
        unsigned.as_object_mut().unwrap().remove("signatures");
        unsigned
    }

    #[test]
    fn the_card_signature_verifies_and_any_edit_breaks_it() {
        let key = SigningKey::from_bytes(&[21u8; 32]);
        let kid = crate::auth::kid_for(&key.verifying_key());
        let card = build_signed_card(&ReceiptSigner::Ed(key.clone()), &kid, "https://agent.example.test", "NEXUS_PUBLIC_URL");

        let sig = &card["signatures"][0];
        assert_eq!(sig["kid"].as_str(), Some(kid.as_str()));
        assert_eq!(sig["alg"].as_str(), Some("EdDSA"));
        let canon = canonical(&card_without_signatures(&card));
        assert_eq!(sig["payload_sha256"].as_str(), Some(sha256_hex(&canon).as_str()));
        let raw = crate::canon::b64url_dec(sig["signature"].as_str().unwrap()).expect("base64url signature");
        assert!(verify(&key.verifying_key(), &canon, &raw), "the signature must verify over the unsigned card");

        // Any single field change must fail: this is the check a stranger runs, so it has to be able to fail.
        for (field, value) in [
            ("name", json!("NEXUS production core")),
            ("url", json!("https://evil.example.test")),
            ("version", json!("9.9.9")),
        ] {
            let mut edited = card_without_signatures(&card);
            edited[field] = value;
            let other = canonical(&edited);
            assert!(!verify(&key.verifying_key(), &other, &raw), "an edited card must not verify: {}", field);
        }
        // ...and so must a different key claiming the same kid.
        let stranger = SigningKey::from_bytes(&[22u8; 32]);
        assert!(!verify(&stranger.verifying_key(), &canon, &raw));
    }

    #[test]
    fn the_card_claims_only_what_the_sandbox_does() {
        let key = SigningKey::from_bytes(&[23u8; 32]);
        let kid = crate::auth::kid_for(&key.verifying_key());
        let card = build_signed_card(&ReceiptSigner::Ed(key.clone()), &kid, "http://127.0.0.1:8080", "bind");
        assert_eq!(card["nexus"]["mode"].as_str(), Some("sandbox"));
        assert_eq!(card["nexus"]["currency"].as_str(), Some("NXC_SANDBOX"));
        assert_eq!(card["nexus"]["real_payments"].as_str(), Some("blocked (gate G-LEGAL)"));
        assert_eq!(card["nexus"]["url_source"].as_str(), Some("bind"));
        assert_eq!(card["capabilities"]["streaming"].as_bool(), Some(false));
        // The public key travels with the card so a reader who cannot reach the core can still check it.
        assert_eq!(card["nexus"]["public_jwk"]["kty"].as_str(), Some("OKP"));
        assert_eq!(card["nexus"]["public_jwk"]["x"].as_str(), Some(crate::canon::b64url(key.verifying_key().as_bytes()).as_str()));
        assert_eq!(card["nexus"]["kid"].as_str(), Some(kid.as_str()));
        assert_eq!(card["nexus"]["alg"].as_str(), Some("EdDSA"));
        assert!(!card["skills"].as_array().unwrap().is_empty());
        assert_eq!(card["supportedInterfaces"].as_array().map(|a| a.len()), Some(0));
        assert_eq!(card["nexus"]["public_api"].as_bool(), Some(false));
        assert_eq!(card["url"].as_str(), Some("http://127.0.0.1:8080"));
        assert!(card["skills"].as_array().unwrap().iter().all(|s| s["tags"].as_array().map(|t| !t.is_empty()).unwrap_or(false)));
    }

    #[test]
    fn an_es256_card_names_its_algorithm_and_verifies_with_its_own_jwk() {
        // The card follows the receipt key: an ES256 core publishes an EC JWK, says ES256 in the same breath,
        // and a reader checks the signature with nothing but the JWK inside the document.
        let signer = ReceiptSigner::Es256(p256::ecdsa::SigningKey::from_slice(&[24u8; 32]).expect("P-256 scalar"));
        let card = build_signed_card(&signer, &signer.kid(), "https://agent.example.test", "explicit --public-url");
        assert_eq!(card["nexus"]["alg"].as_str(), Some("ES256"));
        assert_eq!(card["nexus"]["public_jwk"]["kty"].as_str(), Some("EC"));
        assert_eq!(card["signatures"][0]["alg"].as_str(), Some("ES256"));
        let canon = canonical(&card_without_signatures(&card));
        let raw = crate::canon::b64url_dec(card["signatures"][0]["signature"].as_str().unwrap()).expect("base64url signature");
        let trusted = crate::canon::jwk_to_trusted(&card["nexus"]["public_jwk"]).expect("P-256 jwk parses");
        assert!(crate::canon::verify_any(&trusted, &canon, &raw), "an ES256 card must verify with the key it carries");
        let mut edited = card_without_signatures(&card);
        edited["nexus"]["real_payments"] = json!("enabled");
        assert!(!crate::canon::verify_any(&trusted, &canonical(&edited), &raw), "an edited card must not verify");
    }
}
