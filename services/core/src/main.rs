//! NEXUS Phase 1 core (M1 + M2): local sandbox only (127.0.0.1), NXC_SANDBOX test credits, real payments
//! hard-locked OFF (gate G-LEGAL). Env: NEXUS_DB_URL, NEXUS_ROOT_TOKEN (dev root, hashed in memory), NEXUS_BIND,
//! NEXUS_APPLY_MIGRATIONS=1, NEXUS_RL_WRITES (default 60/min), NEXUS_RL_DISCOVERY (default 30/min),
//! NEXUS_PAYMENTS_CONFIG (path; default = built-in config/payments.json), NEXUS_SETTLE_INTERVAL_MS (default 500,
//! 0 = worker off). NEXUS_REAL_PAYMENTS set to a truthy value makes the server refuse to start.
//! Capability layer: NEXUS_FIXTURE_DIR (local manifest fixtures), NEXUS_GITHUB_WEBHOOK_SECRET (>=16 chars, else the
//! webhook answers 503), NEXUS_DISABLE_MOCK_RUNTIME=1 (tests the runtime-unavailable path).
//! v0.2: NEXUS_GITHUB_MODE=fake|live (default fake; live needs --features live-github), NEXUS_GITHUB_FIXTURES (fake dir).
mod a2a;
mod accounts; // ADR-037: signup / login / api keys
mod approvals;
mod auth;
mod canon;
mod capabilities;
mod db;
mod error;
mod github;
mod github_registry;
mod manifest;
mod payments;
mod registry;
mod runtime;
#[cfg(feature = "live-github")]
mod runtime_actions; // ADR-022: real GitHub Actions dispatch adapter
mod runtime_docker; // ADR-025: local Docker container runtime behind the ADR-021 sandbox policy
mod settlement;
mod tasks;
mod webhook;

use axum::routing::{delete, get, post};
use axum::Router;
use ed25519_dalek::SigningKey;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const MIGRATIONS: [(&str, &str); 13] = [
    ("0001_phase0_schema", include_str!("../migrations/0001_phase0_schema.sql")),
    ("0002_phase1_m1", include_str!("../migrations/0002_phase1_m1.sql")),
    ("0003_phase1_m2", include_str!("../migrations/0003_phase1_m2.sql")),
    ("0004_capability_layer", include_str!("../migrations/0004_capability_layer.sql")),
    ("0005_github_registry", include_str!("../migrations/0005_github_registry.sql")),
    ("0006_a2a_agent_cards", include_str!("../migrations/0006_a2a_agent_cards.sql")),
    ("0007_m3_approvals", include_str!("../migrations/0007_m3_approvals.sql")),
    ("0008_m3_dispute_evidence", include_str!("../migrations/0008_m3_dispute_evidence.sql")),
    ("0009_m3_appeals", include_str!("../migrations/0009_m3_appeals.sql")),
    ("0010_audit_chain_order", include_str!("../migrations/0010_audit_chain_order.sql")),
    // 0011 sat on disk and was never listed here, so it had never run anywhere. It is listed now and rewritten to
    // be idempotent and NOT VALID, so a database that already holds data cannot fail to start because of it.
    ("0011_settlement_ledger_invariant", include_str!("../migrations/0011_settlement_ledger_invariant.sql")),
    // ADR-036: repo_visibility may be public or private (unlisted).
    ("0012_unlisted_projects", include_str!("../migrations/0012_unlisted_projects.sql")),
    // ADR-037: users + a real api-key table (label / prefix / last use / revoke). Idempotent.
    ("0013_real_auth", include_str!("../migrations/0013_real_auth.sql")),
];

fn env(k: &str, d: &str) -> String { std::env::var(k).unwrap_or_else(|_| d.to_string()) }

#[tokio::main]
async fn main() {
    // Payments gate first: refuse to start if anything tries to switch real payments on (G-LEGAL unmet).
    let (cfg_text, cfg_src) = match std::env::var("NEXUS_PAYMENTS_CONFIG") {
        Ok(p) => (std::fs::read_to_string(&p).unwrap_or_else(|e| { eprintln!("payments config {}: {}", p, e); std::process::exit(2) }), p),
        Err(_) => (payments::DEFAULT_CONFIG.to_string(), "built-in config/payments.json".to_string()),
    };
    let pay_cfg = payments::load_config(&cfg_text, &cfg_src, std::env::var("NEXUS_REAL_PAYMENTS").ok().as_deref())
        .unwrap_or_else(|e| { eprintln!("REAL_PAYMENTS_LOCKED: {}", e); std::process::exit(3) });
    let url = std::env::var("NEXUS_DB_URL").expect("NEXUS_DB_URL");
    let root = std::env::var("NEXUS_ROOT_TOKEN").expect("NEXUS_ROOT_TOKEN (local dev only)");
    let bind = env("NEXUS_BIND", "127.0.0.1:8080");
    // Loopback-only by default (dev-grade auth). A container may bind 0.0.0.0 ONLY with an explicit
    // opt-in, and the compose file still publishes the port on the host's 127.0.0.1.
    let container_bind_ok = env("NEXUS_ALLOW_CONTAINER_BIND", "0") == "1";
    if !bind.starts_with("127.0.0.1:") && !container_bind_ok { panic!("sandbox core binds to 127.0.0.1 only (inside a container, set NEXUS_ALLOW_CONTAINER_BIND=1 and publish on the host loopback)"); }
    let pool = sqlx::postgres::PgPoolOptions::new().max_connections(10).connect(&url).await.expect("db connect");
    if env("NEXUS_APPLY_MIGRATIONS", "0") == "1" {
        for (name, sql) in MIGRATIONS {
            sqlx::raw_sql(sql).execute(&pool).await.unwrap_or_else(|e| panic!("migration {} failed: {}", name, e));
            println!("migration applied: {}", name);
        }
    }
    // Opt-in profile enable (ADR-022): NEXUS_ENABLE_RUNTIME_PROFILES=gha-standard,... flips seeded
    // runtime_profiles rows to enabled for this boot only (env-scoped, not a schema change).
    if let Ok(list) = std::env::var("NEXUS_ENABLE_RUNTIME_PROFILES") {
        for name in list.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            sqlx::query("UPDATE runtime_profiles SET enabled=true WHERE name=$1").bind(name).execute(&pool).await.unwrap_or_else(|e| panic!("enable runtime profile {} failed: {}", name, e));
            eprintln!("runtime profile enabled via env: {}", name);
        }
    }
    // ADR-022: the real GitHub Actions dispatch adapter replaces the github_actions stub, only when
    // explicitly enabled with a token. Without the live-github feature this refuses to start (explicit
    // beats silently falling back to the refusing stub).
    let mut runtimes = runtime::Registry::new(env("NEXUS_DISABLE_MOCK_RUNTIME", "0") == "1");
    if env("NEXUS_ACTIONS_DISPATCH", "0") == "1" {
        #[cfg(feature = "live-github")]
        match runtime_actions::GithubActionsRuntime::from_env() {
            Ok(a) => { eprintln!("github_actions dispatch adapter enabled (repo {})", a.repo()); runtimes.insert(Box::new(a)); }
            Err(e) => { eprintln!("refusing to start: {}", e); std::process::exit(4); }
        }
        #[cfg(not(feature = "live-github"))]
        { eprintln!("refusing to start: NEXUS_ACTIONS_DISPATCH=1 needs --features live-github"); std::process::exit(4); }
    }
    // ADR-025: the real local Docker container adapter replaces the container stub, only when explicitly
    // enabled AND the ADR-021 sandbox gates are satisfied. Any miss refuses to start (explicit beats
    // silently falling back to the refusing stub).
    if env("NEXUS_DOCKER_DISPATCH", "0") == "1" {
        match runtime_docker::DockerRuntime::from_env() {
            Ok(a) => { eprintln!("docker container runtime enabled (runner {})", a.runner_display()); runtimes.insert(Box::new(a)); }
            Err(e) => { eprintln!("refusing to start: {}", e); std::process::exit(4); }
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
        payments: pay_cfg,
        rl_writes_per_min: env("NEXUS_RL_WRITES", "60").parse().unwrap(),
        rl_discovery_per_min: env("NEXUS_RL_DISCOVERY", "30").parse().unwrap(),
        rl: Mutex::new(HashMap::new()),
        rl_key: Mutex::new(HashMap::new()),
        rl_max_keys: env("NEXUS_RL_MAX_KEYS", "50000").parse().unwrap(),
        runtimes,
        fixture_dir: env("NEXUS_FIXTURE_DIR", concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/capability")),
        webhook_secret: std::env::var("NEXUS_GITHUB_WEBHOOK_SECRET").ok().filter(|s| s.len() >= 16),
        github: match github::from_env(&env("NEXUS_GITHUB_MODE", "fake"), &env("NEXUS_GITHUB_FIXTURES", concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/github"))) {
            Ok(g) => g,
            Err(e) => { eprintln!("refusing to start: {}", e); std::process::exit(4); }
        },
        // Trusted-runner public keys (JSON array of Ed25519 JWKs) for the evidence import endpoint; unset = refuse all imports.
        evidence_import_keys: std::env::var("NEXUS_EVIDENCE_IMPORT_KEYS").ok().and_then(|s| serde_json::from_str::<Vec<serde_json::Value>>(&s).ok()).map(|ks| ks.iter().filter_map(canon::jwk_to_trusted).collect()).unwrap_or_default(),
        analysis_inflight: tokio::sync::Mutex::new(HashMap::new()),
    });
    settlement::spawn_worker(st.clone(), env("NEXUS_SETTLE_INTERVAL_MS", "500").parse().unwrap());
    use a2a;
    use registry as r;
    use settlement as p;
    use tasks as t;
    use capabilities as c;
    use github_registry as gr;
    use approvals as ap;
    let v1 = Router::new()
        .route("/v1/health", get(r::health))
        .route("/v1/nexus/key", get(r::nexus_key))
        .route("/v1/auth/signup", post(accounts::signup))
        .route("/v1/auth/login", post(accounts::login))
        .route("/v1/auth/keys", post(accounts::mint_key).get(accounts::list_keys))
        .route("/v1/auth/keys/{key_id}", delete(accounts::revoke_key))
        .route("/v1/sandbox/orgs", post(r::sandbox_org))
        .route("/v1/sandbox/credits", post(r::sandbox_credits))
        .route("/v1/sandbox/sweep-deadlines", post(r::sandbox_sweep))
        .route("/v1/policies", post(r::create_policy))
        .route("/v1/delegations", post(r::create_delegation))
        .route("/v1/agents", post(r::register_agent))
        .route("/v1/agents/{agent_id}", get(r::get_agent))
        .route("/v1/agents/{agent_id}/reputation", get(r::get_reputation))
        .route("/v1/agents/{agent_id}/keys/{kid}/revoke", post(r::revoke_key))
        .route("/v1/agents/{agent_id}/endpoints/{endpoint_id}/verify", post(r::verify_endpoint))
        .route("/v1/agents/{agent_id}/capabilities", post(r::publish_capability).get(r::list_capabilities))
        .route("/v1/a2a/agent-cards/import", post(a2a::import_card))
        .route("/v1/a2a/agent-cards/{card_id}", get(a2a::get_card))
        .route("/v1/a2a/agent-cards/{card_id}/export", get(a2a::export_card_handler))
        .route("/v1/offers", post(r::create_offer))
        .route("/v1/discovery/search", post(r::search))
        .route("/v1/tasks", post(t::create_task).get(t::list_tasks))
        .route("/v1/tasks/{task_id}", get(t::get_task))
        .route("/v1/tasks/{task_id}/events", get(t::events))
        .route("/v1/tasks/{task_id}/quotes", post(t::submit_quote).get(t::list_quotes))
        .route("/v1/tasks/{task_id}/authorize", post(t::authorize))
        .route("/v1/tasks/{task_id}/accept", post(t::accept))
        .route("/v1/tasks/{task_id}/deliverables", post(t::deliver))
        .route("/v1/tasks/{task_id}/a2a/status-update", post(t::a2a_status))
        .route("/v1/tasks/{task_id}/verifications", post(t::verify))
        .route("/v1/tasks/{task_id}/cancel", post(t::cancel))
        .route("/v1/tasks/{task_id}/receipt", get(t::receipt))
        .route("/v1/tasks/{task_id}/review", post(p::review))
        .route("/v1/tasks/{task_id}/disputes", post(p::open_dispute))
        .route("/v1/disputes/{dispute_id}", get(p::get_dispute))
        .route("/v1/disputes/{dispute_id}/evidence", post(p::submit_dispute_evidence))
        .route("/v1/tasks/{task_id}/settlement", get(p::get_settlement))
        .route("/v1/disputes/{dispute_id}/resolve", post(p::resolve_dispute))
        .route("/v1/disputes/{dispute_id}/appeal", post(p::appeal_dispute))
        .route("/v1/disputes/{dispute_id}/arbitrate", post(p::arbitrate_dispute))
        .route("/v1/payments/status", get(p::payments_status))
        .route("/v1/payments/intents", post(p::create_intent))
        .route("/v1/payments/webhooks/simulated", post(p::provider_webhook))
        .route("/v1/sandbox/payments/config", post(p::sandbox_payments_config))
        .route("/v1/sandbox/payments/statement", get(p::sandbox_statement))
        .route("/v1/sandbox/reconcile", post(p::sandbox_reconcile))
        .route("/v1/sandbox/run-settlements", post(p::sandbox_run_settlements))
        .route("/v1/wallets/{wallet_id}", get(r::get_wallet))
        .route("/v1/audit", get(r::list_audit))
        .route("/v1/audit/verify", get(r::verify_audit))
        // Capability layer (ADR-016..018): mock runtime only; no third-party code is executed.
        .route("/v1/projects", post(c::create_project).get(c::list_projects))
        .route("/v1/projects/github", post(gr::register_github))
        .route("/v1/projects/{project_id}", get(c::get_project))
        .route("/v1/projects/{project_id}/resolve", post(gr::resolve_project))
        .route("/v1/projects/{project_id}/analysis-jobs", get(gr::list_analysis_jobs))
        .route("/v1/sandbox/runtime/stats", get(gr::runtime_stats))
        .route("/v1/sandbox/capabilities/{capability_id}/evidence", post(gr::add_evidence))
        .route("/v1/sandbox/capabilities/{capability_id}/evidence/import", post(gr::import_evidence))
        .route("/v1/sandbox/runtime/isolated-adapters", post(gr::approve_isolated_adapter).get(gr::list_isolated_adapters))
        .route("/v1/approvals", get(ap::list_approvals))
        .route("/v1/approvals/{approval_id}/decision", post(ap::decide_approval))
        .route("/v1/sandbox/capabilities/{capability_id}/level", post(gr::set_level))
        .route("/v1/sandbox/projects/{project_id}/repin-request", post(gr::request_repin))
        .route("/v1/projects/{project_id}/analyze", post(c::analyze_project))
        .route("/v1/sandbox/projects/{project_id}/trust", post(c::sandbox_trust))
        .route("/v1/capabilities", get(c::list_capabilities))
        .route("/v1/capabilities/{capability_id}", get(c::get_capability))
        .route("/v1/projects/{id}/analyze-dispatch", post(c::analyze_dispatch))
        .route("/v1/capabilities/{capability_id}/executions", post(c::create_execution))
        .route("/v1/executions/{execution_id}", get(c::get_execution))
        .route("/v1/executions/{execution_id}/cancel", post(c::cancel_execution))
        .route("/v1/webhooks/github", post(c::github_webhook));
    // Routes carry the /v1 prefix directly (not `nest`), so the Uri seen by handlers is the signed @target-uri.
    let app = v1.with_state(st);
    let listener = tokio::net::TcpListener::bind(&bind).await.expect("bind");
    println!("nexus-core listening on http://{} (sandbox, NXC_SANDBOX only)", bind);
    // ADR-038: the auth limiter needs the peer address, which only arrives with connect info.
    axum::serve(listener, app.into_make_service_with_connect_info::<std::net::SocketAddr>()).await.unwrap();
}
