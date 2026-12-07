//! ADR-039 follow-up: `nexus-core rotate-receipt-key` - append a new receipt key to the chain.
//!
//! Rotation used to mean two hand-managed seeds and two environment variables on the next start: someone had
//! to generate a seed, build the attestation payload by hand and hope it matched the core's canonical form
//! byte for byte. This subcommand does that work in one place, against the same database the core uses.
//!
//! It is a subcommand, not a route, for the same reason `mint-admin-token` is (ADR-041): whoever can run it
//! already holds the database credential, which is the whole database. Nothing in the HTTP surface reaches it.
//!
//! What it does NOT do: print the new seed. The seed goes once into a file the caller names, mode 0600,
//! created exclusively, and the command refuses a path that already exists - that file is the only copy of the
//! new key, so a second run must not be able to destroy it. The seed is written before the transaction
//! commits: a committed key whose seed was lost would sit in an append-only table forever, unusable.
use crate::auth::{self, ChainLink};
use serde_json::json;
use sqlx::Row;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;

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

pub async fn rotate_receipt_key(url: &str, args: Vec<String>) -> i32 {
    // The algorithm of the key being added. The chain is algorithm-agile, so this is a real choice, not a
    // default nobody looks at: EdDSA stays the default because it is what every existing link uses.
    let alg = arg(&args, "--alg").map(|a| a.trim().to_string()).filter(|a| !a.is_empty()).unwrap_or_else(|| "EdDSA".to_string());
    if alg != "EdDSA" && alg != "ES256" {
        eprintln!("--alg must be EdDSA or ES256, not {}: nothing was generated and nothing was written.", alg);
        return 2;
    }
    let out = match arg(&args, "--out") {
        Some(p) if !p.trim().is_empty() => p,
        _ => {
            eprintln!("--out PATH is required: the new seed is written there (mode 0600) and is never printed.");
            return 2;
        }
    };
    // The outgoing key must be the persistent one from the environment. An ephemeral key was never in the
    // chain (the core keeps it out on purpose), so there is no predecessor to attest the new key.
    let current = match auth::receipt_key_from_env() {
        Ok(k) => k,
        Err(e) => {
            eprintln!("{}", e);
            return 2;
        }
    };
    if !current.persistent {
        eprintln!("NEXUS_RECEIPT_KEY is not set: the key in the environment is ephemeral and was never added to the chain, so there is nothing to rotate from. Set NEXUS_RECEIPT_KEY to the current seed and run this again.");
        return 2;
    }
    if std::path::Path::new(&out).exists() {
        eprintln!("{} already exists; refusing to overwrite it, because that file may be the only copy of a seed. Pick a new path.", out);
        return 2;
    }

    let pool = match sqlx::postgres::PgPoolOptions::new().max_connections(1).connect(url).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("db connect: {}", e);
            return 3;
        }
    };
    // The chain is append-only, so a broken link would be permanent: never append to a chain that already
    // fails to rebuild, and never append a key whose predecessor the chain does not know.
    let rows = match sqlx::query(
        "SELECT kid, alg, public_jwk, EXTRACT(EPOCH FROM created_at)::bigint AS created_epoch, attestation \
         FROM nexus_keys ORDER BY created_at, kid",
    )
    .fetch_all(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("read nexus_keys: {}", e);
            return 3;
        }
    };
    let links: Vec<ChainLink> = rows
        .iter()
        .map(|r| ChainLink {
            kid: r.get("kid"),
            alg: r.get("alg"),
            jwk: r.get("public_jwk"),
            created_epoch: r.get("created_epoch"),
            attestation: r.get("attestation"),
        })
        .collect();
    if let Some(broken) = auth::first_broken_link(&links) {
        eprintln!("the published chain is already broken at {}; appending to it would make that permanent. Repair the chain first.", broken);
        return 4;
    }
    if !links.iter().any(|l| l.kid == current.kid) {
        eprintln!("the current key {} is not in the published chain. Start the core once with NEXUS_RECEIPT_KEY set so the chain records it, then rotate.", current.kid);
        return 4;
    }

    let next = match auth::ReceiptSigner::generate(&alg) {
        Ok(k) => k,
        Err(e) => {
            eprintln!("{}", e);
            return 2;
        }
    };
    let next_kid = next.kid();
    let jwk = next.public_jwk();

    // The seed file first: exclusive create, mode 0600, and never a retry that could clobber it.
    let mut file = match std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&out) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("could not create {}: {}. Nothing was written to the database.", out, e);
            return 3;
        }
    };
    if let Err(e) = writeln!(file, "{}", next.seed_b64url()).and_then(|_| file.sync_all()) {
        eprintln!("could not write {}: {}. Nothing was written to the database.", out, e);
        return 3;
    }
    drop(file);

    let mut tx = match pool.begin().await {
        Ok(t) => t,
        Err(e) => {
            eprintln!("begin: {}", e);
            return 3;
        }
    };
    let written: Result<i64, sqlx::Error> = async {
        sqlx::query("INSERT INTO nexus_keys(kid, alg, public_jwk) VALUES ($1,$2,$3)")
            .bind(&next_kid)
            .bind(next.alg())
            .bind(&jwk)
            .execute(&mut *tx)
            .await?;
        let epoch: i64 = sqlx::query_scalar("SELECT EXTRACT(EPOCH FROM created_at)::bigint FROM nexus_keys WHERE kid=$1")
            .bind(&next_kid)
            .fetch_one(&mut *tx)
            .await?;
        let payload = auth::attestation_payload(&next_kid, &jwk, epoch, &current.kid);
        let att = auth::sign_attestation(&current.key, &payload);
        sqlx::query("UPDATE nexus_keys SET attestation=$2 WHERE kid=$1 AND attestation IS NULL")
            .bind(&next_kid)
            .bind(&att)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE nexus_keys SET retired_at=now() WHERE kid=$1 AND retired_at IS NULL")
            .bind(&current.kid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO audit_logs(org_id, actor_type, actor_id, action, target, details) VALUES (NULL,'system','rotate-receipt-key','nexus.key.rotate',$1,$2)")
            .bind(&next_kid)
            .bind(json!({"retired_kid": current.kid, "retired_alg": current.key.alg(), "alg": next.alg()}))
            .execute(&mut *tx)
            .await?;
        Ok(epoch)
    }
    .await;
    let epoch = match written {
        Ok(e) => e,
        Err(e) => {
            eprintln!("rotation failed and was rolled back: {}", e);
            // The seed file was ours and the row does not exist: leave no orphan seed behind.
            if std::fs::remove_file(&out).is_ok() {
                eprintln!("removed {} again; nothing changed in the database.", out);
            } else {
                eprintln!("WARNING: could not remove {}; delete it yourself, it is a seed for a key that is not published.", out);
            }
            return 3;
        }
    };
    if let Err(e) = tx.commit().await {
        eprintln!("commit failed: {}. The key is NOT published; delete {}", e, out);
        return 3;
    }

    println!("rotated receipt key: {} ({}) -> {} ({})", current.kid, current.key.alg(), next_kid, next.alg());
    println!("attestation: signed by {} at epoch {}", current.kid, epoch);
    println!("new seed: written once to {} (mode 0600, never printed)", out);
    if next.alg() == "ES256" {
        println!("next: put that seed in the vault, set NEXUS_RECEIPT_KEY to it AND NEXUS_RECEIPT_KEY_ALG=ES256, and restart the core. The old key {} stays published and keeps verifying every receipt it signed.", current.kid);
    } else {
        println!("next: put that seed in the vault, set NEXUS_RECEIPT_KEY to it, and restart the core. The old key {} stays published and keeps verifying every receipt it signed.", current.kid);
    }
    0
}
