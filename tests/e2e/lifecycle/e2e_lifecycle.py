#!/usr/bin/env python3
"""NEXUS MVP lifecycle E2E: register -> pin -> analyze -> manifest -> adapter -> contract test -> publish -> discover -> invoke -> evidence.

  python3 tests/e2e/lifecycle/e2e_lifecycle.py                      offline tier (steps 2-6 real; 1,7-10 reported SKIP, never PASS)
  python3 tests/e2e/lifecycle/e2e_lifecycle.py --prepare-live DIR   write fake-GitHub fixtures for a server run (does not start it)
  NEXUS_BASE=... NEXUS_ROOT_TOKEN=... python3 .../e2e_lifecycle.py  also runs the live tier (live.mjs) against a running nexus-core
Exit 0 only if no step FAILED. SKIP is not success; the summary prints the skip count and reasons.
Offline tier runs ONLY the benign fixtures' own tiny code on the host (node/python stdlib, localhost, no network); unsafe-project is never run.
Servers are started on 127.0.0.1 with an ephemeral port and killed at the end."""
import json, os, pathlib, shutil, socket, subprocess, sys, tempfile, time, urllib.request
HERE = pathlib.Path(__file__).resolve().parent
STG = tempfile.mkdtemp(); os.environ['NEXUS_SANDBOX_STAGING'] = STG
sys.path.insert(0, str(HERE.parent)); sys.path.insert(0, str(HERE.parent.parent.parent / "sandbox"))
import fxlib, runner
from jsonschema import Draft202012Validator

ROOT = fxlib.REPO_ROOT; ANALYZER = ROOT / "services/analyzer"
VAL = Draft202012Validator(json.loads((ROOT / "services/core/contracts/capability-manifest.schema.json").read_text()))
BASE_CASE = next(c for c in json.loads((ROOT / "services/core/contracts/manifest_cases.json").read_text())["cases"] if c["name"] == "base_word_tools")["manifest"]
RESULTS = []
def rec(fx, step, status, detail=""):
    RESULTS.append((fx, step, status, detail)); print(f"{status:5} {fx:18} {step:18} {detail}"[:260], flush=True)

def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p

# ---- plans for the fixtures that have a mock-runtime adapter stand-in for the live tier
LIVE = {  # fixture -> (capability key, input, how the local fixture is run for the contract test)
    "node-cli": ("text.word_count", {"text": "a b  c"}),
    "python-cli": ("text.sha256", {"text": "hello"}),
}
def local_contract(name, tmp):
    """Run the benign fixture itself (host, no network) and return its JSON output for LIVE inputs."""
    d = pathlib.Path(tmp) / name; fxlib.materialize(name, d)
    if name == "node-cli":
        return json.loads(subprocess.run(["node", "bin/wc.js", "a b  c"], cwd=d, capture_output=True, text=True, timeout=20, check=True).stdout)
    if name == "python-cli":
        return json.loads(subprocess.run([sys.executable, "-m", "pycli", "hello"], cwd=d, capture_output=True, text=True, timeout=20, check=True).stdout)
    if name == "openapi-service":
        port = free_port(); p = subprocess.Popen([sys.executable, "server.py", str(port)], cwd=d)
        try:
            for _ in range(50):
                try: socket.create_connection(("127.0.0.1", port), 0.2).close(); break
                except OSError: time.sleep(0.1)
            req = urllib.request.Request(f"http://127.0.0.1:{port}/echo", json.dumps({"text": "hi"}).encode(), {"content-type": "application/json"})
            return json.loads(urllib.request.urlopen(req, timeout=5).read())
        finally: p.kill()
    if name == "mcp-server":
        msgs = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "add", "arguments": {"a": 2, "b": 3}}}]
        o = subprocess.run([sys.executable, "server.py"], cwd=d, input="\n".join(map(json.dumps, msgs)) + "\n", capture_output=True, text=True, timeout=20).stdout.splitlines()
        r = [json.loads(x) for x in o]
        return {"tools": [t["name"] for t in r[1]["result"]["tools"]], "sum": r[2]["result"]["content"][0]["text"]}
    return None

CONTRACT_EXPECT = {"node-cli": {"words": 3, "chars": 6}, "python-cli": {"sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"},
                   "openapi-service": {"text": "hi", "length": 2}, "mcp-server": {"tools": ["add"], "sum": "5"}}

def main():
    argv = sys.argv[1:]
    lock = fxlib.load_lock()["fixtures"]
    if "--prepare-live" in argv:
        d = pathlib.Path(argv[argv.index("--prepare-live") + 1]); (d / fxlib.OWNER).mkdir(parents=True, exist_ok=True)
        for n in LIVE:
            (d / fxlib.OWNER / f"{n}.json").write_text(json.dumps({"full_name": f"{fxlib.OWNER}/{n}", "private": False, "default_branch": "main", "license": {"spdx_id": "MIT"}, "branches": {"main": lock[n]["commit_sha"]}}, indent=1))
        print("wrote fake GitHub fixtures to", d, "\nstart nexus-core with NEXUS_GITHUB_MODE=fake NEXUS_GITHUB_FIXTURES=" + str(d)); return 0
    live_env = bool(os.environ.get("NEXUS_BASE") and os.environ.get("NEXUS_ROOT_TOKEN"))
    live_why = "" if live_env else "no running nexus-core: NEXUS_BASE/NEXUS_ROOT_TOKEN not set (needs Rust toolchain + Postgres, absent in this sandbox)"
    benign = [n for n in fxlib.NAMES if n != "unsafe-project"]
    with tempfile.TemporaryDirectory(dir=STG) as tmp:
        plan = {"owner": fxlib.OWNER, "fixtures": []}
        for n in benign:
            # 1 register (live only)
            rec(n, "register", "SKIP", live_why) if not live_env else None
            # 2 pin
            rec(n, "pin", "PASS" if fxlib.compute_all()[n] == lock[n] else "FAIL", f"commit {lock[n]['commit_sha']}")
            # 3 analyze (offline analyzer on the pinned fixture; analyzer reads files in memory, never runs them)
            api = pathlib.Path(tmp) / "api" / n; full, sha = fxlib.analyzer_fixture_dir(n, api)
            r = subprocess.run(["node", "cli.mjs", full, "--out", str(pathlib.Path(tmp) / "out")], cwd=ANALYZER, env={**os.environ, "FIXTURE_DIR": str(api)}, capture_output=True, text=True, timeout=60)
            if r.returncode: rec(n, "analyze", "FAIL", r.stderr[:150]); continue
            rep = json.loads(pathlib.Path(tmp, "out", full.replace("/", "_") + ".report.json").read_text())
            dr = json.loads(pathlib.Path(tmp, "out", full.replace("/", "_") + ".draft.json").read_text())
            ok = sha == lock[n]["commit_sha"] and rep["project"]["commit_sha"] == sha and not rep["safety"]["code_executed"]
            rec(n, "analyze", "PASS" if ok else "FAIL", f"caps={[c['kind'] for c in rep['capabilities']]} wrapper={rep['wrapper_suggestion']['kind']} sha_matches_lock={sha == lock[n]['commit_sha']}")
            # 4 manifest: draft manifest must satisfy the v1 schema (when the analyzer can produce one)
            if dr["manifest"] is None: rec(n, "manifest", "SKIP", "analyzer produced no draft: " + str(dr["reason"])[:100] + " (analyzer gap, see README)")
            else:
                errs = [e.message for e in VAL.iter_errors(dr["manifest"])]
                rec(n, "manifest", "PASS" if not errs and dr["manifest"]["commit_sha"] == sha else "FAIL", f"keys={[c['key'] for c in dr['manifest']['capabilities']]} {errs[:1]}")
            # 5 adapter: the sandboxed-execution command a container adapter would use (dry-run only, nothing started)
            old = runner.allowed_images; runner.allowed_images = lambda: {"python@sha256:" + "a" * 64}
            try:
                cmd = runner.run("python@sha256:" + "a" * 64, tmp, ["python3", "-m", "pycli", "hello"], dry_run=True)["command"]
                locked = "--network" in cmd and cmd[cmd.index("--network") + 1] == "none" and "ALL" in cmd and "--read-only" in cmd
                rec(n, "adapter(dry-run)", "PASS" if locked else "FAIL", "locked-down docker command built, not executed (no Docker here)")
            finally: runner.allowed_images = old
            # 6 contract test: benign fixture's real output equals the expected output (and mock-runtime output in the live tier)
            exp = CONTRACT_EXPECT.get(n)
            try: got = local_contract(n, tmp)
            except Exception as e: got = {"error": str(e)[:100]}
            if n == "rust-cli": rec(n, "contract test", "SKIP", "needs cargo (not installed here); CI job with Rust toolchain can build and run `fx-rev abc` -> {\"reversed\":\"cba\"}")
            elif n == "container-service": rec(n, "contract test", "SKIP", "needs Docker to build/run the image (not installed here)")
            else: rec(n, "contract test", "PASS" if got == exp else "FAIL", f"got={got}")
            if n in LIVE:
                key, inp = LIVE[n]
                man = json.loads(json.dumps(BASE_CASE)); man["project"] = f"fx-{n}"[:63]; man["commit_sha"] = lock[n]["commit_sha"]
                man["capabilities"] = [c for c in man["capabilities"] if c["key"] == key]
                errs = [e.message for e in VAL.iter_errors(man)]
                if errs: rec(n, "adapter manifest", "FAIL", errs[0])
                plan["fixtures"].append({"name": n, "commit_sha": lock[n]["commit_sha"], "manifest": man, "capability_key": key, "input": inp, "expected_output": exp})
            if not live_env: [rec(n, s, "SKIP", live_why) for s in ("publish", "discover", "invoke", "evidence")]
        if live_env:
            pf = pathlib.Path(tmp) / "plan.json"; pf.write_text(json.dumps(plan))
            r = subprocess.run(["node", str(HERE / "live.mjs"), str(pf)], capture_output=True, text=True, timeout=300)
            if r.returncode: rec("(live)", "live.mjs", "FAIL", r.stderr[-200:])
            for line in r.stdout.splitlines():
                try: x = json.loads(line); rec(x["fixture"], x["step"], x["status"], x["detail"])
                except Exception: pass
            for n in benign:
                if n not in LIVE: [rec(n, s, "SKIP", "no mock-runtime adapter stand-in defined for this fixture") for s in ("register", "publish", "discover", "invoke", "evidence")]
    c = {s: sum(1 for x in RESULTS if x[2] == s) for s in ("PASS", "FAIL", "SKIP")}
    print(f"\nSUMMARY pass={c['PASS']} fail={c['FAIL']} skip={c['SKIP']} (skip is NOT success)", "live_tier=" + ("ran" if live_env else "NOT RUN"))
    return 1 if c["FAIL"] else 0
sys.exit(main())
