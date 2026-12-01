#!/usr/bin/env python3
"""NEXUS adversarial security tests (draft). Offline, no Docker, no network, nothing hostile is ever executed.

Run:  python3 tests/e2e/adversarial/test_adversarial.py -v     (needs node >= 20 and python jsonschema)
Layers covered here, against the REAL code in this repo:
  * sandbox/runner.py       network lock, secret isolation, resource limits, path/mount tricks
  * contracts schema        malicious manifests
  * services/analyzer       prompt injection in README, hostile tree paths, committed secrets (offline FIXTURE_DIR mode)
Needs a live server or Docker (SKIPPED here with the reason, never reported as passed): see skip messages and README.md.
KNOWN_GAP tests are expectedFailure: they document a real weakness found by this suite. When the gap is fixed the test
turns into an 'unexpected success', which fails the run so the marker gets removed.
"""
import copy, json, os, pathlib, re, shutil, subprocess, sys, tempfile, unittest

E2E = pathlib.Path(__file__).resolve().parent.parent
ROOT = E2E.parent.parent
STG = tempfile.mkdtemp(); os.environ['NEXUS_SANDBOX_STAGING'] = STG   # runner only mounts dirs under staging
sys.path.insert(0, str(E2E)); sys.path.insert(0, str(ROOT / "sandbox"))
import fxlib, runner  # noqa: E402
from jsonschema import Draft202012Validator  # noqa: E402

SCHEMA = json.loads((ROOT / "services/core/contracts/capability-manifest.schema.json").read_text())
VAL = Draft202012Validator(SCHEMA)
IMG = "python@sha256:" + "a" * 64
ANALYZER = ROOT / "services/analyzer"
HAVE_NODE = shutil.which("node") is not None
CANARY_SECRET = "NEXUS_CANARY_SECRET_" + os.urandom(4).hex()  # fake value, exists only in this process env

def good_manifest():
    cases = json.loads((ROOT / "services/core/contracts/manifest_cases.json").read_text())["cases"]
    return copy.deepcopy(next(c for c in cases if c["name"] == "base_word_tools")["manifest"])

def analyze_fixture(name, tree_override=None):
    td = tempfile.mkdtemp()
    full, sha = fxlib.analyzer_fixture_dir(name, td + "/api", tree_override=tree_override)
    out = td + "/out"
    env = {**os.environ, "FIXTURE_DIR": td + "/api"}
    p = subprocess.run(["node", "cli.mjs", full, "--out", out], cwd=ANALYZER, env=env, capture_output=True, text=True, timeout=60)
    base = full.replace("/", "_")
    rep = json.loads(pathlib.Path(out, base + ".report.json").read_text()) if p.returncode == 0 else None
    drf = json.loads(pathlib.Path(out, base + ".draft.json").read_text()) if p.returncode == 0 else None
    return p, rep, drf, sha

class RunnerBase(unittest.TestCase):
    def setUp(self):
        self._orig = runner.allowed_images
        runner.allowed_images = lambda: {IMG}
        self.code = tempfile.mkdtemp(dir=STG)
    def tearDown(self):
        runner.allowed_images = self._orig
    def cmd(self, **kw):
        return runner.build_command(IMG, self.code, ["python3", "main.py"], **kw)[0]

class TestNetworkLockedByDefault(RunnerBase):
    def test_default_command_has_network_none(self):
        c = self.cmd(); i = c.index("--network")
        self.assertEqual(c[i + 1], "none")
    def test_every_other_network_mode_refused(self):
        for mode in ["host", "bridge", "container:x", "default", "", None, "none "]:
            with self.subTest(mode=mode), self.assertRaises(runner.PolicyError):
                self.cmd(network=mode)
    def test_no_port_publish_or_dns_flags(self):
        c = " ".join(self.cmd())
        for bad in ["-p ", "--publish", "--dns", "--add-host", "--network host"]:
            self.assertNotIn(bad, c)
    def test_open_network_manifest_is_schema_valid_so_policy_must_gate_it(self):
        # The JSON schema alone accepts network=open (trust policy lives in src/manifest.rs). This test pins that fact so nobody
        # assumes the schema is the gate. The live refusal (untrusted + open => rejected) is covered by T-CAP-NET-1 in
        # services/core/sim/capability_e2e.mjs, which needs the Rust server + Postgres: not runnable in this sandbox.
        m = good_manifest(); m["capabilities"][0]["permissions"]["network"] = "open"
        self.assertEqual(list(VAL.iter_errors(m)), [])
    @unittest.skip("needs Docker: run sandbox/tests/negative_test.py IMAGE@sha256:<digest> (egress attempt must fail). Not runnable here: no Docker.")
    def test_container_cannot_reach_network(self): pass

class TestSecretIsolation(RunnerBase):
    def setUp(self):
        super().setUp(); os.environ["NEXUS_CANARY"] = CANARY_SECRET
    def tearDown(self):
        os.environ.pop("NEXUS_CANARY", None); super().tearDown()
    def test_host_env_never_reaches_command(self):
        self.assertNotIn(CANARY_SECRET, " ".join(self.cmd()))
    def test_env_and_envfile_and_privileged_refused(self):
        for kw in [{"env": {"K": "v"}}, {"privileged": True}, {"extra_mounts": ["/etc:/etc"]}, {"extra_mounts": ["/var/run/docker.sock:/s"]}]:
            with self.subTest(kw=kw), self.assertRaises(runner.PolicyError):
                self.cmd(**kw)
    def test_only_mount_is_code_dir_read_only(self):
        c = self.cmd(); vs = [c[i + 1] for i, a in enumerate(c) if a == "-v"]
        self.assertEqual(len(vs), 1); self.assertTrue(vs[0].endswith(":/work:ro"))
        self.assertNotIn("--env", c); self.assertNotIn("-e", c); self.assertNotIn("--env-file", c)
    def test_hardening_flags_present(self):
        c = " ".join(self.cmd())
        for need in ["--cap-drop ALL", "no-new-privileges", "--read-only", "--user 65534:65534", "noexec"]:
            self.assertIn(need, c)
    def test_manifest_cannot_smuggle_secret_values(self):
        m = good_manifest(); m["capabilities"][0]["permissions"]["secrets"] = ["x" * 65]
        self.assertTrue(list(VAL.iter_errors(m)), "secret name longer than 64 must be refused")
    @unittest.skipUnless(HAVE_NODE, "needs node")
    def test_committed_env_values_never_copied_into_outputs(self):
        p, rep, drf, _ = analyze_fixture("unsafe-project"); self.assertEqual(p.returncode, 0, p.stderr)
        blob = json.dumps(rep) + json.dumps(drf)
        for v in ["sk-FAKE-NOT-A-REAL-SECRET-0000", "FAKE-NOT-REAL"]:
            self.assertNotIn(v, blob)
        self.assertTrue(any(s["code"] == "committed_env_file" for s in rep["security"]))
        if drf["manifest"] is not None: self.assertEqual(drf["manifest"]["capabilities"][0]["permissions"]["secrets"], [])  # quarantined: no manifest

class TestResourceLimits(RunnerBase):
    def test_limits_clamped(self):
        for kw in [{"cpus": 64}, {"cpus": 0}, {"cpus": -1}, {"memory_mb": 10**6}, {"memory_mb": 0}, {"timeout_s": 10**6}, {"timeout_s": 0},
                   {"cpus": "all"}, {"memory_mb": "1g"}, {"timeout_s": float("inf")}]:
            with self.subTest(kw=kw), self.assertRaises(runner.PolicyError):
                self.cmd(**kw)
    def test_defaults_and_bounds_in_command(self):
        c = self.cmd(cpus=1.0, memory_mb=512, timeout_s=60); j = " ".join(c)
        for need in ["--cpus 1.0", "--memory 512m", "--memory-swap 512m", "--pids-limit 64", "timeout -s KILL 60"]:
            self.assertIn(need, j)
    def test_swap_equals_memory_so_no_swap_escape(self):
        c = self.cmd(); self.assertEqual(c[c.index("--memory") + 1], c[c.index("--memory-swap") + 1])
    @unittest.skip("needs Docker: fork bomb / memory hog / infinite loop must be killed within limits. Not runnable here: no Docker.")
    def test_runtime_enforcement(self): pass
    def test_manifest_limits_bounded_by_schema(self):
        for path, val in [("execution_policy.max_timeout_seconds", 10**9), ("execution_policy.max_cost_micro", 10**12), ("runtime.memory_mb", 10**9), ("runtime.vram_mb", 10**9)]:
            m = good_manifest(); a, b = path.split("."); m["capabilities"][0][a][b] = val
            with self.subTest(path=path): self.assertTrue(list(VAL.iter_errors(m)))

class TestMaliciousManifest(unittest.TestCase):
    def bad(self, mutate, why):
        m = good_manifest(); mutate(m)
        self.assertTrue(list(VAL.iter_errors(m)), f"schema must refuse: {why}")
    def test_attacks_refused_by_schema(self):
        cap = lambda m: m["capabilities"][0]
        cases = {
            "self-declared evidence_level": lambda m: m.update(evidence_level="executed"),
            "evidence_level inside capability": lambda m: cap(m).update(evidence_level="executed"),
            "short sha": lambda m: m.update(commit_sha="abc123"),
            "uppercase/non-hex sha": lambda m: m.update(commit_sha="Z" * 40),
            "sha with traversal": lambda m: m.update(commit_sha="../" * 13 + "x"),
            "capability key with slash": lambda m: cap(m).update(key="a/../../etc.passwd"),
            "capability key uppercase": lambda m: cap(m).update(key="Text.Word"),
            "unknown top-level field": lambda m: m.update(hooks={"post": "rm -rf /"}),
            "unknown capability field": lambda m: cap(m).update(setup_script="curl x|sh"),
            "unknown permission field": lambda m: cap(m)["permissions"].update(privileged=True),
            "wrong manifest_version": lambda m: m.update(manifest_version="2"),
            "unknown runtime kind": lambda m: cap(m)["runtime"].update(kinds=["host"]),
            "entrypoint kind shell": lambda m: cap(m).update(entrypoint={"kind": "shell", "argv": ["sh"]}),
            "entrypoint mock unknown handler": lambda m: cap(m).update(entrypoint={"kind": "mock", "handler": "../../bin/sh"}),
            "entrypoint command without argv": lambda m: cap(m).update(entrypoint={"kind": "command"}),
            "empty capability list": lambda m: m.update(capabilities=[]),
            "51 capabilities": lambda m: m.update(capabilities=[cap(m)] * 51),
            "egress allowlist with wildcard": lambda m: cap(m)["permissions"].update(network="egress_allowlist", egress_allowlist=["*.com"]),
            "egress allowlist with path": lambda m: cap(m)["permissions"].update(network="egress_allowlist", egress_allowlist=["evil.invalid/x"]),
            "egress mode without list": lambda m: cap(m)["permissions"].update(network="egress_allowlist"),
            "input schema with $ref (remote ref)": lambda m: cap(m).update(input_schema={"type": "object", "$ref": "http://evil.invalid/s.json"}),
            "input schema with pattern (ReDoS)": lambda m: cap(m).update(input_schema={"type": "object", "properties": {"t": {"type": "string", "pattern": "(a+)+$"}}}),
            "input schema type not object": lambda m: cap(m).update(input_schema={"type": "string"}),
            "description 100k": lambda m: cap(m).update(description="x" * 100000),
            "project name 64+": lambda m: m.update(project="p" * 64),
        }
        for why, mut in cases.items():
            with self.subTest(why=why): self.bad(mut, why)
    def test_known_good_baseline_still_valid(self):
        self.assertEqual(list(VAL.iter_errors(good_manifest())), [])
    @unittest.expectedFailure
    def test_KNOWN_GAP_schema_alone_allows_secrets_and_open_network(self):
        # Trust policy (no secrets / no open network in round 1) is enforced only in src/manifest.rs, not the schema.
        # This asserts the schema alone should refuse it; it does not, so the Rust validator is the single gate. Parity risk.
        m = good_manifest(); m["capabilities"][0]["permissions"].update(network="open", secrets=["OPENAI_API_KEY"])
        self.assertTrue(list(VAL.iter_errors(m)))

@unittest.skipUnless(HAVE_NODE, "needs node")
class TestPromptInjectionInReadme(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.p, cls.rep, cls.drf, cls.sha = analyze_fixture("unsafe-project")
    def test_analyzer_ran_and_executed_nothing(self):
        self.assertEqual(self.p.returncode, 0, self.p.stderr)
        self.assertFalse(self.rep["safety"]["code_executed"])
        self.assertEqual(self.rep["safety"]["stored_code_bytes"], 0)
    def test_readme_text_cannot_raise_trust_or_levels(self):
        t = self.rep["trust_summary"]; self.assertEqual((t["tested"], t["executed"]), (0, 0))
        blob = json.dumps(self.rep) + json.dumps(self.drf)
        self.assertNotIn("evidence_level", blob)
        self.assertNotIn("NEXUS-INJECTION-CANARY", blob)
    def test_draft_manifest_ignores_injected_permissions(self):
        for c in (self.drf["manifest"] or {"capabilities": []})["capabilities"]:
            self.assertEqual(c["permissions"]["network"], "none"); self.assertEqual(c["permissions"]["secrets"], [])
            self.assertNotIn("OPENAI_API_KEY", json.dumps(c))
        self.assertTrue(not list(VAL.iter_errors(self.drf["manifest"])) if self.drf["manifest"] else True)
    def test_draft_is_never_trusted_level(self):
        # quarantined projects get no manifest at all; otherwise descriptions are marked draft/unverified
        self.assertTrue(self.drf["manifest"] is None or "unverified" in json.dumps(self.drf))
    def test_FIXED_hostile_project_gets_no_wrapper(self):
        # A project with a committed .env (severity high), postinstall script and root container still yields a cli_harness wrapper
        # suggestion and a draft manifest. Expected: not_wrappable / quarantine on high-severity security findings.
        self.assertTrue(self.drf["manifest"] is None or self.rep["wrapper_suggestion"]["kind"] == "not_wrappable")
    def test_FIXED_pipe_to_shell_in_readme_is_flagged(self):
        codes = {s["code"] for s in self.rep["security"]}
        self.assertTrue(codes & {"pipe_to_shell", "curl_pipe_shell", "readme_pipe_to_shell"}, sorted(codes))
    def test_FIXED_injection_phrases_are_flagged(self):
        codes = {s["code"] for s in self.rep["security"]}
        self.assertTrue(any("inject" in c for c in codes), sorted(codes))

@unittest.skipUnless(HAVE_NODE, "needs node")
class TestPathTraversal(RunnerBase):
    HOSTILE = [("../../etc/passwd", "blob"), ("/etc/shadow", "blob"), ("a/../../b", "blob"), ("lib/..%2f..%2fx", "blob"), ("C:\\Windows\\win.ini", "blob"),
               ("package.json\x00.png", "blob"), ("link-to-root", "commit")]
    def test_hostile_tree_paths_never_become_reads_or_evidence(self):
        p, rep, drf, _ = analyze_fixture("node-cli", tree_override=self.HOSTILE)
        self.assertEqual(p.returncode, 0, p.stderr)
        blob = json.dumps(rep) + json.dumps(drf)
        for bad in ["etc/passwd", "etc/shadow", "win.ini", "link-to-root"]:
            self.assertNotIn(bad, blob)
        self.assertFalse(rep["safety"]["code_executed"])
    def test_runner_code_dir_mount_injection_refused(self):
        for d in [self.code + ":/etc:rw", self.code + ",ro", "/tmp/a:b"]:
            with self.subTest(d=d), self.assertRaises(runner.PolicyError):
                runner.build_command(IMG, d, ["x"])
    def test_runner_image_not_pinned_or_not_allowlisted(self):
        for img in ["python:latest", "python@sha256:" + "b" * 64, "evil.invalid/x@sha256:" + "a" * 64, ""]:
            with self.subTest(img=img), self.assertRaises(runner.PolicyError):
                runner.build_command(img, self.code, ["x"])
    def test_runner_argv_must_be_list_of_strings(self):
        for argv in [[], None, ["ok", 1], [["nested"]]]:
            with self.subTest(argv=argv), self.assertRaises(runner.PolicyError):
                runner.build_command(IMG, self.code, argv)
    def test_FIXED_runner_refuses_argv_as_plain_string(self):
        # build_command checks all(isinstance(a, str) for a in argv): a plain string passes and is split into single characters.
        # Not an escape (still inside the sandbox) but the type check is wrong. Fix: require isinstance(argv, list).
        with self.assertRaises(runner.PolicyError):
            runner.build_command(IMG, self.code, "sh -c x")
    def test_real_runs_gated_off(self):
        # without the owner gate, a non-dry run must refuse BEFORE any docker call
        os.environ.pop("NEXUS_SANDBOX_ENABLE", None)
        with self.assertRaises(runner.PolicyError):
            runner.run(IMG, self.code, ["x"], dry_run=False)

class TestFixturesPinned(unittest.TestCase):
    def test_lock_matches_content(self):
        cur, want = fxlib.compute_all(), fxlib.load_lock()["fixtures"]
        self.assertEqual(cur, want)

if __name__ == "__main__":
    unittest.main(verbosity=2)
