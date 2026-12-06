"""No Docker needed. Verifies the runner builds only locked-down commands and refuses loosening."""
import sys, os, pathlib, tempfile
STG = tempfile.mkdtemp(); os.environ['NEXUS_SANDBOX_STAGING'] = STG
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import runner

IMG = "python@sha256:" + "a" * 64
runner.allowed_images = lambda: {IMG}
d = tempfile.mkdtemp(dir=STG)
fails = []
def check(n, c):
    print(("PASS " if c else "FAIL ") + n)
    if not c: fails.append(n)
def refuses(n, **kw):
    try:
        runner.build_command(kw.pop("image", IMG), d, ["python", "x.py"], **kw); check(n, False)
    except runner.PolicyError: check(n, True)

def refuses_dir(n, p):
    try:
        runner.build_command(IMG, p, ["python", "x.py"]); check(n, False)
    except runner.PolicyError: check(n, True)
refuses_dir("code_dir outside staging (/etc)", "/etc")
refuses_dir("code_dir outside staging (..)", os.path.join(d, "..", ".."))
refuses_dir("code_dir is staging root", STG)
refuses_dir("code_dir missing", os.path.join(STG, "nope"))
os.symlink("/etc", os.path.join(STG, "link")); refuses_dir("code_dir symlink escaping staging", os.path.join(STG, "link"))
# output cap while running (no Docker needed): a process printing endlessly is killed at the cap
r = runner._run_capped(["python3", "-c", "import sys\nwhile True: sys.stdout.write('x'*65536)"], 10)
check("stdout capped while running and process killed", r.get("output_truncated") and len(r["stdout"]) <= runner.MAX_OUT)
r = runner._run_capped(["python3", "-c", "import time; time.sleep(30)"], 1)
check("wall-clock timeout kills process", r.get("timeout") is True)

cmd, _, _ = runner.build_command(IMG, d, ["python", "x.py"])
s = " ".join(cmd)
for needle in ["--network none", "--read-only", "--cap-drop ALL", "no-new-privileges", "--pids-limit 64",
               "--memory 128m", "--memory-swap 128m", "--cpus 0.5", "--user 65534:65534", ":/work:ro", "timeout -s KILL 10"]:
    check("has " + needle, needle in s)
check("no privileged", "--privileged" not in s)
check("no docker.sock", "docker.sock" not in s)
check("only one -v", cmd.count("-v") == 1)
refuses("network bridge", network="bridge")
refuses("network host", network="host")
refuses("memory 8g", memory_mb=8192)
refuses("cpus 8", cpus=8)
refuses("timeout 1h", timeout_s=3600)
refuses("zero limit", memory_mb=0)
refuses("extra mount", extra_mounts=["/:/host"])
refuses("privileged", privileged=True)
refuses("env", env={"A": "b"})
refuses("unpinned image", image="python:3")
refuses("not allowlisted", image="evil@sha256:" + "b" * 64)
# gates: real run refused by default
try:
    runner.run(IMG, d, ["true"], dry_run=False); check("real run gated", False)
except runner.PolicyError: check("real run gated", True)
# approval is bound to an exact commit sha (not a bare file-exists flag)
import tempfile, pathlib
S1, S2 = "a" * 40, "b" * 40
fake = pathlib.Path(tempfile.mkdtemp()); (fake / "tests" / "logs").mkdir(parents=True)
(fake / "tests" / "logs" / "negative_test_x.log").write_text("ALL NEGATIVE TESTS PASSED"); (fake / "runner.py").write_text("x")
os.utime(fake / "tests" / "logs" / "negative_test_x.log", (4e9, 4e9))
_h, _e = runner.HERE, os.environ.get("NEXUS_SANDBOX_ENABLE"); runner.HERE = fake; os.environ["NEXUS_SANDBOX_ENABLE"] = "1"
def gate(sha):
    try: runner._check_gates(sha); return True
    except runner.PolicyError: return False
(fake / "OWNER_APPROVED").write_text("approved\n"); check("free-text OWNER_APPROVED (no sha) approves nothing", not gate(S1))
(fake / "OWNER_APPROVED").write_text(f"{S1} # owner approved 2026-12-01\n"); check("listed sha passes the approval gate", gate(S1))
check("a different sha is refused", not gate(S2)); check("no sha is refused", not gate(None)); check("short sha refused", not gate(S1[:7]))
# ADR-025 image-approval mode: the allowlisted digest is the approval surface, OWNER_APPROVED is not consulted
(fake / "OWNER_APPROVED").unlink()
def gate_image(mode="image"):
    try: runner._check_gates(None, mode); return True
    except runner.PolicyError: return False
check("image mode passes with a fresh negative log and no OWNER_APPROVED", gate_image())
check("unknown approval mode refused", not gate_image("yolo"))
_l = fake / "tests" / "logs" / "negative_test_x.log"; _txt = _l.read_text(); _l.unlink()
check("image mode refuses without a negative-test log", not gate_image())
_l.write_text(_txt); os.utime(_l, (4e9, 4e9))
os.environ.pop("NEXUS_SANDBOX_ENABLE")
check("image mode refuses without NEXUS_SANDBOX_ENABLE=1", not gate_image())
os.environ["NEXUS_SANDBOX_ENABLE"] = "1"
runner.HERE = _h
# ADR-026: a deterministic container name lets the core cancel a real run (docker rm -f by name);
# the policy restricts it to a safe charset so it can never become another docker flag.
refuses("container name with shell metacharacters refused", name="x; rm -rf /")
refuses("container name with spaces refused", name="bad name")
refuses("container name starting with a dash refused", name="-rm")
refuses("container name over 63 chars refused", name="n" * 64)
_nc, _nm, _ = runner.build_command(IMG, d, ["python", "x.py"], name="nexus-01234567-89ab-4def-8000-0123456789ab")
check("deterministic name is used", _nm == "nexus-01234567-89ab-4def-8000-0123456789ab" and "--name nexus-01234567-89ab-4def-8000-0123456789ab" in " ".join(_nc))
if _e is None: os.environ.pop("NEXUS_SANDBOX_ENABLE", None)
else: os.environ["NEXUS_SANDBOX_ENABLE"] = _e
# ADR-043: org scoping (no Docker)
OA, OB = "00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"
for o in (OA, OB): os.makedirs(os.path.join(STG, o, "e1"), exist_ok=True)
cmd, _, _ = runner.build_command(IMG, os.path.join(STG, OA, "e1"), ["python", "x.py"], org=OA)
check("org run carries the org label", "nexus.org=" + OA in " ".join(cmd))
check("org run mounts only its own execution dir", (os.path.join(STG, OA, "e1") + ":/work:ro") in " ".join(cmd) and OB not in " ".join(cmd))
def refuses_org(n, p, org):
    try:
        runner.build_command(IMG, p, ["python", "x.py"], org=org); check(n, False)
    except runner.PolicyError: check(n, True)
refuses_org("org B cannot mount org A's dir", os.path.join(STG, OA, "e1"), OB)
refuses_org("org run cannot mount a dir outside its org dir", d, OA)
refuses_org("org must be a uuid", os.path.join(STG, OA, "e1"), "../x")
refuses_org("org run cannot mount the org dir itself", os.path.join(STG, OA), OA)

# ADR-044: persistent project workspace (no Docker)
WROOT = tempfile.mkdtemp(prefix="nexus-ws-"); os.environ["NEXUS_SANDBOX_WORKSPACES"] = WROOT
PA, PB = "00000000-0000-0000-0000-0000000000a1", "00000000-0000-0000-0000-0000000000b1"
def ws(org, proj, mode=0o777):
    w = os.path.join(WROOT, org, proj); os.makedirs(w, exist_ok=True)
    os.chmod(os.path.join(WROOT, org), 0o755); os.chmod(w, mode); return w
WA, WB = ws(OA, PA), ws(OB, PB)
cmd, _, _ = runner.build_command(IMG, os.path.join(STG, OA, "e1"), ["python", "x.py"], org=OA, workspace=WA, project=PA)
joined = " ".join(cmd)
check("workspace is mounted rw at /workspace", (WA + ":/workspace:rw") in joined)
check("workspace run carries the project label", ("nexus.project=" + PA) in joined)
check("workspace run still mounts its own staged input read-only", (os.path.join(STG, OA, "e1") + ":/work:ro") in joined)
check("workspace run never mentions another project's tree", WB not in joined)
def refuses_ws(n, **kw):
    kw.setdefault("org", OA); kw.setdefault("workspace", WA); kw.setdefault("project", PA)
    try:
        runner.build_command(IMG, kw.pop("code_dir", os.path.join(STG, OA, "e1")), ["python", "x.py"], **kw); check(n, False)
    except runner.PolicyError: check(n, True)
refuses_ws("org A cannot mount org B's workspace", workspace=WB)
refuses_ws("workspace named after another project is refused", workspace=WA, project=PB)
refuses_ws("workspace outside <root>/<org>/ is refused", workspace=os.path.join(WROOT, PA))
refuses_ws("workspace without an org is refused", workspace=WA, org=None)
refuses_ws("project without a workspace is refused", workspace=None, project=PA)
refuses_ws("workspace project must be a uuid", workspace=WA, project="../x")
refuses_ws("workspace must be writable by the container user", workspace=ws(OA, "00000000-0000-0000-0000-0000000000a9", 0o755))
_w = ws(OA, "00000000-0000-0000-0000-0000000000a8"); os.rmdir(_w); os.symlink("/etc", _w)
refuses_ws("symlinked workspace is refused", workspace=_w)
_old = runner.STAGING
runner.STAGING = pathlib.Path(WROOT)  # same tree for both roots
try:
    refuses_ws("workspace root may not be the staging root")
finally:
    runner.STAGING = _old
check("the two roots are separate again", runner.workspaces_root() != runner.STAGING)

print("ALL POLICY TESTS PASSED" if not fails else f"FAILED: {fails}")
sys.exit(1 if fails else 0)
