#!/usr/bin/env python3
"""What the first start of an image really pays for: the pull, the first create, the start, the command.

The cold number of record (1,829 and 3,241 ms, 2026-12-08) was measured after the image had already been pulled,
and 94% of it was one `docker create` (1,716 of 1,829 ms). So the remaining questions are: how much is the pull
itself, and does that first create scale with the image's size? If it scales, the cost is unpacking and the fix is
a smaller image; if it is flat, it is a fixed daemon cost and a smaller image buys nothing.

Each image is removed, pulled, created, started, then created and started a second time (warm) on the same host,
so the four parts are measured against the same runner within a few seconds of each other.

usage: measure_cold_start.py --image A [--compare B] [--argv "rg --version"]
"""
import json, subprocess, sys, time

FLAGS = ["--network", "none", "--read-only", "--user", "65534:65534",
         "--cap-drop", "ALL", "--security-opt", "no-new-privileges"]


def sh(cmd):
    return subprocess.run(cmd, capture_output=True, text=True)


def size_bytes(image):
    r = sh(["docker", "image", "inspect", "--format", "{{.Size}}", image])
    try:
        return int((r.stdout or "0").strip())
    except ValueError:
        return None


def round_trip(image, argv, name):
    """create -> start -> first byte -> exit, timed in the three parts that are separate calls."""
    t0 = time.time()
    r = sh(["docker", "create", "--name", name] + FLAGS + [image] + argv)
    create_ms = round((time.time() - t0) * 1000)
    if r.returncode != 0:
        return {"error": "create_failed", "stderr": (r.stderr or "").strip()[:200], "create_ms": create_ms}
    t1 = time.time()
    p = subprocess.Popen(["docker", "start", "-a", name], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    p.stdout.read(1)
    first = round((time.time() - t1) * 1000)
    p.stdout.read()
    p.wait()
    run = round((time.time() - t1) * 1000)
    sh(["docker", "rm", "-f", name])
    return {"create_ms": create_ms, "first_byte_ms": first, "run_ms": run,
            "total_ms": create_ms + run, "exit": p.returncode}


def measure(image, argv, label):
    stamp = str(int(time.time() * 1000))
    for i in range(3):
        sh(["docker", "rm", "-f", "nexus-cold-%s-%s-%d" % (label, stamp, i)])
    sh(["docker", "rmi", "-f", image])          # a failure here means it was already gone: fine either way
    t0 = time.time()
    pulled = sh(["docker", "pull", "-q", image])
    pull_ms = round((time.time() - t0) * 1000)
    row = {"label": label, "image": image, "pull_ms": pull_ms if pulled.returncode == 0 else None,
           "pull_ok": pulled.returncode == 0, "size_bytes": size_bytes(image)}
    cold = round_trip(image, argv, "nexus-cold-%s-%s-cold" % (label, stamp))
    row["cold"] = cold
    warm = round_trip(image, argv, "nexus-cold-%s-%s-warm" % (label, stamp))
    row["warm"] = warm
    return row


def main():
    args = sys.argv[1:]
    if "--image" not in args:
        print(__doc__, file=sys.stderr)
        return 2
    image = args[args.index("--image") + 1]
    argv = ["rg", "--version"]
    if "--argv" in args:
        argv = args[args.index("--argv") + 1].split()
    rows = [measure(image, argv, "a")]
    if "--compare" in args:
        rows.append(measure(args[args.index("--compare") + 1], ["--version"], "b"))
    for row in rows:
        print("COLD_IMAGE " + json.dumps(row, sort_keys=True), flush=True)
    ok = all(r.get("pull_ok") and "error" not in r.get("cold", {}) for r in rows)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
