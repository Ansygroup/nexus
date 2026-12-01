"""NEXUS sandbox runner (ADR-016). Builds a locked-down `docker run` command.
Default is dry-run. Real execution is gated (see _check_gates)."""
import os, sys, json, subprocess, uuid, pathlib

HERE = pathlib.Path(__file__).resolve().parent
LIMITS = {"cpus": (0.5, 1.0), "memory_mb": (128, 512), "timeout_s": (10, 60)}
MAX_OUT = 64 * 1024
ALLOWLIST = HERE / "images.allowlist"   # lines: name@sha256:digest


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
                  timeout_s=None, name=None, extra_mounts=(), privileged=False, env=None):
    if network != "none":
        raise PolicyError("network must be 'none' in this phase")
    if privileged or extra_mounts or env:
        raise PolicyError("privileged, extra mounts and env are not allowed")
    if "@sha256:" not in image or image not in allowed_images():
        raise PolicyError("image must be digest-pinned and on the allowlist")
    code_dir = str(pathlib.Path(code_dir).resolve())
    if ":" in code_dir or "," in code_dir:
        raise PolicyError("bad code_dir")
    if not argv or not all(isinstance(a, str) for a in argv):
        raise PolicyError("argv must be a non-empty list of strings")
    cpus = _clamp("cpus", cpus); mem = int(_clamp("memory_mb", memory_mb)); t = int(_clamp("timeout_s", timeout_s))
    name = name or f"nexus-sbx-{uuid.uuid4().hex[:12]}"
    cmd = ["docker", "run", "--rm", "--name", name,
           "--network", "none",
           "--cpus", str(cpus), "--memory", f"{mem}m", "--memory-swap", f"{mem}m",
           "--pids-limit", "64",
           "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
           "--user", "65534:65534", "--cap-drop", "ALL",
           "--security-opt", "no-new-privileges",
           "-v", f"{code_dir}:/work:ro", "-w", "/work",
           image, "timeout", "-s", "KILL", str(t)] + list(argv)
    return cmd, name, t


def _check_gates():
    if os.environ.get("NEXUS_SANDBOX_ENABLE") != "1":
        raise PolicyError("real runs disabled: NEXUS_SANDBOX_ENABLE != 1")
    appr = HERE / "OWNER_APPROVED"
    if not appr.exists() or not appr.read_text().strip():
        raise PolicyError("real runs disabled: sandbox/OWNER_APPROVED missing")
    logs = sorted((HERE / "tests" / "logs").glob("negative_test_*.log")) if (HERE / "tests" / "logs").exists() else []
    if not logs or "ALL NEGATIVE TESTS PASSED" not in logs[-1].read_text():
        raise PolicyError("real runs disabled: no passing negative-test log")
    if logs[-1].stat().st_mtime < (HERE / "runner.py").stat().st_mtime:
        raise PolicyError("negative-test log older than runner.py; rerun it")


def run(image, code_dir, argv, dry_run=True, **kw):
    cmd, name, t = build_command(image, code_dir, argv, **kw)
    if dry_run:
        return {"dry_run": True, "command": cmd}
    _check_gates()
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=t + 5)
        out = {"exit": p.returncode, "stdout": p.stdout[:MAX_OUT].decode("utf8", "replace"),
               "stderr": p.stderr[:MAX_OUT].decode("utf8", "replace")}
    except subprocess.TimeoutExpired:
        out = {"exit": -9, "timeout": True}
    finally:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    return out


if __name__ == "__main__":
    import argparse
    a = argparse.ArgumentParser()
    a.add_argument("image"); a.add_argument("code_dir"); a.add_argument("argv", nargs="+")
    a.add_argument("--execute", action="store_true", help="real run (still gated)")
    ns = a.parse_args()
    try:
        print(json.dumps(run(ns.image, ns.code_dir, ns.argv, dry_run=not ns.execute), indent=2))
    except PolicyError as e:
        print(f"REFUSED: {e}", file=sys.stderr); sys.exit(2)
