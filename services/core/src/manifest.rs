//! Capability manifests (ADR-016): validation of the manifest a project version declares, the trust policy
//! applied to it, commit-SHA validation, and a small JSON-Schema subset used to check execution inputs and
//! outputs. Pure functions only; no I/O. The JSON Schema in `contracts/capability-manifest.schema.json`
//! describes the same shape; `tests/capability_manifest_test.py` checks both agree on the fixtures.
use serde_json::{json, Value};
use std::collections::HashSet;

pub const RUNTIME_KINDS: [&str; 5] = ["mock", "github_actions", "container", "gpu", "local"];
pub const MOCK_HANDLERS: [&str; 4] = ["word_count", "sha256", "uppercase", "hold_until_cancel"];
/// Built-in handlers that run on this machine and touch something outside it. One entry, deliberately: a real
/// HTTPS GET with a hash of the bytes the server sent (owner decision 2026-12-07).
pub const LOCAL_HANDLERS: [&str; 1] = ["fetch_url"];
/// Licences the marketplace may list publicly in round 1 (SPDX ids). Others stay private with a warning.
pub const PERMISSIVE_LICENSES: [&str; 6] = ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0"];
const SCHEMA_KEYWORDS: [&str; 13] = [
    "type", "properties", "required", "additionalProperties", "enum", "minLength", "maxLength", "minimum",
    "maximum", "items", "maxItems", "description", "title",
];

#[derive(Debug, Clone, PartialEq)]
pub struct Issue {
    pub path: String,
    pub code: &'static str,
    pub message: String,
}
impl Issue {
    fn new(path: impl Into<String>, code: &'static str, message: impl Into<String>) -> Self {
        Issue { path: path.into(), code, message: message.into() }
    }
    pub fn to_json(&self) -> Value {
        json!({"path": self.path, "code": self.code, "message": self.message})
    }
}

/// Exactly 40 lowercase hex characters (a full git commit id). Short ids, branch names and tags are refused,
/// so a capability is always pinned to one immutable commit.
pub fn valid_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Digest-pinned OCI image reference (ADR-025): `name@sha256:` + 64 lowercase hex. The pinned image is
/// the executed code, so the digest must be exact - tags, short digests and uppercase are refused.
pub fn valid_image(s: &str) -> bool {
    let Some((name, digest)) = s.split_once("@sha256:") else { return false; };
    !name.is_empty()
        && name.len() <= 200
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-' | ':'))
        && digest.len() == 64
        && digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_key(k: &str) -> bool {
    let parts: Vec<&str> = k.split('.').collect();
    parts.len() >= 2
        && k.len() <= 64
        && parts.iter().all(|p| {
            let mut c = p.chars();
            matches!(c.next(), Some('a'..='z')) && c.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
        })
}

/// The kinds a declared output may be. A closed set, because "kind" is what a later reader trusts when it opens
/// the file: an unknown kind would be a promise nobody can keep.
pub const OUTPUT_KINDS: [&str; 3] = ["json", "text", "binary"];

/// Validate `io.outputs`: at most 20 items of `{path, kind}`. The path is relative to the project workspace, so an
/// absolute path or a `..` segment is refused here rather than resolved later: a manifest that can name a path
/// outside the workspace is a manifest that can ask the core to read something it must not.
pub fn check_outputs(v: &Value, path: &str) -> Vec<Issue> {
    let mut out = Vec::new();
    let items = match v.as_array() {
        Some(a) => a,
        None => { out.push(Issue::new(path.to_string(), "bad_outputs", "outputs must be a list of {path, kind}")); return out; }
    };
    if items.len() > 20 {
        out.push(Issue::new(path.to_string(), "bad_outputs", format!("outputs has {} items, the limit is 20", items.len())));
    }
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for (i, item) in items.iter().enumerate() {
        let p = format!("{}/{}", path, i);
        if item.as_object().map(|o| o.keys().all(|k| k == "path" || k == "kind")).unwrap_or(false) == false {
            out.push(Issue::new(p.clone(), "bad_outputs", "each output is exactly {path, kind}"));
            continue;
        }
        let pth = item["path"].as_str().unwrap_or("");
        let ok_path = !pth.is_empty() && pth.len() <= 200 && !pth.starts_with('/') && !pth.split('/').any(|seg| seg == ".." || seg.is_empty());
        if !ok_path {
            out.push(Issue::new(p.clone(), "bad_output_path", "output path must be relative to the workspace, 1..200 chars, with no empty or `..` segment"));
        } else if !seen.insert(pth) {
            out.push(Issue::new(p.clone(), "duplicate_output", format!("output `{}` is declared twice", pth)));
        }
        if !OUTPUT_KINDS.contains(&item["kind"].as_str().unwrap_or("")) {
            out.push(Issue::new(p, "bad_output_kind", format!("kind must be one of {}", OUTPUT_KINDS.join("|"))));
        }
    }
    out
}

fn only_keys(v: &Value, path: &str, allowed: &[&str], out: &mut Vec<Issue>) {
    if let Some(o) = v.as_object() {
        for k in o.keys() {
            if !allowed.contains(&k.as_str()) {
                out.push(Issue::new(format!("{}/{}", path, k), "unknown_field", format!("field `{}` is not part of manifest v1", k)));
            }
        }
    }
}

fn int_in(v: &Value, path: &str, min: i64, max: i64, out: &mut Vec<Issue>) -> Option<i64> {
    match v.as_i64() {
        Some(n) if n >= min && n <= max => Some(n),
        _ => {
            out.push(Issue::new(path, "out_of_range", format!("must be an integer {}..={}", min, max)));
            None
        }
    }
}

/// Checks that a schema only uses the keywords our validator enforces, so no constraint is silently ignored.
fn check_schema(s: &Value, path: &str, out: &mut Vec<Issue>, depth: usize) {
    let Some(o) = s.as_object() else {
        out.push(Issue::new(path, "bad_schema", "schema must be an object"));
        return;
    };
    if depth > 8 {
        out.push(Issue::new(path, "bad_schema", "schema nested deeper than 8 levels"));
        return;
    }
    for k in o.keys() {
        if !SCHEMA_KEYWORDS.contains(&k.as_str()) {
            out.push(Issue::new(format!("{}/{}", path, k), "unsupported_schema_keyword", format!("`{}` is not supported in v1 schemas", k)));
        }
    }
    match o.get("type").and_then(|t| t.as_str()) {
        Some("object" | "string" | "integer" | "number" | "boolean" | "array") => {}
        _ => out.push(Issue::new(format!("{}/type", path), "bad_schema", "type must be one of object,string,integer,number,boolean,array")),
    }
    if let Some(p) = o.get("properties") {
        match p.as_object() {
            Some(props) => {
                for (k, sub) in props {
                    check_schema(sub, &format!("{}/properties/{}", path, k), out, depth + 1);
                }
            }
            None => out.push(Issue::new(format!("{}/properties", path), "bad_schema", "properties must be an object")),
        }
    }
    if let Some(i) = o.get("items") {
        check_schema(i, &format!("{}/items", path), out, depth + 1);
    }
}

/// Validate a manifest for `expected_sha`. Returns every problem found (empty = valid).
pub fn validate_manifest(m: &Value, expected_sha: &str) -> Vec<Issue> {
    let mut out = vec![];
    if !m.is_object() {
        return vec![Issue::new("", "bad_manifest", "manifest must be a JSON object")];
    }
    only_keys(m, "", &["manifest_version", "project", "commit_sha", "license", "capabilities"], &mut out);
    let v11 = m["manifest_version"] == "1.1";
    if m["manifest_version"] != "1" && !v11 {
        out.push(Issue::new("/manifest_version", "bad_version", "manifest_version must be \"1\" or \"1.1\""));
    }
    if !m["project"].as_str().map(|s| !s.is_empty() && s.len() <= 63).unwrap_or(false) {
        out.push(Issue::new("/project", "missing_field", "project name is required"));
    }
    match m["commit_sha"].as_str() {
        Some(s) if !valid_sha(s) => out.push(Issue::new("/commit_sha", "invalid_commit_sha", "commit_sha must be 40 lowercase hex characters")),
        Some(s) if s != expected_sha => out.push(Issue::new("/commit_sha", "commit_mismatch", "manifest commit_sha differs from the analysed commit")),
        Some(_) => {}
        None => out.push(Issue::new("/commit_sha", "missing_field", "commit_sha is required")),
    }
    if !m["license"].as_str().map(|s| !s.is_empty()).unwrap_or(false) {
        out.push(Issue::new("/license", "missing_field", "license (SPDX id) is required"));
    }
    let caps = match m["capabilities"].as_array() {
        Some(c) if !c.is_empty() && c.len() <= 50 => c,
        _ => {
            out.push(Issue::new("/capabilities", "bad_capabilities", "capabilities must be an array of 1..50 items"));
            return out;
        }
    };
    let mut seen = HashSet::new();
    for (i, c) in caps.iter().enumerate() {
        let p = format!("/capabilities/{}", i);
        if !c.is_object() {
            out.push(Issue::new(&p, "bad_capability", "capability must be an object"));
            continue;
        }
        only_keys(c, &p, if v11 { &["key", "description", "input_schema", "output_schema", "runtime", "permissions", "execution_policy", "entrypoint", "setup", "io"] } else { &["key", "description", "input_schema", "output_schema", "runtime", "permissions", "execution_policy", "entrypoint"] }, &mut out);
        // v1.1 documentary fields. `setup` lists commands a project's own CI runs; they are DATA, never executed on add or analysis.
        if v11 && c.get("setup").is_some() {
            let sp = format!("{}/setup", p);
            only_keys(&c["setup"], &sp, &["steps"], &mut out);
            let ok = c["setup"]["steps"].as_array().map(|a| a.len() <= 20 && a.iter().all(|st| {
                st.as_object().map(|o| o.keys().all(|k| k == "command" || k == "from")).unwrap_or(false)
                    && st["command"].as_str().map(|x| !x.is_empty() && x.len() <= 300).unwrap_or(false)
                    && st["from"].as_str().map(|x| !x.is_empty() && x.len() <= 200).unwrap_or(false)
            })).unwrap_or(false);
            if !ok { out.push(Issue::new(format!("{}/steps", sp), "bad_setup", "setup.steps must be 0..20 items of {command (1..300 chars), from (1..200 chars)}")); }
        }
        if v11 && c.get("io").is_some() {
            let ip = format!("{}/io", p);
            only_keys(&c["io"], &ip, &["input_mode", "output_mode", "outputs"], &mut out);
            let im = matches!(c["io"]["input_mode"].as_str(), Some("argv" | "stdin_json" | "file_json" | "http"));
            let om = matches!(c["io"]["output_mode"].as_str(), Some("stdout_json" | "file_json" | "http"));
            if !im || !om { out.push(Issue::new(ip.clone(), "bad_io", "io needs input_mode argv|stdin_json|file_json|http and output_mode stdout_json|file_json|http")); }
            // 2026-12-10: a capability declares the files it is expected to produce. A run may not be recorded as
            // successful unless every one of them exists and is not empty, so "succeeded" cannot mean "ran and
            // wrote nothing". Declared here, checked where the run is recorded (capabilities::outputs_checked).
            if let Some(outs) = c["io"].get("outputs") {
                out.extend(check_outputs(outs, &format!("{}/outputs", ip)));
            }
        }
        match c["key"].as_str() {
            Some(k) if valid_key(k) => {
                if !seen.insert(k.to_string()) {
                    out.push(Issue::new(format!("{}/key", p), "duplicate_key", format!("capability key `{}` appears twice", k)));
                }
            }
            _ => out.push(Issue::new(format!("{}/key", p), "bad_key", "key must look like `area.action` (lowercase, dot-separated)")),
        }
        if !c["description"].as_str().map(|s| !s.is_empty() && s.len() <= 500).unwrap_or(false) {
            out.push(Issue::new(format!("{}/description", p), "missing_field", "description (1..500 chars) is required"));
        }
        for sk in ["input_schema", "output_schema"] {
            let s = &c[sk];
            if s.get("type").and_then(|t| t.as_str()) != Some("object") {
                out.push(Issue::new(format!("{}/{}", p, sk), "bad_schema", "top-level schema must be {\"type\":\"object\",...}"));
            }
            check_schema(s, &format!("{}/{}", p, sk), &mut out, 0);
        }
        // runtime requirements
        let r = &c["runtime"];
        let rp = format!("{}/runtime", p);
        if !r.is_object() {
            out.push(Issue::new(&rp, "missing_field", "runtime requirements are required"));
        } else {
            only_keys(r, &rp, &["kinds", "gpu", "vram_mb", "memory_mb", "region"], &mut out);
            match r["kinds"].as_array() {
                Some(k) if !k.is_empty() && k.iter().all(|x| x.as_str().map(|s| RUNTIME_KINDS.contains(&s)).unwrap_or(false)) => {}
                _ => out.push(Issue::new(format!("{}/kinds", rp), "bad_runtime_kind", "kinds must be a non-empty list of mock|github_actions|container|gpu|local")),
            }
            let gpu = r["gpu"].as_bool();
            if gpu.is_none() {
                out.push(Issue::new(format!("{}/gpu", rp), "missing_field", "gpu must be true or false"));
            }
            let vram = int_in(&r["vram_mb"], &format!("{}/vram_mb", rp), 0, 196_608, &mut out);
            if vram.unwrap_or(0) > 0 && gpu == Some(false) {
                out.push(Issue::new(format!("{}/vram_mb", rp), "inconsistent", "vram_mb > 0 requires gpu: true"));
            }
            int_in(&r["memory_mb"], &format!("{}/memory_mb", rp), 1, 65_536, &mut out);
            if !r["region"].as_str().map(|s| !s.is_empty() && s.len() <= 16).unwrap_or(false) {
                out.push(Issue::new(format!("{}/region", rp), "missing_field", "region is required (`any` or a region code)"));
            }
        }
        // permissions
        let pm = &c["permissions"];
        let pp = format!("{}/permissions", p);
        if !pm.is_object() {
            out.push(Issue::new(&pp, "missing_field", "permissions are required"));
        } else {
            only_keys(pm, &pp, &["network", "egress_allowlist", "secrets", "filesystem"], &mut out);
            match pm["network"].as_str() {
                Some("none" | "open") => {}
                Some("egress_allowlist") => {
                    let ok = pm["egress_allowlist"].as_array().map(|a| !a.is_empty() && a.len() <= 20 && a.iter().all(|h| h.as_str().map(|s| !s.is_empty() && !s.contains('/') && !s.contains('*')).unwrap_or(false))).unwrap_or(false);
                    if !ok {
                        out.push(Issue::new(format!("{}/egress_allowlist", pp), "bad_allowlist", "egress_allowlist needs 1..20 plain host names (no wildcards, no paths)"));
                    }
                }
                _ => out.push(Issue::new(format!("{}/network", pp), "bad_network", "network must be none|egress_allowlist|open")),
            }
            match pm["secrets"].as_array() {
                Some(a) if a.len() <= 10 && a.iter().all(|s| s.as_str().map(|x| !x.is_empty() && x.len() <= 64).unwrap_or(false)) => {}
                _ => out.push(Issue::new(format!("{}/secrets", pp), "bad_secrets", "secrets must be a list (0..10) of secret names, never values")),
            }
            match pm["filesystem"].as_str() {
                Some("none" | "read_only" | "scratch") => {}
                _ => out.push(Issue::new(format!("{}/filesystem", pp), "bad_filesystem", "filesystem must be none|read_only|scratch")),
            }
        }
        // execution policy
        let ep = &c["execution_policy"];
        let epp = format!("{}/execution_policy", p);
        if !ep.is_object() {
            out.push(Issue::new(&epp, "missing_field", "execution_policy is required"));
        } else {
            only_keys(ep, &epp, &["max_timeout_seconds", "max_cost_micro", "idempotent"], &mut out);
            int_in(&ep["max_timeout_seconds"], &format!("{}/max_timeout_seconds", epp), 1, 3600, &mut out);
            int_in(&ep["max_cost_micro"], &format!("{}/max_cost_micro", epp), 0, 1_000_000_000, &mut out);
            if !ep["idempotent"].is_boolean() {
                out.push(Issue::new(format!("{}/idempotent", epp), "missing_field", "idempotent must be true or false"));
            }
        }
        // entrypoint
        let e = &c["entrypoint"];
        let epn = format!("{}/entrypoint", p);
        match e["kind"].as_str() {
            Some("mock") => {
                only_keys(e, &epn, &["kind", "handler"], &mut out);
                if !e["handler"].as_str().map(|h| MOCK_HANDLERS.contains(&h)).unwrap_or(false) {
                    out.push(Issue::new(format!("{}/handler", epn), "unknown_handler", format!("mock handler must be one of {:?}", MOCK_HANDLERS)));
                }
            }
            Some("local") => {
                only_keys(e, &epn, &["kind", "handler", "allow_hosts"], &mut out);
                if !e["handler"].as_str().map(|h| LOCAL_HANDLERS.contains(&h)).unwrap_or(false) {
                    out.push(Issue::new(format!("{}/handler", epn), "unknown_handler", format!("local handler must be one of {:?}", LOCAL_HANDLERS)));
                }
                // The hosts the handler may reach, named here so the limit travels with the capability.
                match e["allow_hosts"].as_array() {
                    Some(a) if !a.is_empty() && a.len() <= 20
                        && a.iter().all(|h| h.as_str().map(|x| !x.is_empty() && !x.contains('/') && !x.contains('*')).unwrap_or(false)) => {}
                    _ => out.push(Issue::new(format!("{}/allow_hosts", epn), "bad_allowlist",
                        "a local handler needs 1..20 plain host names it may reach (no wildcards, no paths)")),
                }
            }
            Some("command") => {
                // Recorded for later isolated runtimes; never executed in round 1.
                only_keys(e, &epn, &["kind", "argv", "image"], &mut out);
                if !e["argv"].as_array().map(|a| !a.is_empty() && a.iter().all(|x| x.is_string())).unwrap_or(false) {
                    out.push(Issue::new(format!("{}/argv", epn), "bad_entrypoint", "argv must be a non-empty list of strings"));
                }
                // ADR-025: optional digest-pinned image for the container runtime
                if let Some(img) = e.get("image") {
                    if !img.as_str().map(valid_image).unwrap_or(false) {
                        out.push(Issue::new(format!("{}/image", epn), "bad_entrypoint", "image must be `name@sha256:` + 64 lowercase hex characters"));
                    }
                }
            }
            _ => out.push(Issue::new(&epn, "bad_entrypoint", "entrypoint.kind must be mock|command")),
        }
    }
    out
}

/// Trust policy on a structurally valid manifest. Round 1 has no secret store and no network isolation,
/// so: untrusted projects may not ask for secrets or open network; nobody gets open network.
pub fn trust_issues(m: &Value, trust_level: &str) -> Vec<Issue> {
    let mut out = vec![];
    for (i, c) in m["capabilities"].as_array().into_iter().flatten().enumerate() {
        let p = format!("/capabilities/{}/permissions", i);
        let secrets = c["permissions"]["secrets"].as_array().map(|a| !a.is_empty()).unwrap_or(false);
        let open = c["permissions"]["network"] == "open";
        if trust_level == "untrusted" {
            if secrets {
                out.push(Issue::new(format!("{}/secrets", p), "untrusted_secrets", "an untrusted project may not request secrets"));
            }
            if open {
                out.push(Issue::new(format!("{}/network", p), "untrusted_network", "an untrusted project may not request open network access"));
            }
        } else {
            if secrets {
                out.push(Issue::new(format!("{}/secrets", p), "secrets_not_available", "no secret store exists in this round; secrets cannot be granted"));
            }
            if open {
                out.push(Issue::new(format!("{}/network", p), "open_network_not_allowed", "open network access is never granted in the sandbox"));
            }
        }
    }
    out
}

pub fn license_permissive(m: &Value) -> bool {
    m["license"].as_str().map(|l| PERMISSIVE_LICENSES.contains(&l)).unwrap_or(false)
}

/// Validate `v` against the supported JSON-Schema subset. Returns the first few errors.
pub fn validate_value(schema: &Value, v: &Value) -> Vec<String> {
    let mut errs = vec![];
    walk(schema, v, "", &mut errs);
    errs.truncate(10);
    errs
}

fn walk(s: &Value, v: &Value, path: &str, errs: &mut Vec<String>) {
    let at = if path.is_empty() { "/".to_string() } else { path.to_string() };
    let ty = s["type"].as_str().unwrap_or("");
    let ok_type = match ty {
        "object" => v.is_object(),
        "string" => v.is_string(),
        "integer" => v.is_i64() || v.is_u64(),
        "number" => v.is_number(),
        "boolean" => v.is_boolean(),
        "array" => v.is_array(),
        _ => false,
    };
    if !ok_type {
        errs.push(format!("{}: expected {}", at, ty));
        return;
    }
    if let Some(en) = s["enum"].as_array() {
        if !en.contains(v) {
            errs.push(format!("{}: not one of the allowed values", at));
        }
    }
    if let Some(t) = v.as_str() {
        let n = t.chars().count() as u64;
        if s["minLength"].as_u64().map(|m| n < m).unwrap_or(false) { errs.push(format!("{}: shorter than minLength", at)); }
        if s["maxLength"].as_u64().map(|m| n > m).unwrap_or(false) { errs.push(format!("{}: longer than maxLength", at)); }
    }
    if let Some(x) = v.as_f64() {
        if s["minimum"].as_f64().map(|m| x < m).unwrap_or(false) { errs.push(format!("{}: below minimum", at)); }
        if s["maximum"].as_f64().map(|m| x > m).unwrap_or(false) { errs.push(format!("{}: above maximum", at)); }
    }
    if let Some(a) = v.as_array() {
        if s["maxItems"].as_u64().map(|m| a.len() as u64 > m).unwrap_or(false) { errs.push(format!("{}: more than maxItems", at)); }
        if s.get("items").is_some() {
            for (i, item) in a.iter().enumerate() {
                walk(&s["items"], item, &format!("{}/{}", path, i), errs);
            }
        }
    }
    if let Some(o) = v.as_object() {
        let props = s["properties"].as_object();
        for r in s["required"].as_array().into_iter().flatten() {
            if let Some(k) = r.as_str() {
                if !o.contains_key(k) { errs.push(format!("{}: missing required `{}`", at, k)); }
            }
        }
        for (k, val) in o {
            match props.and_then(|p| p.get(k)) {
                Some(sub) => walk(sub, val, &format!("{}/{}", path, k), errs),
                None => {
                    if s["additionalProperties"] == false {
                        errs.push(format!("{}: unexpected property `{}`", at, k));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SHA: &str = "4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123";

    fn fixture(name: &str) -> Value {
        let p = format!("{}/fixtures/capability/{}", env!("CARGO_MANIFEST_DIR"), name);
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    #[test]
    fn sha_validation() {
        assert!(valid_sha(SHA));
        assert!(!valid_sha("4f2c9a1"));
        assert!(!valid_sha(&SHA.to_uppercase()));
        assert!(!valid_sha("main"));
        assert!(!valid_sha(&format!("{}0", SHA)));
        assert!(!valid_sha("g".repeat(40).as_str()));
    }

    #[test]
    fn valid_fixture_passes() {
        let m = fixture("word_tools.json");
        assert_eq!(validate_manifest(&m, SHA), vec![]);
        assert_eq!(trust_issues(&m, "untrusted"), vec![]);
        assert!(license_permissive(&m));
    }

    #[test]
    fn invalid_fixture_reports_each_problem() {
        let m = fixture("invalid_manifest.json");
        let codes: Vec<&str> = validate_manifest(&m, SHA).iter().map(|i| i.code).collect();
        for c in ["bad_version", "bad_key", "bad_runtime_kind", "unknown_handler", "unsupported_schema_keyword", "unknown_field"] {
            assert!(codes.contains(&c), "missing {} in {:?}", c, codes);
        }
    }

    #[test]
    fn commit_mismatch_rejected() {
        let m = fixture("word_tools.json");
        let other = "0".repeat(40);
        assert!(validate_manifest(&m, &other).iter().any(|i| i.code == "commit_mismatch"));
    }

    #[test]
    fn trust_policy() {
        let s = fixture("wants_secrets.json");
        assert_eq!(validate_manifest(&s, SHA), vec![]);
        assert!(trust_issues(&s, "untrusted").iter().any(|i| i.code == "untrusted_secrets"));
        assert!(trust_issues(&s, "reviewed").iter().any(|i| i.code == "secrets_not_available"));
        let n = fixture("wants_open_network.json");
        assert_eq!(validate_manifest(&n, SHA), vec![]);
        assert!(trust_issues(&n, "untrusted").iter().any(|i| i.code == "untrusted_network"));
        assert!(trust_issues(&n, "reviewed").iter().any(|i| i.code == "open_network_not_allowed"));
    }

    #[test]
    fn value_validation_subset() {
        let s = json!({"type":"object","required":["text"],"additionalProperties":false,
                       "properties":{"text":{"type":"string","minLength":1,"maxLength":5}}});
        assert!(validate_value(&s, &json!({"text":"hi"})).is_empty());
        assert!(!validate_value(&s, &json!({})).is_empty());
        assert!(!validate_value(&s, &json!({"text":"toolong"})).is_empty());
        assert!(!validate_value(&s, &json!({"text":"hi","x":1})).is_empty());
        assert!(!validate_value(&s, &json!({"text":3})).is_empty());
    }

    /// Same cases as contracts/manifest_parity_test.py (JSON Schema side): the verdicts must agree.
    #[test]
    fn schema_parity_cases() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/contracts/manifest_cases.json");
        let all: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let mut n = 0;
        for c in all["cases"].as_array().unwrap() {
            let m = &c["manifest"];
            let issues = validate_manifest(m, SHA);
            let valid = issues.is_empty();
            assert_eq!(valid, c["valid"].as_bool().unwrap(), "case {}: {:?}", c["name"], issues.iter().map(|i| i.code).collect::<Vec<_>>());
            n += 1;
        }
        assert_eq!(n, 40);
    }


    #[test]
    fn declared_outputs_are_validated_against_the_workspace_rules() {
        let ok = serde_json::json!([{"path": "out/report.json", "kind": "json"}, {"path": "notes.txt", "kind": "text"}]);
        assert!(check_outputs(&ok, "io/outputs").is_empty(), "{:?}", check_outputs(&ok, "io/outputs"));
        // an absolute path or a `..` segment would let a manifest name something outside the workspace
        for bad in ["/etc/passwd", "../secrets", "a/../../b", "", "a//b"] {
            let v = serde_json::json!([{"path": bad, "kind": "text"}]);
            let issues = check_outputs(&v, "io/outputs");
            assert!(issues.iter().any(|i| i.code == "bad_output_path"), "{:?} must be refused, got {:?}", bad, issues);
        }
        // kind is a closed set: a later reader trusts it when it opens the file
        let v = serde_json::json!([{"path": "a.bin", "kind": "elf"}]);
        assert!(check_outputs(&v, "io/outputs").iter().any(|i| i.code == "bad_output_kind"));
        // the same file twice is a contradiction about what success means
        let v = serde_json::json!([{"path": "a.json", "kind": "json"}, {"path": "a.json", "kind": "json"}]);
        assert!(check_outputs(&v, "io/outputs").iter().any(|i| i.code == "duplicate_output"));
        // an unexpected key is refused, not ignored
        let v = serde_json::json!([{"path": "a.json", "kind": "json", "required": false}]);
        assert!(check_outputs(&v, "io/outputs").iter().any(|i| i.code == "bad_outputs"));
        // the limit is 20
        let many: Vec<serde_json::Value> = (0..21).map(|n| serde_json::json!({"path": format!("f{}.txt", n), "kind": "text"})).collect();
        assert!(check_outputs(&serde_json::json!(many), "io/outputs").iter().any(|i| i.code == "bad_outputs"));
    }
}
