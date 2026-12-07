//! Runtime abstraction (ADR-017): one `RuntimeAdapter` contract for every execution provider, and a router
//! that picks a runtime profile by hard constraints first (requirements, policy, budget, region,
//! availability) and only then by cost.
//!
//! Round 1 safety line: two adapters are enabled, and neither runs project code.
//! - `MockRuntime` runs NEXUS's OWN pure handlers (word count, sha256, uppercase, hold) and never opens a socket.
//! - `LocalRuntime` runs NEXUS's OWN `fetch_url` handler, which performs one real HTTPS GET from this machine
//!   (owner decision 2026-12-07: the first capability that touches something outside). It never runs project
//!   code, never clones a repository, follows no redirects and refuses any non-public target.
//! The GitHub Actions, container and GPU adapters are stubs: `validate` refuses with `RUNTIME_NOT_ENABLED` and
//! nothing is ever submitted to a provider.
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq)]
#[allow(dead_code)] // `Queued` is reported by real asynchronous adapters; the mock answers synchronously.
pub enum RunStatus { Queued, Running, Succeeded, Failed, Cancelled }
impl RunStatus {
    pub fn as_str(&self) -> &'static str {
        match self { RunStatus::Queued => "queued", RunStatus::Running => "running", RunStatus::Succeeded => "succeeded", RunStatus::Failed => "failed", RunStatus::Cancelled => "cancelled" }
    }
    pub fn terminal(&self) -> bool { matches!(self, RunStatus::Succeeded | RunStatus::Failed | RunStatus::Cancelled) }
}

#[derive(Debug, Clone)]
pub struct JobSpec {
    pub execution_id: Uuid,
    pub capability_key: String,
    pub entrypoint: Value,
    pub input: Value,
    pub output_schema: Value,
    pub timeout_seconds: i64,
    /// ADR-043: the org that owns the run. Container runs require it (per-org staging, label, quota).
    pub org_id: Option<Uuid>,
    /// ADR-044: the project whose persistent workspace the run may use. `None` means the run gets no
    /// writable mount at all (analysis jobs and anything not tied to a project).
    pub project_id: Option<Uuid>,
}

#[derive(Debug, Clone)]
pub struct SubmitReceipt { pub provider_execution_id: String, pub status: RunStatus }

#[derive(Debug, Clone)]
pub struct RuntimeResult { pub status: RunStatus, pub output: Option<Value>, pub error: Option<Value>, pub usage: Value }

#[derive(Debug, Clone, PartialEq)]
pub enum RuntimeError {
    NotEnabled(String),
    Invalid(String),
    NotFound,
    AlreadyFinished,
}
impl RuntimeError {
    pub fn code(&self) -> &'static str {
        match self { RuntimeError::NotEnabled(_) => "RUNTIME_NOT_ENABLED", RuntimeError::Invalid(_) => "RUNTIME_REJECTED_JOB", RuntimeError::NotFound => "RUNTIME_JOB_NOT_FOUND", RuntimeError::AlreadyFinished => "EXECUTION_FINISHED" }
    }
    pub fn message(&self) -> String {
        match self { RuntimeError::NotEnabled(m) | RuntimeError::Invalid(m) => m.clone(), RuntimeError::NotFound => "unknown provider execution id".into(), RuntimeError::AlreadyFinished => "execution already finished".into() }
    }
}
pub type RtResult<T> = Result<T, RuntimeError>;

#[async_trait]
pub trait RuntimeAdapter: Send + Sync {
    fn name(&self) -> &'static str;
    fn enabled(&self) -> bool;
    async fn validate(&self, job: &JobSpec) -> RtResult<()>;
    async fn submit(&self, job: JobSpec) -> RtResult<SubmitReceipt>;
    async fn status(&self, provider_execution_id: &str) -> RtResult<RuntimeResult>;
    async fn cancel(&self, provider_execution_id: &str) -> RtResult<()>;
}

// ---------------------------------------------------------------- mock runtime (enabled)
struct MockJob { result: RuntimeResult }

#[derive(Default)]
pub struct MockRuntime { jobs: Mutex<HashMap<String, MockJob>> }

fn mock_output(handler: &str, input: &Value) -> Option<Value> {
    let text = input["text"].as_str().unwrap_or("");
    match handler {
        "word_count" => Some(json!({"words": text.split_whitespace().count(), "chars": text.chars().count()})),
        "sha256" => Some(json!({"sha256": crate::canon::sha256_hex(text.as_bytes())})),
        "uppercase" => Some(json!({"text": text.to_uppercase()})),
        _ => None,
    }
}

#[async_trait]
impl RuntimeAdapter for MockRuntime {
    fn name(&self) -> &'static str { "mock" }
    fn enabled(&self) -> bool { true }
    async fn validate(&self, job: &JobSpec) -> RtResult<()> {
        if job.entrypoint["kind"] != "mock" {
            return Err(RuntimeError::Invalid("the mock runtime only runs built-in mock handlers; this entrypoint needs a real isolated runtime".into()));
        }
        let h = job.entrypoint["handler"].as_str().unwrap_or("");
        if !crate::manifest::MOCK_HANDLERS.contains(&h) {
            return Err(RuntimeError::Invalid(format!("unknown mock handler `{}`", h)));
        }
        Ok(())
    }
    async fn submit(&self, job: JobSpec) -> RtResult<SubmitReceipt> {
        self.validate(&job).await?;
        let started = Instant::now();
        let h = job.entrypoint["handler"].as_str().unwrap_or("").to_string();
        let id = format!("mock-{}", job.execution_id);
        let result = if h == "hold_until_cancel" {
            RuntimeResult { status: RunStatus::Running, output: None, error: None, usage: json!({"duration_ms": 0, "capability": job.capability_key, "timeout_seconds": job.timeout_seconds}) }
        } else {
            let out = mock_output(&h, &job.input).unwrap_or(Value::Null);
            let errs = crate::manifest::validate_value(&job.output_schema, &out);
            let usage = json!({"duration_ms": started.elapsed().as_millis() as u64, "memory_mb_peak": null, "capability": job.capability_key,
                               "timeout_seconds": job.timeout_seconds, "note": "mock runtime; memory not measured"});
            if errs.is_empty() {
                RuntimeResult { status: RunStatus::Succeeded, output: Some(out), error: None, usage }
            } else {
                RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "OUTPUT_SCHEMA_MISMATCH", "errors": errs})), usage }
            }
        };
        let status = result.status.clone();
        self.jobs.lock().unwrap().insert(id.clone(), MockJob { result });
        Ok(SubmitReceipt { provider_execution_id: id, status })
    }
    async fn status(&self, id: &str) -> RtResult<RuntimeResult> {
        self.jobs.lock().unwrap().get(id).map(|j| j.result.clone()).ok_or(RuntimeError::NotFound)
    }
    async fn cancel(&self, id: &str) -> RtResult<()> {
        let mut m = self.jobs.lock().unwrap();
        let j = m.get_mut(id).ok_or(RuntimeError::NotFound)?;
        if j.result.status.terminal() {
            return Err(RuntimeError::AlreadyFinished);
        }
        j.result.status = RunStatus::Cancelled;
        Ok(())
    }
}

// ---------------------------------------------------------------- local runtime (enabled: one handler that goes outside)
//
// The first capability that touches something outside this machine (owner decision 2026-12-07): a real HTTPS
// GET, and a hash of the bytes the server actually sent. The limits are numbers, not intentions:
//   10s default timeout, 30s maximum   -> past it: UPSTREAM_TIMEOUT, never a hang
//   1 MiB default read cap, 4 MiB max  -> past it: BODY_TOO_LARGE with the byte count, never a silent truncation
//   public https only                  -> http:// is accepted only for loopback with NEXUS_LOCAL_FETCH_ALLOW_LOOPBACK=1
//   no redirects followed              -> a redirect is a way to reach a host the URL never named
//   a 4xx/5xx is a failure             -> UPSTREAM_STATUS carrying the status; an error page is not a result
// The hash is over the raw bytes (never over a cleaned-up string), so the same URL checked twice gives the same
// number until the server changes the bytes.
pub const FETCH_TIMEOUT_SECS_DEFAULT: u64 = 10;
pub const FETCH_TIMEOUT_SECS_MAX: u64 = 30;
pub const FETCH_MAX_BYTES_DEFAULT: u64 = 1024 * 1024;
pub const FETCH_MAX_BYTES_CAP: u64 = 4 * 1024 * 1024;

fn fetch_allowed_loopback() -> bool {
    std::env::var("NEXUS_LOCAL_FETCH_ALLOW_LOOPBACK").map(|v| v == "1").unwrap_or(false)
}

fn host_of(url: &str) -> Option<(&str, &str)> {
    let (scheme, rest) = if let Some(r) = url.strip_prefix("https://") { ("https", r) }
        else if let Some(r) = url.strip_prefix("http://") { ("http", r) } else { return None };
    let host_port = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host_port.is_empty() { return None; }
    let host = match host_port.rsplit_once(':') {
        Some((h, port)) if !port.is_empty() && port.bytes().all(|c| c.is_ascii_digit()) => h,
        _ => host_port,
    };
    Some((scheme, host))
}

fn is_loopback(host: &str) -> bool { matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1") }

fn is_private(host: &str) -> bool {
    if is_loopback(host) { return true; }
    let h = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified(),
            std::net::IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified(),
        };
    }
    // A single-label name ("intranet", "db") resolves inside somebody's network, not on the public internet.
    !h.contains('.')
}

/// The cheap refusal, before any socket is opened.
fn check_fetch_target(url: &str) -> Result<(), Value> {
    let (scheme, host) = host_of(url).ok_or_else(|| json!({
        "code": "URL_NOT_PUBLIC",
        "message": "url must be an absolute https URL; the capability fetches public pages only"}))?;
    if scheme == "http" {
        if is_loopback(host) && fetch_allowed_loopback() { return Ok(()); }
        return Err(json!({
            "code": "URL_NOT_PUBLIC",
            "message": "url must be https: a plain-http fetch is refused (http:// is allowed only for loopback in the test suite)"}));
    }
    if is_private(host) && !(is_loopback(host) && fetch_allowed_loopback()) {
        return Err(json!({
            "code": "URL_NOT_PUBLIC",
            "message": format!("host `{}` is loopback or private; this capability fetches public hosts only", host)}));
    }
    Ok(())
}

/// The hosts this capability may reach, declared in its own entrypoint. A generic "fetch anything" capability is
/// not offered: the allowlist is what makes "no credentials, no side effects" checkable by someone else.
fn allow_hosts_of(entrypoint: &Value) -> Vec<String> {
    entrypoint["allow_hosts"].as_array().map(|a| a.iter().filter_map(|h| h.as_str()).map(|h| h.to_ascii_lowercase()).collect()).unwrap_or_default()
}

fn fetch_url(entrypoint: &Value, input: &Value) -> Result<Value, Value> {
    let url = input["url"].as_str().unwrap_or("");
    check_fetch_target(url)?;
    let host = host_of(url).map(|(_, h)| h.to_ascii_lowercase()).unwrap_or_default();
    let allow = allow_hosts_of(entrypoint);
    if !allow.iter().any(|h| *h == host) {
        return Err(json!({"code": "URL_NOT_ALLOWED", "host": host, "allow_hosts": allow,
            "message": format!("host `{}` is not on this capability's allowlist", host)}));
    }
    let timeout = input["timeout_seconds"].as_u64().unwrap_or(FETCH_TIMEOUT_SECS_DEFAULT)
        .clamp(1, FETCH_TIMEOUT_SECS_MAX);
    let max_bytes = input["max_bytes"].as_u64().unwrap_or(FETCH_MAX_BYTES_DEFAULT)
        .clamp(1024, FETCH_MAX_BYTES_CAP);
    use std::io::Read as _;
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(timeout))
        .redirects(0)
        .build();
    match agent.get(url).call() {
        Ok(resp) => {
            let status = resp.status();
            let ctype = resp.header("content-type").unwrap_or("").to_string();
            let mut buf: Vec<u8> = Vec::new();
            resp.into_reader().take(max_bytes + 1).read_to_end(&mut buf)
                .map_err(|e| json!({"code": "UPSTREAM_READ_FAILED", "message": format!("the response could not be read: {}", e)}))?;
            if buf.len() as u64 > max_bytes {
                return Err(json!({"code": "BODY_TOO_LARGE", "status": status, "max_bytes": max_bytes,
                    "message": format!("the response is larger than the {} byte cap; nothing was hashed", max_bytes)}));
            }
            Ok(json!({
                "status": status,
                "bytes": buf.len(),
                "sha256": crate::canon::sha256_hex(&buf),
                "content_type": ctype,
                "limits": {"timeout_seconds": timeout, "max_bytes": max_bytes},
            }))
        }
        Err(ureq::Error::Status(status, _resp)) => Err(json!({
            "code": "UPSTREAM_STATUS", "status": status,
            "message": format!("the URL answered HTTP {}; a 4xx/5xx is not a successful fetch", status)})),
        Err(ureq::Error::Transport(t)) => {
            // A timeout and a dead host are different failures to the caller, so they get different codes.
            let timed_out = t.to_string().to_lowercase().contains("timed out") || format!("{:?}", t.kind()).contains("Timeout");
            Err(if timed_out {
                json!({"code": "UPSTREAM_TIMEOUT", "timeout_seconds": timeout,
                    "message": format!("the URL did not answer within {}s; nothing was hashed", timeout)})
            } else {
                json!({"code": "UPSTREAM_UNREACHABLE",
                    "message": format!("the URL could not be reached: {:?}", t.kind())})
            })
        }
    }
}

pub fn local_handler_output(entrypoint: &Value, handler: &str, input: &Value) -> Option<Result<Value, Value>> {
    match handler {
        "fetch_url" => Some(fetch_url(entrypoint, input)),
        _ => None,
    }
}

pub struct LocalJob { result: RuntimeResult }

#[derive(Default)]
pub struct LocalRuntime { jobs: Mutex<HashMap<String, LocalJob>> }

#[async_trait]
impl RuntimeAdapter for LocalRuntime {
    fn name(&self) -> &'static str { "local" }
    fn enabled(&self) -> bool { true }
    async fn validate(&self, job: &JobSpec) -> RtResult<()> {
        if job.entrypoint["kind"] != "local" {
            return Err(RuntimeError::Invalid("the local runtime runs built-in local handlers only (fetch_url); a project entrypoint needs an isolated runtime".into()));
        }
        let h = job.entrypoint["handler"].as_str().unwrap_or("");
        if !crate::manifest::LOCAL_HANDLERS.contains(&h) {
            return Err(RuntimeError::Invalid(format!("unknown local handler `{}`", h)));
        }
        Ok(())
    }
    async fn submit(&self, job: JobSpec) -> RtResult<SubmitReceipt> {
        self.validate(&job).await?;
        let started = Instant::now();
        let h = job.entrypoint["handler"].as_str().unwrap_or("").to_string();
        let id = format!("local-{}", job.execution_id);
        let usage = |ms: u128| json!({"duration_ms": ms, "memory_mb_peak": null, "capability": job.capability_key,
            "timeout_seconds": job.timeout_seconds, "note": "local runtime; one real HTTPS GET, no third-party code"});
        let result = match local_handler_output(&job.entrypoint, &h, &job.input) {
            Some(Ok(out)) => {
                let errs = crate::manifest::validate_value(&job.output_schema, &out);
                if errs.is_empty() {
                    RuntimeResult { status: RunStatus::Succeeded, output: Some(out), error: None, usage: usage(started.elapsed().as_millis()) }
                } else {
                    RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "OUTPUT_SCHEMA_MISMATCH", "errors": errs})), usage: usage(started.elapsed().as_millis()) }
                }
            }
            Some(Err(e)) => RuntimeResult { status: RunStatus::Failed, output: None, error: Some(e), usage: usage(started.elapsed().as_millis()) },
            None => RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "UNKNOWN_LOCAL_HANDLER"})), usage: usage(started.elapsed().as_millis()) },
        };
        let status = result.status.clone();
        self.jobs.lock().unwrap().insert(id.clone(), LocalJob { result });
        Ok(SubmitReceipt { provider_execution_id: id, status })
    }
    async fn status(&self, id: &str) -> RtResult<RuntimeResult> {
        self.jobs.lock().unwrap().get(id).map(|j| j.result.clone()).ok_or(RuntimeError::NotFound)
    }
    async fn cancel(&self, id: &str) -> RtResult<()> {
        let mut m = self.jobs.lock().unwrap();
        let j = m.get_mut(id).ok_or(RuntimeError::NotFound)?;
        if j.result.status.terminal() { return Err(RuntimeError::AlreadyFinished); }
        j.result.status = RunStatus::Cancelled;
        Ok(())
    }
}

// ---------------------------------------------------------------- stubs (not enabled)
pub struct StubRuntime { pub kind: &'static str }

impl StubRuntime {
    fn refuse(&self) -> RuntimeError {
        RuntimeError::NotEnabled(format!(
            "runtime `{}` is not enabled in this build: no real isolation boundary exists yet (ADR-017), so NEXUS does not execute third-party code",
            self.kind
        ))
    }
}

#[async_trait]
impl RuntimeAdapter for StubRuntime {
    fn name(&self) -> &'static str { self.kind }
    fn enabled(&self) -> bool { false }
    async fn validate(&self, _job: &JobSpec) -> RtResult<()> { Err(self.refuse()) }
    async fn submit(&self, _job: JobSpec) -> RtResult<SubmitReceipt> { Err(self.refuse()) }
    async fn status(&self, _id: &str) -> RtResult<RuntimeResult> { Err(self.refuse()) }
    async fn cancel(&self, _id: &str) -> RtResult<()> { Err(self.refuse()) }
}

pub struct Registry { adapters: HashMap<&'static str, Box<dyn RuntimeAdapter>>, submits: std::sync::atomic::AtomicU64 }

impl Registry {
    /// Mock enabled; every other adapter is a refusing stub. `disable_mock` exists for the
    /// "runtime unavailable" tests and is driven by NEXUS_DISABLE_MOCK_RUNTIME=1.
    pub fn new(disable_mock: bool) -> Self {
        let mut adapters: HashMap<&'static str, Box<dyn RuntimeAdapter>> = HashMap::new();
        if disable_mock {
            adapters.insert("mock", Box::new(StubRuntime { kind: "mock" }));
        } else {
            adapters.insert("mock", Box::new(MockRuntime::default()));
        }
        // `local` is enabled: it runs one built-in handler that makes a real HTTPS GET (see LocalRuntime).
        adapters.insert("local", Box::new(LocalRuntime::default()));
        for k in ["github_actions", "container", "gpu"] {
            adapters.insert(k, Box::new(StubRuntime { kind: k }));
        }
        Registry { adapters, submits: std::sync::atomic::AtomicU64::new(0) }
    }
    pub fn get(&self, kind: &str) -> Option<&dyn RuntimeAdapter> { self.adapters.get(kind).map(|b| b.as_ref()) }
    /// Replace the adapter for a kind (ADR-022: the real GitHub Actions dispatch adapter replaces the stub).
    pub fn insert(&mut self, adapter: Box<dyn RuntimeAdapter>) { self.adapters.insert(adapter.name(), adapter); }
    /// Every call site that submits to an adapter calls this first, so tests can prove a path submitted nothing.
    pub fn count_submit(&self) { self.submits.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
    pub fn submits(&self) -> u64 { self.submits.load(std::sync::atomic::Ordering::SeqCst) }
}

// ---------------------------------------------------------------- router
#[derive(Debug, Clone)]
pub struct Profile {
    pub id: Uuid,
    pub name: String,
    pub adapter: String,
    pub region: String,
    pub gpu: bool,
    pub vram_mb: i64,
    pub memory_mb: i64,
    pub max_timeout_seconds: i64,
    pub network: String,
    pub cost_micro_per_second: i64,
    pub enabled: bool,
}

#[derive(Debug, Clone)]
pub struct Requirements {
    pub kinds: Vec<String>, // preference order as declared in the manifest
    pub gpu: bool,
    pub vram_mb: i64,
    pub memory_mb: i64,
    pub region: String, // "any" or a region code
    pub network: String, // none | egress_allowlist (open never reaches the router)
    pub timeout_seconds: i64,
    pub budget_micro: i64,
}

#[derive(Debug, Clone)]
pub struct Candidate { pub profile: Profile, pub ok: bool, pub stage: &'static str, pub reason: String, pub estimated_cost_micro: i64 }

#[derive(Debug, Clone)]
pub struct Decision { pub chosen: Option<Candidate>, pub candidates: Vec<Candidate>, pub fallback_used: bool }

impl Decision {
    pub fn to_json(&self) -> Value {
        json!({
            "chosen": self.chosen.as_ref().map(|c| json!({"profile": c.profile.name, "adapter": c.profile.adapter, "estimated_cost_micro": c.estimated_cost_micro})),
            "fallback_used": self.fallback_used,
            "candidates": self.candidates.iter().map(|c| json!({"profile": c.profile.name, "adapter": c.profile.adapter, "ok": c.ok, "stage": c.stage, "reason": c.reason, "estimated_cost_micro": c.estimated_cost_micro})).collect::<Vec<_>>(),
        })
    }
    /// The reason the request cannot run, if it cannot: budget beats "unavailable" when budget was the
    /// only thing that stopped an otherwise suitable profile.
    pub fn failure_code(&self) -> Option<&'static str> {
        if self.chosen.is_some() { return None; }
        if self.candidates.iter().any(|c| c.stage == "budget") { Some("BUDGET_EXCEEDED") } else { Some("RUNTIME_UNAVAILABLE") }
    }
}

/// Hard constraints in a fixed order; the first failing stage is the recorded reason. Cost only orders
/// the profiles that passed every constraint. Pure function: availability comes in as a closure.
pub fn route(req: &Requirements, profiles: &[Profile], available: &dyn Fn(&str) -> bool) -> Decision {
    let mut cands = vec![];
    for p in profiles {
        let est = p.cost_micro_per_second.saturating_mul(req.timeout_seconds);
        let fail = |stage: &'static str, reason: String| Candidate { profile: p.clone(), ok: false, stage, reason, estimated_cost_micro: est };
        let c = if !req.kinds.iter().any(|k| k == &p.adapter) {
            fail("requirements", format!("capability does not allow runtime kind `{}`", p.adapter))
        } else if req.gpu && !p.gpu {
            fail("requirements", "GPU required".into())
        } else if req.vram_mb > p.vram_mb {
            fail("requirements", format!("needs {} MB VRAM, profile has {}", req.vram_mb, p.vram_mb))
        } else if req.memory_mb > p.memory_mb {
            fail("requirements", format!("needs {} MB memory, profile has {}", req.memory_mb, p.memory_mb))
        } else if req.timeout_seconds > p.max_timeout_seconds {
            fail("requirements", format!("timeout {} s above profile max {} s", req.timeout_seconds, p.max_timeout_seconds))
        } else if req.network == "none" && p.network != "none" {
            fail("policy", "profile network isolation is weaker than the capability allows".into())
        } else if req.network == "egress_allowlist" && p.network != "egress_allowlist" {
            fail("policy", "capability needs allowlisted egress; profile has none".into())
        } else if est > req.budget_micro {
            fail("budget", format!("estimated {} micro-credits above the budget of {}", est, req.budget_micro))
        } else if req.region != "any" && p.region != req.region {
            fail("region", format!("capability needs region `{}`, profile is `{}`", req.region, p.region))
        } else if !p.enabled || !available(&p.adapter) {
            fail("availability", format!("runtime `{}` is not enabled in this build", p.adapter))
        } else {
            Candidate { profile: p.clone(), ok: true, stage: "ok", reason: "all constraints met".into(), estimated_cost_micro: est }
        };
        cands.push(c);
    }
    let mut ok: Vec<&Candidate> = cands.iter().filter(|c| c.ok).collect();
    ok.sort_by(|a, b| a.estimated_cost_micro.cmp(&b.estimated_cost_micro).then(a.profile.name.cmp(&b.profile.name)));
    let chosen = ok.first().map(|c| (*c).clone());
    let fallback_used = chosen.as_ref().map(|c| req.kinds.first().map(|k| k != &c.profile.adapter).unwrap_or(false)).unwrap_or(false);
    Decision { chosen, candidates: cands, fallback_used }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prof(name: &str, adapter: &str, region: &str, gpu: bool, vram: i64, cost: i64, enabled: bool) -> Profile {
        Profile { id: Uuid::nil(), name: name.into(), adapter: adapter.into(), region: region.into(), gpu, vram_mb: vram, memory_mb: 4096,
                  max_timeout_seconds: 3600, network: "none".into(), cost_micro_per_second: cost, enabled }
    }
    fn profiles() -> Vec<Profile> {
        vec![prof("mock-local", "mock", "local", false, 0, 10, true), prof("container-eu", "container", "eu", false, 0, 15, false),
             prof("gpu-a10-us", "gpu", "us", true, 24576, 400, false)]
    }
    fn req(kinds: &[&str]) -> Requirements {
        Requirements { kinds: kinds.iter().map(|s| s.to_string()).collect(), gpu: false, vram_mb: 0, memory_mb: 128, region: "any".into(),
                       network: "none".into(), timeout_seconds: 60, budget_micro: 5000 }
    }
    fn only_mock(k: &str) -> bool { k == "mock" }

    #[test]
    fn fallback_to_compatible_mock_when_container_not_enabled() {
        let d = route(&req(&["container", "mock"]), &profiles(), &only_mock);
        assert_eq!(d.chosen.as_ref().unwrap().profile.adapter, "mock");
        assert!(d.fallback_used);
        assert!(d.candidates.iter().any(|c| c.profile.adapter == "container" && c.stage == "availability"));
    }

    #[test]
    fn gpu_only_capability_fails_safely() {
        let mut r = req(&["gpu"]);
        r.gpu = true;
        r.vram_mb = 8192;
        r.budget_micro = 1_000_000_000;
        let d = route(&r, &profiles(), &only_mock);
        assert!(d.chosen.is_none());
        assert_eq!(d.failure_code(), Some("RUNTIME_UNAVAILABLE"));
    }

    #[test]
    fn over_budget_is_reported_as_budget() {
        let mut r = req(&["mock"]);
        r.budget_micro = 100; // 10/s * 60 s = 600 > 100
        let d = route(&r, &profiles(), &only_mock);
        assert_eq!(d.failure_code(), Some("BUDGET_EXCEEDED"));
    }

    #[test]
    fn region_constraint_beats_cost() {
        let mut r = req(&["container", "mock"]);
        r.region = "eu".into();
        let d = route(&r, &profiles(), &only_mock);
        assert!(d.chosen.is_none()); // mock is cheaper but in the wrong region; container-eu is not enabled
        assert!(d.candidates.iter().any(|c| c.profile.adapter == "mock" && c.stage == "region"));
    }

    #[test]
    fn cheapest_wins_only_among_passing() {
        let mut ps = profiles();
        ps.push(prof("mock-b", "mock", "local", false, 0, 5, true));
        let d = route(&req(&["mock"]), &ps, &only_mock);
        assert_eq!(d.chosen.unwrap().profile.name, "mock-b");
    }

    #[tokio::test]
    async fn stubs_refuse_and_mock_runs_builtin_handlers_only() {
        let reg = Registry::new(false);
        let job = |ep: Value| JobSpec { execution_id: Uuid::new_v4(), capability_key: "text.word_count".into(), entrypoint: ep,
            input: json!({"text": "one two three"}), output_schema: json!({"type":"object"}), timeout_seconds: 10, org_id: None, project_id: None };
        for k in ["github_actions", "container", "gpu"] {
            let e = reg.get(k).unwrap().validate(&job(json!({"kind":"mock","handler":"word_count"}))).await.unwrap_err();
            assert_eq!(e.code(), "RUNTIME_NOT_ENABLED");
            assert!(reg.get(k).unwrap().submit(job(json!({"kind":"mock","handler":"word_count"}))).await.is_err());
        }
        // `local` is enabled, and it runs exactly one handler: fetch_url. Everything else is refused before any
        // socket opens, including a loopback target when the test switch is off.
        let l = reg.get("local").unwrap();
        assert!(l.validate(&job(json!({"kind":"mock","handler":"word_count"}))).await.is_err());
        assert!(l.validate(&job(json!({"kind":"local","handler":"word_count"}))).await.is_err());
        let private = l.submit(job(json!({"kind":"local","handler":"fetch_url"}))).await.unwrap();
        assert_eq!(private.status, RunStatus::Failed);
        let err = l.status(&private.provider_execution_id).await.unwrap().error.unwrap();
        assert_eq!(err["code"], "URL_NOT_PUBLIC");
        let m = reg.get("mock").unwrap();
        assert!(m.validate(&job(json!({"kind":"command","argv":["sh","-c","id"]}))).await.is_err());
        let r = m.submit(job(json!({"kind":"mock","handler":"word_count"}))).await.unwrap();
        assert_eq!(r.status, RunStatus::Succeeded);
        let s = m.status(&r.provider_execution_id).await.unwrap();
        assert_eq!(s.output.unwrap()["words"], 3);
        assert_eq!(m.cancel(&r.provider_execution_id).await.unwrap_err(), RuntimeError::AlreadyFinished);
        let h = m.submit(job(json!({"kind":"mock","handler":"hold_until_cancel"}))).await.unwrap();
        assert_eq!(h.status, RunStatus::Running);
        m.cancel(&h.provider_execution_id).await.unwrap();
        assert_eq!(m.status(&h.provider_execution_id).await.unwrap().status, RunStatus::Cancelled);
    }
}
