//! ADR-022: real invocation dispatch through GitHub Actions `workflow_dispatch`.
//!
//! Enabled only when `NEXUS_ACTIONS_DISPATCH=1` with `NEXUS_GITHUB_TOKEN` present (in CI this is
//! the per-run auto-issued GITHUB_TOKEN, which expires with the run; it is never logged). Optional
//! env: `NEXUS_ACTIONS_REPO` (default the NEXUS repo itself), `NEXUS_ACTIONS_WORKFLOW` (default
//! `capability-dispatch.yml`), `NEXUS_ACTIONS_REF` (default `main`).
//!
//! Trust model: the core never accepts workflow-originated callbacks. Dispatch inputs are visible
//! to anyone on a public repo, so nothing a run sends back can be trusted. Instead the core
//! dispatches, finds the run it created by its unique run name (`capdisp <execution_id>`), polls it
//! over the authenticated API, and on completion reads the job LOG for the result JSON the sandbox
//! step prints between marker lines. What is stored on the execution is what the core fetched
//! itself from the dispatch it made; the Actions run id lands in `executions.provider_execution_id`.
//!
//! v0 limits (documented in the ADR): the run wall-clock cap is the workflow's own
//! `timeout-minutes`; the core records `timeout_seconds` but does not kill over-running jobs.

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::runtime::{JobSpec, RunStatus, RtResult, RuntimeAdapter, RuntimeError, RuntimeResult, SubmitReceipt};

const RESULT_BEGIN: &str = "NEXUS-RESULT-BEGIN";
const RESULT_END: &str = "NEXUS-RESULT-END";

pub struct GithubActionsRuntime {
    base: String,
    repo: String,
    workflow: String,
    git_ref: String,
    token: String,
}

fn invalid(msg: impl Into<String>) -> RuntimeError { RuntimeError::Invalid(msg.into()) }

fn snippet(s: &str) -> String {
    let one_line = s.replace('\n', " ");
    one_line.chars().take(120).collect()
}

/// The plain-text job log prefixes every line with an ISO-8601 timestamp; strip it when present.
fn strip_ts(line: &str) -> &str {
    if line.len() > 29 {
        if let Some(pos) = line.find("Z ") {
            if pos < 40 { return &line[pos + 2..]; }
        }
    }
    line
}

/// The result JSON the workflow prints between the marker lines (multi-line pretty JSON is joined).
/// Markers must be the whole line: Actions echoes the emitter script into the log, and that source
/// text CONTAINS the marker strings without being a marker line (found the hard way, P2-17b run 46785540962).
fn extract_result(log: &str) -> Option<String> {
    let mut inside = false;
    let mut buf = String::new();
    for raw in log.lines() {
        let line = strip_ts(raw).trim();
        if line == RESULT_END { return if inside { Some(buf) } else { None }; }
        if inside { buf.push_str(line); }
        if line == RESULT_BEGIN { inside = true; }
    }
    None
}

impl GithubActionsRuntime {
    pub fn from_env() -> Result<Self, String> {
        let token = std::env::var("NEXUS_GITHUB_TOKEN")
            .map_err(|_| "NEXUS_ACTIONS_DISPATCH=1 needs NEXUS_GITHUB_TOKEN".to_string())?;
        if token.trim().is_empty() { return Err("NEXUS_GITHUB_TOKEN is empty".to_string()); }
        let repo = std::env::var("NEXUS_ACTIONS_REPO").unwrap_or_else(|_| "Ansygroup/nexus".to_string());
        let mut parts = repo.split('/');
        let (owner, name) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        if parts.next().is_some() || !crate::github::valid_owner(owner) || !crate::github::valid_repo(name) {
            return Err(format!("NEXUS_ACTIONS_REPO `{}` is not a valid owner/repo", repo));
        }
        let workflow = std::env::var("NEXUS_ACTIONS_WORKFLOW").unwrap_or_else(|_| "capability-dispatch.yml".to_string());
        if workflow.is_empty() || !workflow.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')) {
            return Err("NEXUS_ACTIONS_WORKFLOW must be a plain workflow file name".to_string());
        }
        let git_ref = std::env::var("NEXUS_ACTIONS_REF").unwrap_or_else(|_| "main".to_string());
        if !crate::github::valid_branch(&git_ref) { return Err(format!("NEXUS_ACTIONS_REF `{}` is not a valid ref", git_ref)); }
        Ok(Self { base: "https://api.github.com".to_string(), repo, workflow, git_ref, token })
    }

    pub fn repo(&self) -> &str { &self.repo }

    /// One authenticated GitHub API call. Never echoes the token; status codes are the only error detail.
    fn call(&self, method: &str, path: &str, body: Option<Value>) -> Result<(u16, String), RuntimeError> {
        let agent = ureq::AgentBuilder::new().try_proxy_from_env(true).build();
        let url = format!("{}{}", self.base, path);
        let req = match method { "POST" => agent.post(&url), _ => agent.get(&url) };
        let req = req
            .set("User-Agent", "nexus-core dispatch (ADR-022)")
            .set("Accept", "application/vnd.github+json")
            .set("X-GitHub-Api-Version", "2022-11-28")
            .set("Authorization", &format!("Bearer {}", self.token))
            .timeout(std::time::Duration::from_secs(20));
        let res = match body { Some(b) => req.send_json(b), None => req.call() };
        match res {
            Ok(r) => Ok((r.status(), r.into_string().map_err(|e| invalid(format!("github response not utf-8: {}", e)))?)),
            Err(ureq::Error::Status(code, r)) => Ok((code, r.into_string().unwrap_or_default())),
            Err(e) => Err(invalid(format!("github transport error: {:?}", e.kind()))),
        }
    }

    async fn http(&self, method: &'static str, path: String, body: Option<Value>) -> Result<(u16, String), RuntimeError> {
        let me = Self { base: self.base.clone(), repo: self.repo.clone(), workflow: self.workflow.clone(), git_ref: self.git_ref.clone(), token: self.token.clone() };
        tokio::task::spawn_blocking(move || me.call(method, &path, body))
            .await
            .map_err(|e| invalid(format!("dispatch http task failed to join: {}", e)))?
    }

    async fn get_json(&self, path: String) -> Result<Value, RuntimeError> {
        let (code, text) = self.http("GET", path, None).await?;
        if code == 404 { return Err(RuntimeError::NotFound); }
        if code != 200 { return Err(invalid(format!("github answered {} ({})", code, snippet(&text)))); }
        serde_json::from_str(&text).map_err(|e| invalid(format!("github returned non-json: {}", e)))
    }

    /// Run metadata + parsed result (when the run completed successfully) for one Actions run id.
    async fn poll_run(&self, run_id: &str) -> RtResult<RuntimeResult> {
        let run = self.get_json(format!("/repos/{}/actions/runs/{}", self.repo, run_id)).await?;
        let run_url = run["html_url"].as_str().unwrap_or_default().to_string();
        let usage = json!({"provider": "github_actions", "run_url": run_url});
        match run["status"].as_str() {
            Some("queued") | Some("waiting") | Some("pending") | Some("requested") => {
                Ok(RuntimeResult { status: RunStatus::Queued, output: None, error: None, usage })
            }
            Some("in_progress") => Ok(RuntimeResult { status: RunStatus::Running, output: None, error: None, usage }),
            Some("completed") => {
                let conclusion = run["conclusion"].as_str().unwrap_or_default();
                if conclusion == "cancelled" {
                    return Ok(RuntimeResult { status: RunStatus::Cancelled, output: None, error: None, usage });
                }
                // The job log is the result channel: the core reads it itself, over the authenticated API.
                let jobs = self.get_json(format!("/repos/{}/actions/runs/{}/jobs?per_page=1", self.repo, run_id)).await?;
                let job_id = jobs["jobs"].as_array().and_then(|js| js.first()).and_then(|j| j["id"].as_i64())
                    .ok_or_else(|| invalid("completed run has no job to read the log from"))?;
                let (lc, log) = self.http("GET", format!("/repos/{}/actions/jobs/{}/logs", self.repo, job_id), None).await?;
                if lc != 200 { return Err(invalid(format!("job log: github answered {}", lc))); }
                if conclusion != "success" {
                    let tail: String = log.lines().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
                    return Ok(RuntimeResult {
                        status: RunStatus::Failed, output: None, usage,
                        error: Some(json!({"code": "RUN_FAILED", "message": format!("workflow run concluded `{}`", conclusion), "run_url": run_url, "log_tail": snippet(&tail)})),
                    });
                }
                let Some(raw) = extract_result(&log) else {
                    return Ok(RuntimeResult {
                        status: RunStatus::Failed, output: None, usage,
                        error: Some(json!({"code": "RESULT_MISSING", "message": "the run succeeded but its log carries no result marker", "run_url": run_url})),
                    });
                };
                match serde_json::from_str::<Value>(&raw) {
                    Ok(out) => Ok(RuntimeResult { status: RunStatus::Succeeded, output: Some(out), error: None, usage }),
                    Err(e) => Ok(RuntimeResult {
                        status: RunStatus::Failed, output: None, usage,
                        error: Some(json!({"code": "RESULT_UNPARSEABLE", "message": format!("result marker is not json: {}", e), "run_url": run_url})),
                    }),
                }
            }
            _ => Ok(RuntimeResult { status: RunStatus::Queued, output: None, error: None, usage }),
        }
    }
}

#[async_trait]
impl RuntimeAdapter for GithubActionsRuntime {
    fn name(&self) -> &'static str { "github_actions" }
    fn enabled(&self) -> bool { true }

    /// Only two dispatch shapes exist. ADR-022: the pinned ripgrep sandbox recipe (command
    /// entrypoint running `sandbox/run_third_party.py`, bounded fixed-string pattern). ADR-023:
    /// `analysis.dispatch` (static analyzer; a valid owner/repo and a 40-hex pin). The pin for the
    /// sandbox recipe lives in the workflow file, never in dispatch inputs.
    async fn validate(&self, job: &JobSpec) -> RtResult<()> {
        if job.capability_key == "analysis.dispatch" {
            let owner = job.input["repo_owner"].as_str().unwrap_or_default();
            let name = job.input["repo_name"].as_str().unwrap_or_default();
            let sha = job.input["pinned_sha"].as_str().unwrap_or_default();
            if !crate::github::valid_owner(owner) || !crate::github::valid_repo(name) {
                return Err(invalid("analysis dispatch needs a valid repo_owner/repo_name"));
            }
            if sha.len() != 40 || !sha.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
                return Err(invalid("analysis dispatch needs a 40-hex lowercase pinned_sha"));
            }
            return Ok(());
        }
        let argv: Vec<&str> = job.entrypoint["argv"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
        if job.entrypoint["kind"].as_str() != Some("command") || !argv.iter().any(|a| a.ends_with("sandbox/run_third_party.py")) {
            return Err(invalid("this adapter dispatches only the pinned third-party sandbox recipe (entrypoint sandbox/run_third_party.py)"));
        }
        match job.input["pattern"].as_str() {
            Some(p) if !p.is_empty() && p.chars().count() <= 100 => {}
            _ => return Err(invalid("input.pattern must be a fixed string of 1-100 characters")),
        }
        if job.timeout_seconds < 1 || job.timeout_seconds > 3600 {
            return Err(invalid("timeout_seconds must be 1..3600 for an Actions dispatch"));
        }
        Ok(())
    }

    async fn submit(&self, job: JobSpec) -> RtResult<SubmitReceipt> {
        let eid = job.execution_id.to_string();
        // The inputs must exactly match the target workflow's declared inputs.
        let (workflow, inputs) = if job.capability_key == "analysis.dispatch" {
            ("analysis-dispatch.yml".to_string(), json!({
                "execution_id": eid,
                "repo_owner": job.input["repo_owner"].as_str().unwrap_or_default(),
                "repo_name": job.input["repo_name"].as_str().unwrap_or_default(),
                "pinned_sha": job.input["pinned_sha"].as_str().unwrap_or_default(),
            }))
        } else {
            (self.workflow.clone(), json!({
                "execution_id": eid,
                "capability_key": job.capability_key,
                "pattern": job.input["pattern"].as_str().unwrap_or_default(),
            }))
        };
        let (code, text) = self.http("POST", format!("/repos/{}/actions/workflows/{}/dispatches", self.repo, workflow), Some(json!({"ref": self.git_ref, "inputs": inputs}))).await?;
        if code != 204 {
            return Err(invalid(format!("workflow dispatch refused: github answered {} ({})", code, snippet(&text))));
        }
        // The dispatch response carries no run id; the run is found by its unique run name.
        let want = format!("capdisp {}", eid);
        let list_path = format!("/repos/{}/actions/workflows/{}/runs?event=workflow_dispatch&per_page=30", self.repo, workflow);
        for _ in 0..12 {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            if let Ok(v) = self.get_json(list_path.clone()).await {
                if let Some(run) = v["workflow_runs"].as_array().and_then(|rs| rs.iter().find(|r| r["name"].as_str() == Some(want.as_str()))) {
                    let id = run["id"].as_i64().ok_or_else(|| invalid("run row has no numeric id"))?;
                    return Ok(SubmitReceipt { provider_execution_id: id.to_string(), status: RunStatus::Queued });
                }
            }
        }
        Err(invalid("dispatch accepted but the run did not appear in the runs list within 60s"))
    }

    async fn status(&self, id: &str) -> RtResult<RuntimeResult> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) { return Err(RuntimeError::NotFound); }
        self.poll_run(id).await
    }

    async fn cancel(&self, id: &str) -> RtResult<()> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) { return Err(RuntimeError::NotFound); }
        let (code, _) = self.http("POST", format!("/repos/{}/actions/runs/{}/cancel", self.repo, id), Some(json!({}))).await?;
        match code {
            202 => Ok(()),
            404 => Err(RuntimeError::NotFound),
            c => Err(invalid(format!("cancel: github answered {}", c))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn result_marker_extraction_strips_log_timestamps() {
        let log = "2026-12-02T00:00:01.0000000Z noise\n2026-12-02T00:00:02.0000000Z NEXUS-RESULT-BEGIN\n2026-12-02T00:00:03.0000000Z {\"ok\":true}\n2026-12-02T00:00:04.0000000Z NEXUS-RESULT-END\n2026-12-02T00:00:05.0000000Z tail\n";
        assert_eq!(extract_result(log).as_deref(), Some("{\"ok\":true}"));
        assert!(extract_result("no markers here").is_none());
        assert!(extract_result("NEXUS-RESULT-BEGIN\n{}\n").is_none()); // never closed
        // The emitter script echoed into the log contains the marker strings inside code lines: not markers.
        let echo = "2026-12-02T00:00:01.0000000Z console.log(\"NEXUS-RESULT-BEGIN\");\n2026-12-02T00:00:02.0000000Z console.log(\"NEXUS-RESULT-END\");\n2026-12-02T00:00:03.0000000Z NEXUS-RESULT-BEGIN\n2026-12-02T00:00:04.0000000Z {\"ok\":true}\n2026-12-02T00:00:05.0000000Z NEXUS-RESULT-END\n";
        assert_eq!(extract_result(echo).as_deref(), Some("{\"ok\":true}"));
    }
}
