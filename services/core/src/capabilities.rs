//! Capability layer handlers (ADR-016..018): project registry, analysis (static manifest validation of local
//! fixtures or a caller-supplied manifest; never a repository fetch), capability catalogue, executions on the
//! mock runtime, and the push webhook (records an outbox event only).
use crate::auth::{self, AppState};
use crate::db::{self, idem_begin, idem_finish, idem_key};
use crate::error::{ApiError, ApiResult};
use crate::manifest;
use crate::registry::{idem_tx, jbody, reply, s, S};
use crate::runtime::{self, JobSpec, Profile, Requirements, RunStatus};
use axum::body::Bytes;
use axum::extract::{Path, Query};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::HashMap;
use uuid::Uuid;

async fn outbox(tx: &mut db::Tx<'_>, org: Option<Uuid>, agg_type: &str, agg_id: &str, event: &str, payload: Value) -> ApiResult<()> {
    sqlx::query("INSERT INTO outbox_events(org_id, aggregate_type, aggregate_id, event_type, payload) VALUES ($1,$2,$3,$4,$5)")
        .bind(org).bind(agg_type).bind(agg_id).bind(event).bind(payload).execute(&mut **tx).await?;
    Ok(())
}

fn caller_actor(c: &auth::Caller) -> (&'static str, String) {
    match c { auth::Caller::Agent(a) => ("agent", a.agent_id.to_string()), auth::Caller::Org(o) => ("human", format!("org:{}", o)) }
}

fn project_json(r: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": r.get::<Uuid,_>("id"), "name": r.get::<String,_>("name"),
        "source": {"kind": r.get::<String,_>("source_kind"), "repo": r.get::<Option<String>,_>("repo"), "fixture": r.get::<Option<String>,_>("fixture"), "commit_sha": r.get::<String,_>("commit_sha")},
        "trust_level": r.get::<String,_>("trust_level"), "status": r.get::<String,_>("status"),
        "provider": r.get::<Option<String>,_>("provider"), "owner": r.get::<Option<String>,_>("repo_owner"), "repository": r.get::<Option<String>,_>("repo_name"),
        "visibility": r.get::<Option<String>,_>("repo_visibility"), "tracked_branch": r.get::<Option<String>,_>("tracked_branch"),
        "created_at": r.get::<chrono::DateTime<chrono::Utc>,_>("created_at"),
    })
}

// ---------------------------------------------------------------- projects
pub async fn create_project(st: S, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let b = jbody(&body)?;
    let name = s(&b, "name")?;
    let src = &b["source"];
    let kind = src["kind"].as_str().unwrap_or("");
    let sha = src["commit_sha"].as_str().unwrap_or("");
    if !manifest::valid_sha(sha) {
        return Err(ApiError::unprocessable("INVALID_COMMIT_SHA", "source.commit_sha must be a full 40-character lowercase hex commit id (no short ids, branches or tags)"));
    }
    let (repo, fixture) = match kind {
        "github" => (Some(src["repo"].as_str().ok_or_else(|| ApiError::bad("MISSING_FIELD", "source.repo (owner/name) is required"))?.to_string()), None),
        "local_fixture" => {
            let f = src["fixture"].as_str().unwrap_or("");
            if f.is_empty() || f.contains('/') || f.contains("..") || !f.ends_with(".json") {
                return Err(ApiError::bad("BAD_FIELD", "source.fixture must be a plain file name like `word_tools.json`"));
            }
            (None, Some(f.to_string()))
        }
        _ => return Err(ApiError::bad("BAD_FIELD", "source.kind must be github or local_fixture")),
    };
    let (atype, aid) = caller_actor(&caller);
    idem_tx!(st, org, h, uri, body, |tx| {
        let r = sqlx::query("INSERT INTO projects(org_id, name, source_kind, repo, fixture, commit_sha) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *")
            .bind(org).bind(&name).bind(kind).bind(&repo).bind(&fixture).bind(sha).fetch_one(&mut *tx).await
            .map_err(|e| match &e { sqlx::Error::Database(d) if d.message().contains("duplicate") => ApiError::conflict("DUPLICATE", "a project with this name exists"),
                                     sqlx::Error::Database(_) => ApiError::bad("BAD_FIELD", "name must be 2-63 chars [a-z0-9._-]; repo must be owner/name"), _ => e.into() })?;
        let id: Uuid = r.get("id");
        db::audit(&mut tx, Some(org), atype, &aid, "project.register", &id.to_string(), json!({"name": name, "kind": kind, "commit_sha": sha})).await?;
        outbox(&mut tx, Some(org), "project", &id.to_string(), "project.registered", json!({"commit_sha": sha})).await?;
        (StatusCode::CREATED, project_json(&r))
    })
}

/// Tenant-scoped: the org comes from the caller's credentials. Any tenant-like query parameter is refused, never
/// honoured (v0.2, ADR-019). Optional filter: `?provider=github`.
pub async fn list_projects(st: S, Query(q): Query<HashMap<String, String>>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let org = auth::any_caller(&st, &m, &uri, &h, &body).await?.org();
    if let Some(k) = q.keys().find(|k| !matches!(k.as_str(), "provider")) {
        let tenantish = matches!(k.to_lowercase().as_str(), "org" | "org_id" | "orgid" | "tenant" | "tenant_id" | "tenantid" | "organization" | "organization_id");
        return Err(ApiError::bad(if tenantish { "TENANT_PARAM_REJECTED" } else { "UNKNOWN_QUERY_PARAM" },
            if tenantish { "the tenant comes from your credentials; tenant query parameters are refused" } else { "unknown query parameter" }));
    }
    let rows = sqlx::query("SELECT * FROM projects WHERE org_id=$1 AND ($2::text IS NULL OR provider=$2) ORDER BY created_at")
        .bind(org).bind(q.get("provider")).fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!({"items": rows.iter().map(project_json).collect::<Vec<_>>()})))
}

pub async fn get_project(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let org = auth::any_caller(&st, &m, &uri, &h, &body).await?.org();
    let r = sqlx::query("SELECT * FROM projects WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let mut out = project_json(&r);
    let v = sqlx::query("SELECT id, commit_sha, manifest_sha256, created_at, resolved_ref FROM project_versions WHERE project_id=$1 ORDER BY created_at").bind(id).fetch_all(&st.pool).await?;
    out["versions"] = json!(v.iter().map(|r| json!({"id": r.get::<Uuid,_>(0), "commit_sha": r.get::<String,_>(1), "manifest_sha256": r.get::<Option<String>,_>(2), "created_at": r.get::<chrono::DateTime<chrono::Utc>,_>(3), "resolved_ref": r.get::<Option<String>,_>(4)})).collect::<Vec<_>>());
    Ok(reply(StatusCode::OK, out))
}

/// Root only: mark a project `reviewed` (stand-in for a human review step).
pub async fn sandbox_trust(st: S, Path(id): Path<Uuid>, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "capabilities:write").await?;
    let mut tx = st.pool.begin().await?;
    let r = sqlx::query("UPDATE projects SET trust_level='reviewed' WHERE id=$1 RETURNING org_id").bind(id).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
    db::audit(&mut tx, Some(r.get("org_id")), "system", "sandbox-root", "project.trust_reviewed", &id.to_string(), json!({})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::OK, json!({"id": id, "trust_level": "reviewed"})))
}

fn analysis_rejected(issues: &[manifest::Issue], code: &'static str) -> (StatusCode, Value) {
    (StatusCode::UNPROCESSABLE_ENTITY, json!({
        "type": format!("https://nexus.local/problems/{}", code.to_lowercase()), "title": code, "status": 422, "code": code,
        "detail": format!("{} problem(s) in the manifest", issues.len()),
        "issues": issues.iter().map(|i| i.to_json()).collect::<Vec<_>>(),
    }))
}

pub async fn analyze_project(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let b = jbody(&body)?;
    let p = sqlx::query("SELECT * FROM projects WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let sha = match b.get("commit_sha").and_then(|v| v.as_str()) {
        Some(x) => x.to_string(),
        None => p.get::<String, _>("commit_sha"),
    };
    if !manifest::valid_sha(&sha) {
        return Err(ApiError::unprocessable("INVALID_COMMIT_SHA", "commit_sha must be a full 40-character lowercase hex commit id"));
    }
    let trust: String = p.get("trust_level");
    let visibility = b.get("visibility").and_then(|v| v.as_str()).unwrap_or("private").to_string();
    if visibility != "private" && visibility != "public" {
        return Err(ApiError::bad("BAD_FIELD", "visibility must be private or public"));
    }
    // An unlisted project can never produce a listed capability: that would be the licence gate bypassed by a
    // registration flag. The project's own visibility decides, and the capability can only be as public as it.
    let project_listed = p.get::<Option<String>, _>("repo_visibility").as_deref() != Some("private");
    if visibility == "public" && !project_listed {
        return Err(ApiError::unprocessable("PROJECT_UNLISTED", "this project is registered unlisted, so its capabilities cannot be listed publicly; analyse with visibility=private"));
    }
    // Source of the manifest: a local fixture file, or a manifest the caller supplies. Never a fetch.
    let (man, source_note) = match (p.get::<String, _>("source_kind").as_str(), b.get("manifest")) {
        (_, Some(inline)) => (inline.clone(), "manifest supplied by the caller (not fetched)"),
        ("local_fixture", None) => {
            let f: String = p.get::<Option<String>, _>("fixture").unwrap_or_default();
            let path = std::path::Path::new(&st.fixture_dir).join(&f);
            let text = std::fs::read_to_string(&path).map_err(|_| ApiError::unprocessable("FIXTURE_NOT_FOUND", "fixture file not found in the local fixture directory"))?;
            (serde_json::from_str::<Value>(&text).map_err(|_| ApiError::unprocessable("INVALID_MANIFEST", "fixture is not valid JSON"))?, "local fixture file")
        }
        _ => return Err(ApiError::unprocessable("SOURCE_FETCH_DISABLED", "fetching repositories is disabled in this round; supply `manifest` in the request body")),
    };
    let (atype, aid) = caller_actor(&caller);
    idem_tx!(st, org, h, uri, body, |tx| {
        let issues = manifest::validate_manifest(&man, &sha);
        let trust_iss = if issues.is_empty() { manifest::trust_issues(&man, &trust) } else { vec![] };
        let lic_ok = manifest::license_permissive(&man);
        if !issues.is_empty() || !trust_iss.is_empty() || (visibility == "public" && !lic_ok) {
            let (code, all) = if !issues.is_empty() {
                ("INVALID_MANIFEST", issues)
            } else if !trust_iss.is_empty() {
                (if trust_iss.iter().any(|i| i.code.contains("secrets")) { "POLICY_SECRETS_DENIED" } else { "POLICY_NETWORK_DENIED" }, trust_iss)
            } else {
                ("LICENSE_NOT_PUBLISHABLE", vec![manifest::Issue { path: "/license".into(), code: "license_not_permissive", message: "only permissive licences can be listed publicly in round 1".into() }])
            };
            sqlx::query("UPDATE projects SET status='rejected' WHERE id=$1").bind(id).execute(&mut *tx).await?;
            db::audit(&mut tx, Some(org), atype, &aid, "project.analyze_rejected", &id.to_string(), json!({"code": code, "commit_sha": sha, "issues": all.len()})).await?;
            analysis_rejected(&all, code)
        } else {
            // v0.2: a version may already exist from a branch resolve (manifest NULL); attach once. Analysed = immutable.
            let existing = sqlx::query("SELECT id, manifest IS NOT NULL AS analysed FROM project_versions WHERE project_id=$1 AND commit_sha=$2").bind(id).bind(&sha).fetch_optional(&mut *tx).await?;
            if existing.as_ref().map(|r| r.get::<bool, _>("analysed")).unwrap_or(false) {
                return Err(ApiError::conflict("VERSION_EXISTS", "this commit is already analysed; versions are immutable"));
            }
            let resolved_vid: Option<Uuid> = existing.map(|r| r.get("id"));
            let msha = crate::canon::sha256_hex(&crate::canon::canonical(&man));
            let mut warnings = vec![];
            if !lic_ok { warnings.push(json!({"code": "license_not_permissive", "message": "kept private; not listable publicly"})); }
            let analysis = json!({"method": "static manifest validation only", "source": source_note, "license": man["license"], "warnings": warnings,
                                  "not_done": ["no repository fetch", "no dependency scan", "no code execution"]});
            let vid: Uuid = match resolved_vid {
                Some(v) => sqlx::query("UPDATE project_versions SET manifest=$2, manifest_sha256=$3, analysis=$4 WHERE id=$1 RETURNING id")
                    .bind(v).bind(&man).bind(&msha).bind(&analysis).fetch_one(&mut *tx).await?.get("id"),
                None => sqlx::query("INSERT INTO project_versions(project_id, commit_sha, manifest, manifest_sha256, analysis) VALUES ($1,$2,$3,$4,$5) RETURNING id")
                    .bind(id).bind(&sha).bind(&man).bind(&msha).bind(&analysis).fetch_one(&mut *tx).await?.get("id"),
            };
            let mut caps = vec![];
            for c in man["capabilities"].as_array().unwrap() {
                let cid: Uuid = sqlx::query("INSERT INTO capabilities(project_version_id, org_id, key, description, input_schema, output_schema, runtime_requirements, permissions, execution_policy, entrypoint, visibility) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id")
                    .bind(vid).bind(org).bind(c["key"].as_str()).bind(c["description"].as_str()).bind(&c["input_schema"]).bind(&c["output_schema"])
                    .bind(&c["runtime"]).bind(&c["permissions"]).bind(&c["execution_policy"]).bind(&c["entrypoint"]).bind(&visibility)
                    .fetch_one(&mut *tx).await?.get("id");
                caps.push(json!({"id": cid, "key": c["key"]}));
            }
            sqlx::query("UPDATE projects SET status='analyzed' WHERE id=$1").bind(id).execute(&mut *tx).await?;
            db::audit(&mut tx, Some(org), atype, &aid, "project.analyzed", &id.to_string(), json!({"version_id": vid, "commit_sha": sha, "capabilities": caps.len()})).await?;
            outbox(&mut tx, Some(org), "project_version", &vid.to_string(), "project.version_analyzed", json!({"project_id": id, "commit_sha": sha})).await?;
            (StatusCode::CREATED, json!({"project_id": id, "version_id": vid, "commit_sha": sha, "manifest_sha256": msha, "analysis": analysis, "capabilities": caps, "visibility": visibility}))
        }
    })
}

// ---------------------------------------------------------------- capabilities
macro_rules! cap_select { () => { "SELECT c.*, v.commit_sha, p.name AS project_name, p.trust_level, p.id AS project_id FROM capabilities c \
    JOIN project_versions v ON v.id=c.project_version_id JOIN projects p ON p.id=v.project_id" }; }

fn cap_json(r: &sqlx::postgres::PgRow, reg: &crate::runtime::Registry) -> Value {
    let level = r.get::<String,_>("evidence_level");
    let rr = r.get::<Value,_>("runtime_requirements");
    // Honest dispatch state: imported `executed` evidence proves the capability ran on an isolated
    // runtime; dispatch is possible only when that evidence exists AND an enabled adapter in this build
    // can accept the job (ADR-022: github_actions is real only when booted with NEXUS_ACTIONS_DISPATCH=1,
    // otherwise a refusing stub). `runnable` stays the evidence-backed marker (ADR-020); `dispatchable`
    // is the can-this-build-invoke-it-now fact.
    let adapter_ready = rr["kinds"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>())
        .unwrap_or_default().iter().any(|k| reg.get(k).map(|a| a.enabled()).unwrap_or(false));
    let dispatchable = level == "executed" && adapter_ready;
    let dispatch_note = if level == "executed" && !dispatchable {
        Some("executed evidence was imported from an external isolated run; no enabled adapter in this build can dispatch new invocations")
    } else { None };
    json!({
        "id": r.get::<Uuid,_>("id"), "key": r.get::<String,_>("key"), "description": r.get::<String,_>("description"),
        "project": {"id": r.get::<Uuid,_>("project_id"), "name": r.get::<String,_>("project_name"), "trust_level": r.get::<String,_>("trust_level")},
        "project_version_id": r.get::<Uuid,_>("project_version_id"), "commit_sha": r.get::<String,_>("commit_sha"),
        "input_schema": r.get::<Value,_>("input_schema"), "output_schema": r.get::<Value,_>("output_schema"),
        "runtime_requirements": rr, "permissions": r.get::<Value,_>("permissions"),
        "execution_policy": r.get::<Value,_>("execution_policy"), "visibility": r.get::<String,_>("visibility"), "status": r.get::<String,_>("status"),
        // ADR-020: only `executed` (ran in an isolated runtime, with stored evidence) is shown as runnable.
        "evidence_level": level, "runnable": level == "executed",
        // A separate flag, never a replacement: `runnable` keeps meaning "executed evidence", this one only says
        // the handler ran here. No gate reads it as `executed`.
        "locally_proved": level == "locally_proved",
        "dispatchable": dispatchable, "dispatch_note": dispatch_note,
    })
}

pub async fn list_capabilities(st: S, Query(q): Query<HashMap<String, String>>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let org = auth::any_caller(&st, &m, &uri, &h, &body).await?.org();
    let key = q.get("key").cloned();
    let rows = sqlx::query(concat!(cap_select!(), " WHERE c.status='active' AND (c.org_id=$1 OR c.visibility='public') AND ($2::text IS NULL OR c.key=$2) ORDER BY c.key, c.created_at"))
        .bind(org).bind(key).fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!({"items": rows.iter().map(|r| cap_json(r, &st.runtimes)).collect::<Vec<_>>()})))
}

async fn visible_cap(st: &AppState, id: Uuid, org: Uuid) -> ApiResult<sqlx::postgres::PgRow> {
    sqlx::query(concat!(cap_select!(), " WHERE c.id=$1 AND (c.org_id=$2 OR c.visibility='public')"))
        .bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)
}

pub async fn get_capability(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let org = auth::any_caller(&st, &m, &uri, &h, &body).await?.org();
    let r = visible_cap(&st, id, org).await?;
    Ok(reply(StatusCode::OK, cap_json(&r, &st.runtimes)))
}

// ---------------------------------------------------------------- executions
async fn profiles(st: &AppState) -> ApiResult<Vec<Profile>> {
    let rows = sqlx::query("SELECT * FROM runtime_profiles ORDER BY name").fetch_all(&st.pool).await?;
    Ok(rows.iter().map(|r| Profile {
        id: r.get("id"), name: r.get("name"), adapter: r.get("adapter"), region: r.get("region"), gpu: r.get("gpu"),
        vram_mb: r.get::<i32, _>("vram_mb") as i64, memory_mb: r.get::<i32, _>("memory_mb") as i64,
        max_timeout_seconds: r.get::<i32, _>("max_timeout_seconds") as i64, network: r.get("network"),
        cost_micro_per_second: r.get("cost_micro_per_second"), enabled: r.get("enabled"),
    }).collect())
}

fn exec_json(r: &sqlx::postgres::PgRow) -> Value {
    json!({
        "execution_id": r.get::<Uuid,_>("id"), "capability_id": r.get::<Uuid,_>("capability_id"), "status": r.get::<String,_>("status"),
        "runtime": r.get::<Option<String>,_>("adapter"), "provider_execution_id": r.get::<Option<String>,_>("provider_execution_id"), "input": r.get::<Value,_>("input"), "timeout_seconds": r.get::<i32,_>("timeout_seconds"),
        "result": r.get::<Option<Value>,_>("result"), "error": r.get::<Option<Value>,_>("error"), "usage": r.get::<Option<Value>,_>("usage"),
        "estimated_cost_micro": r.get::<i64,_>("estimated_cost_micro"), "routing": r.get::<Value,_>("routing"),
        "created_at": r.get::<chrono::DateTime<chrono::Utc>,_>("created_at"), "updated_at": r.get::<chrono::DateTime<chrono::Utc>,_>("updated_at"),
        "note": "metered in sandbox micro-credits for routing only; nothing is posted to the ledger in this round",
    })
}

pub async fn create_execution(st: S, Path(cap_id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let b = jbody(&body)?;
    let cap = visible_cap(&st, cap_id, org).await?;
    if cap.get::<String, _>("status") != "active" { return Err(ApiError::conflict("CAPABILITY_RETIRED", "capability is retired")); }
    let input = b.get("input").cloned().unwrap_or(json!({}));
    let errs = manifest::validate_value(&cap.get::<Value, _>("input_schema"), &input);
    if !errs.is_empty() {
        return Err(ApiError::unprocessable("INPUT_SCHEMA_MISMATCH", errs.join("; ")));
    }
    let policy: Value = cap.get("execution_policy");
    let perms: Value = cap.get("permissions");
    let rt: Value = cap.get("runtime_requirements");
    // Defence in depth: the trust policy is re-checked at execution time, not only at analysis.
    let trust: String = cap.get("trust_level");
    let wrapped = json!({"capabilities": [{"permissions": perms}]});
    if let Some(i) = manifest::trust_issues(&wrapped, &trust).first() {
        return Err(ApiError::forbidden(if i.code.contains("secrets") { "POLICY_SECRETS_DENIED" } else { "POLICY_NETWORK_DENIED" }, i.message.clone()));
    }
    let max_t = policy["max_timeout_seconds"].as_i64().unwrap_or(60);
    let timeout = b.get("timeout_seconds").map(|v| v.as_i64().filter(|t| *t >= 1).ok_or_else(|| ApiError::bad("BAD_FIELD", "timeout_seconds must be a positive integer"))).transpose()?.unwrap_or(max_t);
    if timeout > max_t {
        return Err(ApiError::bad("TIMEOUT_ABOVE_POLICY", format!("timeout_seconds above the capability's max of {}", max_t)));
    }
    let mut budget = policy["max_cost_micro"].as_i64().unwrap_or(0);
    if let Some(v) = b.get("max_cost_micro") {
        budget = budget.min(v.as_i64().filter(|x| *x >= 0).ok_or_else(|| ApiError::bad("BAD_FIELD", "max_cost_micro must be a non-negative integer"))?);
    }
    if let Some(r) = sqlx::query("SELECT per_task_max_micro FROM budget_policies WHERE org_id=$1 AND agent_id IS NULL AND active ORDER BY created_at DESC LIMIT 1").bind(org).fetch_optional(&st.pool).await? {
        budget = budget.min(r.get::<i64, _>(0));
    }
    let req = Requirements {
        kinds: rt["kinds"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default(),
        gpu: rt["gpu"].as_bool().unwrap_or(false), vram_mb: rt["vram_mb"].as_i64().unwrap_or(0), memory_mb: rt["memory_mb"].as_i64().unwrap_or(0),
        region: b.get("region").and_then(|v| v.as_str()).map(String::from).unwrap_or_else(|| rt["region"].as_str().unwrap_or("any").to_string()),
        network: perms["network"].as_str().unwrap_or("none").to_string(), timeout_seconds: timeout, budget_micro: budget,
    };
    if req.region != "any" && rt["region"].as_str().map(|r| r != "any" && r != req.region).unwrap_or(false) {
        return Err(ApiError::bad("REGION_CONFLICT", "requested region conflicts with the capability's region requirement"));
    }
    let profs = profiles(&st).await?;
    let reg = &st.runtimes;
    let decision = runtime::route(&req, &profs, &|k| reg.get(k).map(|a| a.enabled()).unwrap_or(false));
    let key = idem_key(&h)?;
    let (atype, aid) = caller_actor(&caller);
    let mut tx = st.pool.begin().await?;
    if let Some((c, v)) = idem_begin(&mut tx, org, &key, "POST", uri.path(), &body).await? {
        tx.commit().await?;
        return Ok(reply(c, v));
    }
    if let Some(code) = decision.failure_code() {
        // Not stored under the key: a later retry is routed again (a runtime may have become available).
        let mut e = ApiError::new(if code == "BUDGET_EXCEEDED" { StatusCode::FORBIDDEN } else { StatusCode::SERVICE_UNAVAILABLE }, code,
            if code == "BUDGET_EXCEEDED" { "no suitable runtime fits the budget" } else { "no enabled runtime meets this capability's requirements; nothing was run" });
        e.detail = format!("{} | routing: {}", e.detail, decision.to_json());
        return Err(e);
    }
    let chosen = decision.chosen.clone().unwrap();
    // ADR-022: dispatching to GitHub Actions runs third-party code, so it requires `executed` evidence at
    // the current pin (imported trusted-runner evidence). Routing alone never widens trust.
    if chosen.profile.adapter == "github_actions" && cap.get::<String, _>("evidence_level") != "executed" {
        return Err(ApiError::conflict("EVIDENCE_REQUIRED", "dispatch on GitHub Actions requires `executed` evidence at the current pin; import trusted-runner evidence first"));
    }
    // ADR-044: the run gets its project's persistent workspace. The project comes from the capability's
    // own version row, never from the request body.
    // The manifest the capability came from, because `io` (and its declared outputs) is not a column: the version row
    // holds the manifest the analysis read, and the capability is found in it by key.
    let version = sqlx::query("SELECT pv.project_id, pv.manifest FROM capabilities c JOIN project_versions pv ON pv.id=c.project_version_id WHERE c.id=$1")
        .bind(cap_id).fetch_one(&st.pool).await?;
    let pid: Uuid = version.get(0);
    let manifest_json: Value = version.get(1);
    let io = manifest_json["capabilities"].as_array().and_then(|a| a.iter().find(|c| c["key"] == cap.get::<String, _>("key"))).map(|c| c["io"].clone()).unwrap_or(Value::Null);
    let eid = Uuid::new_v4();
    sqlx::query("INSERT INTO executions(id, org_id, capability_id, runtime_profile_id, adapter, idempotency_key, request_hash, input, timeout_seconds, status, estimated_cost_micro, routing) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued',$10,$11)")
        .bind(eid).bind(org).bind(cap_id).bind(chosen.profile.id).bind(&chosen.profile.adapter).bind(&key).bind(crate::canon::sha256_hex(&body))
        .bind(&input).bind(timeout as i32).bind(chosen.estimated_cost_micro).bind(decision.to_json()).execute(&mut *tx).await?;
    let adapter = reg.get(&chosen.profile.adapter).ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "RUNTIME_UNAVAILABLE", "adapter missing"))?;
    let job = JobSpec { execution_id: eid, capability_key: cap.get("key"), entrypoint: cap.get("entrypoint"), input: input.clone(), output_schema: cap.get("output_schema"), timeout_seconds: timeout, org_id: Some(org), project_id: Some(pid) };
    adapter.validate(&job).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?;
    st.runtimes.count_submit();
    let receipt = adapter.submit(job).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?;
    let res = schema_checked(&cap.get::<Value, _>("output_schema"), adapter.status(&receipt.provider_execution_id).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?);
    // 2026-12-10: the declared outputs are checked against the project workspace before this run can be recorded as
    // successful. The path is the one the runtime mounts (ADR-044), built from the org and project, never from the body.
    let ws = workspaces_root().join(org.to_string()).join(pid.to_string());
    let res = outputs_checked(&io, Some(&ws), res);
    let row = sqlx::query("UPDATE executions SET provider_execution_id=$2, status=$3, result=$4, error=$5, usage=$6 WHERE id=$1 RETURNING *")
        .bind(eid).bind(&receipt.provider_execution_id).bind(res.status.as_str()).bind(&res.output).bind(&res.error).bind(&res.usage).fetch_one(&mut *tx).await?;
    // ADR-044: record the workspace this run used (row created on the first run, bumped on every run).
    sqlx::query("INSERT INTO project_workspaces(project_id, org_id) VALUES ($1,$2) ON CONFLICT (project_id) DO UPDATE SET last_used_at=now(), run_count=project_workspaces.run_count+1")
        .bind(pid).bind(org).execute(&mut *tx).await?;
    db::audit(&mut tx, Some(org), atype, &aid, "execution.create", &eid.to_string(), json!({"capability_id": cap_id, "runtime": chosen.profile.name, "adapter": adapter.name(), "fallback_used": decision.fallback_used, "submit_status": receipt.status.as_str(), "status": res.status.as_str()})).await?;
    outbox(&mut tx, Some(org), "execution", &eid.to_string(), "execution.created", json!({"status": res.status.as_str()})).await?;
    let out = exec_json(&row);
    idem_finish(&mut tx, org, &key, StatusCode::CREATED, &out).await?;
    tx.commit().await?;
    // ADR-045: the outcome is recorded for the daily digest, not pushed as its own message.
    crate::notify::record_event(&st.pool, Some(org), "execution", &eid.to_string(), res.status.as_str()).await;
    Ok(reply(StatusCode::CREATED, out))
}

/// The files a run declared it would produce, minus the ones that are not there. `declared` is `io.outputs` from
/// the manifest; `root` is the project's workspace, the only path a run may write. A path that resolves outside the
/// root is reported as missing rather than followed: the manifest is validated before it is stored, so reaching that
/// branch means something is wrong and reading outside the workspace is not the way to find out what.
pub fn missing_outputs(declared: &Value, root: &std::path::Path) -> Vec<String> {
    let mut missing = Vec::new();
    let items = match declared.as_array() { Some(a) => a, None => return missing };
    for item in items {
        let rel = item["path"].as_str().unwrap_or("");
        if rel.is_empty() { continue; }
        let candidate = root.join(rel);
        let ok = candidate.canonicalize().ok().map(|c| c.starts_with(root) && c.is_file() && c.metadata().map(|m| m.len() > 0).unwrap_or(false)).unwrap_or(false);
        if !ok { missing.push(rel.to_string()); }
    }
    missing
}

/// 2026-12-10: a capability that declares outputs may not be recorded as successful unless every one of them is
/// there and non-empty. A missing file turns the run into `failed` with `missing_outputs`, never a success with
/// nothing behind it - a row that says "succeeded" while the workspace is empty is a lie everything above it builds on.
pub fn outputs_checked(io: &Value, root: Option<&std::path::Path>, mut res: runtime::RuntimeResult) -> runtime::RuntimeResult {
    if res.status != RunStatus::Succeeded { return res; }
    let declared = &io["outputs"];
    let empty = declared.as_array().map(|a| a.is_empty()).unwrap_or(true);
    if empty { return res; } // nothing declared: the schema check above is the whole contract
    let missing = match root {
        Some(r) => missing_outputs(declared, r),
        // Declared but unverifiable is not success either: no workspace means the core cannot see what the run wrote.
        None => declared.as_array().map(|a| a.iter().filter_map(|i| i["path"].as_str().map(str::to_string)).collect()).unwrap_or_default(),
    };
    if !missing.is_empty() {
        res.status = RunStatus::Failed;
        res.output = None;
        res.error = Some(json!({"code": "missing_outputs", "message": format!("the run declared {} output(s) and {} is/are missing or empty", declared.as_array().map(|a| a.len()).unwrap_or(0), missing.join(", ")), "missing": missing}));
    }
    res
}

/// ADR-022 honesty gate: a succeeded result is stored only when it matches the capability's output
/// schema. A mismatch fails the execution with OUTPUT_SCHEMA_MISMATCH instead of persisting a
/// wrong-shaped result. (The mock runtime already self-validates; this covers external adapters.)
fn schema_checked(schema: &Value, mut res: runtime::RuntimeResult) -> runtime::RuntimeResult {
    if res.status == RunStatus::Succeeded {
        if let Some(out) = &res.output {
            let errs = manifest::validate_value(schema, out);
            if !errs.is_empty() {
                res.status = RunStatus::Failed;
                res.output = None;
                res.error = Some(json!({"code": "OUTPUT_SCHEMA_MISMATCH", "message": errs.join("; ")}));
            }
        }
    }
    res
}

/// ADR-023: produce a DRAFT manifest for a registered GitHub project by dispatching the static
/// analyzer on an ephemeral runner. The core never fetches source; the repo and pin come from the
/// registered project row (never from the request body), and the draft is what the core read from
/// the run log of its own dispatch. NOTHING is stored and no trust moves: the draft must be
/// submitted as `manifest` to /v1/projects/{id}/analyze to pass the existing validation.
pub async fn analyze_dispatch(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let p = sqlx::query("SELECT * FROM projects WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let owner: String = p.get::<Option<String>, _>("repo_owner").filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::unprocessable("NOT_A_GITHUB_PROJECT", "analysis dispatch needs a GitHub-registered project"))?;
    let name: String = p.get::<Option<String>, _>("repo_name").filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::unprocessable("NOT_A_GITHUB_PROJECT", "analysis dispatch needs a GitHub-registered project"))?;
    let sha: String = p.get("commit_sha");
    let adapter = st.runtimes.get("github_actions").filter(|a| a.enabled())
        .ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "RUNTIME_UNAVAILABLE", "analysis dispatch needs the ADR-022 adapter (NEXUS_ACTIONS_DISPATCH=1); supply a manifest inline instead"))?;
    // ADR-028: one in-flight analysis per project+pin. A concurrent request attaches to the running
    // provider job instead of dispatching a second run (the submit is inside the lock so two racers
    // cannot both dispatch). A stale entry (the adapter forgot the job) is dropped and resubmitted.
    let mut pid = {
        let mut inflight = st.analysis_inflight.lock().await;
        match inflight.get(&id) {
            Some((s, p)) if *s == sha => p.clone(),
            _ => {
                let job = JobSpec { execution_id: Uuid::new_v4(), capability_key: "analysis.dispatch".to_string(), entrypoint: json!({"kind": "analysis"}),
                    input: json!({"repo_owner": owner.clone(), "repo_name": name.clone(), "pinned_sha": sha.clone()}), output_schema: json!({}), timeout_seconds: 300, org_id: None, project_id: None };
                adapter.validate(&job).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?;
                st.runtimes.count_submit();
                let receipt = adapter.submit(job).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?;
                inflight.insert(id, (sha.clone(), receipt.provider_execution_id.clone()));
                receipt.provider_execution_id
            }
        }
    };
    // Bounded synchronous wait; the analysis run is short (API reads only, no build).
    let mut res = match adapter.status(&pid).await {
        Ok(r) => r,
        Err(runtime::RuntimeError::NotFound) => {
            // Stale in-flight entry: the adapter no longer knows this job. Drop it and dispatch fresh.
            st.analysis_inflight.lock().await.remove(&id);
            let job = JobSpec { execution_id: Uuid::new_v4(), capability_key: "analysis.dispatch".to_string(), entrypoint: json!({"kind": "analysis"}),
                input: json!({"repo_owner": owner.clone(), "repo_name": name.clone(), "pinned_sha": sha.clone()}), output_schema: json!({}), timeout_seconds: 300, org_id: None, project_id: None };
            adapter.validate(&job).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?;
            st.runtimes.count_submit();
            let receipt = adapter.submit(job).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?;
            pid = receipt.provider_execution_id.clone();
            st.analysis_inflight.lock().await.insert(id, (sha.clone(), pid.clone()));
            adapter.status(&pid).await.map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, e.code(), e.message()))?
        }
        Err(e) => return Err(ApiError::new(StatusCode::BAD_GATEWAY, e.code(), e.message())),
    };
    for _ in 0..27 {
        if res.status.terminal() { break; }
        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        res = adapter.status(&pid).await.map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, e.code(), e.message()))?;
    }
    if res.status.terminal() {
        let mut inflight = st.analysis_inflight.lock().await;
        if matches!(inflight.get(&id), Some((s, p)) if *s == sha && *p == pid) {
            inflight.remove(&id);
        }
    }
    let run_url = res.usage["run_url"].as_str().unwrap_or_default().to_string();
    match res.status {
        RunStatus::Succeeded => {
            let out = res.output.unwrap_or(Value::Null);
            // ADR-023 addendum: the analyzer's "nothing callable to wrap" verdict is an OUTCOME, not a crash.
            // It arrives as a green run carrying {no_manifest:true, reason}; report the verdict so the daily
            // list can say why a candidate produced no card instead of showing ANALYSIS_RUN_FAILED.
            if let Some(reason) = no_manifest_reason(&out) {
                return Ok(reply(StatusCode::OK, json!({
                    "project_id": id, "provider_execution_id": pid, "run_url": run_url,
                    "draft_manifest": Value::Null,
                    "verdict": { "kind": "no_manifest", "reason": reason },
                    "note": "the static analyzer found nothing callable to wrap (see verdict.reason). Nothing was stored, no trust moved, and there is no draft manifest to submit.",
                })));
            }
            Ok(reply(StatusCode::OK, json!({
                "project_id": id, "provider_execution_id": pid, "run_url": run_url,
                "draft_manifest": out,
                "note": "DRAFT from the static analyzer (no install/build/run of the target). Nothing was stored and no trust moved: submit it as `manifest` to POST /v1/projects/{id}/analyze for the existing validation.",
            })))
        }
        RunStatus::Failed => Err(ApiError::new(StatusCode::BAD_GATEWAY, "ANALYSIS_RUN_FAILED", format!("analysis run failed: {} ({})", res.error.unwrap_or(Value::Null), run_url))),
        _ => Err(ApiError::new(StatusCode::GATEWAY_TIMEOUT, "ANALYSIS_TIMEOUT", format!("analysis run did not finish within the wait window ({})", run_url))),
    }
}

async fn refresh(st: &AppState, r: sqlx::postgres::PgRow) -> ApiResult<sqlx::postgres::PgRow> {
    let status: String = r.get("status");
    if matches!(status.as_str(), "succeeded" | "failed" | "cancelled") { return Ok(r); }
    let (Some(a), Some(pid)) = (r.get::<Option<String>, _>("adapter"), r.get::<Option<String>, _>("provider_execution_id")) else { return Ok(r) };
    let Some(ad) = st.runtimes.get(&a) else { return Ok(r) };
    let id: Uuid = r.get("id");
    // ADR-022: wall-clock timeout enforcement. A provider job that outlives timeout_seconds is asked to
    // cancel at the provider and failed here, never left running silently. Best-effort cancel: the
    // failure stands even when the provider cannot be reached.
    let created: chrono::DateTime<chrono::Utc> = r.get("created_at");
    let limit: i64 = r.get::<i32, _>("timeout_seconds") as i64;
    if (chrono::Utc::now() - created).num_seconds() > limit {
        let _ = ad.cancel(&pid).await;
        return Ok(sqlx::query("UPDATE executions SET status='failed', error=$2 WHERE id=$1 RETURNING *")
            .bind(id).bind(json!({"code": "RUN_TIMEOUT", "message": format!("execution exceeded its timeout of {}s; the provider job was asked to cancel", limit)})).fetch_one(&st.pool).await?);
    }
    match ad.status(&pid).await {
        Ok(res) if res.status.as_str() != status => {
            let schema: Option<Value> = sqlx::query("SELECT output_schema FROM capabilities WHERE id=$1").bind(r.get::<Uuid, _>("capability_id")).fetch_optional(&st.pool).await?.map(|row| row.get(0));
            let res = match &schema { Some(s) => schema_checked(s, res), None => res };
            Ok(sqlx::query("UPDATE executions SET status=$2, result=$3, error=$4, usage=$5 WHERE id=$1 RETURNING *")
            .bind(id).bind(res.status.as_str()).bind(&res.output).bind(&res.error).bind(&res.usage).fetch_one(&st.pool).await?)
        }
        Ok(_) => Ok(r),
        // Mock jobs live in memory; after a restart the job is gone, so fail it safely instead of guessing.
        Err(runtime::RuntimeError::NotFound) => Ok(sqlx::query("UPDATE executions SET status='failed', error=$2 WHERE id=$1 RETURNING *")
            .bind(id).bind(json!({"code": "RUNTIME_JOB_LOST", "message": "the runtime no longer knows this job (mock runtime restarted)"})).fetch_one(&st.pool).await?),
        Err(_) => Ok(r),
    }
}

pub async fn get_execution(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let org = auth::any_caller(&st, &m, &uri, &h, &body).await?.org();
    let r = sqlx::query("SELECT * FROM executions WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let r = refresh(&st, r).await?;
    Ok(reply(StatusCode::OK, exec_json(&r)))
}

pub async fn cancel_execution(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let (atype, aid) = caller_actor(&caller);
    let r = sqlx::query("SELECT * FROM executions WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let r = refresh(&st, r).await?;
    idem_tx!(st, org, h, uri, body, |tx| {
        let status: String = r.get("status");
        if RunStatus::Succeeded.as_str() == status || status == "failed" || status == "cancelled" {
            return Err(ApiError::conflict("EXECUTION_FINISHED", format!("execution already {}", status)));
        }
        let a: String = r.get::<Option<String>, _>("adapter").unwrap_or_default();
        let pid: String = r.get::<Option<String>, _>("provider_execution_id").unwrap_or_default();
        let ad = st.runtimes.get(&a).ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "RUNTIME_UNAVAILABLE", "adapter missing"))?;
        ad.cancel(&pid).await.map_err(|e| ApiError::conflict(e.code(), e.message()))?;
        let row = sqlx::query("UPDATE executions SET status='cancelled' WHERE id=$1 RETURNING *").bind(id).fetch_one(&mut *tx).await?;
        db::audit(&mut tx, Some(org), atype, &aid, "execution.cancel", &id.to_string(), json!({})).await?;
        outbox(&mut tx, Some(org), "execution", &id.to_string(), "execution.cancelled", json!({})).await?;
        (StatusCode::OK, exec_json(&row))
    })
}

// ---------------------------------------------------------------- webhook
/// Push webhook (GitHub-style HMAC). Records `project.push_received` for every project registered for that
/// repository; the new commit still has to be analysed explicitly. No fetch, no build, no execution.
pub async fn github_webhook(st: S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let Some(secret) = st.webhook_secret.as_ref() else {
        return Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "WEBHOOK_NOT_CONFIGURED", "set NEXUS_GITHUB_WEBHOOK_SECRET to enable the webhook"));
    };
    let sig = h.get("x-hub-signature-256").and_then(|v| v.to_str().ok()).unwrap_or("");
    if !crate::webhook::verify_signature(secret.as_bytes(), &body, sig) {
        return Err(ApiError::unauth("WEBHOOK_SIGNATURE_INVALID", "X-Hub-Signature-256 does not match the body"));
    }
    let b = jbody(&body)?;
    let repo = b["repository"]["full_name"].as_str().unwrap_or("").to_string();
    let after = b["after"].as_str().unwrap_or("").to_string();
    if !manifest::valid_sha(&after) {
        return Err(ApiError::unprocessable("INVALID_COMMIT_SHA", "`after` must be a 40-character commit id"));
    }
    let mut tx = st.pool.begin().await?;
    let rows = sqlx::query("SELECT id, org_id FROM projects WHERE source_kind='github' AND repo=$1").bind(&repo).fetch_all(&mut *tx).await?;
    for r in &rows {
        let pid: Uuid = r.get("id");
        outbox(&mut tx, Some(r.get("org_id")), "project", &pid.to_string(), "project.push_received", json!({"commit_sha": after, "note": "not fetched or analysed automatically"})).await?;
    }
    tx.commit().await?;
    Ok(reply(StatusCode::ACCEPTED, json!({"received": true, "matched_projects": rows.len()})))
}

/// ADR-023 addendum: a legitimate "no wrappable entry point" verdict from the analyzer carries
/// `no_manifest: true` plus a human reason. Returns the reason so the caller reports a verdict
/// instead of a failure; `None` means the payload is a normal draft manifest (or anything else).
fn no_manifest_reason(out: &Value) -> Option<String> {
    if out.get("no_manifest").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    Some(
        out.get("reason")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("no wrappable entry point detected")
            .to_string(),
    )
}

#[cfg(test)]
mod no_manifest_tests {
    use super::no_manifest_reason;
    use serde_json::{json, Value};

    #[test]
    fn a_verdict_is_an_outcome_not_a_failure() {
        assert_eq!(
            no_manifest_reason(&json!({"no_manifest": true, "reason": "not_wrappable: GUI toolkit dependency"})).as_deref(),
            Some("not_wrappable: GUI toolkit dependency")
        );
        assert_eq!(
            no_manifest_reason(&json!({"no_manifest": true})).as_deref(),
            Some("no wrappable entry point detected")
        );
        assert_eq!(no_manifest_reason(&json!({"no_manifest": true, "reason": ""})).as_deref(), Some("no wrappable entry point detected"));
    }

    #[test]
    fn a_draft_manifest_is_not_a_verdict() {
        assert_eq!(no_manifest_reason(&json!({"manifest_version": "1", "capabilities": []})), None);
        assert_eq!(no_manifest_reason(&json!({"no_manifest": false, "reason": "x"})), None);
        assert_eq!(no_manifest_reason(&Value::Null), None);
    }
}

// ---------------------------------------------------------------- ADR-044: project workspaces

/// The persistent per-project tree. Same env var as the container runtime (ADR-044); the two roots are
/// checked against each other at boot by the runtime, and the runner re-checks the exact path per run.
fn workspaces_root() -> std::path::PathBuf {
    std::env::var("NEXUS_SANDBOX_WORKSPACES").map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../sandbox/workspaces"))
}

fn workspace_quota_mb() -> i64 {
    std::env::var("NEXUS_WORKSPACE_QUOTA_MB").ok().and_then(|v| v.parse::<i64>().ok()).filter(|n| (1..=10240).contains(n)).unwrap_or(256)
}

fn dir_bytes(path: &std::path::Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(p) = stack.pop() {
        if let Ok(rd) = std::fs::read_dir(&p) {
            for e in rd.flatten() {
                match e.file_type() {
                    Ok(t) if t.is_dir() => stack.push(e.path()),
                    Ok(_) => { if let Ok(m) = e.metadata() { total = total.saturating_add(m.len()); } }
                    Err(_) => {}
                }
            }
        }
    }
    total
}

async fn owned_project(st: &AppState, id: Uuid, org: Uuid) -> ApiResult<()> {
    sqlx::query("SELECT 1 FROM projects WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?
        .map(|_| ()).ok_or_else(ApiError::not_found)
}

/// Metadata only: the size on disk, the quota and when the workspace was last used. No file contents.
pub async fn get_workspace(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let org = auth::any_caller(&st, &m, &uri, &h, &body).await?.org();
    owned_project(&st, id, org).await?;
    let row = sqlx::query("SELECT quota_mb, created_at, last_used_at, run_count, reset_at FROM project_workspaces WHERE project_id=$1 AND org_id=$2")
        .bind(id).bind(org).fetch_optional(&st.pool).await?;
    let path = workspaces_root().join(org.to_string()).join(id.to_string());
    let used = dir_bytes(&path);
    let quota = row.as_ref().map(|r| r.get::<i32, _>("quota_mb")).unwrap_or(workspace_quota_mb() as i32);
    Ok(reply(StatusCode::OK, json!({
        "project_id": id,
        "path": path.display().to_string(),
        "exists": path.is_dir(),
        "bytes": used,
        "quota_mb": quota,
        "over_quota": used > (quota as u64) * 1024 * 1024,
        "run_count": row.as_ref().map(|r| r.get::<i64, _>("run_count")).unwrap_or(0),
        "created_at": row.as_ref().map(|r| r.get::<chrono::DateTime<chrono::Utc>, _>("created_at")),
        "last_used_at": row.as_ref().map(|r| r.get::<chrono::DateTime<chrono::Utc>, _>("last_used_at")),
        "reset_at": row.as_ref().and_then(|r| r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("reset_at")),
    })))
}

/// Destructive and explicit: the project's workspace is deleted and its row marked reset. The path is
/// recomputed from the caller's org and the project id, never taken from the request.
pub async fn reset_workspace(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    owned_project(&st, id, org).await?;
    let path = workspaces_root().join(org.to_string()).join(id.to_string());
    let before = dir_bytes(&path);
    if path.is_dir() {
        std::fs::remove_dir_all(&path).map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "WORKSPACE_RESET_FAILED", format!("could not delete {}: {}", path.display(), e)))?;
    }
    let (atype, aid) = caller_actor(&caller);
    let mut tx = st.pool.begin().await?;
    sqlx::query("INSERT INTO project_workspaces(project_id, org_id, reset_at) VALUES ($1,$2,now()) ON CONFLICT (project_id) DO UPDATE SET reset_at=now()")
        .bind(id).bind(org).execute(&mut *tx).await?;
    db::audit(&mut tx, Some(org), atype, &aid, "workspace.reset", &id.to_string(), json!({"bytes_freed": before})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::OK, json!({"project_id": id, "reset": true, "bytes_freed": before})))
}

/// The cleanup policy in one endpoint: a workspace unused for `ttl_days` is deleted and its row removed.
/// Nothing sweeps on a timer; the operator calls this, and every removal is audited.
pub async fn sweep_workspaces(st: S, _m: Method, _uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "capabilities:write").await?;
    let b = if body.is_empty() { json!({}) } else { jbody(&body)? };
    let ttl = b.get("ttl_days").and_then(|v| v.as_i64()).unwrap_or(30);
    if !(1..=3650).contains(&ttl) {
        return Err(ApiError::bad("BAD_FIELD", "ttl_days must be between 1 and 3650"));
    }
    let rows = sqlx::query("SELECT project_id, org_id FROM project_workspaces WHERE last_used_at < now() - make_interval(days => $1::int)")
        .bind(ttl as i32).fetch_all(&st.pool).await?;
    let mut removed: Vec<(Uuid, Uuid, u64)> = Vec::new();
    for r in &rows {
        let pid: Uuid = r.get("project_id");
        let org: Uuid = r.get("org_id");
        let path = workspaces_root().join(org.to_string()).join(pid.to_string());
        let sz = dir_bytes(&path);
        if path.is_dir() && std::fs::remove_dir_all(&path).is_ok() {
            removed.push((pid, org, sz));
        }
    }
    let mut tx = st.pool.begin().await?;
    for (pid, org, sz) in &removed {
        sqlx::query("DELETE FROM project_workspaces WHERE project_id=$1").bind(pid).execute(&mut *tx).await?;
        db::audit(&mut tx, Some(*org), "system", "sandbox-root", "workspace.swept", &pid.to_string(), json!({"bytes": sz, "ttl_days": ttl})).await?;
    }
    tx.commit().await?;
    let freed: u64 = removed.iter().map(|(_, _, s)| *s).sum();
    Ok(reply(StatusCode::OK, json!({
        "ttl_days": ttl,
        "removed": removed.iter().map(|(p, o, s)| json!({"project_id": p, "org_id": o, "bytes": s})).collect::<Vec<_>>(),
        "bytes_freed": freed,
    })))
}

/// `locally_proved` (owner decision 2026-12-07): the capability's own built-in handler runs HERE, through the
/// core's mock runtime, and the core stores what it saw. It is not `executed` and never becomes it: `executed`
/// keeps meaning "ran in an isolated runtime, with evidence a trusted runner signed", and every gate that asks
/// for `executed` keeps asking for it. This level only lets the local job surface answer a goal on this machine.
pub async fn local_proof(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let b = jbody(&body).unwrap_or_else(|_| json!({}));
    let cap = visible_cap(&st, id, org).await?;
    if cap.get::<String, _>("status") != "active" { return Err(ApiError::conflict("CAPABILITY_RETIRED", "capability is retired")); }
    let entry: Value = cap.get("entrypoint");
    // Two kinds of built-in handler can be proved here: `mock` (pure, no socket) and `local` (a real HTTPS GET
    // that touches something outside). A project entrypoint can be neither: nothing third-party runs here.
    let kind = entry["kind"].as_str().unwrap_or("");
    let allowed: &[&str] = match kind {
        "mock" => &crate::manifest::MOCK_HANDLERS[..],
        "local" => &crate::manifest::LOCAL_HANDLERS[..],
        _ => return Err(ApiError::unprocessable("NOT_A_LOCAL_HANDLER",
            "locally_proved covers a built-in handler only (mock or local): nothing third-party runs on this machine")),
    };
    let handler = entry["handler"].as_str().unwrap_or("").to_string();
    if !allowed.contains(&handler.as_str()) {
        return Err(ApiError::unprocessable("NOT_A_LOCAL_HANDLER", format!("unknown {} handler `{}`", kind, handler)));
    }
    let script_path = b.get("script_path").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if !script_path.starts_with("scripts/") || script_path.contains("..") {
        return Err(ApiError::unprocessable("SCRIPT_PATH_REQUIRED",
            "script_path must name the script that asked for the proof, under scripts/"));
    }
    let input = b.get("input").cloned().unwrap_or_else(|| json!({}));
    let errs = crate::manifest::validate_value(&cap.get::<Value, _>("input_schema"), &input);
    if !errs.is_empty() { return Err(ApiError::unprocessable("INPUT_SCHEMA_MISMATCH", errs.join("; "))); }

    // Run it now, through the same registry the job surface uses: the proof is what this core saw, not a claim.
    use crate::runtime::RuntimeAdapter as _;
    let mock: Box<dyn crate::runtime::RuntimeAdapter> = if kind == "local" {
        Box::new(crate::runtime::LocalRuntime::default())
    } else {
        Box::new(crate::runtime::MockRuntime::default())
    };
    let mock = mock.as_ref();
    let eid = Uuid::new_v4();
    let spec = crate::runtime::JobSpec {
        execution_id: eid, capability_key: cap.get("key"), entrypoint: entry.clone(), input: input.clone(),
        output_schema: cap.get("output_schema"), timeout_seconds: 60, org_id: Some(org), project_id: None,
    };
    let receipt = mock.submit(spec).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?;
    let res = schema_checked(&cap.get::<Value, _>("output_schema"),
        mock.status(&receipt.provider_execution_id).await.map_err(|e| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.code(), e.message()))?);
    if res.status != crate::runtime::RunStatus::Succeeded {
        return Err(ApiError::unprocessable("LOCAL_PROOF_FAILED", format!(
            "the handler did not succeed on this machine: {}", res.error.map(|e| e.to_string()).unwrap_or_default())));
    }
    let output = res.output.clone().unwrap_or(Value::Null);
    let artifact = crate::canon::sha256_hex(&serde_json::to_vec(&output).unwrap_or_default());
    let details = json!({
        "script_path": script_path, "core_version": env!("CARGO_PKG_VERSION"),
        "proved_at": chrono::Utc::now().to_rfc3339(), "handler": handler,
        "input": input, "output": output, "output_sha256": artifact, "runtime": kind,
        "note": "proved on this machine, not executed in an isolated runtime",
    });
    let (atype, aid) = caller_actor(&caller);
    let mut tx = st.pool.begin().await?;
    sqlx::query("INSERT INTO executions(id, org_id, capability_id, adapter, provider_execution_id, idempotency_key, request_hash, input, timeout_seconds, status, result, estimated_cost_micro, routing) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,60,'succeeded',$9,0,$10)")
        .bind(eid).bind(org).bind(id).bind(kind).bind(&receipt.provider_execution_id)
        .bind(format!("local-proof:{}", eid)).bind(&artifact).bind(&input).bind(&output)
        .bind(json!({"local_proof": true, "runtime": kind})).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO capability_evidence(capability_id, org_id, level, kind, execution_id, artifact_sha256, details, recorded_by) VALUES ($1,$2,'locally_proved','local_proof',$3,$4,$5,$6)")
        .bind(id).bind(org).bind(eid).bind(&artifact).bind(&details).bind("local-run").execute(&mut *tx).await?;
    sqlx::query("UPDATE capabilities SET evidence_level='locally_proved' WHERE id=$1 AND evidence_rank(evidence_level) < evidence_rank('locally_proved')")
        .bind(id).execute(&mut *tx).await?;
    db::audit(&mut tx, Some(org), atype, &aid, "capability.locally_proved", &id.to_string(), details.clone()).await?;
    outbox(&mut tx, Some(org), "capability", &id.to_string(), "capability.locally_proved", json!({"level": "locally_proved"})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::CREATED, json!({
        "capability_id": id, "level": "locally_proved", "execution_id": eid, "details": details,
        "note": "proved on this machine; this is not `executed` evidence and no gate treats it as such",
    })))
}

#[cfg(test)]
mod outputs_tests {
    use super::*;

    #[test]
    fn a_declared_output_that_is_missing_or_empty_fails_the_run() {
        let dir = std::env::temp_dir().join(format!("nexus-out-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("out")).unwrap();
        std::fs::write(dir.join("out/report.json"), b"{\"ok\":true}").unwrap();
        std::fs::write(dir.join("empty.txt"), b"").unwrap();
        let root = dir.canonicalize().unwrap();
        let io = serde_json::json!({"outputs": [{"path": "out/report.json", "kind": "json"}]});

        let ok = runtime::RuntimeResult { status: RunStatus::Succeeded, output: Some(serde_json::json!({"ok": true})), error: None, usage: serde_json::json!({}) };
        let kept = outputs_checked(&io, Some(&root), ok.clone());
        assert_eq!(kept.status, RunStatus::Succeeded, "a present, non-empty output must not be touched");

        // the case that makes the check move: the file is gone, so the run is not a success any more
        let two = serde_json::json!({"outputs": [{"path": "out/report.json", "kind": "json"}, {"path": "empty.txt", "kind": "text"}]});
        let failed = outputs_checked(&two, Some(&root), ok.clone());
        assert_eq!(failed.status, RunStatus::Failed);
        assert_eq!(failed.error.as_ref().unwrap()["code"], serde_json::json!("missing_outputs"));
        assert_eq!(failed.error.as_ref().unwrap()["missing"], serde_json::json!(["empty.txt"]), "an empty file is not an output");

        let gone = serde_json::json!({"outputs": [{"path": "out/never-written.json", "kind": "json"}]});
        assert_eq!(outputs_checked(&gone, Some(&root), ok.clone()).status, RunStatus::Failed);

        // declared but unverifiable is not success either
        assert_eq!(outputs_checked(&gone, None, ok.clone()).status, RunStatus::Failed);

        // a path that escapes the workspace is reported missing, never followed
        let escape = serde_json::json!({"outputs": [{"path": "../outside.txt", "kind": "text"}]});
        assert_eq!(outputs_checked(&escape, Some(&root), ok.clone()).status, RunStatus::Failed);

        // nothing declared: the schema check is the whole contract, so the run stands
        let none = serde_json::json!({});
        assert_eq!(outputs_checked(&none, Some(&root), ok).status, RunStatus::Succeeded);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
