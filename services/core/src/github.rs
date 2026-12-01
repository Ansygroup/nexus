//! GitHub client behind a trait (ADR-019). Read-only metadata only: repository info and branch → commit SHA.
//! Never clones, never downloads source, never runs anything.
//!
//! - `FakeGitHub` (default): answers from local fixture files `<dir>/<owner>/<repo>.json`. Used by every test.
//! - `LiveGitHub` (cargo feature `live-github` AND `NEXUS_GITHUB_MODE=live`): read-only GETs to api.github.com.
//!   Off by default. Unauthenticated by default (no token is ever sent); when `NEXUS_GITHUB_TOKEN` is set the
//!   requests carry it as `Authorization: Bearer` purely to raise the anonymous rate limit (e.g. CI runners
//!   sharing an egress IP). The token is never logged and never sent anywhere but api.github.com.
use async_trait::async_trait;
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct RepoInfo {
    pub full_name: String,
    pub private: bool,
    pub default_branch: String,
    pub license_spdx: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum GhError {
    NotFound,
    BranchNotFound,
    Unavailable(String),
    BadResponse(String),
}
impl GhError {
    pub fn code(&self) -> &'static str {
        match self {
            GhError::NotFound => "REPO_NOT_FOUND",
            GhError::BranchNotFound => "BRANCH_NOT_FOUND",
            GhError::Unavailable(_) => "GITHUB_UNAVAILABLE",
            GhError::BadResponse(_) => "GITHUB_BAD_RESPONSE",
        }
    }
    pub fn message(&self) -> String {
        match self {
            GhError::NotFound => "repository not found (or not public)".into(),
            GhError::BranchNotFound => "branch not found".into(),
            GhError::Unavailable(m) | GhError::BadResponse(m) => m.clone(),
        }
    }
}

#[async_trait]
pub trait GitHubClient: Send + Sync {
    fn mode(&self) -> &'static str;
    async fn repo(&self, owner: &str, repo: &str) -> Result<RepoInfo, GhError>;
    /// Resolve a branch name to the full 40-char commit SHA at its head right now.
    async fn resolve_branch(&self, owner: &str, repo: &str, branch: &str) -> Result<String, GhError>;
}

// ---------------------------------------------------------------- input validation (GitHub naming rules)
pub fn valid_owner(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 39 && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-')
}
pub fn valid_repo(s: &str) -> bool {
    !s.is_empty() && s.len() <= 100 && s != "." && s != ".." && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}
/// Conservative subset of git's ref-name rules: no `..`, no leading `-` or `/`, no trailing `/` or `.lock`,
/// no `@{`, only [A-Za-z0-9._/-], at most 255 bytes.
pub fn valid_branch(s: &str) -> bool {
    !s.is_empty() && s.len() <= 255 && !s.starts_with('-') && !s.starts_with('/') && !s.ends_with('/') && !s.ends_with(".lock")
        && !s.contains("..") && !s.contains("//") && !s.contains("@{")
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'/' | b'-'))
}

fn parse_repo(v: &Value) -> Result<RepoInfo, GhError> {
    Ok(RepoInfo {
        full_name: v["full_name"].as_str().ok_or_else(|| GhError::BadResponse("full_name missing".into()))?.to_string(),
        private: v["private"].as_bool().ok_or_else(|| GhError::BadResponse("private missing".into()))?,
        default_branch: v["default_branch"].as_str().ok_or_else(|| GhError::BadResponse("default_branch missing".into()))?.to_string(),
        license_spdx: v["license"]["spdx_id"].as_str().map(String::from),
    })
}

fn checked_sha(s: &str) -> Result<String, GhError> {
    let s = s.trim();
    if crate::manifest::valid_sha(s) { Ok(s.to_string()) } else { Err(GhError::BadResponse("provider returned a value that is not a 40-char commit SHA".into())) }
}

// ---------------------------------------------------------------- fake (fixtures)
pub struct FakeGitHub { pub dir: String }

impl FakeGitHub {
    fn load(&self, owner: &str, repo: &str) -> Result<Value, GhError> {
        // owner/repo were validated, so they can't contain `/` or `..`; lookup is case-insensitive like GitHub.
        let base = std::path::Path::new(&self.dir);
        let want = format!("{}/{}", owner.to_lowercase(), repo.to_lowercase());
        let rd = std::fs::read_dir(base).map_err(|_| GhError::Unavailable("fake GitHub fixture dir missing".into()))?;
        for o in rd.flatten() {
            if o.file_name().to_string_lossy().to_lowercase() != owner.to_lowercase() { continue; }
            for f in std::fs::read_dir(o.path()).into_iter().flatten().flatten() {
                let name = f.file_name().to_string_lossy().to_string();
                if let Some(stem) = name.strip_suffix(".json") {
                    if format!("{}/{}", owner.to_lowercase(), stem.to_lowercase()) == want {
                        let t = std::fs::read_to_string(f.path()).map_err(|e| GhError::Unavailable(e.to_string()))?;
                        return serde_json::from_str(&t).map_err(|e| GhError::BadResponse(e.to_string()));
                    }
                }
            }
        }
        Err(GhError::NotFound)
    }
}

#[async_trait]
impl GitHubClient for FakeGitHub {
    fn mode(&self) -> &'static str { "fake" }
    async fn repo(&self, owner: &str, repo: &str) -> Result<RepoInfo, GhError> {
        let v = self.load(owner, repo)?;
        if v["simulate"] == "unavailable" { return Err(GhError::Unavailable("fake GitHub: simulated outage".into())); }
        parse_repo(&v)
    }
    async fn resolve_branch(&self, owner: &str, repo: &str, branch: &str) -> Result<String, GhError> {
        let v = self.load(owner, repo)?;
        match v["branches"][branch].as_str() {
            Some(s) => checked_sha(s),
            None => Err(GhError::BranchNotFound),
        }
    }
}

// ---------------------------------------------------------------- live (opt-in smoke only)
#[cfg(feature = "live-github")]
pub struct LiveGitHub { pub base: String, pub token: Option<String> }

#[cfg(feature = "live-github")]
impl LiveGitHub {
    fn get(&self, path: &str, accept: &str) -> Result<String, GhError> {
        let url = format!("{}{}", self.base, path);
        // Honour HTTPS_PROXY/ALL_PROXY (this VM's egress goes through a proxy). Errors never echo the proxy URL.
        let agent = ureq::AgentBuilder::new().try_proxy_from_env(true).build();
        let mut req = agent.get(&url).set("User-Agent", "nexus-core-smoke (read-only)").set("Accept", accept)
            .timeout(std::time::Duration::from_secs(10));
        if let Some(t) = &self.token { req = req.set("Authorization", &format!("Bearer {}", t)); }
        match req.call() {
            Ok(r) => r.into_string().map_err(|e| GhError::BadResponse(e.to_string())),
            Err(ureq::Error::Status(404, _)) | Err(ureq::Error::Status(422, _)) => Err(GhError::NotFound),
            Err(ureq::Error::Status(code, _)) => Err(GhError::Unavailable(format!("api.github.com answered {}", code))),
            Err(e) => Err(GhError::Unavailable(format!("transport error: {:?}", e.kind()))),
        }
    }
}

#[cfg(feature = "live-github")]
#[async_trait]
impl GitHubClient for LiveGitHub {
    fn mode(&self) -> &'static str { "live" }
    async fn repo(&self, owner: &str, repo: &str) -> Result<RepoInfo, GhError> {
        let (b, p) = (self.base.clone(), format!("/repos/{}/{}", owner, repo));
        let me = LiveGitHub { base: b, token: self.token.clone() };
        let t = tokio::task::spawn_blocking(move || me.get(&p, "application/vnd.github+json")).await.map_err(|e| GhError::Unavailable(e.to_string()))??;
        parse_repo(&serde_json::from_str(&t).map_err(|e| GhError::BadResponse(e.to_string()))?)
    }
    async fn resolve_branch(&self, owner: &str, repo: &str, branch: &str) -> Result<String, GhError> {
        let (b, p) = (self.base.clone(), format!("/repos/{}/{}/commits/{}", owner, repo, branch));
        let me = LiveGitHub { base: b, token: self.token.clone() };
        let t = tokio::task::spawn_blocking(move || me.get(&p, "application/vnd.github.sha")).await.map_err(|e| GhError::Unavailable(e.to_string()))?
            .map_err(|e| if e == GhError::NotFound { GhError::BranchNotFound } else { e })?;
        checked_sha(&t)
    }
}

/// `NEXUS_GITHUB_MODE=live` only works in a build with `--features live-github`; otherwise startup refuses.
pub fn from_env(mode: &str, fixture_dir: &str) -> Result<Box<dyn GitHubClient>, String> {
    match mode {
        "fake" => Ok(Box::new(FakeGitHub { dir: fixture_dir.to_string() })),
        #[cfg(feature = "live-github")]
        "live" => Ok(Box::new(LiveGitHub { base: "https://api.github.com".into(),
            token: std::env::var("NEXUS_GITHUB_TOKEN").ok().filter(|s| !s.is_empty()) })),
        "live" => Err("NEXUS_GITHUB_MODE=live needs a build with --features live-github".into()),
        other => Err(format!("unknown NEXUS_GITHUB_MODE `{}` (fake|live)", other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_rules() {
        assert!(valid_owner("quillwort-labs") && !valid_owner("-x") && !valid_owner("a/b") && !valid_owner(&"a".repeat(40)));
        assert!(valid_repo("text-tools") && valid_repo("a.b_c") && !valid_repo("..") && !valid_repo("a/b") && !valid_repo(""));
        for ok in ["main", "release/1.2", "feature_x-1"] { assert!(valid_branch(ok), "{}", ok); }
        for bad in ["", "-x", "a..b", "a b", "a/", "x.lock", "a@{1}", "../etc", "a;rm", "refs//x"] { assert!(!valid_branch(bad), "{}", bad); }
    }

    #[tokio::test]
    async fn fake_resolves_from_fixtures_and_never_accepts_bad_shas() {
        let gh = FakeGitHub { dir: concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/github").into() };
        let r = gh.repo("quillwort-labs", "text-tools").await.unwrap();
        assert!(!r.private && r.default_branch == "main");
        let sha = gh.resolve_branch("Quillwort-Labs", "Text-Tools", "main").await.unwrap();
        assert!(crate::manifest::valid_sha(&sha));
        assert_eq!(gh.resolve_branch("quillwort-labs", "text-tools", "nope").await.unwrap_err(), GhError::BranchNotFound);
        assert_eq!(gh.repo("nobody-here", "nothing").await.unwrap_err(), GhError::NotFound);
        assert_eq!(gh.resolve_branch("quillwort-labs", "text-tools", "broken-sha").await.unwrap_err().code(), "GITHUB_BAD_RESPONSE");
        assert!(gh.repo("larkspur-co", "private-notes").await.unwrap().private);
    }

    #[test]
    fn live_mode_refused_without_feature() {
        #[cfg(not(feature = "live-github"))]
        assert!(from_env("live", "/x").is_err());
        assert!(from_env("bogus", "/x").is_err());
        assert_eq!(from_env("fake", "/x").unwrap().mode(), "fake");
    }
}
