//! v0.2 GitHub Project Registry (ADR-019) and capability evidence levels (ADR-020).
//! Registering or re-resolving a project reads repository METADATA through the `GitHubClient` trait (a local fake
//! in every test) and queues an analysis job row. It never clones, never fetches source and never submits anything
//! to a runtime.
use crate::auth;
use crate::db::{self, idem_begin, idem_finish, idem_key};
use crate::error::{ApiError, ApiResult};
use crate::github::{self, GhError};
use crate::manifest;
use crate::registry::{idem_tx, jbody, reply, s, S};
use axum::body::Bytes;
use axum::extract::Path;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

fn gh_err(e: GhError) -> ApiError {
    let (code, msg) = (e.code(), e.message());
    match e {
        GhError::NotFound => ApiError::unprocessable("REPO_NOT_FOUND", "repository not found or not public"),
        GhError::BranchNotFound => ApiError::unprocessable("BRANCH_NOT_FOUND", "branch not found in the repository"),
        GhError::Unavailable(_) => ApiError::new(StatusCode::SERVICE_UNAVAILABLE, code, format!("GitHub metadata lookup failed ({}); nothing was stored", msg)),
        GhError::BadResponse(_) => ApiError::new(StatusCode::BAD_GATEWAY, code, format!("unusable GitHub answer ({}); nothing was stored", msg)),
    }
}

fn default_name(owner: &str, repo: &str) -> String {
    let raw = format!("{}-{}", owner, repo).to_lowercase();
    let mut n: String = raw.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' { c } else { '-' }).collect();
    while n.starts_with(|c: char| !c.is_ascii_alphanumeric()) { n.remove(0); }
    n.truncate(63);
    if n.len() < 2 { n = format!("gh-{}", n); }
    n
}

async fn outbox(tx: &mut db::Tx<'_>, org: Uuid, agg_type: &str, agg_id: &str, event: &str, payload: Value) -> ApiResult<()> {
    sqlx::query("INSERT INTO outbox_events(org_id, aggregate_type, aggregate_id, event_type, payload) VALUES ($1,$2,$3,$4,$5)")
        .bind(org).bind(agg_type).bind(agg_id).bind(event).bind(payload).execute(&mut **tx).await?;
    Ok(())
}

/// Insert the version for (project, sha) unless it already exists, and queue one analysis job for it.
/// Returns (version_id, created, job_id, job_created, job_status read back from the DB).
async fn record_version(tx: &mut db::Tx<'_>, org: Uuid, project: Uuid, sha: &str, branch: &str, reason: &str) -> ApiResult<(Uuid, bool, Uuid, bool, String)> {
    let ins = sqlx::query("INSERT INTO project_versions(project_id, commit_sha, resolved_ref, resolved_at) VALUES ($1,$2,$3,now()) ON CONFLICT (project_id, commit_sha) DO NOTHING RETURNING id")
        .bind(project).bind(sha).bind(format!("refs/heads/{}", branch)).fetch_optional(&mut **tx).await?;
    let (vid, created) = match ins {
        Some(r) => (r.get::<Uuid, _>("id"), true),
        None => (sqlx::query("SELECT id FROM project_versions WHERE project_id=$1 AND commit_sha=$2").bind(project).bind(sha).fetch_one(&mut **tx).await?.get("id"), false),
    };
    let job = sqlx::query("INSERT INTO analysis_jobs(org_id, project_id, project_version_id, reason) VALUES ($1,$2,$3,$4) ON CONFLICT (project_version_id, kind) DO NOTHING RETURNING id")
        .bind(org).bind(project).bind(vid).bind(reason).fetch_optional(&mut **tx).await?;
    let (jid, jcreated) = match job {
        Some(r) => (r.get::<Uuid, _>("id"), true),
        None => (sqlx::query("SELECT id FROM analysis_jobs WHERE project_version_id=$1 AND kind='static_analysis'").bind(vid).fetch_one(&mut **tx).await?.get("id"), false),
    };
    if jcreated {
        outbox(tx, org, "analysis_job", &jid.to_string(), "analysis.requested", json!({"project_id": project, "version_id": vid, "commit_sha": sha, "reason": reason})).await?;
    }
    let jstatus: String = sqlx::query("SELECT status FROM analysis_jobs WHERE id=$1").bind(jid).fetch_one(&mut **tx).await?.get("status");
    Ok((vid, created, jid, jcreated, jstatus))
}

pub async fn register_github(st: S, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let b = jbody(&body)?;
    for k in ["org_id", "tenant_id", "tenant", "organization_id"] {
        if b.get(k).is_some() { return Err(ApiError::bad("TENANT_PARAM_REJECTED", "the tenant comes from your credentials, never from the request")); }
    }
    let provider = s(&b, "provider")?;
    if provider != "github" { return Err(ApiError::unprocessable("PROVIDER_NOT_SUPPORTED", "provider must be `github` in v0.2")); }
    // `visibility` is how this project is listed, not how the repository is hosted. A public repository without a
    // permissive licence cannot be listed publicly (LICENSE_NOT_PUBLISHABLE at analysis), but it must still be
    // registerable: its capabilities stay visible to this org only and never enter the public catalogue.
    let visibility = s(&b, "visibility")?;
    if visibility != "public" && visibility != "private" {
        return Err(ApiError::bad("BAD_FIELD", "visibility must be public or private"));
    }
    let listed = visibility == "public";
    let owner = s(&b, "owner")?;
    let repo = s(&b, "repository")?;
    if !github::valid_owner(&owner) || !github::valid_repo(&repo) {
        return Err(ApiError::bad("BAD_FIELD", "owner/repository do not match GitHub naming rules"));
    }
    let branch_in = b.get("branch").and_then(|v| v.as_str()).map(String::from);
    if let Some(br) = &branch_in { if !github::valid_branch(br) { return Err(ApiError::bad("BAD_FIELD", "branch is not a valid branch name")); } }
    let name = match b.get("name").and_then(|v| v.as_str()) { Some(n) => n.to_string(), None => default_name(&owner, &repo) };
    // Metadata only. The SHA is resolved now and stored; later reads never move with the branch.
    let info = st.github.repo(&owner, &repo).await.map_err(gh_err)?;
    if info.private { return Err(ApiError::unprocessable("REPO_NOT_PUBLIC", "the repository is private; v0.2 registers public repositories only")); }
    let branch = branch_in.unwrap_or_else(|| info.default_branch.clone());
    let sha = st.github.resolve_branch(&owner, &repo, &branch).await.map_err(gh_err)?;
    if !manifest::valid_sha(&sha) { return Err(gh_err(GhError::BadResponse("bad sha".into()))); }
    let mode = st.github.mode();
    let actor = match &caller { auth::Caller::Agent(a) => ("agent", a.agent_id.to_string()), auth::Caller::Org(o) => ("human", format!("org:{}", o)) };
    idem_tx!(st, org, h, uri, body, |tx| {
        let r = sqlx::query("INSERT INTO projects(org_id, name, source_kind, repo, commit_sha, provider, repo_owner, repo_name, repo_visibility, tracked_branch, default_branch) \
                             VALUES ($1,$2,'github',$3,$4,'github',$5,$6,$9,$7,$8) RETURNING id")
            .bind(org).bind(&name).bind(format!("{}/{}", owner, repo)).bind(&sha).bind(&owner).bind(&repo).bind(&branch).bind(&info.default_branch).bind(&visibility)
            .fetch_one(&mut *tx).await
            .map_err(|e| match &e {
                sqlx::Error::Database(d) if d.message().contains("duplicate") => ApiError::conflict("PROJECT_EXISTS", "this repository (or project name) is already registered in your org; use POST /v1/projects/{id}/resolve"),
                // A constraint tells the truth about what failed; "name must be ..." for every database error hid a
                // visibility check behind a field that was fine.
                sqlx::Error::Database(d) if d.message().contains("projects_repo_visibility_check") => ApiError::bad("BAD_FIELD", "visibility must be public or private"),
                sqlx::Error::Database(_) => ApiError::bad("BAD_FIELD", "name must be 2-63 chars [a-z0-9._-]"),
                _ => e.into(),
            })?;
        let pid: Uuid = r.get("id");
        let (vid, _, jid, _, jstatus) = record_version(&mut tx, org, pid, &sha, &branch, "registered").await?;
        db::audit(&mut tx, Some(org), actor.0, &actor.1, "project.github_register", &pid.to_string(), json!({"repo": format!("{}/{}", owner, repo), "branch": branch, "commit_sha": sha, "github_mode": mode, "visibility": visibility})).await?;
        outbox(&mut tx, org, "project", &pid.to_string(), "project.registered", json!({"commit_sha": sha, "provider": "github"})).await?;
        (StatusCode::CREATED, json!({
            "project": {"id": pid, "name": name, "provider": "github", "owner": owner, "repository": repo, "visibility": visibility,
                        "listed": listed, "published": listed,
                        "tracked_branch": branch, "default_branch": info.default_branch, "trust_level": "untrusted", "status": "registered",
                        "github_full_name": info.full_name, "license": info.license_spdx},
            "version": {"id": vid, "commit_sha": sha, "resolved_ref": format!("refs/heads/{}", branch), "created": true},
            "analysis_job": {"id": jid, "status": jstatus, "kind": "static_analysis"},
            "github_mode": mode,
            "note": if listed { "metadata only: nothing was cloned, downloaded or run" }
                    else { "registered unlisted: this project's capabilities are visible to this org only and never enter the public catalogue; nothing was cloned, downloaded or run" },
        }))
    })
}

pub async fn resolve_project(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let b = if body.is_empty() { json!({}) } else { jbody(&body)? };
    let p = sqlx::query("SELECT * FROM projects WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    if p.get::<Option<String>, _>("provider").as_deref() != Some("github") {
        return Err(ApiError::unprocessable("NOT_A_GITHUB_PROJECT", "only projects registered through POST /v1/projects/github can be re-resolved"));
    }
    let owner: String = p.get("repo_owner");
    let repo: String = p.get("repo_name");
    let branch = match b.get("branch").and_then(|v| v.as_str()) {
        Some(br) if github::valid_branch(br) => br.to_string(),
        Some(_) => return Err(ApiError::bad("BAD_FIELD", "branch is not a valid branch name")),
        None => p.get("tracked_branch"),
    };
    let info = st.github.repo(&owner, &repo).await.map_err(gh_err)?;
    if info.private { return Err(ApiError::unprocessable("REPO_NOT_PUBLIC", "the repository became private; v0.2 tracks public repositories only")); }
    let sha = st.github.resolve_branch(&owner, &repo, &branch).await.map_err(gh_err)?;
    let actor = match &caller { auth::Caller::Agent(a) => ("agent", a.agent_id.to_string()), auth::Caller::Org(o) => ("human", format!("org:{}", o)) };
    idem_tx!(st, org, h, uri, body, |tx| {
        let (vid, created, jid, jcreated, jstatus) = record_version(&mut tx, org, id, &sha, &branch, "re_resolved").await?;
        db::audit(&mut tx, Some(org), actor.0, &actor.1, "project.resolve", &id.to_string(), json!({"branch": branch, "commit_sha": sha, "new_version": created})).await?;
        (if created { StatusCode::CREATED } else { StatusCode::OK }, json!({
            "project_id": id,
            "version": {"id": vid, "commit_sha": sha, "resolved_ref": format!("refs/heads/{}", branch), "created": created},
            "analysis_job": {"id": jid, "status": jstatus, "created": jcreated},
        }))
    })
}

pub async fn list_analysis_jobs(st: S, Path(id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let org = auth::any_caller(&st, &m, &uri, &h, &body).await?.org();
    sqlx::query("SELECT 1 FROM projects WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let rows = sqlx::query("SELECT j.id, j.status, j.kind, j.reason, j.created_at, v.commit_sha FROM analysis_jobs j JOIN project_versions v ON v.id=j.project_version_id WHERE j.project_id=$1 AND j.org_id=$2 ORDER BY j.created_at")
        .bind(id).bind(org).fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!({"items": rows.iter().map(|r| json!({
        "id": r.get::<Uuid,_>("id"), "status": r.get::<String,_>("status"), "kind": r.get::<String,_>("kind"), "reason": r.get::<String,_>("reason"),
        "commit_sha": r.get::<String,_>("commit_sha"), "created_at": r.get::<chrono::DateTime<chrono::Utc>,_>("created_at")})).collect::<Vec<_>>()})))
}

/// Root only: how many times any runtime adapter's `submit` was called since start (registration must not move it).
pub async fn runtime_stats(st: S, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "registry:write").await?;
    Ok(reply(StatusCode::OK, json!({"submits": st.runtimes.submits(), "github_mode": st.github.mode()})))
}

// ---------------------------------------------------------------- evidence levels (ADR-020)
pub const LEVELS: [&str; 4] = ["claimed", "detected", "tested", "executed"];
pub fn rank(l: &str) -> Option<usize> { LEVELS.iter().position(|x| *x == l) }

fn db_refusal(e: sqlx::Error, code: &'static str) -> ApiError {
    match &e {
        sqlx::Error::Database(d) => ApiError::conflict(code, d.message().to_string()),
        _ => e.into(),
    }
}

/// Root only (stand-in for NEXUS's own analysers, test runners and isolated runtimes): store an evidence record.
///
/// `executed` is refused here: it needs the signed import. `tested` is accepted unsigned, but only with
/// public proof that anyone can re-run: `run_url` and `artifact_url` both fetched anonymously at record
/// time, and the artifact hashing to `artifact_sha256`. A check that needs our own key would only prove
/// that we looked, so there is no key on this path (decision 2026-12-07).
pub async fn add_evidence(st: S, Path(id): Path<Uuid>, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "registry:write").await?;
    let b = jbody(&body)?;
    let level = s(&b, "level")?;
    if level == "executed" {
        return Err(ApiError::forbidden("EVIDENCE_IMPORT_REQUIRED", "`executed` evidence is only accepted through the signed import endpoint (/evidence/import); unsigned records can never raise a capability to executed"));
    }
    let kind = s(&b, "kind")?;
    // Refused here as well as by the table CHECK, and before the public fetch: a mismatched pair is not worth a
    // network round trip, and the answer stays the same 409 the database would produce.
    if !matches!((level.as_str(), kind.as_str()), ("detected", "static_analysis") | ("tested", "test_run")) {
        return Err(ApiError::conflict("EVIDENCE_REJECTED", format!("evidence kind `{}` does not match level `{}`: detected needs static_analysis, tested needs test_run", kind, level)));
    }
    let art = s(&b, "artifact_sha256")?;
    // Fetched before the transaction opens: a slow public URL must not hold a database connection. The
    // outcome is stored with the row, so the check runs once and the record carries its result.
    let public_proof = if level == "tested" {
        let run_url = b.get("run_url").and_then(|v| v.as_str()).map(str::trim).filter(|v| !v.is_empty())
            .ok_or_else(|| ApiError::bad("EVIDENCE_URL_REQUIRED", "a `tested` record needs run_url: the public page that shows the run"))?;
        let artifact_url = b.get("artifact_url").and_then(|v| v.as_str()).map(str::trim).filter(|v| !v.is_empty())
            .ok_or_else(|| ApiError::bad("EVIDENCE_URL_REQUIRED", "a `tested` record needs artifact_url: the public bytes anyone can hash"))?;
        let seen = crate::public_evidence::verify(run_url, artifact_url, &art)?;
        Some((run_url.to_string(), artifact_url.to_string(), seen))
    } else {
        None
    };
    let exec = b.get("execution_id").and_then(|v| v.as_str()).map(Uuid::parse_str).transpose().map_err(|_| ApiError::bad("BAD_FIELD", "execution_id"))?;
    let cap = sqlx::query("SELECT org_id FROM capabilities WHERE id=$1").bind(id).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let org: Uuid = cap.get("org_id");
    let mut tx = st.pool.begin().await?;
    let r = sqlx::query("INSERT INTO capability_evidence(capability_id, org_id, level, kind, execution_id, artifact_sha256, details, recorded_by, run_url, artifact_url, verified_at, verified_artifact_sha256) VALUES ($1,$2,$3,$4,$5,$6,$7,'sandbox-root',$8,$9,$10,$11) RETURNING id")
        .bind(id).bind(org).bind(&level).bind(&kind).bind(exec).bind(&art).bind(b.get("details").cloned().unwrap_or(json!({})))
        .bind(public_proof.as_ref().map(|p| p.0.clone()))
        .bind(public_proof.as_ref().map(|p| p.1.clone()))
        .bind(public_proof.as_ref().map(|_| chrono::Utc::now()))
        .bind(public_proof.as_ref().map(|p| p.2.clone()))
        .fetch_one(&mut *tx).await.map_err(|e| db_refusal(e, "EVIDENCE_REJECTED"))?;
    let eid: Uuid = r.get("id");
    db::audit(&mut tx, Some(org), "system", "sandbox-root", "capability.evidence_add", &id.to_string(), json!({"evidence_id": eid, "level": level, "kind": kind})).await?;
    tx.commit().await?;
    let mut out = json!({"evidence_id": eid, "capability_id": id, "level": level, "kind": kind});
    if let Some((run_url, artifact_url, seen)) = &public_proof {
        out["verification"] = json!({"verified_public": true, "run_url": run_url, "artifact_url": artifact_url, "artifact_sha256": seen});
    }
    Ok(reply(StatusCode::CREATED, out))
}

/// Root only: move a capability's level. Raising needs a stored evidence record AT that level (checked here and by a
/// DB trigger). Nobody, including the capability's own org, can raise it by assertion.
pub async fn set_level(st: S, Path(id): Path<Uuid>, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "registry:write").await?;
    let b = jbody(&body)?;
    let level = s(&b, "level")?;
    let new_rank = rank(&level).ok_or_else(|| ApiError::bad("BAD_FIELD", "level must be claimed|detected|tested|executed"))?;
    let cap = sqlx::query("SELECT org_id, evidence_level FROM capabilities WHERE id=$1").bind(id).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let old: String = cap.get("evidence_level");
    let mut tx = st.pool.begin().await?;
    if new_rank > rank(&old).unwrap_or(0) {
        let ev = sqlx::query("SELECT 1 FROM capability_evidence WHERE capability_id=$1 AND level=$2").bind(id).bind(&level).fetch_optional(&mut *tx).await?;
        if ev.is_none() {
            return Err(ApiError::conflict("EVIDENCE_REQUIRED", format!("no stored evidence record at level `{}`; the level stays `{}`", level, old)));
        }
    }
    sqlx::query("UPDATE capabilities SET evidence_level=$2 WHERE id=$1").bind(id).bind(&level).execute(&mut *tx).await.map_err(|e| db_refusal(e, "EVIDENCE_REQUIRED"))?;
    db::audit(&mut tx, Some(cap.get("org_id")), "system", "sandbox-root", "capability.level_set", &id.to_string(), json!({"from": old, "to": level})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::OK, json!({"capability_id": id, "evidence_level": level, "runnable": level == "executed"})))
}

/// Root only: import run evidence produced by an external trusted runner (today: the NEXUS gateway driving
/// GitHub Actions; a Sigstore attestation verifier replaces the signature check later). The envelope
/// {capability_id, level, kind, pinned_commit_sha, run_url, artifact_sha256, details} must be signed (Ed25519 or
/// ECDSA P-256/ES256, JWK `kty`/`crv`) by a
/// configured runner key (NEXUS_EVIDENCE_IMPORT_KEYS, multiple keys = rotation window), the pinned commit must equal the capability's registered
/// commit, and the run URL must be a GitHub Actions run. Unsigned, wrongly signed or sha-mismatched evidence is
/// refused: a level never rises on assertion.
pub async fn import_evidence(st: S, Path(id): Path<Uuid>, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "registry:write").await?;
    if st.evidence_import_keys.is_empty() {
        return Err(ApiError::forbidden("EVIDENCE_IMPORT_DISABLED", "no trusted-runner keys configured (NEXUS_EVIDENCE_IMPORT_KEYS); imported run evidence is refused"));
    }
    let b = jbody(&body)?;
    let level = s(&b, "level")?;
    if level != "tested" && level != "executed" {
        return Err(ApiError::bad("BAD_FIELD", "level must be tested|executed"));
    }
    let sha = s(&b, "pinned_commit_sha")?;
    if sha.len() != 40 || !sha.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
        return Err(ApiError::bad("BAD_FIELD", "pinned_commit_sha must be 40 lowercase hex"));
    }
    let run_url = s(&b, "run_url")?;
    let run_ok = run_url.strip_prefix("https://github.com/").map(|r| r.matches('/').count() == 4 && r.contains("/actions/runs/") && r.rsplit('/').next().is_some_and(|t| !t.is_empty() && t.bytes().all(|c| c.is_ascii_digit()))).unwrap_or(false);
    if !run_ok {
        return Err(ApiError::bad("BAD_FIELD", "run_url must be https://github.com/<owner>/<repo>/actions/runs/<id>"));
    }
    let art = s(&b, "artifact_sha256")?;
    if art.len() != 64 || !art.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
        return Err(ApiError::bad("BAD_FIELD", "artifact_sha256 must be 64 lowercase hex"));
    }
    let sig = crate::canon::b64url_dec(&s(&b, "signature")?).ok_or_else(|| ApiError::bad("BAD_FIELD", "signature must be base64url"))?;
    let details = b.get("details").cloned().unwrap_or(json!({}));
    let envelope = json!({"artifact_sha256": art, "capability_id": id, "details": details, "level": level, "pinned_commit_sha": sha, "run_url": run_url});
    let msg = crate::canon::canonical(&envelope);
    if !st.evidence_import_keys.iter().any(|k| crate::canon::verify_any(k, &msg, &sig)) {
        return Err(ApiError::unauth("EVIDENCE_UNTRUSTED", "signature does not verify against any configured trusted-runner key; the evidence is refused"));
    }
    let cap = sqlx::query("SELECT c.org_id, c.evidence_level, v.commit_sha FROM capabilities c JOIN project_versions v ON v.id=c.project_version_id WHERE c.id=$1").bind(id).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let org: Uuid = cap.get("org_id");
    let old_level: String = cap.get("evidence_level");
    let csha: String = cap.get("commit_sha");
    if csha != sha {
        return Err(ApiError::conflict("SHA_MISMATCH", format!("evidence pinned to {} but the capability is registered at {}; refused", sha, csha)));
    }
    // The DB trigger still guards `executed`: it needs a succeeded execution of this capability on an APPROVED
    // isolated adapter. The adapter that produced the evidence is named in details.runtime (ADR-025: the local
    // container runtime can be the proving adapter); it defaults to github_actions for the ADR-022 runner path.
    // The import records the external run as a real executions row on that adapter, marked imported in `routing`.
    let kind = if level == "executed" { "isolated_execution" } else { "test_run" };
    let mut tx = st.pool.begin().await?;
    let mut exec_id: Option<Uuid> = None;
    if level == "executed" {
        let ev_adapter = details.get("runtime").and_then(|v| v.as_str()).unwrap_or("github_actions").to_string();
        if !ev_adapter.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_') || ev_adapter.len() > 32 || ev_adapter.is_empty() {
            return Err(ApiError::bad("BAD_FIELD", "details.runtime must be a lowercase adapter identifier"));
        }
        let approved = sqlx::query("SELECT 1 FROM isolated_adapters WHERE adapter=$1").bind(&ev_adapter).fetch_optional(&mut *tx).await?.is_some();
        if !approved {
            return Err(ApiError::conflict("ADAPTER_NOT_APPROVED", format!("{} is not an approved isolated runtime; approve it via /v1/sandbox/runtime/isolated-adapters first", ev_adapter)));
        }
        let req_hash = crate::canon::sha256_hex(&msg);
        let er = sqlx::query("INSERT INTO executions(org_id, capability_id, adapter, provider_execution_id, idempotency_key, request_hash, input, timeout_seconds, status, result, estimated_cost_micro, routing) VALUES ($1,$2,$9,$3,$4,$5,$6,60,'succeeded',$7,0,$8) RETURNING id")
            .bind(id_org_helper(&org)).bind(id).bind(run_url.rsplit('/').next().unwrap_or("")).bind(format!("import:{}", &req_hash[..32])).bind(&req_hash).bind(&details).bind(json!({"run_url": run_url})).bind(json!({"imported": true, "run_url": run_url, "pinned_commit_sha": sha})).bind(&ev_adapter)
            .fetch_one(&mut *tx).await.map_err(|e| db_refusal(e, "EVIDENCE_REJECTED"))?;
        exec_id = Some(er.get("id"));
    }
    let r = sqlx::query("INSERT INTO capability_evidence(capability_id, org_id, level, kind, execution_id, artifact_sha256, details, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'trusted-runner-import') RETURNING id")
        .bind(id).bind(org).bind(&level).bind(kind).bind(exec_id).bind(&art).bind(&details)
        .fetch_one(&mut *tx).await.map_err(|e| db_refusal(e, "EVIDENCE_REJECTED"))?;
    let eid: Uuid = r.get("id");
    // The signed envelope carries the level the trusted runner proved; apply the climb atomically with the
    // evidence record (the capability_level_guard trigger passes because the row exists in this tx). Never
    // lowers: importing `tested` after `executed` leaves the level at `executed`.
    sqlx::query("UPDATE capabilities SET evidence_level=$2 WHERE id=$1 AND evidence_rank($2) > evidence_rank(evidence_level)").bind(id).bind(&level).execute(&mut *tx).await.map_err(|e| db_refusal(e, "EVIDENCE_REQUIRED"))?;
    db::audit(&mut tx, Some(org), "system", "trusted-runner-import", "capability.evidence_import", &id.to_string(), json!({"evidence_id": eid, "level": level, "kind": kind, "pinned_commit_sha": sha, "run_url": run_url, "execution_id": exec_id, "level_from": old_level, "level_to": level})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::CREATED, json!({"evidence_id": eid, "capability_id": id, "level": level, "kind": kind, "pinned_commit_sha": sha, "execution_id": exec_id})))
}

fn id_org_helper(org: &Uuid) -> Uuid { *org }

/// Root only: a source check files a pending human re-pin approval after upstream HEAD moved away from the
/// pinned SHA (P2-5). The registry never re-pins itself: the project stays pinned until an approved decision,
/// and any climb back needs a manifest plus fresh signed evidence at the new SHA. A repeat check while one
/// re-pin is pending returns the same approval instead of stacking.
pub async fn request_repin(st: S, Path(project_id): Path<Uuid>, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "registry:write").await?;
    let b = jbody(&body)?;
    let new_sha = s(&b, "new_head_sha")?;
    if new_sha.len() != 40 || !new_sha.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
        return Err(ApiError::bad("BAD_FIELD", "new_head_sha must be 40 lowercase hex"));
    }
    let row = sqlx::query("SELECT p.org_id, p.repo, v.commit_sha FROM projects p JOIN project_versions v ON v.project_id=p.id WHERE p.id=$1 ORDER BY v.created_at DESC LIMIT 1")
        .bind(project_id).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)?;
    let org: Uuid = row.get("org_id");
    let repo: Option<String> = row.get("repo");
    let old_sha: String = row.get("commit_sha");
    if new_sha == old_sha {
        return Err(ApiError::conflict("NO_SOURCE_MOVE", "the reported HEAD equals the pinned SHA; nothing to re-pin"));
    }
    if let Some(pend) = sqlx::query("SELECT id FROM approvals WHERE org_id=$1 AND action_kind=$2 AND status='pending' AND action_payload->>'project_id'=$3")
        .bind(org).bind(crate::approvals::REPIN_KIND).bind(project_id.to_string()).fetch_optional(&st.pool).await? {
        let id: Uuid = pend.get("id");
        return Ok(reply(StatusCode::OK, json!({"approval_id": id, "action_kind": crate::approvals::REPIN_KIND, "status": "pending", "already_pending": true})));
    }
    let payload = json!({"project_id": project_id, "repo": repo, "old_sha": old_sha, "new_head_sha": new_sha,
        "compare_url": repo.as_ref().map(|r| format!("https://github.com/{r}/compare/{old_sha}...{new_sha}"))});
    let id = crate::approvals::request_approval(&st, Some(org), crate::approvals::REPIN_KIND, payload, "root", "source-check").await?;
    Ok(reply(StatusCode::ACCEPTED, json!({"approval_id": id, "action_kind": crate::approvals::REPIN_KIND, "status": "pending", "old_sha": old_sha, "new_head_sha": new_sha})))
}

/// Root only: approve a runtime adapter as isolated for `executed` evidence (ADR-020). Deliberate, audited step;
/// the trigger on capability_evidence refuses executed evidence on unapproved adapters.
pub async fn approve_isolated_adapter(st: S, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    // M3 202 path: an org agent's request files a pending human approval instead of being refused outright.
    if auth::require_admin(&st, &h, "registry:write").await.is_err() {
        let ctx = auth::agent(&st, &m, &uri, &h, &body, false).await?;
        st.rate(ctx.agent_id, "write")?;
        let b = jbody(&body)?;
        let adapter = s(&b, "adapter")?;
        if !["github_actions", "container", "gpu", "local"].contains(&adapter.as_str()) {
            return Err(ApiError::bad("BAD_FIELD", "unknown adapter"));
        }
        let id = crate::approvals::request_approval(&st, Some(ctx.org_id), crate::approvals::ADAPTER_KIND, json!({"adapter": adapter}), "agent", &ctx.agent_id.to_string()).await?;
        return Ok(reply(StatusCode::ACCEPTED, json!({"approval_id": id, "action_kind": crate::approvals::ADAPTER_KIND, "adapter": adapter, "status": "pending", "message": "pending human approval: the adapter activates only after a root decision"})));
    }
    let b = jbody(&body)?;
    let adapter = s(&b, "adapter")?;
    let mut tx = st.pool.begin().await?;
    sqlx::query("INSERT INTO isolated_adapters(adapter, approved_by) VALUES ($1,'sandbox-root') ON CONFLICT (adapter) DO NOTHING").bind(&adapter).execute(&mut *tx).await.map_err(|e| db_refusal(e, "BAD_FIELD"))?;
    db::audit(&mut tx, None, "system", "sandbox-root", "runtime.isolated_adapter_approve", &adapter, json!({"adapter": adapter})).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::CREATED, json!({"adapter": adapter, "approved": true})))
}

/// Root only: list the approved isolated runtime adapters.
pub async fn list_isolated_adapters(st: S, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    auth::require_admin(&st, &h, "registry:write").await?;
    let rows = sqlx::query("SELECT adapter, approved_by, created_at FROM isolated_adapters ORDER BY adapter").fetch_all(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!({"adapters": rows.iter().map(|r| json!({"adapter": r.get::<String, _>("adapter"), "approved_by": r.get::<String, _>("approved_by"), "created_at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339()})).collect::<Vec<_>>()})))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn import_envelope_sign_verify() {
        let sk = ed25519_dalek::SigningKey::from_bytes(&rand::random::<[u8; 32]>());
        let other = ed25519_dalek::SigningKey::from_bytes(&rand::random::<[u8; 32]>());
        let env = json!({"artifact_sha256":"a","capability_id":"c","details":{},"level":"executed","pinned_commit_sha":"b","run_url":"u"});
        let msg = crate::canon::canonical(&env);
        let sig = crate::canon::b64url_dec(&crate::canon::sign_b64url(&sk, &msg)).unwrap();
        assert!(crate::canon::verify(&sk.verifying_key(), &msg, &sig));
        let tampered = crate::canon::canonical(&json!({"artifact_sha256":"a","capability_id":"c","details":{},"level":"executed","pinned_commit_sha":"DIFFERENT","run_url":"u"}));
        assert!(!crate::canon::verify(&sk.verifying_key(), &tampered, &sig));
        assert!(!crate::canon::verify(&other.verifying_key(), &msg, &sig));
    }
    #[test]
    fn names_and_levels() {
        assert_eq!(default_name("Quillwort-Labs", "Text.Tools"), "quillwort-labs-text.tools");
        assert!(rank("executed") > rank("claimed"));
        assert_eq!(rank("production-ready"), None);
    }
}
