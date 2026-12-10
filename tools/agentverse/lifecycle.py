"""ADR-046: what a long-lived per-project container needs, measured on a runner that has a Docker daemon.

AGENTVERSE_CONTAINER_HOST.md lists the pieces a container that stays up needs: create/start/stop/exec per
project, an idle TTL instead of a wall clock, and a mount that does not widen when the container restarts.
This script measures those pieces on the one host we have for free. It answers questions that change the
design, not questions the design already answers:

  - does a container survive stop/start with its workspace, and is it the SAME container afterwards?
  - does the mount stay the project's own directory after a restart, or does it come back wider?
  - what does an exec cost, and what does the container hold in memory while idle between commands?
  - does a reaper that stops an idle container leave the workspace intact?
  - and the negative control: exec on a stopped container must fail, so the API has to check state instead of
    assuming a container it created is still running.

Usage: python3 tools/agentverse/lifecycle.py [--image python:3.12-slim] [--ttl 3]
Needs: a Docker daemon. Prints one `NUM name=value` line per number and exits non-zero if a check fails.
"""
import argparse, json, os, pathlib, shutil, subprocess, sys, tempfile, time

ROOT = pathlib.Path(tempfile.mkdtemp(prefix="agentverse-lc-"))
SECRET = "SECRET-OF-PROJECT-B-lifecycle-4b71"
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
    return p.stdout.strip()

def running(name):
    return sh(["docker", "inspect", "-f", "{{.State.Running}}", name]).stdout.strip() == "true"

def create(name, image, workspace, uid, gid):
    """The long-lived shape: no wall clock, an idle TTL instead, the project's own directory as the only mount."""
    t0 = time.time()
    docker("run", "-d", "--name", name, "--network", "none", "--user", f"{uid}:{gid}",
           "-v", f"{workspace}:/workspace", "-w", "/workspace", image, "sleep", "infinity")
    while time.time() - t0 < 60:
        if running(name) and sh(["docker", "exec", name, "true"]).returncode == 0:
            return round(time.time() - t0, 2)
        time.sleep(0.05)
    raise SystemExit(f"{name} never became usable")

def mem_mb(name):
    for f in ("memory.current", "memory/memory.usage_in_bytes"):
        out = sh(["docker", "exec", name, "sh", "-c", f"cat /sys/fs/cgroup/{f} 2>/dev/null || true"]).stdout.strip()
        if out.isdigit():
            return round(int(out) / (1024 * 1024), 1)
    return None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--image", default="python:3.12-slim")
    ap.add_argument("--ttl", type=int, default=3, help="idle TTL in seconds for the reaper check")
    a = ap.parse_args()
    if not shutil.which("docker"):
        raise SystemExit("no docker on this host: this measurement needs a Docker daemon")
    uid, gid = os.getuid(), os.getgid()
    print(f"image={docker('inspect', '--format', '{{index .RepoDigests 0}}', a.image)}")
    print(f"host_uid={uid} host_gid={gid}")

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

    num("create_s", create("agentverse-lc-a", a.image, proj["a"], uid, gid))
    create("agentverse-lc-b", a.image, proj["b"], uid, gid)

    # positive control: the shell the IDE would attach to actually runs, as the runner's user and not root
    who = sh(["docker", "exec", "agentverse-lc-a", "id", "-u"])
    check("positive_control_exec_runs", who.returncode == 0 and who.stdout.strip().isdigit(), who.stdout.strip()[:20])
    check("runs_as_the_host_user_not_root", who.stdout.strip() == str(uid) and who.stdout.strip() != "0", f"uid={who.stdout.strip()}")

    # exec round trip, measured rather than assumed: this is what a terminal command in the IDE costs
    t0 = time.time()
    for _ in range(10):
        sh(["docker", "exec", "agentverse-lc-a", "true"])
    num("exec_roundtrip_ms", round((time.time() - t0) / 10 * 1000, 1))

    m = mem_mb("agentverse-lc-a")
    num("idle_mem_mb", m if m is not None else "not_measured")
    if m is None:
        print("NOTE idle_mem_mb NOT MEASURED: no cgroup memory file inside the container", flush=True)

    # the workspace survives a stop/start, and it is the same container afterwards - not a new one with a new mount
    sh(["docker", "exec", "agentverse-lc-a", "sh", "-c", "echo BEFORE-STOP > /workspace/before-stop.txt"])
    id_before = docker("inspect", "-f", "{{.Id}}", "agentverse-lc-a")
    t0 = time.time()
    docker("stop", "-t", "1", "agentverse-lc-a")
    docker("start", "agentverse-lc-a")
    while time.time() - t0 < 60 and not (running("agentverse-lc-a") and sh(["docker", "exec", "agentverse-lc-a", "true"]).returncode == 0):
        time.sleep(0.05)
    num("stop_start_s", round(time.time() - t0, 2))
    id_after = docker("inspect", "-f", "{{.Id}}", "agentverse-lc-a")
    check("stop_start_keeps_the_same_container", id_before == id_after, f"{id_before[:12]} -> {id_after[:12]}")
    back = sh(["docker", "exec", "agentverse-lc-a", "cat", "/workspace/before-stop.txt"])
    check("workspace_survives_stop_start", back.returncode == 0 and "BEFORE-STOP" in back.stdout, back.stdout.strip()[:40])

    # The mount must not widen across a restart: A still cannot see B's secret.
    # /root is not in the scan: this container runs as the runner's user, so /root is unreadable and grep would
    # return 2 ("an error happened"), which is not the same answer as "no match". The first run of this script
    # failed on exactly that, with rc=2 and no hit - an unreadable directory read as a failed check.
    # stderr is kept: grep exits 2 both for a real error and for a directory this user cannot read, and those are
    # different answers. The run that only looked at rc called an unreadable /var subtree a failed check.
    scan = ("timeout 20 grep -rl '{s}' /workspace /tmp /home /opt /srv /var > /tmp/hits.txt 2>/tmp/err.txt; "
            "echo rc=$?; cat /tmp/hits.txt; echo ---; head -3 /tmp/err.txt")
    # Positive control for the scan itself: a scan that can never find anything proves nothing. Plant the secret
    # where the scan looks, see it found, remove it, then run the real scan.
    sh(["docker", "exec", "agentverse-lc-a", "sh", "-c", f"echo {SECRET} > /tmp/scan-control.txt"])
    ctl = sh(["docker", "exec", "agentverse-lc-a", "sh", "-c", scan.format(s=SECRET)]).stdout
    ctl_head, _, _ctl_tail = ctl.partition("---")
    ctl_hits = [l.strip() for l in ctl_head.splitlines() if l.strip() and not l.startswith("rc=")]
    check("isolation_scan_finds_a_planted_secret", "/tmp/scan-control.txt" in ctl_hits, f"hits={ctl_hits[:3]}")
    sh(["docker", "exec", "agentverse-lc-a", "rm", "-f", "/tmp/scan-control.txt"])
    out = sh(["docker", "exec", "agentverse-lc-a", "sh", "-c", scan.format(s=SECRET)]).stdout
    head, _, tail = out.partition("---")
    lines = head.splitlines()
    rc = next((l for l in lines if l.startswith("rc=")), "rc=?")
    hits = [l.strip() for l in lines if l.strip() and not l.startswith("rc=")]
    errors = [l.strip() for l in tail.splitlines() if l.strip()]
    # rc=2 with only "Permission denied" lines is "the scan could not look there", not "it found something". The
    # planted-secret control above proves the scan does report what it can read.
    only_unreadable = all("Permission denied" in e for e in errors) if errors else True
    check("mount_not_widened_after_restart", not hits and rc in ("rc=0", "rc=1", "rc=2") and only_unreadable,
          f"{rc} " + (", ".join(hits[:3]) if hits else "(no path contains the secret)")
          + (f" unreadable={len(errors)}" if errors else ""))

    # negative control for the API: a container that was created is not a container that is running. Exec on a
    # stopped container must fail loudly, so a lifecycle API that assumes "running" is wrong by construction.
    docker("stop", "-t", "1", "agentverse-lc-b")
    dead = sh(["docker", "exec", "agentverse-lc-b", "true"])
    check("exec_on_a_stopped_container_fails", dead.returncode != 0, f"rc={dead.returncode} {dead.stderr.strip()[:60]}")
    docker("start", "agentverse-lc-b")

    # the reaper: stop what has been idle past the TTL, leave the workspace alone. This is the piece that replaces
    # the sandbox's 60-second wall clock for a container that is meant to stay up.
    marker = proj["a"] / "idle-keep.txt"
    marker.write_text("KEPT-BY-REAPER")
    last_used = time.time() - (a.ttl + 1)
    t0 = time.time()
    reaped = []
    for name in ("agentverse-lc-a", "agentverse-lc-b"):
        if time.time() - last_used > a.ttl and running(name):
            docker("stop", "-t", "1", name)
            reaped.append(name)
    num("reap_s", round(time.time() - t0, 2))
    check("reaper_stops_the_idle_container", reaped == ["agentverse-lc-a", "agentverse-lc-b"], f"reaped={reaped}")
    check("reaper_leaves_the_workspace_intact", marker.exists() and marker.read_text() == "KEPT-BY-REAPER", str(marker.exists()))
    check("reaper_leaves_nothing_running", not running("agentverse-lc-a") and not running("agentverse-lc-b"), "")

    # and the workspace is still readable by a new container on the same project after the reap
    num("recreate_after_reap_s", create("agentverse-lc-a2", a.image, proj["a"], uid, gid))
    again = sh(["docker", "exec", "agentverse-lc-a2", "cat", "/workspace/idle-keep.txt"])
    check("workspace_readable_after_reap", again.returncode == 0 and "KEPT-BY-REAPER" in again.stdout, again.stdout.strip()[:40])

    print("RESULT " + json.dumps({"numbers": numbers, "checks": {n: ok for n, ok in checks}}), flush=True)
    failed = [n for n, ok in checks if not ok]
    print("AGENTVERSE LIFECYCLE PASSED" if not failed else f"FAILED: {failed}", flush=True)
    return 1 if failed else 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        sh(["docker", "rm", "-f", "agentverse-lc-a", "agentverse-lc-b", "agentverse-lc-a2"])
