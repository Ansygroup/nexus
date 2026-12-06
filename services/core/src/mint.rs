//! ADR-041 step 3: `nexus-core mint-admin-token` - the local bootstrap that replaces the root token.
//!
//! It is a subcommand, not a route. Nothing in the HTTP surface reaches it: it opens NEXUS_DB_URL
//! directly, so whoever can run it already holds the database credential, which is the whole database.
//! It refuses to mint while a live admin token exists unless `--force` is given, and it logs who minted
//! what and when (the row's `created_by` and `created_at` carry the same facts).
use crate::auth::ADMIN_SCOPES;
use crate::canon::sha256_hex;
use rand::RngCore;
use sqlx::Row;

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

pub async fn mint_admin_token(url: &str, args: Vec<String>) -> i32 {
    let name = arg(&args, "--name").unwrap_or_else(|| "bootstrap".to_string());
    let scopes: Vec<String> = arg(&args, "--scopes")
        .unwrap_or_else(|| "tokens:admin,read".to_string())
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let days: i64 = arg(&args, "--days").and_then(|d| d.parse().ok()).unwrap_or(90);
    let force = args.iter().any(|a| a == "--force");
    if scopes.is_empty() {
        eprintln!("--scopes needs at least one scope; known: {}", ADMIN_SCOPES.join(", "));
        return 2;
    }
    for sc in &scopes {
        if !ADMIN_SCOPES.contains(&sc.as_str()) {
            eprintln!("unknown scope {}; known: {}", sc, ADMIN_SCOPES.join(", "));
            return 2;
        }
    }
    if !(1..=3650).contains(&days) {
        eprintln!("--days must be 1..3650");
        return 2;
    }
    let pool = match sqlx::postgres::PgPoolOptions::new().max_connections(1).connect(url).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("db connect: {}", e);
            return 3;
        }
    };
    // A fresh database has no admin_tokens table yet: apply the ledger first so the bootstrap works on
    // an empty volume, and so the core's own boot afterwards has nothing left to do.
    if let Err(e) = crate::migrations::apply(&pool, &crate::MIGRATIONS).await {
        eprintln!("migrations: {}", e);
        return 3;
    }
    let live: i64 = match sqlx::query(
        "SELECT count(*) AS n FROM admin_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())",
    )
    .fetch_one(&pool)
    .await
    {
        Ok(r) => r.get("n"),
        Err(e) => {
            eprintln!("count admin_tokens: {}", e);
            return 3;
        }
    };
    if live > 0 && !force {
        eprintln!(
            "refusing to mint: {} live admin token(s) already exist. Re-run with --force if that is intended; a forced mint is logged.",
            live
        );
        return 4;
    }
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    let token = format!("nxs_admin_{}", hex::encode(raw));
    let created_by = if force { "cli:mint-admin-token force" } else { "cli:mint-admin-token" };
    let id: uuid::Uuid = match sqlx::query(
        "INSERT INTO admin_tokens(name, token_sha256, scopes, expires_at, created_by) \
         VALUES ($1,$2,$3, now() + ($4 * interval '1 day'), $5) RETURNING id",
    )
    .bind(&name)
    .bind(sha256_hex(token.as_bytes()))
    .bind(&scopes)
    .bind(days)
    .bind(created_by)
    .fetch_one(&pool)
    .await
    {
        Ok(r) => r.get("id"),
        Err(e) => {
            eprintln!("insert admin_tokens: {}", e);
            return 3;
        }
    };
    println!("{}", token);
    eprintln!(
        "minted admin token '{}' id={} scopes={} expires_in_days={} force={} live_before={}",
        name,
        id,
        scopes.join(","),
        days,
        force,
        live
    );
    0
}
