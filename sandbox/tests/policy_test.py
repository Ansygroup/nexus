"""No Docker needed. Verifies the runner builds only locked-down commands and refuses loosening."""
import sys, pathlib, tempfile
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import runner

IMG = "python@sha256:" + "a" * 64
runner.allowed_images = lambda: {IMG}
d = tempfile.mkdtemp()
fails = []
def check(n, c):
    print(("PASS " if c else "FAIL ") + n)
    if not c: fails.append(n)
def refuses(n, **kw):
    try:
        runner.build_command(kw.pop("image", IMG), d, ["python", "x.py"], **kw); check(n, False)
    except runner.PolicyError: check(n, True)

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
print("ALL POLICY TESTS PASSED" if not fails else f"FAILED: {fails}")
sys.exit(1 if fails else 0)
