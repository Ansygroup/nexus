#!/usr/bin/env python3
"""Negative controls for the capability layer (ADR-016..018) and the v0.2 GitHub registry (ADR-019/020).

For each guard, copy the crate to a scratch dir, break exactly that guard in the source, build, and run the
suite it guards (capability or registry E2E, plus cargo unit tests) against the broken build. A control PASSES when every target
check FAILS (the tests notice the broken guard). The real source tree is never modified.
Scratch dir: /tmp/nexus-mut (its `target` is a symlink to the real target dir so dependencies are reused).
After the run the real binary is rebuilt. Usage: python3 scripts/negative_controls.py [log]
"""
import os, pathlib, re, shutil, subprocess, sys

CORE = pathlib.Path(__file__).resolve().parent.parent
MUT = pathlib.Path("/tmp/nexus-mut")
LOG = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else CORE / "tests" / "negative_controls.log"

MUTANTS = [
    # (id, what, file, [(find, replace)], target checks[, suite]) -- suite defaults to "capability"
    ("NC-SHA", "valid_sha accepts anything", "src/manifest.rs",
     [("    s.len() == 40 && s.bytes()", "    true || s.len() == 40 && s.bytes()")], ["T-CAP-SHA-1"]),  # T-CAP-SHA-2 stays green: the DB CHECK still blocks the rows (defence in depth)
    ("NC-TRUST", "trust policy returns no issues", "src/manifest.rs",
     [("pub fn trust_issues(m: &Value, trust_level: &str) -> Vec<Issue> {\n", "pub fn trust_issues(m: &Value, trust_level: &str) -> Vec<Issue> {\n    if true { return vec![]; }\n")], ["T-CAP-SEC-1", "T-CAP-NET-1"]),
    ("NC-MANIFEST", "manifest validator returns no issues", "src/manifest.rs",
     [("pub fn validate_manifest(m: &Value, expected_sha: &str) -> Vec<Issue> {\n", "pub fn validate_manifest(m: &Value, expected_sha: &str) -> Vec<Issue> {\n    if true { return vec![]; }\n")], ["T-CAP-MAN-1"]),
    ("NC-BUDGET", "router skips the budget stage", "src/runtime.rs",
     [("} else if est > req.budget_micro {", "} else if false && est > req.budget_micro {")], ["T-CAP-BUD-1", "T-CAP-BUD-2"]),
    ("NC-REGION", "router skips the region stage", "src/runtime.rs",
     [("} else if req.region != \"any\" && p.region != req.region {", "} else if false && req.region != \"any\" && p.region != req.region {")], ["T-CAP-UNAV-2"]),
    ("NC-AVAIL", "router ignores availability (stub adapters must still refuse)", "src/runtime.rs",
     [("} else if !p.enabled || !available(&p.adapter) {", "} else if false && (!p.enabled || !available(&p.adapter)) {")], ["T-CAP-UNAV-1", "T-CAP-UNAV-2", "T-CAP-UNAV-5"]),
    ("NC-TENANT", "org filter dropped from project/capability/execution lookups", "src/capabilities.rs",
     [("WHERE c.id=$1 AND (c.org_id=$2 OR c.visibility='public')", "WHERE c.id=$1 AND ($2::uuid IS NOT NULL OR c.visibility='public')"),
      ("SELECT * FROM executions WHERE id=$1 AND org_id=$2", "SELECT * FROM executions WHERE id=$1 AND $2::uuid IS NOT NULL"),
      ("SELECT * FROM projects WHERE id=$1 AND org_id=$2", "SELECT * FROM projects WHERE id=$1 AND $2::uuid IS NOT NULL")], ["T-CAP-XT-1"]),
    ("NC-IDEM", "execution idempotency replay disabled", "src/capabilities.rs",
     [("if let Some((c, v)) = idem_begin(&mut tx, org, &key, \"POST\", uri.path(), &body).await? {", "if let Some((c, v)) = None::<(StatusCode, Value)> {")], ["T-CAP-DUP-1"]),
    ("NC-WEBHOOK", "webhook signature check always true", "src/webhook.rs",
     [("pub fn verify_signature(secret: &[u8], body: &[u8], header: &str) -> bool {\n", "pub fn verify_signature(secret: &[u8], body: &[u8], header: &str) -> bool {\n    if true { return true; }\n")], ["T-CAP-WH-1"]),
    ("NC-INPUT", "execution input not validated against input_schema", "src/capabilities.rs",
     [("let errs = manifest::validate_value(&cap.get::<Value, _>(\"input_schema\"), &input);", "let errs: Vec<String> = vec![];")], ["T-CAP-EXE-3"]),
    # ---- v0.2 GitHub registry + evidence levels (suite "registry")
    ("NC-PRIVATE", "private repositories accepted", "src/github_registry.rs",
     [("    if info.private { return Err(ApiError::unprocessable(\"REPO_NOT_PUBLIC\", \"the repository is private;", "    if false && info.private { return Err(ApiError::unprocessable(\"REPO_NOT_PUBLIC\", \"the repository is private;")], ["T-REG-4"], "registry"),
    ("NC-VERSION-UNIQUE", "UNIQUE(project_id, commit_sha) dropped from project_versions", "migrations/0004_capability_layer.sql",
     [("  created_at       timestamptz NOT NULL DEFAULT now(),\n  UNIQUE (project_id, commit_sha)\n);", "  created_at       timestamptz NOT NULL DEFAULT now()\n);")], ["T-VER-1", "T-VER-2"], "registry"),
    ("NC-TENANT-QUERY", "tenant query parameters silently accepted", "src/capabilities.rs",
     [("q.keys().find(|k| !matches!(k.as_str(), \"provider\"))", "q.keys().find(|_| false)")], ["T-TEN-2"], "registry"),
    ("NC-TENANT-LIST", "project listing not filtered by the caller's org", "src/capabilities.rs",
     [("SELECT * FROM projects WHERE org_id=$1 AND ($2::text IS NULL OR provider=$2)", "SELECT * FROM projects WHERE $1::uuid IS NOT NULL AND ($2::text IS NULL OR provider=$2)")], ["T-TEN-1"], "registry"),
    ("NC-JOB-STATUS", "analysis jobs created as running instead of queued", "migrations/0005_github_registry.sql",
     [("status             text NOT NULL DEFAULT 'queued'", "status             text NOT NULL DEFAULT 'running'")], ["T-REG-1", "T-OUT-1"], "registry"),
    ("NC-REG-SUBMIT", "registration also submits to a runtime", "src/github_registry.rs",
     [("    let mode = st.github.mode();\n", "    let mode = st.github.mode();\n    st.runtimes.count_submit();\n")], ["T-REG-NOEXEC-1"], "registry"),
    ("NC-EVIDENCE", "level raise allowed without evidence (API check AND DB trigger removed)", "src/github_registry.rs",
     [("        if ev.is_none() {", "        if false && ev.is_none() {")], ["T-EVD-4", "T-EVD-5"], "registry",
     [("migrations/0005_github_registry.sql", "  IF evidence_rank(NEW.evidence_level) > evidence_rank(OLD.evidence_level) AND NOT EXISTS (", "  IF evidence_rank(NEW.evidence_level) > evidence_rank(OLD.evidence_level) AND false AND NOT EXISTS (")]),
    ("NC-EXEC-ISOLATION", "executed evidence accepted from a non-isolated (mock) execution", "migrations/0005_github_registry.sql",
     [("    IF NOT ok THEN\n      RAISE EXCEPTION 'executed evidence needs", "    IF false THEN\n      RAISE EXCEPTION 'executed evidence needs")], ["T-EVD-7"], "registry"),
]

def sh(cmd, cwd, env=None):
    r = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr

def fresh_copy():
    if MUT.exists():
        shutil.rmtree(MUT)
    shutil.copytree(CORE, MUT, ignore=shutil.ignore_patterns("target", "tests"), symlinks=True)
    (MUT / "tests").mkdir()
    os.symlink(CORE / "target", MUT / "target")

def main():
    out = []
    say = lambda s: (print(s), out.append(s))
    ok_all = True
    for m in MUTANTS:
        cid, what, f, subs, targets = m[:5]
        suite = m[5] if len(m) > 5 else "capability"
        extra = m[6] if len(m) > 6 else []
        fresh_copy()
        missing = False
        for ff, a, b in [(f, a, b) for a, b in subs] + list(extra):
            p = MUT / ff
            src = p.read_text()
            if src.count(a) == 0:
                say(f"{cid} ERROR pattern not found in {ff}: {a[:60]!r}"); missing = True; break
            p.write_text(src.replace(a, b))
        if missing:
            ok_all = False; continue
        rc, log = sh(["bash", "scripts/run_e2e.sh", f"/tmp/nexus-mut/tests/{cid}.log"], MUT, {**os.environ, "E2E_SUITE": suite})
        fails = set(re.findall(r"^FAIL \[([A-Z0-9-]+)\]", log, re.M))
        unit = re.findall(r"^test result: (\w+)\. (\d+) passed; (\d+) failed", log, re.M)
        res = re.findall(r"^RESULT (\d+)/(\d+) passed", log, re.M)
        caught = all(t in fails for t in targets)
        ok_all &= caught
        say(f"{cid} [{what}] ({suite}) -> {'CAUGHT' if caught else 'NOT CAUGHT'}; targets {targets}; failing checks {sorted(fails)}; "
            f"E2E {res[0][0] + '/' + res[0][1] if res else 'n/a'}; unit {unit[0][1] + ' passed/' + unit[0][2] + ' failed' if unit else 'n/a'}")
    shutil.rmtree(MUT, ignore_errors=True)
    rc, blog = sh(["cargo", "build", "--offline", "--quiet"], CORE, {**os.environ, "PATH": os.path.expanduser("~/.cargo/bin") + ":" + os.environ["PATH"]})
    say(f"real binary rebuilt: rc={rc}")
    n = sum(1 for l in out if " -> CAUGHT" in l)
    say(f"NEGATIVE CONTROLS {n}/{len(MUTANTS)} caught")
    LOG.write_text("\n".join(out) + "\n")
    return 0 if ok_all and rc == 0 else 1

if __name__ == "__main__":
    only = os.environ.get("NC_ONLY")  # e.g. NC_ONLY=NC-PRIVATE,NC-EVIDENCE to run a subset
    if only:
        MUTANTS[:] = [m for m in MUTANTS if m[0] in only.split(",")]
    sys.exit(main())
