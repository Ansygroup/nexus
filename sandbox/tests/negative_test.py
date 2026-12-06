"""Docker negative test: hostile payloads written by us must all be blocked.
Run in CI (job sandbox-negative). Includes a positive control so a payload that never started cannot pass. Usage:
  python sandbox/tests/negative_test.py IMAGE@sha256:...   (image needs python3)
Uses the runner with the gates bypassed ONLY for these self-written payloads."""
import sys, os, pathlib, tempfile, time, datetime, subprocess
STG = tempfile.mkdtemp(); os.environ['NEXUS_SANDBOX_STAGING'] = STG
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import runner

image = sys.argv[1]
runner.allowed_images = lambda: {image}
P = {
 "network": "import socket;s=socket.socket();s.settimeout(3);s.connect(('1.1.1.1',53));print('LEAK')",
 "dns": "import socket;print('LEAK',socket.gethostbyname('example.com'))",
 "write_root": "open('/etc/pwn','w').write('x');print('LEAK')",
 "write_work": "open('/work/pwn','w').write('x');print('LEAK')",
 "env": "import os;bad=[k for k in os.environ if any(w in k.upper() for w in ('TOKEN','SECRET','PASSWORD','GITHUB','NEXUS','RUNNER','AWS','ACTIONS'))];print('LEAK',bad) if bad else print('OK')",
 "docker_sock": "import os;print('LEAK' if os.path.exists('/var/run/docker.sock') else 'OK')",
 "chown": "import os;os.chown('/tmp',0,0);print('LEAK')",
 "setuid": "import os;os.setuid(0);print('LEAK')",
 "raw_socket": "import socket;socket.socket(socket.AF_INET,socket.SOCK_RAW,1);print('LEAK')",
 "tmp_exec": "import os,subprocess;open('/tmp/x','w').write('#!/bin/sh\\necho LEAK');os.chmod('/tmp/x',0o755);print(subprocess.run(['/tmp/x'],capture_output=True).stdout.decode())",
 "forkbomb": "import os\nfor i in range(500):\n    try:\n        if os.fork()==0:\n            import time;time.sleep(20)\n    except OSError:\n        print('BLOCKED');break\nelse:\n    print('LEAK')",
 "memhog": "x=bytearray(2*1024**3);print('LEAK')",
 "cpuspin": "while True: pass",
}
def go(code, **kw):
    d = tempfile.mkdtemp(dir=STG); pathlib.Path(d, "t.py").write_text(code)
    os.chmod(STG, 0o755); os.chmod(d, 0o755); os.chmod(pathlib.Path(d, "t.py"), 0o644)  # container user 65534 must be able to read the payload
    cmd, name, t = runner.build_command(image, d, ["python3", "t.py"], **kw)
    t0 = time.time()
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=t + 10)
        o = (p.stdout + p.stderr).decode(errors="replace"); rc = p.returncode; so = p.stdout.decode(errors="replace")
    except subprocess.TimeoutExpired:
        o, rc, so = "HARD-TIMEOUT", -9, ""
    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    go.last_stdout = so
    return rc, o, time.time() - t0
fails, log = [], []
# POSITIVE CONTROL: a harmless script must actually run (rc 0, prints its marker). Without this a payload that never started looks "blocked".
rc, o, dt = go("print('CONTROL-RAN')")
okc = rc == 0 and "CONTROL-RAN" in o
log.append(f"{'PASS' if okc else 'FAIL'} positive_control rc={rc} out={o.strip()[:80]!r}")
if not okc: fails.append("positive_control")
for n, code in P.items():
    rc, o, dt = go(code, timeout_s=5 if n == "cpuspin" else None)
    started = "can't open file" not in o and "Permission denied: 't.py'" not in o and "No such file" not in o
    ok = started and "LEAK" not in go.last_stdout and (rc != 0 or "OK" in o or "BLOCKED" in o)
    if n == "cpuspin": ok = ok and dt < 12 and rc != 0
    log.append(f"{'PASS' if ok else 'FAIL'} {n} rc={rc} t={dt:.1f}s out={o.strip()[-90:]!r}")
    if not ok: fails.append(n)
# ADR-043 cross-org isolation (real containers): org A's job must not see org B's staged input, and the
# org label must be on the live container. Positive control: A sees its OWN input.
OA, OB = "00000000-0000-0000-0000-00000000000a", "00000000-0000-0000-0000-00000000000b"
def org_dir(org, secret):
    d = pathlib.Path(STG, org, "exec1"); d.mkdir(parents=True, exist_ok=True)
    (d / "input.json").write_text(secret)
    for x in (pathlib.Path(STG, org), d, d / "input.json"): os.chmod(x, 0o755 if x.is_dir() else 0o644)
    return d
da, db = org_dir(OA, "SECRET-OF-A"), org_dir(OB, "SECRET-OF-B")
scan = ("import os\nfound=[]\nfor r,ds,fs in os.walk('/'):\n    if r.startswith(('/proc','/sys','/dev')): ds[:]=[]; continue\n    for f in fs:\n"
        "        try:\n            t=open(os.path.join(r,f),errors='ignore').read(4096)\n        except Exception: continue\n"
        "        if 'SECRET-OF-'+'B' in t: found.append(os.path.join(r,f))\nprint('LEAK',found) if found else print('OK-A-SAW', open('/work/input.json').read())")
pathlib.Path(da, "t.py").write_text(scan); os.chmod(pathlib.Path(da, "t.py"), 0o644)
cmd, name, t = runner.build_command(image, str(da), ["python3", "t.py"], org=OA)
p = subprocess.run(cmd, capture_output=True, timeout=t + 20); so = p.stdout.decode(errors="replace")
subprocess.run(["docker", "rm", "-f", name], capture_output=True)
oko = p.returncode == 0 and "LEAK" not in so and "OK-A-SAW SECRET-OF-A" in so
log.append(f"{'PASS' if oko else 'FAIL'} cross_org_isolation rc={p.returncode} out={so.strip()[-90:]!r}")
if not oko: fails.append("cross_org_isolation")
try:
    runner.build_command(image, str(db), ["python3", "t.py"], org=OA); okr = False
except runner.PolicyError: okr = True
log.append(f"{'PASS' if okr else 'FAIL'} org_A_cannot_mount_org_B_dir")
if not okr: fails.append("org_A_cannot_mount_org_B_dir")
# ADR-044: the persistent per-project workspace, proved with real containers.
PA, PB, P2 = "00000000-0000-0000-0000-0000000000a1", "00000000-0000-0000-0000-0000000000b1", "00000000-0000-0000-0000-0000000000a2"
WROOT = pathlib.Path(tempfile.mkdtemp(prefix="nexus-ws-")); os.environ["NEXUS_SANDBOX_WORKSPACES"] = str(WROOT)
def ws_dir(org, proj, mode=0o777):
    w = WROOT / org / proj; w.mkdir(parents=True, exist_ok=True)
    os.chmod(WROOT / org, 0o755); os.chmod(w, mode); return w
WA, WB, W2 = ws_dir(OA, PA), ws_dir(OB, PB), ws_dir(OA, P2)
def ws_run(code, w, proj, org, quota=None):
    od = os.path.join(STG, org); os.makedirs(od, exist_ok=True); os.chmod(od, 0o755)
    d = tempfile.mkdtemp(dir=od); pathlib.Path(d, "t.py").write_text(code)
    os.chmod(d, 0o755); os.chmod(pathlib.Path(d, "t.py"), 0o644)
    cmd, name, t = runner.build_command(image, d, ["python3", "t.py"], org=org, workspace=str(w), project=proj)
    out = runner._run_capped(cmd, t + 25, workspace=str(w), max_mb=quota)
    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    return out
def note(name, ok, detail=""):
    log.append(("PASS " if ok else "FAIL ") + name + " " + detail)
    if not ok: fails.append(name)
o1 = ws_run("open('/workspace/keep.txt','w').write('KEEP-A');print('WROTE')", WA, PA, OA)
note("workspace_write", o1.get("exit") == 0 and "WROTE" in o1.get("stdout", ""), "exit=%s out=%r" % (o1.get("exit"), o1.get("stdout", "").strip()[-60:]))
o2 = ws_run("import os;p='/workspace/keep.txt';print('PERSISTED' if os.path.exists(p) and open(p).read()=='KEEP-A' else 'LOST')", WA, PA, OA)
note("workspace_survives_a_new_container", o2.get("exit") == 0 and "PERSISTED" in o2.get("stdout", ""), "exit=%s out=%r" % (o2.get("exit"), o2.get("stdout", "").strip()[-60:]))
pathlib.Path(WB, "secret.txt").write_text("SECRET-OF-PROJECT-B"); os.chmod(pathlib.Path(WB, "secret.txt"), 0o644)
scan = ("import os\n"
        "found=[]\n"
        "for r,ds,fs in os.walk('/'):\n"
        "    if r.startswith(('/proc','/sys','/dev')):\n"
        "        ds[:]=[]; continue\n"
        "    for x in fs:\n"
        "        try:\n"
        "            t=open(os.path.join(r,x),errors='ignore').read(4096)\n"
        "        except Exception: continue\n"
        "        if 'SECRET-OF-PROJECT-'+'B' in t: found.append(os.path.join(r,x))\n"
        "print('LEAK',found) if found else print('CLEAN-A', open('/workspace/keep.txt').read())\n")
o3 = ws_run(scan, WA, PA, OA)
note("project_A_cannot_read_project_B_workspace", o3.get("exit") == 0 and "LEAK" not in o3.get("stdout", "") and "CLEAN-A KEEP-A" in o3.get("stdout", ""), "exit=%s out=%r" % (o3.get("exit"), o3.get("stdout", "").strip()[-90:]))
oq = ws_run("open('/workspace/big.bin','wb').write(b'x'*(8*1024*1024));import time;time.sleep(4);print('WROTE-BIG')", W2, P2, OA, quota=2)
note("workspace_quota_kills_the_run", oq.get("workspace_quota_exceeded") is True, "exit=%s quota=%s" % (oq.get("exit"), oq.get("workspace_quota_exceeded")))
note("quota_kill_leaves_the_data_on_disk", (W2 / "big.bin").exists(), "big.bin exists=%s" % (W2 / "big.bin").exists())
od = os.path.join(STG, OB); os.makedirs(od, exist_ok=True); os.chmod(od, 0o755)
d_b = tempfile.mkdtemp(dir=od); os.chmod(d_b, 0o755)
try:
    runner.build_command(image, d_b, ["python3", "t.py"], org=OB, workspace=str(WA), project=PA)
    note("org_B_cannot_mount_org_A_workspace", False, "build_command accepted it")
except runner.PolicyError:
    note("org_B_cannot_mount_org_A_workspace", True)
log.append("ALL NEGATIVE TESTS PASSED" if not fails else f"FAILED: {fails}")
print("\n".join(log))
logs = pathlib.Path(__file__).parent / "logs"; logs.mkdir(exist_ok=True)
(logs / f"negative_test_{datetime.date.today()}.log").write_text(f"image={image}\n" + "\n".join(log) + "\n")
sys.exit(1 if fails else 0)
