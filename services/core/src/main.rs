//! NEXUS Phase 1 core (M1 + M2): local sandbox only (127.0.0.1), NXC_SANDBOX test credits, real payments
//! hard-locked OFF (gate G-LEGAL). Env: NEXUS_DB_URL, NEXUS_ROOT_TOKEN (dev root, hashed in memory), NEXUS_BIND,
//! NEXUS_APPLY_MIGRATIONS=1, NEXUS_RL_WRITES (default 60/min), NEXUS_RL_DISCOVERY (default 30/min),
//! NEXUS_PAYMENTS_CONFIG (path; default = built-in config/payments.json), NEXUS_SETTLE_INTERVAL_MS (default 500,
//! 0 = worker off). NEXUS_REAL_PAYMENTS set to a truthy value makes the server refuse to start.
//! Capability layer: NEXUS_FIXTURE_DIR (local manifest fixtures), NEXUS_GITHUB_WEBHOOK_SECRET (>=16 chars, else the
//! webhook answers 503), NEXUS_DISABLE_MOCK_RUNTIME=1 (tests the runtime-unavailable path).
//! v0.2: NEXUS_GITHUB_MODE=fake|live (default fake; live needs --features live-github), NEXUS_GITHUB_FIXTURES (fake dir).
mod a2a;
mod admin; // ADR-041: admin tokens
mod accounts; // ADR-037: signup / login / api keys
mod approvals;
mod auth;
mod canon;
mod capabilities;
mod containers; // ADR-046: the lifecycle rules for a per-project container that stays up
mod db;
mod error;
mod github;
mod github_registry;
mod manifest;
mod migrations; // ADR-042: the migration ledger
mod mint; // ADR-041 step 3: the local admin-token bootstrap
mod notify; // ADR-045: the core's own report channel
use crate::notify as n;
mod payments;
mod public_evidence; // 2026-12-07: the public, credential-free check behind `tested` evidence
mod registry;
mod rotate; // ADR-039: `rotate-receipt-key`, the subcommand that appends a new receipt key
mod runtime;
#[cfg(feature = "live-github")]
mod runtime_actions; // ADR-022: real GitHub Actions dispatch adapter
mod runtime_docker; // ADR-025: local Docker container runtime behind the ADR-021 sandbox policy
mod settlement;
mod tasks;
mod webhook;
mod wellknown; // the public agent card (A2A well-known) and `export-agent-card`
mod x402; // x402 v2 HTTP transport, sandbox simulation only (ADR-010)

use axum::routing::{delete, get, post};
use axum::Router;
use sqlx::Row;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const MIGRATIONS: [(&str, &str); 23] = [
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
    // ADR-039: the receipt key chain (public material and attestations only, never a private key).
    ("0014_nexus_keys", include_str!("../migrations/0014_nexus_keys.sql")),
    // ADR-041: several admin tokens (name / sha256 / scopes / expiry / revoke) instead of one static root token.
    ("0015_admin_tokens", include_str!("../migrations/0015_admin_tokens.sql")),
    ("0016_project_workspaces", include_str!("../migrations/0016_project_workspaces.sql")),
    ("0017_report_events", include_str!("../migrations/0017_report_events.sql")),
    // ADR-047: x402 sandbox postings get their own transaction kind, so the task-settlement invariants keep
    // their exact meaning (M2-AUD-1, pilot_500's double-settle query).
    ("0018_x402_settle_kind", include_str!("../migrations/0018_x402_settle_kind.sql")),
    ("0019_public_evidence_verification", include_str!("../migrations/0019_public_evidence_verification.sql")),
    ("0020_runtime_profile_container_us", include_str!("../migrations/0020_runtime_profile_container_us.sql")),
    ("0021_locally_proved_level", include_str!("../migrations/0021_locally_proved_level.sql")),
    ("0022_local_probe_runtime_profile", include_str!("../migrations/0022_local_probe_runtime_profile.sql")),
    ("0023_project_containers", include_str!("../migrations/0023_project_containers.sql")),
];

fn env(k: &str, d: &str) -> String { std::env::var(k).unwrap_or_else(|_| d.to_string()) }

/// ADR-039: keep the chain table honest. Insert the active key once, record the attestation from the
/// outgoing key during a rotation, retire the outgoing key, and warn once the 90-day mark has passed.
/// Only public material is written; the seed stays in the environment.
async fn receipt_chain_sync(pool: &sqlx::PgPool, active: &auth::ReceiptKey, prev: Option<&auth::ReceiptSigner>) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO nexus_keys(kid, alg, public_jwk) VALUES ($1,$2,$3) ON CONFLICT (kid) DO NOTHING")
        .bind(&active.kid).bind(active.key.alg()).bind(active.key.public_jwk()).execute(pool).await?;
    if let Some(p) = prev {
        let prev_kid = p.kid();
        sqlx::query("INSERT INTO nexus_keys(kid, alg, public_jwk) VALUES ($1,$2,$3) ON CONFLICT (kid) DO NOTHING")
            .bind(&prev_kid).bind(p.alg()).bind(p.public_jwk()).execute(pool).await?;
        let row = sqlx::query("SELECT EXTRACT(EPOCH FROM created_at)::bigint AS epoch, attestation FROM nexus_keys WHERE kid=$1")
            .bind(&active.kid).fetch_one(pool).await?;
        let epoch: i64 = row.get("epoch");
        let has_att: Option<serde_json::Value> = row.get("attestation");
        if has_att.is_none() {
            let payload = auth::attestation_payload(&active.kid, &active.key.public_jwk(), epoch, &prev_kid);
            let att = auth::sign_attestation(p, &payload);
            sqlx::query("UPDATE nexus_keys SET attestation=$2 WHERE kid=$1").bind(&active.kid).bind(&att).execute(pool).await?;
            eprintln!("receipt key {} ({}) attested by {} ({}); the old key is now retired", active.kid, active.key.alg(), prev_kid, p.alg());
        }
        sqlx::query("UPDATE nexus_keys SET retired_at=now() WHERE kid=$1 AND retired_at IS NULL").bind(&prev_kid).execute(pool).await?;
    }
    let epoch: Option<i64> = sqlx::query_scalar("SELECT EXTRACT(EPOCH FROM created_at)::bigint FROM nexus_keys WHERE kid=$1")
        .bind(&active.kid).fetch_optional(pool).await?;
    if let Some(e) = epoch {
        let due = e + 90 * 86_400;
        if chrono::Utc::now().timestamp() > due {
            eprintln!("warning: receipt key {} is past its 90-day rotation date (epoch {})", active.kid, due);
        }
    }
    Ok(())
}

// One line per failed request. Before this, a 4xx/5xx left no trace in the log at all: an E2E suite died on a
// dispute POST that came back without an id, and nexus-core.log (415 lines) held no request whatsoever, so nobody
// could say whether the API had refused it or the test had raced the settlement worker. Method, path, status and
// the first 500 characters of the answer are what answer that question. `x-request-id` is echoed when the caller
// sends one and generated otherwise, so two lines about the same request can be tied together.
async fn log_failed_request(req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let rid = req
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let res = next.run(req).await;
    let status = res.status();
    if !(status.is_client_error() || status.is_server_error()) {
        return res;
    }
    let (parts, body) = res.into_parts();
    let bytes = axum::body::to_bytes(body, 64 * 1024).await.unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes);
    let excerpt: String = text.chars().take(500).collect();
    println!("http {} {} -> {} rid={} body={}", method, path, status.as_u16(), rid, excerpt.replace('\n', " "));
    axum::response::Response::from_parts(parts, axum::body::Body::from(bytes))
}

#[tokio::main]
async fn main() {
    // Payments gate first: refuse to start if anything tries to switch real payments on (G-LEGAL unmet).
    let (cfg_text, cfg_src) = match std::env::var("NEXUS_PAYMENTS_CONFIG") {
        Ok(p) => (std::fs::read_to_string(&p).unwrap_or_else(|e| { eprintln!("payments config {}: {}", p, e); std::process::exit(2) }), p),
        Err(_) => (payments::DEFAULT_CONFIG.to_string(), "built-in config/payments.json".to_string()),
    };
    let pay_cfg = payments::load_config(&cfg_text, &cfg_src, std::env::var("NEXUS_REAL_PAYMENTS").ok().as_deref())
        .unwrap_or_else(|e| { eprintln!("REAL_PAYMENTS_LOCKED: {}", e); std::process::exit(3) });
    // The agent card needs no database: it is signed from the receipt key and written as a static file.
    if std::env::args().nth(1).as_deref() == Some("export-agent-card") {
        std::process::exit(wellknown::export_agent_card(std::env::args().skip(2).collect()));
    }
    let url = std::env::var("NEXUS_DB_URL").expect("NEXUS_DB_URL");
    // ADR-041 step 3: `nexus-core mint-admin-token ...` is the local bootstrap that replaces the root
    // token. It is a subcommand, not a route: nothing in the HTTP surface can reach it.
    if std::env::args().nth(1).as_deref() == Some("mint-admin-token") {
        let code = mint::mint_admin_token(&url, std::env::args().skip(2).collect()).await;
        std::process::exit(code);
    }
    if std::env::args().nth(1).as_deref() == Some("rotate-receipt-key") {
        let code = rotate::rotate_receipt_key(&url, std::env::args().skip(2).collect()).await;
        std::process::exit(code);
    }
    // ADR-041 step 3: the root token is local-dev only and optional. Setting it without the explicit
    // allow flag is a startup error, not a silent fallback.
    let root = std::env::var("NEXUS_ROOT_TOKEN").ok();
    if root.is_some() && env("NEXUS_ALLOW_ROOT_TOKEN", "0") != "1" {
        panic!("NEXUS_ROOT_TOKEN is set but NEXUS_ALLOW_ROOT_TOKEN is not 1: the root token is local-dev only (ADR-041 step 3). Bootstrap with `nexus-core mint-admin-token` and unset NEXUS_ROOT_TOKEN.");
    }
    let bind = env("NEXUS_BIND", "127.0.0.1:8080");
    // Loopback-only by default (dev-grade auth). A container may bind 0.0.0.0 ONLY with an explicit
    // opt-in, and the compose file still publishes the port on the host's 127.0.0.1.
    let container_bind_ok = env("NEXUS_ALLOW_CONTAINER_BIND", "0") == "1";
    if !bind.starts_with("127.0.0.1:") && !container_bind_ok { panic!("sandbox core binds to 127.0.0.1 only (inside a container, set NEXUS_ALLOW_CONTAINER_BIND=1 and publish on the host loopback)"); }
    let pool = sqlx::postgres::PgPoolOptions::new().max_connections(10).connect(&url).await.expect("db connect");
    if env("NEXUS_APPLY_MIGRATIONS", "0") == "1" {
        // ADR-042: only the migrations the ledger does not have yet run; a restart is a no-op.
        migrations::apply(&pool, &MIGRATIONS).await.unwrap_or_else(|e| panic!("migrations failed: {}", e));
    }
    // ADR-046: the container-lifecycle routes are off unless NEXUS_CONTAINER_LIFECYCLE=1, and that flag refuses
    // to boot without a Docker daemon instead of opening routes that could only answer with an error. Checked here,
    // before the router is built, so a misconfigured boot fails at the door the way NEXUS_DOCKER_DISPATCH does.
    // The same binary the client will use: checking `docker` while the client would call something else would
    // pass a boot the routes then could not honour.
    let docker_ok = std::process::Command::new(&containers::CliDocker::new().bin).arg("--version").output().map(|o| o.status.success()).unwrap_or(false);
    if let Err(e) = containers::boot_check(containers::flag_on(), docker_ok, containers::image().as_deref()) {
        eprintln!("refusing to start: {}", e);
        std::process::exit(4);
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
    // ADR-039: the receipt key comes from the vault-backed environment seed. No seed -> an ephemeral key,
    // said out loud, because every receipt then stops verifying at the next restart.
    let receipt = match auth::receipt_key_from_env() {
        Ok(k) => k,
        Err(e) => { eprintln!("refusing to start: {}", e); std::process::exit(4); }
    };
    let prev_receipt = match auth::prev_receipt_key_from_env() {
        Ok(k) => k,
        Err(e) => { eprintln!("refusing to start: {}", e); std::process::exit(4); }
    };
    // An ephemeral key is not part of the chain: it has no predecessor to be attested by, and nexus_keys is
    // append-only, so writing its row would break chain_ok permanently for the sake of one start without a seed.
    if !receipt.persistent {
        eprintln!("warning: NEXUS_RECEIPT_KEY is not set; the receipt key {} is ephemeral, is NOT added to the key chain, and receipts will not verify after a restart", receipt.kid);
    } else if let Err(e) = receipt_chain_sync(&pool, &receipt, prev_receipt.as_ref()).await {
        eprintln!("refusing to start: receipt key chain: {}", e);
        std::process::exit(4);
    }
    let auth::ReceiptKey { key: nexus_key, kid: nexus_kid, .. } = receipt;
    let st = Arc::new(auth::AppState {
        pool,
        root_token_sha: root.as_deref().map(|r| canon::sha256_hex(r.as_bytes())),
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
    use admin;
    use registry as r;
    use settlement as p;
    use tasks as t;
    use capabilities as c;
    use github_registry as gr;
    use approvals as ap;
    let v1 = Router::new()
        .route("/.well-known/agent-card.json", get(wellknown::agent_card))
        // x402 v2 adapter: the mock paid resource. Headers only on this route; NEXUS's own API stays JSON.
        .route(x402::RESOURCE_PATH, post(x402::sandbox_pay).options(x402::sandbox_pay))
        .route("/v1/health", get(r::health))
        .route("/v1/nexus/key", get(r::nexus_key))
        .route("/v1/nexus/keys", get(r::nexus_keys))
        .route("/v1/auth/signup", post(accounts::signup))
        .route("/v1/auth/login", post(accounts::login))
        .route("/v1/auth/password", post(accounts::change_password))
        .route("/v1/auth/keys", post(accounts::mint_key).get(accounts::list_keys))
        .route("/v1/auth/keys/{key_id}", delete(accounts::revoke_key))
        .route("/v1/admin/tokens", post(admin::create_token).get(admin::list_tokens))
        .route("/v1/admin/tokens/{token_id}", delete(admin::revoke_token))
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
        .route("/v1/sandbox/capabilities/{capability_id}/evidence/local-proof", post(c::local_proof))
        .route("/v1/capabilities", get(c::list_capabilities))
        .route("/v1/capabilities/{capability_id}", get(c::get_capability))
        .route("/v1/projects/{id}/analyze-dispatch", post(c::analyze_dispatch))
        // ADR-044: the persistent per-project workspace (metadata, explicit reset, idle sweep).
        .route("/v1/projects/{project_id}/workspace", get(c::get_workspace))
        .route("/v1/projects/{project_id}/workspace/reset", post(c::reset_workspace))
        .route("/v1/sandbox/workspaces/sweep", post(c::sweep_workspaces))
        // ADR-045: the report channel (Telegram). Off unless configured; the status route never shows the token.
        .route("/v1/sandbox/notifications/status", get(n::status))
        .route("/v1/sandbox/notifications/test", post(n::test_channel))
        .route("/v1/sandbox/notifications/digest", post(n::digest))
        .route("/v1/capabilities/{capability_id}/executions", post(c::create_execution))
        .route("/v1/executions/{execution_id}", get(c::get_execution))
        .route("/v1/executions/{execution_id}/cancel", post(c::cancel_execution))
        .route("/v1/webhooks/github", post(c::github_webhook));
    // ADR-046: the container-lifecycle routes exist only when NEXUS_CONTAINER_LIFECYCLE=1. boot_check above has
    // already refused a flag without a daemon or without an image, so reaching here with the flag on means the
    // routes can actually answer. With the flag off the router is not built at all.
    let v1 = if containers::flag_on() {
        eprintln!("container lifecycle routes enabled (ADR-046)");
        v1.merge(containers::routes())
    } else {
        v1
    };
    // ADR-046 maintenance (main's decision, 2026-12-10): reconcile once before serving, so a row left behind by a
    // core that died mid-run is corrected at the door instead of waiting for the first tick, then keep a loop
    // running every NEXUS_CONTAINER_REAP_SECONDS. Both settle disagreements in the daemon's favour and leave a row
    // alone when the daemon does not answer.
    if containers::flag_on() {
        let d = containers::CliDocker::new();
        match containers::cycle(&st, &d, None).await {
            Ok(rep) => eprintln!("boot reconciliation: {}", rep.line()),
            Err(e) => eprintln!("boot reconciliation failed (serving anyway, the loop will retry): {}", e),
        }
        containers::spawn_loop(Arc::clone(&st));
    }
    // Routes carry the /v1 prefix directly (not `nest`), so the Uri seen by handlers is the signed @target-uri.
    let app = v1.with_state(st).layer(axum::middleware::from_fn(log_failed_request));
    let listener = tokio::net::TcpListener::bind(&bind).await.expect("bind");
    println!("nexus-core listening on http://{} (sandbox, NXC_SANDBOX only)", bind);
    // ADR-038: the auth limiter needs the peer address, which only arrives with connect info.
    axum::serve(listener, app.into_make_service_with_connect_info::<std::net::SocketAddr>()).await.unwrap();
}
