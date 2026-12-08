#!/usr/bin/env python3
"""Where a container run's time actually goes, in two views.

`docker run` prepares a container and then starts it, in one call, so the adapter's clock cannot tell the parts
apart. Two measurements, both against the same pinned image:

  raw     (default) `docker create` then `docker start -a`, with the runner's policy flags:
            prep_ms        image resolution, layers, container record - nothing has run yet
            first_byte_ms  start until the first byte on stdout
            run_ms         start until exit

  --runner  the REAL path the core uses: `python3 sandbox/runner.py ... --execute`, with NEXUS_RUNNER_TIMINGS=1
            so the runner reports its own marks (import -> build -> gates -> first byte -> exit). This is the
            view that says how much of the adapter's "container" number is the container and how much is the
            wrapper around it.

usage: measure_container_start.py <image@sha256:...> [--runner] [--samples N] [--argv "rg --version"]
"""
import json, os, shutil, statistics, subprocess, sys, tempfile, time, uuid

PHASES = ("import_to_build_ms", "gates_ms", "start_to_first_byte_ms", "first_byte_to_exit_ms", "gates_to_exit_ms")


def raw_sample(image: str, argv: list) -> dict:
    name = "nexus-probe-%d" % int(time.time() * 1000000)
    flags = ["--network", "none", "--read-only", "--user", "65534:65534",
             "--cap-drop", "ALL", "--security-opt", "no-new-privileges"]
    t0 = time.time()
    created = subprocess.run(["docker", "create", "--name", name] + flags + [image] + argv, capture_output=True, text=True)
    prep = round((time.time() - t0) * 1000)
    if created.returncode != 0:
        return {"error": "create_failed", "stderr": (created.stderr or "").strip()[:200]}
    t1 = time.time()
    p = subprocess.Popen(["docker", "start", "-a", name], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    p.stdout.read(1)
    first = round((time.time() - t1) * 1000)
    p.stdout.read()
    p.wait()
    run = round((time.time() - t1) * 1000)
    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    return {"prep_ms": prep, "first_byte_ms": first, "run_ms": run, "total_ms": prep + run}


def runner_sample(image: str, argv: list, root: str) -> dict:
    """One real run through sandbox/runner.py, with its own timings on stderr."""
    org = str(uuid.uuid4())
    code_dir = os.path.join(root, "staging", org, str(uuid.uuid4()))
    os.makedirs(code_dir, exist_ok=True)
    env = dict(os.environ)
    env["NEXUS_SANDBOX_STAGING"] = os.path.join(root, "staging")
    env["NEXUS_RUNNER_TIMINGS"] = "1"
    # Flags first, then `--`, then the entrypoint argv: the runner's argv is `nargs="+"`, so anything after it
    # would be swallowed as part of the command (that is how the first attempt died with argparse usage, rc=2).
    cmd = [sys.executable, "sandbox/runner.py", image, code_dir,
           "--execute", "--require-approval", "image", "--org", org, "--timeout-s", "10", "--"] + argv
    out = subprocess.run(cmd, capture_output=True, text=True, env=env)
    line = next((l for l in out.stderr.splitlines() if l.startswith("RUNNER_TIMINGS ")), None)
    if line is None:
        return {"error": "no_timings", "rc": out.returncode, "stderr": out.stderr.strip()[-300:]}
    return json.loads(line[len("RUNNER_TIMINGS "):])["runner_timings"]


def main() -> int:
    args = [a for a in sys.argv[1:]]
    if not args:
        print(__doc__, file=sys.stderr)
        return 2
    image = args.pop(0)
    runner = "--runner" in args
    samples = 10
    argv = ["rg", "--version"]
    if "--samples" in args:
        samples = int(args[args.index("--samples") + 1])
    if "--argv" in args:
        argv = args[args.index("--argv") + 1].split()

    rows = []
    root = tempfile.mkdtemp(prefix="nexus-measure-")
    try:
        for _ in range(samples):
            row = runner_sample(image, argv, root) if runner else raw_sample(image, argv)
            rows.append(row)
            print(("RUNNER_SAMPLE " if runner else "RAW_SAMPLE ") + json.dumps(row, sort_keys=True), flush=True)
    finally:
        shutil.rmtree(root, ignore_errors=True)

    keys = PHASES if runner else ("prep_ms", "first_byte_ms", "run_ms", "total_ms")
    summary = {"samples": len(rows), "image": image, "mode": "runner" if runner else "raw"}
    for k in keys:
        vals = [r[k] for r in rows if isinstance(r.get(k), (int, float))]
        if vals:
            summary[k] = {"min": min(vals), "median": statistics.median(vals), "max": max(vals)}
    print("SUMMARY " + json.dumps(summary, sort_keys=True))
    return 0 if all("error" not in r for r in rows) else 1


if __name__ == "__main__":
    sys.exit(main())
