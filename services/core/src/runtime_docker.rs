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
}

impl DockerRuntime {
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
        Ok(DockerRuntime { runner, staging, jobs: Arc::new(Mutex::new(HashMap::new())) })
    }

    pub fn runner_display(&self) -> String {
        self.runner.display().to_string()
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
        if !(1..=60).contains(&job.timeout_seconds) {
            return Err(RuntimeError::Invalid("timeout_seconds outside the sandbox policy ceiling (1..=60)".into()));
        }
        Ok(())
    }

    async fn submit(&self, job: JobSpec) -> RtResult<SubmitReceipt> {
        self.validate(&job).await?;
        let started = Instant::now();
        let id = format!("docker-{}", job.execution_id);
        let dir = self.staging.join(job.execution_id.to_string());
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
        let argv: Vec<String> = job.entrypoint["argv"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
        let image = job.entrypoint["image"].as_str().unwrap_or("").to_string();
        let runner = self.runner.clone();
        let timeout_s = job.timeout_seconds.to_string();
        // ADR-026: the container is named deterministically so cancel() can `docker rm -f` it mid-run.
        let name = format!("nexus-{}", job.execution_id);
        let jobs = Arc::clone(&self.jobs);
        let jid = id.clone();
        // tokio's `process` feature is not enabled in this crate; the runner is a bounded blocking call
        // on its own OS thread (the sandbox wall clock caps it at <=60s + grace).
        std::thread::spawn(move || {
            let out = std::process::Command::new("python3")
                .arg(&runner)
                .arg("--execute")
                .arg("--require-approval").arg("image")
                .arg("--timeout-s").arg(&timeout_s)
                .arg("--name").arg(&name)
                .arg(&image)
                .arg(&dir)
                .arg("--") // argparse: everything after is the entrypoint argv, even dash-leading args like `-c`
                .args(&argv)
                .output();
            let result = match out {
                Ok(o) => DockerRuntime::interpret(&job, o.status.code().unwrap_or(-1), &o.stdout, &o.stderr, started),
                Err(e) => RuntimeResult { status: RunStatus::Failed, output: None, error: Some(json!({"code": "SANDBOX_REFUSED_OR_FAILED", "message": format!("sandbox runner failed to start: {}", e)})), usage: json!({"duration_ms": started.elapsed().as_millis() as u64, "runtime": "container"}) },
            };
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
        DockerRuntime { runner: PathBuf::from("/nonexistent/runner.py"), staging: PathBuf::from("/tmp"), jobs: Arc::new(Mutex::new(HashMap::new())) }
    }
    fn job(entrypoint: Value) -> JobSpec {
        JobSpec {
            execution_id: Uuid::nil(),
            capability_key: "text.container_wc".into(),
            entrypoint,
            input: json!({"text": "hello world"}),
            output_schema: json!({"type": "object", "required": ["words", "chars"], "properties": {"words": {"type": "integer"}, "chars": {"type": "integer"}}}),
            timeout_seconds: 30,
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
