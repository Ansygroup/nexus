//! Docker container runtime (ADR-025): real local execution of `container`-kind capabilities through
//! `sandbox/runner.py` (ADR-021 fixed policy: no network, read-only root, non-root, caps dropped,
//! CPU/memory/pids/time limits, digest-pinned allowlisted images). The adapter never builds a docker
//! command itself; every run goes through the runner's policy and gates (`--require-approval image`:
//! the approval unit is the digest-pinned image on images.allowlist).
//!
//! Enablement is fail-closed like ADR-022: NEXUS_DOCKER_DISPATCH=1 + NEXUS_SANDBOX_ENABLE=1 + python3 +
//! docker + a passing negative-test log newer than runner.py, or the core refuses to start.
//! Contract: the validated input is staged as <staging>/<execution_id>/input.json (mounted /work,
//! read-only); the container prints the result JSON on stdout; the output-schema gate (ADR-022/#73)
//! applies to what it prints.
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use uuid::Uuid;

use super::runtime::{JobSpec, RunStatus, RuntimeAdapter, RuntimeError, RuntimeResult, RtResult, SubmitReceipt};

/// ADR-026: submit returns at once and the container runs on a background OS thread (bounded by the
/// sandbox wall clock, <=60s), so a cancel can land mid-run. A cancel that already landed wins over a
/// late finish: the killed container is the truth, not the runner's exit JSON.
#[derive(Debug, Clone)]
enum JobState {
    Running,
    Finished(RuntimeResult),
    Cancelled,
}

pub struct DockerRuntime {
    runner: PathBuf,
    staging: PathBuf,
    jobs: Arc<Mutex<HashMap<String, JobState>>>,
    /// ADR-043: running jobs per org; one org cannot starve the host or the other orgs.
    org_running: Arc<Mutex<HashMap<Uuid, usize>>>,
    org_max: usize,
    /// ADR-044: the persistent per-project tree (<workspaces>/<org>/<project>), never under staging.
    workspaces: PathBuf,
    workspace_quota_mb: u64,
}

/// Reserves one running slot for an org; released on drop, so every exit path frees it.
#[derive(Debug)]
struct OrgSlot { map: Arc<Mutex<HashMap<Uuid, usize>>>, org: Uuid }
impl Drop for OrgSlot {
    fn drop(&mut self) {
        let mut m = self.map.lock().unwrap();
        if let Some(n) = m.get_mut(&self.org) { *n = n.saturating_sub(1); if *n == 0 { m.remove(&self.org); } }
    }
}

impl DockerRuntime {
    /// ADR-044: <workspaces>/<org>/<project> - the only path a project's runs ever mount writable.
    fn workspace_path(root: &std::path::Path, org: Uuid, project: Uuid) -> PathBuf {
        root.join(org.to_string()).join(project.to_string())
    }

    /// Bytes used by a tree, for the quota check before a run starts.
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

    fn reserve(&self, org: Uuid) -> RtResult<OrgSlot> {
        let mut m = self.org_running.lock().unwrap();
        let n = m.entry(org).or_insert(0);
        if *n >= self.org_max {
            return Err(RuntimeError::Invalid(format!("ORG_QUOTA: this org already has {} container runs in flight (limit {})", n, self.org_max)));
        }
        *n += 1;
        Ok(OrgSlot { map: Arc::clone(&self.org_running), org })
    }

    pub fn from_env() -> Result<Self, String> {
        if std::env::var("NEXUS_SANDBOX_ENABLE").unwrap_or_default() != "1" {
            return Err("NEXUS_DOCKER_DISPATCH=1 needs NEXUS_SANDBOX_ENABLE=1 (ADR-021/ADR-025 gates)".into());
        }
        let runner = std::env::var("NEXUS_SANDBOX_RUNNER")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../sandbox/runner.py")); // services/core -> repo root -> sandbox/
        let runner = runner
            .canonicalize()
            .map_err(|e| format!("sandbox runner not found at {}: {}", runner.display(), e))?;
        for bin in ["python3", "docker"] {
            match std::process::Command::new(bin).arg("--version").output() {
                Ok(o) if o.status.success() => {}
                Ok(o) => return Err(format!("{} --version exited {}", bin, o.status)),
                Err(e) => return Err(format!("{} not available: {}", bin, e)),
            }
        }
        // Same freshness rule as runner.py, checked at boot so a missing gate fails fast and loud.
        let sandbox_dir = runner.parent().ok_or_else(|| "sandbox runner path has no parent".to_string())?;
        let logs_dir = sandbox_dir.join("tests").join("logs");
        let mut logs: Vec<PathBuf> = std::fs::read_dir(&logs_dir)
            .map_err(|_| "sandbox negative-test log directory missing; run sandbox/tests/negative_test.py on this host first".to_string())?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .map(|n| { let n = n.to_string_lossy(); n.starts_with("negative_test_") && n.ends_with(".log") })
                    .unwrap_or(false)
            })
            .collect();
        logs.sort();
        let latest = logs.last().ok_or_else(|| "no negative-test log; run sandbox/tests/negative_test.py first".to_string())?;
        if !std::fs::read_to_string(latest).map_err(|e| e.to_string())?.contains("ALL NEGATIVE TESTS PASSED") {
            return Err(format!("latest negative-test log {} is not a pass", latest.display()));
        }
        let log_mt = std::fs::metadata(latest).and_then(|m| m.modified()).map_err(|e| e.to_string())?;
        let run_mt = std::fs::metadata(&runner).and_then(|m| m.modified()).map_err(|e| e.to_string())?;
        if log_mt < run_mt {
            return Err("negative-test log older than runner.py; rerun the negative test".into());
        }
        let staging = std::env::var("NEXUS_SANDBOX_STAGING")
            .map(PathBuf::from)
            .unwrap_or_else(|_| sandbox_dir.join("staging"));
        std::fs::create_dir_all(&staging).map_err(|e| format!("staging dir {}: {}", staging.display(), e))?;
        // ADR-044: a project workspace outlives the run, so it lives in its own tree - and the two trees
        // must never nest, or a workspace could contain another run's staged input.
        let workspaces = std::env::var("NEXUS_SANDBOX_WORKSPACES")
            .map(PathBuf::from)
            .unwrap_or_else(|_| sandbox_dir.join("workspaces"));
        std::fs::create_dir_all(&workspaces).map_err(|e| format!("workspaces dir {}: {}", workspaces.display(), e))?;
        let ws_c = workspaces.canonicalize().map_err(|e| format!("workspaces dir: {}", e))?;
        let st_c = staging.canonicalize().map_err(|e| format!("staging dir: {}", e))?;
        if ws_c == st_c || ws_c.starts_with(&st_c) || st_c.starts_with(&ws_c) {
            return Err(format!("the workspace root {} and the staging root {} may not overlap (ADR-044)", ws_c.display(), st_c.display()));
        }
        let workspace_quota_mb = std::env::var("NEXUS_WORKSPACE_QUOTA_MB").ok().and_then(|v| v.parse::<u64>().ok()).filter(|n| (1..=10240).contains(n)).unwrap_or(256);
        let org_max = std::env::var("NEXUS_SANDBOX_ORG_MAX").ok().and_then(|v| v.parse::<usize>().ok()).filter(|n| (1..=16).contains(n)).unwrap_or(2);
        // Warm only when the sandbox is actually in use, and only with digests the allowlist already approved.
        // NEXUS_WARM_IMAGES=0 turns it off; the boot never waits for it.
        if std::env::var("NEXUS_SANDBOX_ENABLE").ok().as_deref() == Some("1")
            && std::env::var("NEXUS_WARM_IMAGES").ok().as_deref() != Some("0") {
            DockerRuntime::warm_images(sandbox_dir.join("images.allowlist"));
        }
        Ok(DockerRuntime { runner, staging, workspaces, workspace_quota_mb, jobs: Arc::new(Mutex::new(HashMap::new())), org_running: Arc::new(Mutex::new(HashMap::new())), org_max })
    }

    /// Pay the daemon's first-materialisation cost at boot instead of on a user's first request.
    ///
    /// 2026-12-08: on a fresh daemon the first `docker create` of an image cost 1,822 ms of a 2,556 ms cold path,
    /// and the next create of the same image cost 35-200 ms. So the expensive thing is the daemon meeting the
    /// image, not the bytes (a re-pull on a daemon that had already unpacked it was 1,090 ms and its next create
    /// 201 ms). One throwaway create per allowlisted image at boot moves that cost off the request path.
    ///
    /// Async (its own thread), idempotent (each digest once), and never fatal: every outcome is one stderr line
    /// and the boot carries on. The throwaway container is removed on every path, including a failed create.
    fn warm_images(allowlist: PathBuf) {
        std::thread::spawn(move || {
            let text = match std::fs::read_to_string(&allowlist) {
                Ok(t) => t,
                Err(e) => { eprintln!("WARMUP skip list={}: {}", allowlist.display(), e); return; }
            };
            let mut seen: Vec<String> = Vec::new();
            for line in text.lines() {
                let image = line.trim();
                if image.is_empty() || image.starts_with('#') || !image.contains("sha256:") { continue; }
                if seen.iter().any(|s| s == image) { continue; }   // idempotent: the same digest once
                seen.push(image.to_string());
                let tag: String = image.rsplit("sha256:").next().unwrap_or("image").chars().take(12).collect();
                let name = format!("nexus-warmup-{}", tag);
                // A leftover from an earlier boot must not make this a permanent no-op.
                let _ = std::process::Command::new("docker").args(["rm", "-f", &name]).output();
                let t0 = Instant::now();
                let created = std::process::Command::new("docker")
                    .args(["create", "--name", &name, "--network", "none", "--read-only", "--user", "65534:65534",
                           "--cap-drop", "ALL", "--security-opt", "no-new-privileges"])
                    .arg(image)
                    .output();
                let ms = t0.elapsed().as_millis();
                let ok = matches!(&created, Ok(o) if o.status.success());
                let _ = std::process::Command::new("docker").args(["rm", "-f", &name]).output(); // every path
                match created {
                    Ok(o) if ok => eprintln!("WARMUP image={} create_ms={} ok=true", image, ms),
                    Ok(o) => eprintln!("WARMUP image={} create_ms={} ok=false stderr={}", image, ms,
                                       String::from_utf8_lossy(&o.stderr).chars().take(200).collect::<String>()),
                    Err(e) => eprintln!("WARMUP image={} ok=false error={}", image, e),
                }
            }
        });
    }

    pub fn runner_display(&self) -> String {
        self.runner.display().to_string()
    }

    /// The runner's own breakdown, if it printed one (NEXUS_RUNNER_TIMINGS=1). Pure string work.
    /// The core adds its own marks around this; the two together are the split of `duration_ms`.
    fn runner_timings(stderr: &[u8]) -> Option<Value> {
        let text = String::from_utf8_lossy(stderr);
        let line = text.lines().find(|l| l.contains("RUNNER_TIMINGS "))?;
        let at = line.find("RUNNER_TIMINGS ")? + "RUNNER_TIMINGS ".len();
        serde_json::from_str::<Value>(&line[at..]).ok()
    }

    /// Turn the runner's process result into a RuntimeResult. Pure string/JSON work, unit-tested without Docker.
    fn interpret(job: &JobSpec, runner_exit: i32, runner_stdout: &[u8], runner_stderr: &[u8], started: Instant) -> RuntimeResult {
        let usage = |extra: Value| {
            let mut u = json!({"duration_ms": started.elapsed().as_millis() as u64, "capability": job.capability_key.clone(), "timeout_seconds": job.timeout_seconds, "runtime": "container"});
            u["extra"] = extra;
            u
        };
        let stderr_tail: String = String::from_utf8_lossy(runner_stderr).chars().take(500).collect();
        if runner_exit != 0 {
            return RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "SANDBOX_REFUSED_OR_FAILED", "runner_exit": runner_exit, "stderr": stderr_tail})), usage: usage(Value::Null) };
        }
        let parsed: Value = match serde_json::from_slice(runner_stdout) {
            Ok(v) => v,
            Err(e) => return RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "SANDBOX_RUNNER_ERROR", "message": format!("runner output is not JSON: {}", e)})) , usage: usage(Value::Null) },
        };
        if parsed["workspace_quota_exceeded"] == Value::Bool(true) {
            let max = parsed["workspace_max_mb"].as_u64().unwrap_or(0);
            return RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "WORKSPACE_QUOTA_EXCEEDED", "message": format!("the project workspace grew past its {} MiB quota; the run was killed", max)})), usage: usage(json!({"exit": -9})) };
        }
        if parsed["timeout"] == Value::Bool(true) {
            return RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "RUN_TIMEOUT", "message": "container exceeded the sandbox wall clock"})) , usage: usage(json!({"exit": -9})) };
        }
        let exit = parsed["exit"].as_i64().unwrap_or(-1);
        let truncated = parsed["output_truncated"] == Value::Bool(true);
        if exit != 0 {
            let tail: String = parsed["stderr"].as_str().unwrap_or("").chars().take(500).collect();
            return RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "CONTAINER_EXIT", "exit": exit, "stderr": tail})) , usage: usage(json!({"exit": exit})) };
        }
        let out_text = parsed["stdout"].as_str().unwrap_or("").trim().to_string();
        let out: Value = match serde_json::from_str(&out_text) {
            Ok(v) => v,
            Err(e) => return RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "OUTPUT_NOT_JSON", "message": format!("container stdout is not a JSON result: {}", e)})) , usage: usage(json!({"exit": 0, "output_truncated": truncated})) },
        };
        let errs = crate::manifest::validate_value(&job.output_schema, &out);
        if errs.is_empty() {
            RuntimeResult { status: RunStatus::Succeeded, output: Some(out), error: None, usage: usage(json!({"exit": 0, "output_truncated": truncated})) }
        } else {
            RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "OUTPUT_SCHEMA_MISMATCH", "errors": errs})), usage: usage(json!({"exit": 0, "output_truncated": truncated})) }
        }
    }
}

#[async_trait]
impl RuntimeAdapter for DockerRuntime {
    fn name(&self) -> &'static str { "container" }
    fn enabled(&self) -> bool { true }

    async fn validate(&self, job: &JobSpec) -> RtResult<()> {
        if job.entrypoint["kind"] != "command" {
            return Err(RuntimeError::Invalid("the container runtime runs `command` entrypoints inside a digest-pinned image; this entrypoint needs another runtime".into()));
        }
        let argv = job.entrypoint["argv"].as_array()
            .filter(|a| !a.is_empty() && a.iter().all(|x| x.is_string()))
            .ok_or_else(|| RuntimeError::Invalid("argv must be a non-empty list of strings".into()))?;
        if argv.len() > 32 || argv.iter().any(|a| a.as_str().unwrap_or("").len() > 4096) {
            return Err(RuntimeError::Invalid("argv too large for the sandbox policy".into()));
        }
        match job.entrypoint["image"].as_str() {
            Some(img) if crate::manifest::valid_image(img) => {}
            Some(_) => return Err(RuntimeError::Invalid("image must be `name@sha256:` + 64 lowercase hex characters".into())),
            None => return Err(RuntimeError::Invalid("container runs need entrypoint.image = name@sha256:<digest> (ADR-025)".into())),
        }
        if job.org_id.is_none() {
            return Err(RuntimeError::Invalid("ORG_REQUIRED: container runs are scoped to an org (ADR-043)".into()));
        }
        if !(1..=60).contains(&job.timeout_seconds) {
            return Err(RuntimeError::Invalid("timeout_seconds outside the sandbox policy ceiling (1..=60)".into()));
        }
        Ok(())
    }

    async fn submit(&self, job: JobSpec) -> RtResult<SubmitReceipt> {
        self.validate(&job).await?;
        let started = Instant::now();
        let id = format!("docker-{}", job.execution_id);
        let org = job.org_id.unwrap(); // validate() refused None
        let slot = self.reserve(org)?;
        // ADR-044: a project run gets its persistent workspace; a run with no project gets no writable mount.
        let ws = match job.project_id {
            Some(pid) => {
                let path = DockerRuntime::workspace_path(&self.workspaces, org, pid);
                std::fs::create_dir_all(&path).map_err(|e| RuntimeError::Invalid(format!("workspace dir: {}", e)))?;
                {
                    use std::os::unix::fs::PermissionsExt;
                    // The container runs as 65534:65534; the runner refuses a workspace it could not write.
                    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o777));
                }
                let used = DockerRuntime::dir_bytes(&path);
                if used > self.workspace_quota_mb * 1024 * 1024 {
                    return Err(RuntimeError::Invalid(format!("WORKSPACE_QUOTA_EXCEEDED: this project workspace holds {} MiB and its quota is {} MiB; nothing was run", used / (1024 * 1024), self.workspace_quota_mb)));
                }
                Some((path, pid))
            }
            None => None,
        };
        // ADR-043: staging/<org>/<execution>; the org dir is the only thing an org's job is ever mounted from.
        let org_dir = self.staging.join(org.to_string());
        let dir = org_dir.join(job.execution_id.to_string());
        std::fs::create_dir_all(&dir).map_err(|e| RuntimeError::Invalid(format!("staging dir: {}", e)))?;
        // input.json first, then the Running marker: a job that cannot stage never appears.
        std::fs::write(dir.join("input.json"), serde_json::to_vec(&job.input).map_err(|e| RuntimeError::Invalid(e.to_string()))?)
            .map_err(|e| RuntimeError::Invalid(format!("staging input.json: {}", e)))?;
        {
            let mut jobs = self.jobs.lock().unwrap();
            if jobs.contains_key(&id) {
                return Err(RuntimeError::Invalid("duplicate execution id".into()));
            }
            jobs.insert(id.clone(), JobState::Running);
        }
        // Everything before this point is the core preparing the run: validate, the org slot, the workspace
        // quota walk, and staging input.json. Everything after it is the child process.
        let staged = Instant::now();
        let argv: Vec<String> = job.entrypoint["argv"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
        let image = job.entrypoint["image"].as_str().unwrap_or("").to_string();
        let runner = self.runner.clone();
        let timeout_s = job.timeout_seconds.to_string();
        // ADR-026: the container is named deterministically so cancel() can `docker rm -f` it mid-run.
        let name = format!("nexus-{}", job.execution_id);
        let jobs = Arc::clone(&self.jobs);
        let jid = id.clone();
        let org_s = org.to_string();
        let ws_s = ws.clone();
        let quota_s = self.workspace_quota_mb.to_string();
        // tokio's `process` feature is not enabled in this crate; the runner is a bounded blocking call
        // on its own OS thread (the sandbox wall clock caps it at <=60s + grace).
        let timings_on = std::env::var("NEXUS_RUNNER_TIMINGS").ok().as_deref() == Some("1");
        std::thread::spawn(move || {
            let _slot = slot; // freed when the thread ends, however it ends
            let t_spawned = Instant::now();
            let mut cmd = std::process::Command::new("python3");
            cmd.arg(&runner)
                .arg("--execute")
                .arg("--require-approval").arg("image")
                .arg("--timeout-s").arg(&timeout_s)
                .arg("--name").arg(&name)
                .arg("--org").arg(&org_s);
            if let Some((path, pid)) = &ws_s {
                cmd.arg("--workspace").arg(path).arg("--project").arg(pid.to_string()).arg("--workspace-max-mb").arg(&quota_s);
            }
            cmd.arg(&image)
                .arg(&dir)
                .arg("--") // argparse: everything after is the entrypoint argv, even dash-leading args like `-c`
                .args(&argv);
            let out = cmd.output();
            let t_child = Instant::now();
            let (mut result, child_stderr) = match out {
                Ok(o) => (DockerRuntime::interpret(&job, o.status.code().unwrap_or(-1), &o.stdout, &o.stderr, started), Some(o.stderr)),
                Err(e) => (RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "SANDBOX_REFUSED_OR_FAILED", "message": format!("sandbox runner failed to start: {}", e)})), usage: json!({"duration_ms": started.elapsed().as_millis() as u64, "runtime": "container"}) }, None),
            };
            let _ = std::fs::remove_dir_all(&dir); // staged input does not outlive the run
            if timings_on {
                // The four parts of `duration_ms` the adapter used to report as one number, plus the runner's
                // own marks passed through unchanged so the child's share is not a subtraction we made up.
                let mut t = json!({
                    "prep_ms": staged.duration_since(started).as_millis() as u64,
                    "handoff_ms": t_spawned.duration_since(staged).as_millis() as u64,
                    "child_wall_ms": t_child.duration_since(t_spawned).as_millis() as u64,
                    "post_ms": t_child.elapsed().as_millis() as u64,
                });
                if let Some(err) = &child_stderr {
                    if let Some(rt) = DockerRuntime::runner_timings(err) {
                        // The runner prints {"runner_timings": {...}}; keep the marks, not the wrapper, so a
                        // reader of `usage.extra.timings.runner` sees gates_to_exit_ms directly.
                        t["runner"] = rt.get("runner_timings").cloned().unwrap_or(rt);
                    }
                }
                if !result.usage["extra"].is_object() { result.usage["extra"] = json!({}); }
                result.usage["extra"]["timings"] = t;
            }
            let mut m = jobs.lock().unwrap();
            // A cancel that landed while the container ran wins: the kill is the truth.
            if matches!(m.get(&jid), Some(JobState::Running)) {
                m.insert(jid, JobState::Finished(result));
            }
        });
        Ok(SubmitReceipt { provider_execution_id: id, status: RunStatus::Running })
    }

    async fn status(&self, id: &str) -> RtResult<RuntimeResult> {
        match self.jobs.lock().unwrap().get(id) {
            Some(JobState::Finished(r)) => Ok(r.clone()),
            Some(JobState::Running) => Ok(RuntimeResult { status: RunStatus::Running, output: None, error: None, usage: json!({"runtime": "container", "state": "running"}) }),
            Some(JobState::Cancelled) => Ok(RuntimeResult { status: RunStatus::Cancelled, output: None, error: Some(json!({"code": "CANCELLED", "message": "execution cancelled; the container was killed"})), usage: json!({"runtime": "container"}) }),
            None => Err(RuntimeError::NotFound),
        }
    }

    async fn cancel(&self, id: &str) -> RtResult<()> {
        let Some(name) = id.strip_prefix("docker-").map(|s| format!("nexus-{}", s)) else { return Err(RuntimeError::NotFound) };
        {
            let mut m = self.jobs.lock().unwrap();
            match m.get(id) {
                Some(JobState::Running) => {
                    m.insert(id.to_string(), JobState::Cancelled);
                }
                Some(JobState::Finished(_)) | Some(JobState::Cancelled) => return Err(RuntimeError::AlreadyFinished),
                None => return Err(RuntimeError::NotFound),
            }
        }
        // Kill the container (best effort; it may have just exited). The runner thread sees the kill and
        // its late result is discarded because the job state is already Cancelled.
        let _ = std::process::Command::new("docker").arg("rm").arg("-f").arg(&name).output();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn rt() -> DockerRuntime {
        DockerRuntime { runner: PathBuf::from("/nonexistent/runner.py"), staging: PathBuf::from("/tmp"), jobs: Arc::new(Mutex::new(HashMap::new())), org_running: Arc::new(Mutex::new(HashMap::new())), org_max: 2, workspaces: PathBuf::from("/tmp/ws"), workspace_quota_mb: 256 }
    }
    fn job(entrypoint: Value) -> JobSpec {
        JobSpec {
            execution_id: Uuid::nil(),
            capability_key: "text.container_wc".into(),
            entrypoint,
            input: json!({"text": "hello world"}),
            output_schema: json!({"type": "object", "required": ["words", "chars"], "properties": {"words": {"type": "integer"}, "chars": {"type": "integer"}}}),
            timeout_seconds: 30,
            org_id: Some(Uuid::from_u128(1)),
            project_id: None,
        }
    }
    fn cmd_ep(image: Option<&str>) -> Value {
        match image {
            Some(img) => json!({"kind": "command", "argv": ["python3", "-c", "print(1)"], "image": img}),
            None => json!({"kind": "command", "argv": ["python3", "-c", "print(1)"]}),
        }
    }

    #[tokio::test]
    async fn validate_accepts_a_pinned_command() {
        let j = job(cmd_ep(Some(&format!("python@sha256:{}", "a".repeat(64)))));
        assert!(rt().validate(&j).await.is_ok());
    }
    #[tokio::test]
    async fn validate_refuses_without_image() {
        let j = job(cmd_ep(None));
        let e = rt().validate(&j).await.unwrap_err();
        assert!(matches!(e, RuntimeError::Invalid(_)) && e.message().contains("entrypoint.image"));
    }
    #[tokio::test]
    async fn validate_refuses_bad_digest_and_tags() {
        for img in ["python:latest", "python@sha256:abc", &format!("python@sha256:{}", "A".repeat(64))] {
            let j = job(cmd_ep(Some(img)));
            assert!(rt().validate(&j).await.is_err(), "accepted {}", img);
        }
    }
    #[tokio::test]
    async fn validate_refuses_mock_entrypoint_and_big_timeout() {
        let j = job(json!({"kind": "mock", "handler": "word_count"}));
        assert!(rt().validate(&j).await.is_err());
        let mut j = job(cmd_ep(Some(&format!("python@sha256:{}", "a".repeat(64)))));
        j.timeout_seconds = 61;
        assert!(rt().validate(&j).await.is_err());
        j.timeout_seconds = 0;
        assert!(rt().validate(&j).await.is_err());
    }
    #[tokio::test]
    async fn interpret_success_validates_the_output_schema() {
        let runner_json = json!({"exit": 0, "stdout": "{\"words\": 2, \"chars\": 11}\n", "stderr": ""}).to_string();
        let r = DockerRuntime::interpret(&job(cmd_ep(None)), 0, runner_json.as_bytes(), b"", Instant::now());
        assert_eq!(r.status, RunStatus::Succeeded);
        assert_eq!(r.output.unwrap()["words"], json!(2));
    }
    #[tokio::test]
    async fn interpret_schema_mismatch_fails() {
        let runner_json = json!({"exit": 0, "stdout": "{\"words\": \"two\"}", "stderr": ""}).to_string();
        let r = DockerRuntime::interpret(&job(cmd_ep(None)), 0, runner_json.as_bytes(), b"", Instant::now());
        assert_eq!(r.status, RunStatus::Failed);
        assert_eq!(r.error.unwrap()["code"], json!("OUTPUT_SCHEMA_MISMATCH"));
    }
    #[tokio::test]
    async fn interpret_container_exit_timeout_and_garbage() {
        let j = job(cmd_ep(None));
        let r = DockerRuntime::interpret(&j, 0, json!({"exit": 3, "stdout": "", "stderr": "boom"}).to_string().as_bytes(), b"", Instant::now());
        assert_eq!(r.error.unwrap()["code"], json!("CONTAINER_EXIT"));
        let r = DockerRuntime::interpret(&j, 0, json!({"exit": -9, "timeout": true}).to_string().as_bytes(), b"", Instant::now());
        assert_eq!(r.error.unwrap()["code"], json!("RUN_TIMEOUT"));
        let r = DockerRuntime::interpret(&j, 0, json!({"exit": 0, "stdout": "not json", "stderr": ""}).to_string().as_bytes(), b"", Instant::now());
        assert_eq!(r.error.unwrap()["code"], json!("OUTPUT_NOT_JSON"));
        let r = DockerRuntime::interpret(&j, 2, b"", b"REFUSED: image must be digest-pinned", Instant::now());
        assert_eq!(r.error.unwrap()["code"], json!("SANDBOX_REFUSED_OR_FAILED"));
    }

    #[tokio::test]
    async fn adr043_container_runs_need_an_org() {
        let mut j = job(cmd_ep(Some(&format!("python@sha256:{}", "a".repeat(64)))));
        j.org_id = None;
        assert!(rt().validate(&j).await.unwrap_err().message().contains("ORG_REQUIRED"));
    }
    #[test]
    fn adr043_org_quota_is_per_org_and_released_on_drop() {
        let rt = rt();
        let (a, b) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let a1 = rt.reserve(a).unwrap();
        let _a2 = rt.reserve(a).unwrap();
        assert!(rt.reserve(a).unwrap_err().message().contains("ORG_QUOTA")); // org A is full
        let _b1 = rt.reserve(b).unwrap(); // org B is unaffected by A's load
        drop(a1);
        assert!(rt.reserve(a).is_ok()); // slot came back
    }

    #[test]
    fn adr044_workspace_paths_are_per_org_and_project() {
        let root = std::path::Path::new("/srv/ws");
        let (o, p) = (Uuid::from_u128(7), Uuid::from_u128(9));
        let a = DockerRuntime::workspace_path(root, o, p);
        assert_eq!(a, root.join(o.to_string()).join(p.to_string()));
        assert_ne!(a, DockerRuntime::workspace_path(root, Uuid::from_u128(8), p)); // another org
        assert_ne!(a, DockerRuntime::workspace_path(root, o, Uuid::from_u128(8))); // another project
    }
    #[tokio::test]
    async fn adr044_workspace_quota_failure_is_reported() {
        let runner_json = json!({"exit": -9, "workspace_quota_exceeded": true, "workspace_max_mb": 256}).to_string();
        let r = DockerRuntime::interpret(&job(cmd_ep(None)), 0, runner_json.as_bytes(), b"", Instant::now());
        assert_eq!(r.status, RunStatus::Failed);
        assert_eq!(r.error.unwrap()["code"], json!("WORKSPACE_QUOTA_EXCEEDED"));
    }
    #[test]
    fn adr044_dir_bytes_counts_the_whole_tree() {
        let d = std::env::temp_dir().join(format!("nexus-dirbytes-{}", Uuid::new_v4()));
        std::fs::create_dir_all(d.join("sub")).unwrap();
        std::fs::write(d.join("a.bin"), vec![0u8; 1024]).unwrap();
        std::fs::write(d.join("sub").join("b.bin"), vec![0u8; 2048]).unwrap();
        assert_eq!(DockerRuntime::dir_bytes(&d), 3072);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn adr026_status_and_cancel_state_machine() {
        let rt = rt();
        assert!(matches!(rt.cancel("docker-00000000-0000-0000-0000-000000000000").await, Err(RuntimeError::NotFound)));
        assert!(matches!(rt.status("docker-00000000-0000-0000-0000-000000000000").await, Err(RuntimeError::NotFound)));
        assert!(matches!(rt.cancel("nope").await, Err(RuntimeError::NotFound)));
        let id = "docker-11111111-1111-1111-1111-111111111111".to_string();
        rt.jobs.lock().unwrap().insert(id.clone(), JobState::Running);
        assert_eq!(rt.status(&id).await.unwrap().status, RunStatus::Running);
        rt.cancel(&id).await.unwrap(); // docker rm -f finds nothing here; best effort, still Ok
        assert_eq!(rt.status(&id).await.unwrap().status, RunStatus::Cancelled);
        assert!(matches!(rt.cancel(&id).await, Err(RuntimeError::AlreadyFinished)));
        let id2 = "docker-22222222-2222-2222-2222-222222222222".to_string();
        rt.jobs.lock().unwrap().insert(id2.clone(), JobState::Finished(RuntimeResult { status: RunStatus::Succeeded, output: Some(json!({})), error: None, usage: json!({}) }));
        assert!(matches!(rt.cancel(&id2).await, Err(RuntimeError::AlreadyFinished)));
        assert_eq!(rt.status(&id2).await.unwrap().status, RunStatus::Succeeded);
    }
}
