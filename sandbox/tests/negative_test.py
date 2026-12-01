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
log.append("ALL NEGATIVE TESTS PASSED" if not fails else f"FAILED: {fails}")
print("\n".join(log))
logs = pathlib.Path(__file__).parent / "logs"; logs.mkdir(exist_ok=True)
(logs / f"negative_test_{datetime.date.today()}.log").write_text(f"image={image}\n" + "\n".join(log) + "\n")
sys.exit(1 if fails else 0)
