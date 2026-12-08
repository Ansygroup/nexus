"""NEXUS sandbox runner (ADR-021). Builds a locked-down `docker run` command.
Default is dry-run. Real execution is gated (see _check_gates)."""
import os, re, sys, json, subprocess, uuid, pathlib, time

# Where a run's time goes (owner request 2026-12-08). The adapter measures one number around `docker run` and
# calls it "container"; this says which part is which. Off by default: with NEXUS_RUNNER_TIMINGS unset the
# runner prints exactly what it printed before.
_T_IMPORT = time.time()
_FIRST_BYTE = [None]
_PHASES = {}

def _mark(name):
    _PHASES[name] = time.time()

def _emit_timings():
    if os.environ.get("NEXUS_RUNNER_TIMINGS") != "1" or not _PHASES:
        return
    marks = dict(_PHASES)
    marks["import"] = _T_IMPORT
    line = {"runner_timings": {
        "import_to_build_ms": round((marks.get("built", marks["import"]) - marks["import"]) * 1000),
        "gates_ms": round((marks.get("gates", marks["import"]) - marks.get("built", marks["import"])) * 1000),
        "start_to_first_byte_ms": round((_FIRST_BYTE[0] - marks["gates"]) * 1000) if _FIRST_BYTE[0] and "gates" in marks else None,
        "first_byte_to_exit_ms": round((marks.get("exit", 0) - _FIRST_BYTE[0]) * 1000) if _FIRST_BYTE[0] and "exit" in marks else None,
        "gates_to_exit_ms": round((marks.get("exit", 0) - marks.get("gates", 0)) * 1000) if "gates" in marks and "exit" in marks else None,
    }}
    sys.stderr.write("RUNNER_TIMINGS " + json.dumps(line, sort_keys=True) + "\n")
    sys.stderr.flush()

HERE = pathlib.Path(__file__).resolve().parent
UUID_RE = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
LIMITS = {"cpus": (0.5, 1.0), "memory_mb": (128, 512), "timeout_s": (10, 60)}
MAX_OUT = 64 * 1024
ALLOWLIST = HERE / "images.allowlist"   # lines: name@sha256:digest
STAGING = pathlib.Path(os.environ.get("NEXUS_SANDBOX_STAGING", str(HERE / "staging"))).resolve()  # only dirs under here may be mounted


def workspaces_root():
    """ADR-044: the persistent per-project tree. Read per call so a test can point it elsewhere."""
    return pathlib.Path(os.environ.get("NEXUS_SANDBOX_WORKSPACES", str(HERE / "workspaces"))).resolve()


class PolicyError(Exception):
    pass


def _clamp(name, v):
    d, mx = LIMITS[name]
    v = d if v is None else v
    if not isinstance(v, (int, float)) or v <= 0 or v > mx:
        raise PolicyError(f"{name}={v!r} outside (0, {mx}]")
    return v


def allowed_images():
    if not ALLOWLIST.exists():
        return set()
    return {l.strip() for l in ALLOWLIST.read_text().splitlines() if l.strip() and not l.startswith("#")}


def build_command(image, code_dir, argv, *, network="none", cpus=None, memory_mb=None,
                  timeout_s=None, name=None, extra_mounts=(), privileged=False, env=None, org=None,
                  workspace=None, project=None):
    if network != "none":
        raise PolicyError("network must be 'none' in this phase")
    if privileged or extra_mounts or env:
        raise PolicyError("privileged, extra mounts and env are not allowed")
    if "@sha256:" not in image or image not in allowed_images():
        raise PolicyError("image must be digest-pinned and on the allowlist")
    real = pathlib.Path(code_dir).resolve()          # resolves symlinks and ..
    try:
        real.relative_to(STAGING)
    except ValueError:
        raise PolicyError("code_dir must be inside the staging directory")
    if real == STAGING or not real.is_dir():
        raise PolicyError("code_dir must be an existing subdirectory of staging")
    # ADR-043: with an org the mount must be STAGING/<org>/<execution>, so one org's job can never be
    # handed another org's staged input; the org is also stamped on the container as a label.
    if org is not None:
        if not isinstance(org, str) or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", org):
            raise PolicyError("org must be a lowercase uuid")
        if real.parent != STAGING / org:
            raise PolicyError("code_dir must be STAGING/<org>/<execution> for this org")
    # ADR-044: a project workspace is a separate tree from staging; the container gets it rw at /workspace.
    # Only <workspaces>/<org>/<project> is ever accepted, and the two roots may never overlap.
    ws = None
    if workspace is not None:
        if org is None:
            raise PolicyError("a workspace needs an org")
        if not isinstance(project, str) or not re.fullmatch(UUID_RE, project):
            raise PolicyError("project must be a lowercase uuid")
        wroot = workspaces_root()
        if wroot == STAGING or wroot in STAGING.parents or STAGING in wroot.parents:
            raise PolicyError("the workspace root and the staging root may not overlap")
        wp = pathlib.Path(workspace)
        if wp.is_symlink():
            raise PolicyError("workspace must not be a symlink")
        if not wp.is_dir():
            raise PolicyError("workspace must be an existing directory")
        wreal = wp.resolve()
        if wreal != wp.absolute():
            raise PolicyError("workspace path must not contain symlinks")
        if wreal.parent != wroot / org:
            raise PolicyError("workspace must be <workspaces>/<org>/<project> for this org")
        if wreal.name != project:
            raise PolicyError("workspace directory must be named after the project")
        # The container runs as 65534:65534, so the host directory must be writable by "other" or every
        # write inside /workspace fails. Refuse early with a clear reason instead of a confusing exit.
        if not (wreal.stat().st_mode & 0o002):
            raise PolicyError("workspace must be writable by the non-root container user (chmod 0777 the project dir)")
        ws = str(wreal)
    elif project is not None:
        raise PolicyError("project given without a workspace")
    code_dir = str(real)
    if ":" in code_dir or "," in code_dir:
        raise PolicyError("bad code_dir")
    if not isinstance(argv, (list, tuple)) or not argv or not all(isinstance(a, str) for a in argv):
        raise PolicyError("argv must be a non-empty list of strings")
    cpus = _clamp("cpus", cpus); mem = int(_clamp("memory_mb", memory_mb)); t = int(_clamp("timeout_s", timeout_s))
    # ADR-026: a caller may pin the container name (the core cancels a real run by it, docker rm -f);
    # restrict it to a safe charset so it can never become another docker flag.
    if name is not None and not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", name):
        raise PolicyError("container name must be 1-63 chars of [a-z0-9-], not starting with a dash")
    name = name or f"nexus-sbx-{uuid.uuid4().hex[:12]}"
    labels = ["--label", f"nexus.org={org}"] if org else []
    if ws:
        labels += ["--label", f"nexus.project={project}"]
    cmd = ["docker", "run", "--rm", "--name", name] + labels + [
           "--network", "none",
           "--cpus", str(cpus), "--memory", f"{mem}m", "--memory-swap", f"{mem}m",
           "--pids-limit", "64",
           "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
           "--user", "65534:65534", "--cap-drop", "ALL",
           "--security-opt", "no-new-privileges",
           "-v", f"{code_dir}:/work:ro", "-w", "/work"] + \
          (["-v", f"{ws}:/workspace:rw"] if ws else []) + \
          [image, "timeout", "-s", "KILL", str(t)] + list(argv)
    return cmd, name, t


def _approved_shas():
    appr = HERE / "OWNER_APPROVED"
    if not appr.exists():
        return None
    out = set()
    for line in appr.read_text().splitlines():
        tok = line.split("#", 1)[0].strip().lower()
        if re.fullmatch(r"[0-9a-f]{40}", tok): out.add(tok)
    return out


def _check_gates(commit_sha=None, require_approval="commit"):
    if os.environ.get("NEXUS_SANDBOX_ENABLE") != "1":
        raise PolicyError("real runs disabled: NEXUS_SANDBOX_ENABLE != 1")
    if require_approval == "commit":
        appr = HERE / "OWNER_APPROVED"
        shas = _approved_shas()
        if not shas:
            raise PolicyError("real runs disabled: sandbox/OWNER_APPROVED missing or lists no 40-hex commit sha")
        if not isinstance(commit_sha, str) or commit_sha.lower() not in shas:
            raise PolicyError("real runs disabled: this commit sha is not listed in sandbox/OWNER_APPROVED (approval is per exact commit)")
    elif require_approval != "image":
        raise PolicyError(f"unknown require_approval mode {require_approval!r}")
    # "image" mode (ADR-025): the approval unit is the digest-pinned image on images.allowlist, already
    # enforced by build_command above; OWNER_APPROVED commit shas stay the gate for third-party code.
    logs = sorted((HERE / "tests" / "logs").glob("negative_test_*.log")) if (HERE / "tests" / "logs").exists() else []
    if not logs or "ALL NEGATIVE TESTS PASSED" not in logs[-1].read_text():
        raise PolicyError("real runs disabled: no passing negative-test log")
    if logs[-1].stat().st_mtime < (HERE / "runner.py").stat().st_mtime:
        raise PolicyError("negative-test log older than runner.py; rerun it")


def dir_mb(path):
    """Size of a tree in MiB, rounded up. Used by the workspace quota watchdog."""
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return (total + 1024 * 1024 - 1) // (1024 * 1024)


def _run_capped(cmd, timeout, workspace=None, max_mb=None):
    """Run cmd, reading at most MAX_OUT bytes per stream WHILE it runs; kill the process when a stream exceeds the cap or time is up."""
    import threading, time
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    bufs = {"stdout": bytearray(), "stderr": bytearray()}; over = threading.Event()
    def pump(name, f):
        while True:
            chunk = f.read(4096)
            if not chunk: return
            if _FIRST_BYTE[0] is None: _FIRST_BYTE[0] = time.time()
            room = MAX_OUT - len(bufs[name])
            if room > 0: bufs[name] += chunk[:room]
            if len(chunk) > room: over.set(); return
    ts = [threading.Thread(target=pump, args=(n, getattr(p, n)), daemon=True) for n in bufs]
    [t.start() for t in ts]
    end = time.time() + timeout; timed_out = False; quota = False
    next_q = time.time() + 1.0   # ADR-044: the quota is measured once a second, not on every tick
    while p.poll() is None:
        now = time.time()
        if workspace and max_mb and now >= next_q:
            next_q = now + 1.0
            if dir_mb(workspace) > max_mb:
                quota = True; p.kill(); break
        if over.is_set() or now > end:
            timed_out = not over.is_set(); p.kill(); break
        time.sleep(0.05)
    p.wait()
    [t.join(1) for t in ts]
    out = {"exit": p.returncode, "stdout": bytes(bufs["stdout"]).decode("utf8", "replace"), "stderr": bytes(bufs["stderr"]).decode("utf8", "replace")}
    if over.is_set(): out["output_truncated"] = True
    if quota: out = {"exit": -9, "workspace_quota_exceeded": True, "workspace_max_mb": max_mb}
    elif timed_out: out = {"exit": -9, "timeout": True}
    return out


def run(image, code_dir, argv, dry_run=True, commit_sha=None, require_approval="commit", workspace_max_mb=None, **kw):
    cmd, name, t = build_command(image, code_dir, argv, **kw)
    _mark("built")
    if dry_run:
        return {"dry_run": True, "command": cmd}
    _check_gates(commit_sha, require_approval)
    _mark("gates")
    out = _run_capped(cmd, t + 5, workspace=kw.get("workspace"), max_mb=workspace_max_mb)
    _mark("exit")
    _emit_timings()
    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    return out


if __name__ == "__main__":
    import argparse
    a = argparse.ArgumentParser()
    a.add_argument("image"); a.add_argument("code_dir"); a.add_argument("argv", nargs="+")
    a.add_argument("--execute", action="store_true", help="real run (still gated)"); a.add_argument("--commit-sha", help="exact commit of the code in code_dir; must be listed in sandbox/OWNER_APPROVED")
    a.add_argument("--require-approval", choices=["commit", "image"], default="commit", help="approval surface: exact commit sha (third-party code) or the digest-pinned allowlisted image (ADR-025 container runtime)")
    a.add_argument("--workspace", default=None, help="ADR-044 persistent project workspace, mounted rw at /workspace; must be <workspaces>/<org>/<project>")
    a.add_argument("--project", default=None, help="project uuid that owns --workspace")
    a.add_argument("--workspace-max-mb", type=int, default=None, help="quota in MiB: the run is killed when the workspace grows past it")
    a.add_argument("--org", default=None, help="owning org uuid (ADR-043): code_dir must be STAGING/<org>/<execution>")
    a.add_argument("--timeout-s", type=int, default=None, help="wall clock seconds (policy clamps to <=60)")
    a.add_argument("--name", default=None, help="pin the docker container name ([a-z0-9-]; ADR-026: the core cancels a run by this name)")
    ns = a.parse_args()
    try:
        print(json.dumps(run(ns.image, ns.code_dir, ns.argv, dry_run=not ns.execute, commit_sha=ns.commit_sha, require_approval=ns.require_approval, timeout_s=ns.timeout_s, name=ns.name, org=ns.org, workspace=ns.workspace, project=ns.project, workspace_max_mb=ns.workspace_max_mb), indent=2))
    except PolicyError as e:
        print(f"REFUSED: {e}", file=sys.stderr); sys.exit(2)
