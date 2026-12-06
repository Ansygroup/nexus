//! Runtime abstraction (ADR-017): one `RuntimeAdapter` contract for every execution provider, and a router
//! that picks a runtime profile by hard constraints first (requirements, policy, budget, region,
//! availability) and only then by cost.
//!
//! Round 1 safety line: only `MockRuntime` is enabled. It runs a handful of NEXUS's OWN built-in handlers
//! (word count, sha256, uppercase, hold) on the caller's input; it never runs project code, never clones a
//! repository and never opens a network connection. The GitHub Actions, container, GPU and local adapters
//! are stubs: `validate` refuses with `RUNTIME_NOT_ENABLED` and nothing is ever submitted to a provider.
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
        for k in ["github_actions", "container", "gpu", "local"] {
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
        for k in ["github_actions", "container", "gpu", "local"] {
            let e = reg.get(k).unwrap().validate(&job(json!({"kind":"mock","handler":"word_count"}))).await.unwrap_err();
            assert_eq!(e.code(), "RUNTIME_NOT_ENABLED");
            assert!(reg.get(k).unwrap().submit(job(json!({"kind":"mock","handler":"word_count"}))).await.is_err());
        }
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
