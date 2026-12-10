//! ADR-046: the lifecycle rules for a per-project container that stays up.
//!
//! The measurement lives in `tools/agentverse/lifecycle.py` and runs on the free runner, because this sandbox has
//! no Docker daemon. This module holds the part that has to be true regardless of the daemon: which state changes
//! are legal, which containers a reaper may stop, and the flag that decides whether any of it is reachable.
//!
//! Two rules from the measurements drive the shape:
//! - a `stop` + `start` keeps the same container id and the same mount, so "restart" is a state change on one row,
//!   never a new row (a new row would be a second mount of the same workspace);
//! - `exec` on a stopped container fails at the daemon (measured: rc=1), so the core must not treat "we created it"
//!   as "it is running". State is read from the row and checked before anything is executed.
//!
//! The routes below are mounted only when `NEXUS_CONTAINER_LIFECYCLE=1`, and that flag refuses to boot without a
//! Docker daemon and an image to create containers from. Off by default, like every other router (2026-12-10).

use crate::auth::{self, AppState};
use crate::error::{ApiError, ApiResult};
use crate::registry::{reply, S};
use axum::body::Bytes;
use axum::extract::Path;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};
use sqlx::Row;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

// A macro rather than a const: sqlx 0.9 refuses a string built at runtime unless it is asserted safe, and that
// check is only worth having if it stays on. `concat!` over literals gives every query a `&'static str`, the same
// shape approvals.rs uses, so the audit sqlx asks for is a fact about the code rather than a promise in a comment.
macro_rules! cols { () => { "id, project_id, container_id, state, host, created_at, started_at, last_used_at" }; }

/// Fail-closed switch, the same shape as `NEXUS_DOCKER_DISPATCH`: absent or anything but "1" means off.
pub const FLAG: &str = "NEXUS_CONTAINER_LIFECYCLE";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Created,
    Running,
    Stopped,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::Created => "created",
            State::Running => "running",
            State::Stopped => "stopped",
        }
    }

    pub fn parse(s: &str) -> Option<State> {
        match s {
            "created" => Some(State::Created),
            "running" => Some(State::Running),
            "stopped" => Some(State::Stopped),
            _ => None,
        }
    }

    /// `created -> running` and `stopped -> running` are both a start: a stopped container keeps its id and its
    /// mount, so restarting it is the same row coming back to `running`.
    pub fn can_start(self) -> bool {
        matches!(self, State::Created | State::Stopped)
    }

    /// Only a running container can be stopped, by the reaper or by a person. Stopping a stopped container is a
    /// no-op the caller should not be told succeeded.
    pub fn can_stop(self) -> bool {
        matches!(self, State::Running)
    }

    /// The one place a transition is allowed to happen, so an illegal move is refused by name rather than written.
    pub fn transition(self, next: State) -> Result<State, String> {
        match (self, next) {
            (State::Created, State::Running) | (State::Stopped, State::Running) => Ok(State::Running),
            (State::Running, State::Stopped) => Ok(State::Stopped),
            (from, to) => Err(format!("illegal container transition {} -> {}", from.as_str(), to.as_str())),
        }
    }
}

/// Idle TTL: a container nobody has used for this long is stopped, not deleted. The workspace is untouched, so the
/// next open restarts the same container id with the same mount (measured: stop/start 1.33 s, same id).
#[derive(Debug, Clone, Copy)]
pub struct Reaper {
    pub ttl: Duration,
}

impl Reaper {
    pub fn from_env() -> Reaper {
        let secs = std::env::var("NEXUS_CONTAINER_IDLE_TTL_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(900);
        Reaper { ttl: Duration::from_secs(secs) }
    }

    /// Whether this row is due. A container that is not running is never due: stopping it again would be a lie
    /// about what happened, and it would hide a stopped container from the "why is my terminal dead" question.
    pub fn due(&self, state: State, idle_for: Duration) -> bool {
        state == State::Running && idle_for >= self.ttl
    }
}

pub fn flag_on() -> bool {
    std::env::var(FLAG).map(|v| v == "1").unwrap_or(false)
}

/// The image a lifecycle container runs. No default: a default image is a choice about what the user's code runs
/// inside, so the flag is only honourable when someone said which one.
pub const IMAGE_ENV: &str = "NEXUS_CONTAINER_IMAGE";
/// Where a project's workspace lives on this host; mounted at /workspace inside the container.
pub const WORKSPACE_ROOT_ENV: &str = "NEXUS_CONTAINER_WORKSPACE_ROOT";

pub fn image() -> Option<String> {
    std::env::var(IMAGE_ENV).ok().filter(|v| !v.trim().is_empty())
}

pub fn workspace_root() -> String {
    std::env::var(WORKSPACE_ROOT_ENV).ok().filter(|v| !v.trim().is_empty()).unwrap_or_else(|| "/tmp/nexus-workspaces".into())
}

/// Fail-closed boot check. Returns the reason the flag cannot be honoured, or None when the flag is off.
/// `docker_ok` and `image` are passed in so the rule can be tested without a daemon or an environment.
pub fn boot_check(flag: bool, docker_ok: bool, image: Option<&str>) -> Result<(), String> {
    if !flag {
        return Ok(());
    }
    if !docker_ok {
        return Err(format!("{}=1 needs a Docker daemon: the lifecycle routes create real containers", FLAG));
    }
    if image.map(|i| i.trim().is_empty()).unwrap_or(true) {
        return Err(format!("{}=1 needs {}: there is no default image, because that decides what the user's code runs inside", FLAG, IMAGE_ENV));
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------
// The Docker client. A trait so the route logic can be tested without a daemon: every rule that decides whether a
// container is created, reused or stopped is checked against a fake, and only the four command lines are checked
// against the CLI's own arguments.
// ---------------------------------------------------------------------------------------------------------------

pub trait DockerClient: Send + Sync {
    fn create(&self, name: &str, image: &str, workspace: &str) -> Result<String, String>;
    fn start(&self, id: &str) -> Result<(), String>;
    fn stop(&self, id: &str) -> Result<(), String>;
    fn state(&self, id: &str) -> Result<State, String>;
}

/// The real client: the `docker` CLI, one process per call, no shell.
pub struct CliDocker {
    pub bin: String,
}

impl CliDocker {
    pub fn new() -> CliDocker {
        CliDocker { bin: std::env::var("NEXUS_DOCKER_BIN").unwrap_or_else(|_| "docker".into()) }
    }

    fn run(&self, args: &[String]) -> Result<String, String> {
        let out = std::process::Command::new(&self.bin).args(args).output().map_err(|e| format!("docker {}: {}", args.first().cloned().unwrap_or_default(), e))?;
        if !out.status.success() {
            return Err(format!("docker {} exited {}: {}", args.first().cloned().unwrap_or_default(), out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }
}

/// `docker create` with exactly the flags the measurement used: a name, the workspace mounted at /workspace, a
/// label so the reaper can never mistake someone else's container for ours, and a process that stays alive so the
/// container is `running` rather than exited the moment it starts.
pub fn create_args(name: &str, image: &str, workspace: &str) -> Vec<String> {
    vec!["create".into(), "--name".into(), name.into(),
         "--label".into(), "nexus.agentverse=container-lifecycle".into(),
         "-v".into(), format!("{}:/workspace", workspace),
         "-w".into(), "/workspace".into(),
         image.into(), "sleep".into(), "infinity".into()]
}

/// `docker inspect --format {{.State.Status}}` prints one of created / running / exited / paused / dead.
/// Only the first three map to a lifecycle state; anything else is an error rather than a guess, because a paused
/// or dead container must not be reported as usable.
pub fn parse_state(out: &str) -> Result<State, String> {
    match out.trim() {
        "created" => Ok(State::Created),
        "running" => Ok(State::Running),
        "exited" => Ok(State::Stopped),
        other => Err(format!("unexpected docker state {:?}", other)),
    }
}

impl DockerClient for CliDocker {
    fn create(&self, name: &str, image: &str, workspace: &str) -> Result<String, String> {
        self.run(&create_args(name, image, workspace))
    }
    fn start(&self, id: &str) -> Result<(), String> {
        self.run(&["start".into(), id.into()]).map(|_| ())
    }
    fn stop(&self, id: &str) -> Result<(), String> {
        self.run(&["stop".into(), "--time".into(), "5".into(), id.into()]).map(|_| ())
    }
    fn state(&self, id: &str) -> Result<State, String> {
        parse_state(&self.run(&["inspect".into(), "--format".into(), "{{.State.Status}}".into(), id.into()])?)
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Maintenance: reconciliation and the reaper (2026-12-10, main's decision).
//
// A row is what the core believes; the daemon is what is true. Reconciliation settles every disagreement in the
// daemon's favour, because a row that disagrees with reality is a lie the rest of the system builds on. The one
// case it does NOT settle is "the daemon did not answer": there is no evidence there, so the row is left exactly
// as it was and the cycle says "unknown" out loud. A guess would be the same class of bug as the count that read
// 8 of 9 as "all green".
// ---------------------------------------------------------------------------------------------------------------

/// What reconciliation decided for one row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reconcile {
    /// The daemon disagrees with the row: write the daemon's state.
    Set(State),
    /// They agree: nothing to write.
    Keep,
    /// The daemon did not answer. Leave the row alone: no evidence, no change.
    Unknown,
}

/// The rule, as a pure function so it is tested without a daemon or a database.
pub fn decide(row_state: State, live: Result<State, String>) -> Reconcile {
    match live {
        Ok(l) if l == row_state => Reconcile::Keep,
        // `created` on the daemon means the container exists but was never started: the row must not claim running.
        Ok(l) => Reconcile::Set(l),
        Err(_) => Reconcile::Unknown,
    }
}

/// One cycle's counts. The two numbers that say whether the loop is alive at all: how many rows it had to correct,
/// and how many were already overdue when it got to them.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CycleReport {
    pub rows: usize,
    pub reconciled: usize,
    pub stopped: usize,
    pub overdue: usize,
    pub unknown: usize,
    /// Rows that were due in the previous cycle too: the reaper saw them, tried, and they are still due. `overdue`
    /// is the reaper's normal work (every row is overdue exactly once, when it is stopped); `stuck` is the number
    /// that says something is wrong.
    pub stuck: usize,
    /// The longest a row has been `unknown` in this process, in seconds. A cumulative count can hide one row that
    /// has been unanswered for an hour; this cannot.
    pub unknown_longest_s: u64,
    /// Which projects were stopped, so a caller can act on the answer instead of only counting it.
    pub stopped_projects: Vec<Uuid>,
}

impl CycleReport {
    /// The literal line a log grep can find, and the only summary the metrics route serves.
    pub fn line(&self) -> String {
        format!("REAP rows={} reconciled={} stopped={} overdue={} unknown={} unknown_longest_s={} stuck={}",
                self.rows, self.reconciled, self.stopped, self.overdue, self.unknown, self.unknown_longest_s, self.stuck)
    }
}

pub fn metrics() -> (u64, u64, u64, u64, u64, u64) {
    use std::sync::atomic::Ordering::Relaxed;
    (CYCLES.load(Relaxed), RECONCILED.load(Relaxed), STOPPED.load(Relaxed), OVERDUE.load(Relaxed), UNKNOWN.load(Relaxed),
     UNKNOWN_LONGEST.load(Relaxed))
}

/// When each row first came back `unknown` in this process. Process-local on purpose: the durable record is the row
/// itself, and a restart re-asks the daemon immediately, so this under-reports rather than inventing a duration.
fn unknown_since() -> &'static std::sync::Mutex<std::collections::HashMap<Uuid, std::time::Instant>> {
    static M: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<Uuid, std::time::Instant>>> = std::sync::OnceLock::new();
    M.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// The projects that were due in the previous cycle. A row due in two cycles running is `stuck`.
fn prev_due() -> &'static std::sync::Mutex<std::collections::HashSet<Uuid>> {
    static M: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<Uuid>>> = std::sync::OnceLock::new();
    M.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

static UNKNOWN_LONGEST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

static CYCLES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static RECONCILED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static STOPPED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static OVERDUE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static UNKNOWN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// One maintenance cycle over every row this core owns, optionally scoped to one org (the route's caller).
/// Reconciliation first, then the reaper: a row the daemon already reports as stopped is not overdue work.
pub async fn cycle(st: &AppState, d: &dyn DockerClient, org: Option<Uuid>) -> Result<CycleReport, sqlx::Error> {
    use std::sync::atomic::Ordering::Relaxed;
    let rows = match org {
        Some(o) => sqlx::query(concat!("SELECT ", cols!(), " FROM project_containers WHERE project_id IN (SELECT id FROM projects WHERE org_id=$1)"))
            .bind(o).fetch_all(&st.pool).await?,
        None => sqlx::query(concat!("SELECT ", cols!(), " FROM project_containers")).fetch_all(&st.pool).await?,
    };
    let mut rep = CycleReport { rows: rows.len(), ..Default::default() };
    let reaper = Reaper::from_env();
    let mut due_now: std::collections::HashSet<Uuid> = std::collections::HashSet::new();
    let mut unknown_now: std::collections::HashSet<Uuid> = std::collections::HashSet::new();
    for row in rows {
        let project_id: Uuid = row.get("project_id");
        let id: String = row.get("container_id");
        let row_state = State::parse(&row.get::<String, _>("state")).unwrap_or(State::Stopped);
        let last_used: chrono::DateTime<chrono::Utc> = row.get("last_used_at");
        let idle = (chrono::Utc::now() - last_used).to_std().unwrap_or_default();
        match decide(row_state, d.state(&id)) {
            Reconcile::Set(want) => {
                sqlx::query("UPDATE project_containers SET state=$2 WHERE project_id=$1")
                    .bind(project_id).bind(want.as_str()).execute(&st.pool).await?;
                rep.reconciled += 1;
                eprintln!("REAP reconcile project={} row={} daemon={} -> {}", project_id, row_state.as_str(), want.as_str(), want.as_str());
                continue; // the row now matches the daemon; the reaper reads it on the next cycle
            }
            Reconcile::Unknown => { rep.unknown += 1; unknown_now.insert(project_id); continue; }
            Reconcile::Keep => {}
        }
        // The reaper: running, idle past the TTL. `due` is the rule; the row is only stopped if the daemon agrees
        // it is running right now, which `decide` just established.
        if reaper.due(row_state, idle) {
            rep.overdue += 1;
            due_now.insert(project_id);
            match d.stop(&id) {
                Ok(()) => {
                    sqlx::query("UPDATE project_containers SET state='stopped' WHERE project_id=$1")
                        .bind(project_id).execute(&st.pool).await?;
                    rep.stopped += 1;
                    rep.stopped_projects.push(project_id);
                }
                Err(e) => {
                    // A stop the daemon refused is also an outcome we do not know: the row stays running, and the
                    // row is aged with the unanswered ones so "stuck for an hour" cannot hide behind a count.
                    rep.unknown += 1;
                    unknown_now.insert(project_id);
                    eprintln!("REAP stop failed project={} error={}", project_id, e);
                }
            }
        }
    }
    // stuck: due in this cycle and in the previous one. The reaper saw it and it is still due, which is the only
    // overdue number that means something is wrong.
    {
        let prev = prev_due().lock().unwrap();
        rep.stuck = due_now.intersection(&prev).count();
    }
    *prev_due().lock().unwrap() = due_now;
    // unknown by duration, not only by count: how long the oldest unanswered row has been that way.
    {
        let mut seen = unknown_since().lock().unwrap();
        seen.retain(|k, _| unknown_now.contains(k));
        for k in &unknown_now { seen.entry(*k).or_insert_with(std::time::Instant::now); }
        rep.unknown_longest_s = seen.values().map(|t| t.elapsed().as_secs()).max().unwrap_or(0);
        UNKNOWN_LONGEST.fetch_max(rep.unknown_longest_s, Relaxed);
    }
    CYCLES.fetch_add(1, Relaxed);
    RECONCILED.fetch_add(rep.reconciled as u64, Relaxed);
    STOPPED.fetch_add(rep.stopped as u64, Relaxed);
    OVERDUE.fetch_add(rep.overdue as u64, Relaxed);
    UNKNOWN.fetch_add(rep.unknown as u64, Relaxed);
    eprintln!("{}", rep.line());
    Ok(rep)
}

/// The loop main approved: one cycle every NEXUS_CONTAINER_REAP_SECONDS (default 60), forever, on the core's own
/// tokio runtime. A cycle that fails logs and the next one runs: a database blip must not end maintenance.
pub fn spawn_loop(st: Arc<AppState>) {
    let secs = std::env::var("NEXUS_CONTAINER_REAP_SECONDS").ok().and_then(|v| v.parse::<u64>().ok()).filter(|v| *v >= 5).unwrap_or(60);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(secs));
        loop {
            tick.tick().await;
            let d = CliDocker::new();
            if let Err(e) = cycle(&st, &d, None).await {
                eprintln!("REAP cycle failed: {}", e);
            }
        }
    });
    eprintln!("container maintenance loop started: every {}s", secs);
}

/// The router. Mounted only when the flag is on; with the flag off it does not exist, so a caller cannot tell a
/// closed route from a route that was never built.
pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/v1/projects/{project_id}/container", post(open).get(current))
        .route("/v1/projects/{project_id}/container/stop", post(stop_one))
        .route("/v1/projects/{project_id}/container/start", post(start_one))
        .route("/v1/sandbox/containers/reap", post(reap))
        .route("/v1/sandbox/containers/maintenance", axum::routing::get(maintenance))
}

fn row_json(r: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": r.get::<Uuid, _>("id"),
        "project_id": r.get::<Uuid, _>("project_id"),
        "container_id": r.get::<String, _>("container_id"),
        "state": r.get::<String, _>("state"),
        "host": r.get::<String, _>("host"),
        "created_at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at"),
        "started_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("started_at"),
        "last_used_at": r.get::<chrono::DateTime<chrono::Utc>, _>("last_used_at"),
    })
}


/// The project, only if it belongs to the caller's org. A project id from another org must look like one that does
/// not exist, not like one that exists and was refused.
async fn owned_project(st: &AppState, org: Uuid, project_id: Uuid) -> ApiResult<()> {
    let found: Option<Uuid> = sqlx::query_scalar("SELECT id FROM projects WHERE id=$1 AND org_id=$2")
        .bind(project_id).bind(org).fetch_optional(&st.pool).await?;
    match found {
        Some(_) => Ok(()),
        None => Err(ApiError::not_found()),
    }
}

fn docker() -> CliDocker {
    CliDocker::new()
}

/// POST /v1/projects/{id}/container: bring this project's container up, reusing what is already there.
/// - a running row is returned as-is (the measurement says a second mount would be a second workspace);
/// - a stopped row is started again, same container id (measured: stop/start 1.33 s, same id);
/// - no row means create, start and record.
pub async fn open(st: S, Path(project_id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &body).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    owned_project(&st, org, project_id).await?;
    let img = image().ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "NO_IMAGE", format!("{} is not set", IMAGE_ENV)))?;
    let d = docker();
    let existing = sqlx::query(concat!("SELECT ", cols!(), " FROM project_containers WHERE project_id=$1"))
        .bind(project_id).fetch_optional(&st.pool).await?;
    if let Some(r) = existing {
        let id: String = r.get("container_id");
        let state = State::parse(&r.get::<String, _>("state")).unwrap_or(State::Stopped);
        // Trust the row only as far as the daemon confirms it: the daemon is the truth about what is running.
        let live = d.state(&id).unwrap_or(State::Stopped);
        if live == State::Running {
            sqlx::query("UPDATE project_containers SET last_used_at=now() WHERE project_id=$1").bind(project_id).execute(&st.pool).await?;
            return Ok(reply(StatusCode::OK, json!({"container": row_json(&r), "reused": true})));
        }
        if state.can_start() {
            d.start(&id).map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, "DOCKER_START_FAILED", e))?;
            let r = sqlx::query(concat!("UPDATE project_containers SET state='running', started_at=now(), last_used_at=now() WHERE project_id=$1 RETURNING ", cols!()))
                .bind(project_id).fetch_one(&st.pool).await?;
            return Ok(reply(StatusCode::OK, json!({"container": row_json(&r), "reused": true})));
        }
    }
    let name = format!("nexus-proj-{}", project_id);
    let workspace = format!("{}/{}", workspace_root(), project_id);
    std::fs::create_dir_all(&workspace).map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "WORKSPACE", format!("{}: {}", workspace, e)))?;
    let container_id = d.create(&name, &img, &workspace).map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, "DOCKER_CREATE_FAILED", e))?;
    d.start(&container_id).map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, "DOCKER_START_FAILED", e))?;
    let r = sqlx::query(concat!("INSERT INTO project_containers(id, project_id, container_id, state, host, started_at) VALUES (gen_random_uuid(),$1,$2,'running',$3,now()) ON CONFLICT (project_id) WHERE state <> 'stopped' DO UPDATE SET state='running', started_at=now(), last_used_at=now() RETURNING ", cols!()))
        .bind(project_id).bind(&container_id).bind(&workspace).fetch_one(&st.pool).await?;
    Ok(reply(StatusCode::CREATED, json!({"container": row_json(&r), "reused": false})))
}

pub async fn current(st: S, Path(project_id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &[]).await?;
    owned_project(&st, caller.org(), project_id).await?;
    let r = sqlx::query(concat!("SELECT ", cols!(), " FROM project_containers WHERE project_id=$1"))
        .bind(project_id).fetch_optional(&st.pool).await?;
    match r {
        Some(r) => Ok(reply(StatusCode::OK, json!({"container": row_json(&r)}))),
        None => Ok(reply(StatusCode::OK, json!({"container": Value::Null}))),
    }
}

async fn set_state(st: &AppState, org: Uuid, project_id: Uuid, want: State) -> ApiResult<Response> {
    owned_project(st, org, project_id).await?;
    let r = sqlx::query(concat!("SELECT ", cols!(), " FROM project_containers WHERE project_id=$1"))
        .bind(project_id).fetch_optional(&st.pool).await?;
    let r = r.ok_or_else(ApiError::not_found)?;
    let id: String = r.get("container_id");
    let from = State::parse(&r.get::<String, _>("state")).unwrap_or(State::Stopped);
    if want == State::Stopped && !from.can_stop() {
        return Err(ApiError::conflict("NOT_RUNNING", "only a running container can be stopped"));
    }
    from.transition(want).map_err(|e| ApiError::conflict("ILLEGAL_TRANSITION", e))?;
    let d = docker();
    match want {
        State::Running => d.start(&id).map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, "DOCKER_START_FAILED", e))?,
        State::Stopped => d.stop(&id).map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, "DOCKER_STOP_FAILED", e))?,
        State::Created => {}
    }
    let r = sqlx::query(concat!("UPDATE project_containers SET state=$2, started_at=CASE WHEN $2='running' THEN now() ELSE started_at END, last_used_at=now() WHERE project_id=$1 RETURNING ", cols!()))
        .bind(project_id).bind(want.as_str()).fetch_one(&st.pool).await?;
    Ok(reply(StatusCode::OK, json!({"container": row_json(&r)})))
}

pub async fn stop_one(st: S, Path(project_id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &[]).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    set_state(&st, org, project_id, State::Stopped).await
}

pub async fn start_one(st: S, Path(project_id): Path<Uuid>, m: Method, uri: Uri, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &[]).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    set_state(&st, org, project_id, State::Running).await
}

/// POST /v1/sandbox/containers/reap: one maintenance cycle now, scoped to the caller's org. The background loop
/// calls the same function unscoped, so what an operator triggers and what runs every minute cannot drift apart.
pub async fn reap(st: S, m: Method, uri: Uri, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &[]).await?;
    let org = caller.org();
    st.rate(org, "write")?;
    let d = docker();
    let rep = cycle(&st, &d, Some(org)).await?;
    Ok(reply(StatusCode::OK, json!({"ttl_seconds": Reaper::from_env().ttl.as_secs(), "report": rep.line(),
        "rows": rep.rows, "reconciled": rep.reconciled, "stopped": rep.stopped, "overdue": rep.overdue, "unknown": rep.unknown,
        "stuck": rep.stuck, "unknown_longest_s": rep.unknown_longest_s, "stopped_projects": rep.stopped_projects})))
}

/// GET /v1/sandbox/containers/maintenance: the counters, so "is the loop alive" has an answer other than a log grep.
pub async fn maintenance(st: S, m: Method, uri: Uri, h: HeaderMap) -> ApiResult<Response> {
    let st = st.0;
    let caller = auth::any_caller(&st, &m, &uri, &h, &[]).await?;
    let _ = caller.org();
    let (cycles, reconciled, stopped, overdue, unknown, unknown_longest) = metrics();
    Ok(reply(StatusCode::OK, json!({"cycles": cycles, "reconciled": reconciled, "stopped": stopped, "overdue": overdue,
        "unknown": unknown, "unknown_longest_s": unknown_longest})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_created_container_can_start_and_a_running_one_can_stop() {
        assert!(State::Created.can_start());
        assert!(State::Running.can_stop());
        assert_eq!(State::Created.transition(State::Running).unwrap(), State::Running);
        assert_eq!(State::Running.transition(State::Stopped).unwrap(), State::Stopped);
    }

    #[test]
    fn a_stopped_container_comes_back_by_starting_the_same_row() {
        assert!(State::Stopped.can_start());
        assert_eq!(State::Stopped.transition(State::Running).unwrap(), State::Running);
    }

    #[test]
    fn illegal_transitions_are_refused_by_name() {
        assert!(State::Created.transition(State::Stopped).is_err());
        assert!(State::Running.transition(State::Created).is_err());
        assert!(State::Stopped.transition(State::Created).is_err());
        let e = State::Created.transition(State::Stopped).unwrap_err();
        assert!(e.contains("created -> stopped"), "{}", e);
    }

    #[test]
    fn stopping_a_stopped_container_is_not_a_transition() {
        assert!(!State::Stopped.can_stop());
        assert!(State::Stopped.transition(State::Stopped).is_err());
    }

    #[test]
    fn the_reaper_only_takes_running_containers_past_the_ttl() {
        let r = Reaper { ttl: Duration::from_secs(900) };
        assert!(!r.due(State::Running, Duration::from_secs(899)));
        assert!(r.due(State::Running, Duration::from_secs(900)));
        assert!(r.due(State::Running, Duration::from_secs(10_000)));
        assert!(!r.due(State::Stopped, Duration::from_secs(10_000)));
        assert!(!r.due(State::Created, Duration::from_secs(10_000)));
    }

    #[test]
    fn the_ttl_defaults_to_fifteen_minutes_and_ignores_junk() {
        std::env::remove_var("NEXUS_CONTAINER_IDLE_TTL_SECONDS");
        assert_eq!(Reaper::from_env().ttl, Duration::from_secs(900));
        std::env::set_var("NEXUS_CONTAINER_IDLE_TTL_SECONDS", "0");
        assert_eq!(Reaper::from_env().ttl, Duration::from_secs(900));
        std::env::set_var("NEXUS_CONTAINER_IDLE_TTL_SECONDS", "60");
        assert_eq!(Reaper::from_env().ttl, Duration::from_secs(60));
        std::env::remove_var("NEXUS_CONTAINER_IDLE_TTL_SECONDS");
    }

    #[test]
    fn the_flag_is_closed_unless_it_is_exactly_one() {
        std::env::remove_var(FLAG);
        assert!(!flag_on());
        for v in ["0", "true", "yes", ""] {
            std::env::set_var(FLAG, v);
            assert!(!flag_on(), "{:?} must not open the routes", v);
        }
        std::env::set_var(FLAG, "1");
        assert!(flag_on());
        std::env::remove_var(FLAG);
    }

    #[test]
    fn the_boot_check_refuses_the_flag_without_a_daemon_and_allows_it_off() {
        assert!(boot_check(false, false, None).is_ok(), "flag off: nothing to check, the routes do not exist");
        assert!(boot_check(false, true, None).is_ok());
        let e = boot_check(true, false, Some("img:1")).unwrap_err();
        assert!(e.contains("Docker daemon"), "{}", e);
        assert!(boot_check(true, true, Some("img:1")).is_ok());
    }

    #[test]
    fn the_boot_check_refuses_the_flag_without_an_image() {
        // there is no default image: a default would be a silent choice about what the user's code runs inside
        for img in [None, Some(""), Some("   ")] {
            let e = boot_check(true, true, img).unwrap_err();
            assert!(e.contains(IMAGE_ENV), "{:?} -> {}", img, e);
        }
        assert!(boot_check(true, true, Some("python:3.12-slim")).is_ok());
    }

    #[test]
    fn reconciliation_settles_every_disagreement_in_the_daemons_favour() {
        // the daemon is what is true
        assert_eq!(decide(State::Running, Ok(State::Stopped)), Reconcile::Set(State::Stopped));
        assert_eq!(decide(State::Running, Ok(State::Created)), Reconcile::Set(State::Created));
        assert_eq!(decide(State::Stopped, Ok(State::Running)), Reconcile::Set(State::Running));
        assert_eq!(decide(State::Created, Ok(State::Running)), Reconcile::Set(State::Running));
        // agreement writes nothing
        assert_eq!(decide(State::Running, Ok(State::Running)), Reconcile::Keep);
        assert_eq!(decide(State::Stopped, Ok(State::Stopped)), Reconcile::Keep);
        // no answer is not evidence: the row is left exactly as it was, whatever it said
        for row in [State::Running, State::Stopped, State::Created] {
            assert_eq!(decide(row, Err("docker inspect: connection refused".into())), Reconcile::Unknown,
                       "{:?} must not be changed on an unanswered daemon", row);
        }
    }

    #[test]
    fn the_cycle_line_names_both_numbers_that_say_whether_the_loop_is_alive() {
        let rep = CycleReport { rows: 5, reconciled: 2, stopped: 1, overdue: 3, unknown: 1, stuck: 1, unknown_longest_s: 3600, stopped_projects: vec![] };
        assert_eq!(rep.line(), "REAP rows=5 reconciled=2 stopped=1 overdue=3 unknown=1 unknown_longest_s=3600 stuck=1");
        // a quiet cycle still prints, so silence means the loop is dead rather than idle
        assert_eq!(CycleReport::default().line(), "REAP rows=0 reconciled=0 stopped=0 overdue=0 unknown=0 unknown_longest_s=0 stuck=0");
    }

    #[test]
    fn create_args_mount_the_workspace_and_label_the_container() {
        let a = create_args("nexus-proj-abc", "python:3.12-slim", "/tmp/ws/abc");
        assert_eq!(a[0], "create");
        assert_eq!(a[a.iter().position(|x| x == "--label").unwrap() + 1], "nexus.agentverse=container-lifecycle");
        assert!(a.contains(&"/tmp/ws/abc:/workspace".to_string()), "{:?}", a);
        assert_eq!(a[a.len() - 3], "python:3.12-slim");
        assert_eq!(&a[a.len() - 2..], &["sleep".to_string(), "infinity".to_string()]);
        assert!(a.contains(&"--name".to_string()));
    }

    #[test]
    fn only_three_docker_states_map_to_a_lifecycle_state() {
        assert_eq!(parse_state("running\n").unwrap(), State::Running);
        assert_eq!(parse_state("created").unwrap(), State::Created);
        assert_eq!(parse_state("exited").unwrap(), State::Stopped);
        // paused and dead are not "stopped": a paused container must not be reported as usable, and a dead one is
        // not a row we can start again
        for other in ["paused", "dead", "restarting", ""] {
            assert!(parse_state(other).is_err(), "{:?} must not map to a state", other);
        }
    }
}
