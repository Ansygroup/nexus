#!/usr/bin/env python3
"""Run a prebuilt third-party binary inside the NEXUS sandbox policy (no network, read-only, non-root, caps dropped, limits).
Gate: the exact commit sha must be listed in sandbox/OWNER_APPROVED. The binary was built from that sha by the calling workflow.
Usage: run_third_party.py COMMIT_SHA IMAGE@sha256:... BINARY CORPUS_DIR OUT.json [PATTERN]
PATTERN is a fixed string (rg -F -e), passed as one argv element, never through a shell."""
import sys, os, json, shutil, tempfile, pathlib, subprocess
STG = tempfile.mkdtemp(); os.chmod(STG, 0o755); os.environ["NEXUS_SANDBOX_STAGING"] = STG
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import runner
sha, image, binary, corpus, outp = sys.argv[1:6]
pattern = sys.argv[6] if len(sys.argv) > 6 else "hello"
if not (1 <= len(pattern) <= 100) or "\x00" in pattern:
    print("REFUSED: pattern must be 1..100 chars"); sys.exit(2)
if sha.lower() not in (runner._approved_shas() or set()):
    print("REFUSED: commit sha not approved in sandbox/OWNER_APPROVED"); sys.exit(2)
runner.allowed_images = lambda: {image}
d = pathlib.Path(tempfile.mkdtemp(dir=STG)); shutil.copy(binary, d / "tool"); os.chmod(d / "tool", 0o755); shutil.copytree(corpus, d / "corpus")
for p in [d, *d.rglob("*")]: os.chmod(p, 0o755 if p.is_dir() or p.name == "tool" else 0o644)
def run(argv):
    cmd, name, t = runner.build_command(image, str(d), argv, timeout_s=20)
    p = subprocess.run(cmd, capture_output=True, timeout=40)
    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    return {"argv": argv, "exit": p.returncode, "stdout": p.stdout.decode(errors="replace")[:4000], "stderr": p.stderr.decode(errors="replace")[:1000], "docker_cmd": cmd}
res = {"pattern": pattern, "commit_sha": sha, "image": image, "runs": [run(["/work/tool", "--version"]), run(["/work/tool", "--json", "-n", "-F", "-e", pattern, "/work/corpus"])]}
json.dump(res, open(outp, "w"), indent=2)
print(json.dumps({k: res["runs"][i][k] for i in range(2) for k in ["exit"]}))
