//! Public, credential-free verification for `tested` evidence (decision 2026-12-07).
//!
//! An unsigned evidence record may raise a capability to `tested` only when anyone else could re-run the
//! check without our keys: the run page and the artifact both have to be fetchable anonymously, and the
//! artifact has to hash to the recorded `artifact_sha256`. A check that needs our private key is not a
//! verification, it is our word.
//!
//! Deliberate choices:
//! - no proxy from the environment: a proxied fetch proves something about the proxy, not the public URL.
//! - bounded: a 10s timeout and an 8 MiB read cap, so a slow or endless URL cannot hang a request.
//! - `http://` is accepted only for loopback, which is how the suite proves every branch without the internet.
//!   Everything else must be `https://`.
//! - the result is computed once, at record time, and stored with the row (migration 0019).

use crate::canon;
use crate::error::ApiError;
use std::io::Read;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BYTES: u64 = 8 * 1024 * 1024;

fn is_loopback_host(host_port: &str) -> bool {
    let host = match host_port.rsplit_once(':') {
        Some((h, port)) if port.bytes().all(|c| c.is_ascii_digit()) && !port.is_empty() => h,
        _ => host_port,
    };
    matches!(host, "127.0.0.1" | "localhost" | "[::1]")
}

/// Scheme and host shape only: this is the cheap refusal, before any network call.
pub fn check_url_shape(url: &str, field: &'static str) -> Result<(), ApiError> {
    if let Some(rest) = url.strip_prefix("https://") {
        if !rest.is_empty() && !rest.starts_with('/') {
            return Ok(());
        }
    }
    if let Some(rest) = url.strip_prefix("http://") {
        if is_loopback_host(rest.split('/').next().unwrap_or("")) {
            return Ok(());
        }
    }
    Err(ApiError::bad(
        "EVIDENCE_URL_NOT_PUBLIC",
        format!("{} must be an https URL that anyone can open; http:// is accepted only for loopback, where the suite proves the check offline", field),
    ))
}

fn fetch(url: &str, field: &'static str, code: &'static str) -> Result<Vec<u8>, ApiError> {
    let agent = ureq::AgentBuilder::new().timeout(TIMEOUT).build();
    match agent.get(url).call() {
        Ok(resp) => {
            let mut buf = Vec::new();
            resp.into_reader()
                .take(MAX_BYTES)
                .read_to_end(&mut buf)
                .map_err(|e| ApiError::unprocessable(code, format!("{} could not be read: {}", field, e)))?;
            Ok(buf)
        }
        Err(ureq::Error::Status(status, _)) => Err(ApiError::unprocessable(
            code,
            format!("{} answered HTTP {}; it has to be reachable without a credential, so a refusal or a login wall is refused here", field, status),
        )),
        Err(ureq::Error::Transport(t)) => Err(ApiError::unprocessable(
            code,
            format!("{} was unreachable: {:?}", field, t.kind()),
        )),
    }
}

/// Fetch both public URLs and return the artifact hash that was actually seen.
pub fn verify(run_url: &str, artifact_url: &str, expected_sha256: &str) -> Result<String, ApiError> {
    check_url_shape(run_url, "run_url")?;
    check_url_shape(artifact_url, "artifact_url")?;
    fetch(run_url, "run_url", "EVIDENCE_RUN_UNREACHABLE")?;
    let body = fetch(artifact_url, "artifact_url", "EVIDENCE_ARTIFACT_UNREACHABLE")?;
    let got = canon::sha256_hex(&body);
    if got != expected_sha256 {
        return Err(ApiError::conflict(
            "EVIDENCE_HASH_MISMATCH",
            format!("artifact_url hashes to {} but the record claims {}; the evidence is refused", got, expected_sha256),
        ));
    }
    Ok(got)
}
