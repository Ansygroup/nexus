//! NEXUS Phase 1 M1 core: local sandbox only (127.0.0.1), NXC_SANDBOX test credits, no real payments
//! (gate G-LEGAL). Env: NEXUS_DB_URL, NEXUS_ROOT_TOKEN (dev root, hashed in memory), NEXUS_BIND,
//! NEXUS_APPLY_MIGRATIONS=1, NEXUS_RL_WRITES (default 60/min), NEXUS_RL_DISCOVERY (default 30/min).
mod auth;
mod canon;
mod db;
mod error;
mod registry;
mod tasks;

use axum::routing::{get, post};
use axum::Router;
use ed25519_dalek::SigningKey;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const MIGRATIONS: [(&str, &str); 2] = [
    ("0001_phase0_schema", include_str!("../migrations/0001_phase0_schema.sql")),
    ("0002_phase1_m1", include_str!("../migrations/0002_phase1_m1.sql")),
];

fn env(k: &str, d: &str) -> String { std::env::var(k).unwrap_or_else(|_| d.to_string()) }

#[tokio::main]
async fn main() {
    let url = std::env::var("NEXUS_DB_URL").expect("NEXUS_DB_URL");
    let root = std::env::var("NEXUS_ROOT_TOKEN").expect("NEXUS_ROOT_TOKEN (local dev only)");
    let bind = env("NEXUS_BIND", "127.0.0.1:8080");
    if !bind.starts_with("127.0.0.1:") { panic!("sandbox core binds to 127.0.0.1 only"); }
    let pool = sqlx::postgres::PgPoolOptions::new().max_connections(10).connect(&url).await.expect("db connect");
    if env("NEXUS_APPLY_MIGRATIONS", "0") == "1" {
        for (name, sql) in MIGRATIONS {
            sqlx::raw_sql(sql).execute(&pool).await.unwrap_or_else(|e| panic!("migration {} failed: {}", name, e));
            println!("migration applied: {}", name);
        }
    }
    let nexus_key = SigningKey::generate(&mut rand::rngs::OsRng);
    let nexus_kid = format!("nexus-{}", &canon::sha256_hex(nexus_key.verifying_key().as_bytes())[..12]);
    let st = Arc::new(auth::AppState {
        pool,
        root_token_sha: canon::sha256_hex(root.as_bytes()),
        nexus_key,
        nexus_kid,
        fee_bps: 500, // placeholder flat 5% in sandbox credits (owner decision 2026-11-30, hypothesis)
        rl_writes_per_min: env("NEXUS_RL_WRITES", "60").parse().unwrap(),
        rl_discovery_per_min: env("NEXUS_RL_DISCOVERY", "30").parse().unwrap(),
        rl: Mutex::new(HashMap::new()),
    });
    use registry as r;
    use tasks as t;
    let v1 = Router::new()
        .route("/v1/health", get(r::health))
        .route("/v1/nexus/key", get(r::nexus_key))
        .route("/v1/sandbox/orgs", post(r::sandbox_org))
        .route("/v1/sandbox/credits", post(r::sandbox_credits))
        .route("/v1/sandbox/sweep-deadlines", post(r::sandbox_sweep))
        .route("/v1/policies", post(r::create_policy))
        .route("/v1/delegations", post(r::create_delegation))
        .route("/v1/agents", post(r::register_agent))
        .route("/v1/agents/{agent_id}", get(r::get_agent))
        .route("/v1/agents/{agent_id}/keys/{kid}/revoke", post(r::revoke_key))
        .route("/v1/agents/{agent_id}/endpoints/{endpoint_id}/verify", post(r::verify_endpoint))
        .route("/v1/agents/{agent_id}/capabilities", post(r::publish_capability))
        .route("/v1/offers", post(r::create_offer))
        .route("/v1/discovery/search", post(r::search))
        .route("/v1/tasks", post(t::create_task))
        .route("/v1/tasks/{task_id}", get(t::get_task))
        .route("/v1/tasks/{task_id}/events", get(t::events))
        .route("/v1/tasks/{task_id}/quotes", post(t::submit_quote))
        .route("/v1/tasks/{task_id}/authorize", post(t::authorize))
        .route("/v1/tasks/{task_id}/accept", post(t::accept))
        .route("/v1/tasks/{task_id}/deliverables", post(t::deliver))
        .route("/v1/tasks/{task_id}/a2a/status-update", post(t::a2a_status))
        .route("/v1/tasks/{task_id}/verifications", post(t::verify))
        .route("/v1/tasks/{task_id}/cancel", post(t::cancel))
        .route("/v1/tasks/{task_id}/receipt", get(t::receipt))
        .route("/v1/wallets/{wallet_id}", get(r::get_wallet))
        .route("/v1/audit", get(r::list_audit))
        .route("/v1/audit/verify", get(r::verify_audit));
    // Routes carry the /v1 prefix directly (not `nest`), so the Uri seen by handlers is the signed @target-uri.
    let app = v1.with_state(st);
    let listener = tokio::net::TcpListener::bind(&bind).await.expect("bind");
    println!("nexus-core listening on http://{} (sandbox, NXC_SANDBOX only)", bind);
    axum::serve(listener, app).await.unwrap();
}
