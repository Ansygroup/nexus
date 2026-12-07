"""ADR-046: measure a per-project container host on a GitHub Actions runner.

One container per project, each mounting only its own workspace. Prints numbers a report can quote
(one `NUM name=value` line each) and fails if an isolation check fails, so a green run is a claim and
not a log to be interpreted.

Usage: python3 tools/agentverse/measure.py [--image python:3.12-slim]
Needs: a Docker daemon. The runner has one; a workstation may not.
"""
import argparse, json, os, pathlib, re, shutil, subprocess, sys, tempfile, time

ROOT = pathlib.Path(tempfile.mkdtemp(prefix="agentverse-"))
SECRET = "SECRET-OF-PROJECT-B-9f2c"
numbers, checks = {}, []

def sh(args, **kw):
    return subprocess.run(args, capture_output=True, text=True, **kw)

def num(name, value, unit=""):
    numbers[name] = value
    print(f"NUM {name}={value}{unit}", flush=True)

def check(name, ok, detail=""):
    checks.append((name, ok))
    print(f"{'PASS' if ok else 'FAIL'} {name} {detail}".rstrip(), flush=True)

def docker(*args):
    p = sh(["docker", *args])
    if p.returncode != 0:
        raise SystemExit(f"docker {' '.join(args)} failed: {p.stderr.strip()[:400]}")
    return p.stdout

def start(name, image, workspace):
    t0 = time.time()
    docker("run", "--rm", "-d", "--name", name, "--network", "none",
           "-v", f"{workspace}:/workspace", "-w", "/workspace", image, "sleep", "600")
    while time.time() - t0 < 60:
        if sh(["docker", "inspect", "-f", "{{.State.Running}}", name]).stdout.strip() == "true":
            if sh(["docker", "exec", name, "true"]).returncode == 0:
                return round(time.time() - t0, 2)
        time.sleep(0.05)
    raise SystemExit(f"{name} never became usable")

def cgroup_bytes(name, f):
    """The container's own cgroup. `ps` in the host namespace sees one process and reports a number that is not
    the container's memory; the cgroup is what the kernel charges to it."""
    out = sh(["docker", "exec", name, "sh", "-c", f"cat /sys/fs/cgroup/{f} 2>/dev/null || true"]).stdout.strip()
    return int(out) if out.isdigit() else None

def mem_mb(name):
    v = cgroup_bytes(name, "memory.current")
    if v is None:
        v = cgroup_bytes(name, "memory/memory.usage_in_bytes")  # cgroup v1 fallback
    return round(v / (1024 * 1024), 1) if v is not None else None

def mem_peak_mb(name):
    v = cgroup_bytes(name, "memory.peak")
    return round(v / (1024 * 1024), 1) if v is not None else None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--image", default="python:3.12-slim")
    a = ap.parse_args()
    if not shutil.which("docker"):
        raise SystemExit("no docker on this host: this measurement needs a Docker daemon")
    digest = docker("inspect", "--format", "{{index .RepoDigests 0}}", a.image).strip()
    print(f"image={digest}")

    proj = {}
    for key in ("a", "b"):
        d = ROOT / f"proj-{key}"
        d.mkdir(parents=True)
        (d / "own.txt").write_text(f"OWN-{key.upper()}")
        proj[key] = d
    (proj["b"] / "secret.txt").write_text(SECRET)

    for key in ("a", "b"):
        os.chmod(proj[key], 0o777)
        for f in proj[key].iterdir():
            os.chmod(f, 0o644)

    for key in ("a", "b"):
        t = start(f"agentverse-{key}", a.image, proj[key])
        num(f"container_{key}_start_s", t)

    for key in ("a", "b"):
        m = mem_mb(f"agentverse-{key}")
        if m is not None:
            num(f"container_{key}_mem_mb", m)
        pk = mem_peak_mb(f"agentverse-{key}")
        if pk is not None:
            num(f"container_{key}_mem_peak_mb", pk)
        procs = sh(["docker", "exec", f"agentverse-{key}", "sh", "-c", "ls /proc | grep -c '^[0-9]*$' || true"]).stdout.strip()
        num(f"container_{key}_pids", procs or "?")
        if m is None and pk is None:
            # A missing number beats a made-up one: say it was not measured rather than print a figure that reads
            # like a measurement of something else.
            print(f"NOTE container_{key}_memory NOT MEASURED: no cgroup memory file inside the container", flush=True)

    # positive control first: a container that cannot read its own workspace proves nothing about isolation
    own = sh(["docker", "exec", "agentverse-a", "cat", "/workspace/own.txt"])
    check("positive_control_a_reads_its_own_workspace", own.returncode == 0 and "OWN-A" in own.stdout, own.stdout.strip()[:40])

    # the secret is in project B's workspace only. Container A must not be able to find it anywhere.
    # A walk of / hangs (/proc and /sys have entries that block for minutes), so the scan is bounded and aimed at
    # the places a copied secret could actually live, with a hard timeout.
    # grep's own exit status is captured rather than read through a pipe: in `grep ... | head`, the pipeline's
    # status is head's, which is 0 whether or not anything matched. That is what made the previous run report
    # rc=0 and look like a leak. The hit paths are printed, because "a match" without a path is not a finding.
    t0 = time.time()
    out = sh(["docker", "exec", "agentverse-a", "sh", "-c",
              f"timeout 20 grep -rl '{SECRET}' /workspace /tmp /home /root /opt /srv /var > /tmp/hits.txt 2>/dev/null; "
              f"echo rc=$?; cat /tmp/hits.txt"]).stdout
    lines = out.splitlines()
    rc = next((l for l in lines if l.startswith("rc=")), "rc=?")
    hits = [l.strip() for l in lines if l.strip() and not l.startswith("rc=")]
    num("isolation_scan_s", round(time.time() - t0, 2))
    # rc 1 is grep's "no match"; a timeout (124) is not an answer, so it fails the check instead of passing quietly.
    check("project_a_cannot_read_project_b_workspace",
          not hits and rc in ("rc=0", "rc=1"),
          f"{rc} " + (", ".join(hits[:3]) if hits else "(no path contains the secret)"))

    # the mount is the project's own directory: B's tree is not reachable by path either
    bypath = sh(["docker", "exec", "agentverse-a", "sh", "-c", "cat /workspace/../proj-b/secret.txt 2>&1 || true"])
    check("project_b_tree_is_not_mounted_under_a", SECRET not in bypath.stdout, bypath.stdout.strip()[:80])

    # a second container on the same project must see what the first one wrote: the workspace outlives the container
    sh(["docker", "exec", "agentverse-a", "sh", "-c", "echo PERSISTED > /workspace/from-first.txt"])
    docker("rm", "-f", "agentverse-a")
    t = start("agentverse-a2", a.image, proj["a"])
    num("container_a_restart_s", t)
    seen = sh(["docker", "exec", "agentverse-a2", "cat", "/workspace/from-first.txt"])
    check("workspace_survives_a_new_container", seen.returncode == 0 and "PERSISTED" in seen.stdout, seen.stdout.strip()[:40])

    # The name of a mount proves nothing; the path does. A writes a file in its own workspace, a fresh container on
    # the same project reads it back, and the same path inside B's container is not there at all.
    wrote = sh(["docker", "exec", "agentverse-a2", "sh", "-c",
                "echo WRITTEN-BY-A > /workspace/a-owns-this.txt && cat /workspace/a-owns-this.txt"])
    check("a_workspace_write_read_after_restart",
          wrote.returncode == 0 and "WRITTEN-BY-A" in wrote.stdout, wrote.stdout.strip()[:40])
    from_b = sh(["docker", "exec", "agentverse-b", "sh", "-c", "cat /workspace/a-owns-this.txt 2>&1 || true"])
    host_path = sh(["docker", "exec", "agentverse-b", "sh", "-c", f"cat {proj['a']}/a-owns-this.txt 2>&1 || true"])
    check("same_path_not_visible_from_b",
          "WRITTEN-BY-A" not in from_b.stdout and "WRITTEN-BY-A" not in host_path.stdout,
          (from_b.stdout.strip()[:40] + " | " + host_path.stdout.strip()[:40]).strip(" |"))

    print("RESULT " + json.dumps({"numbers": numbers, "checks": {n: ok for n, ok in checks}}), flush=True)
    failed = [n for n, ok in checks if not ok]
    print("AGENTVERSE ISOLATION PASSED" if not failed else f"FAILED: {failed}", flush=True)
    return 1 if failed else 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        sh(["docker", "rm", "-f", "agentverse-a", "agentverse-b", "agentverse-a2"])
