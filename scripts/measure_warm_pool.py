#!/usr/bin/env python3
"""What a warm pool would actually save, in the four states that decide it.

A container start costs 3,241 ms cold and ~141 ms warm (docs/phase2/PERFORMANCE.md, 2026-12-08). A pool only
pays for itself if the thing a request waits on is gone. So measure the request path in four states, same image,
same task:

  1 create   a container that exists but was never started: the request starts it
  2 started  a container already running: the request execs into it
  3 idle5    same as 2, but the request arrives after 5 minutes of quiet
  4 idle30   same as 3, after 30 minutes of quiet

3 and 4 are the ones that decide: a user who comes back after a while pays whatever a quiet pool costs. If 1 and
2 are within noise of each other, take 1 - the simpler thing - because the complexity is paid in maintenance,
not milliseconds.

usage: measure_warm_pool.py <image@sha256:...> [--idle 300,1800] [--argv "rg --version"] [--samples 3]
"""
import json, statistics, subprocess, sys, time

FLAGS = ["--network", "none", "--read-only", "--user", "65534:65534",
         "--cap-drop", "ALL", "--security-opt", "no-new-privileges"]


def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def create(name, image, argv):
    r = sh(["docker", "create", "--name", name] + FLAGS + [image] + argv)
    if r.returncode != 0:
        raise SystemExit("create failed for %s: %s" % (name, (r.stderr or "").strip()[:300]))


def timed_start(name):
    """The request path for a created-but-never-started container."""
    t0 = time.time()
    p = subprocess.Popen(["docker", "start", "-a", name], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    p.stdout.read(1)
    first = round((time.time() - t0) * 1000)
    p.stdout.read()
    p.wait()
    return {"first_byte_ms": first, "total_ms": round((time.time() - t0) * 1000), "exit": p.returncode}


def timed_exec(name, argv):
    """The request path for an already-running container: no create, no start, just the work."""
    t0 = time.time()
    p = subprocess.Popen(["docker", "exec", name] + argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    p.stdout.read(1)
    first = round((time.time() - t0) * 1000)
    p.stdout.read()
    p.wait()
    return {"first_byte_ms": first, "total_ms": round((time.time() - t0) * 1000), "exit": p.returncode}


def summarise(rows):
    out = {}
    for k in ("first_byte_ms", "total_ms"):
        vals = [r[k] for r in rows if isinstance(r.get(k), (int, float))]
        if vals:
            out[k] = {"min": min(vals), "median": statistics.median(vals), "max": max(vals), "n": len(vals)}
    return out


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__, file=sys.stderr)
        return 2
    image = args[0]
    idles = [300, 1800]
    argv = ["rg", "--version"]
    samples = 3
    if "--idle" in args:
        idles = [int(x) for x in args[args.index("--idle") + 1].split(",")]
    if "--argv" in args:
        argv = args[args.index("--argv") + 1].split()
    if "--samples" in args:
        samples = int(args[args.index("--samples") + 1])

    stamp = str(int(time.time()))
    created, started = [], []
    try:
        for i in range(samples):
            n = "nexus-pool-create-%s-%d" % (stamp, i)
            create(n, image, argv)
            created.append(n)
        for i in range(samples):
            n = "nexus-pool-start-%s-%d" % (stamp, i)
            create(n, image, ["sleep", "3600"])
            sh(["docker", "start", n])
            started.append(n)

        rows = []
        for i, n in enumerate(created):
            row = {"scenario": "create", "i": i}
            row.update(timed_start(n))
            rows.append(row)
            print("POOL_SAMPLE " + json.dumps(row, sort_keys=True), flush=True)
        for i, n in enumerate(started):
            row = {"scenario": "started", "i": i}
            row.update(timed_exec(n, argv))
            rows.append(row)
            print("POOL_SAMPLE " + json.dumps(row, sort_keys=True), flush=True)

        for idle in idles:
            print("IDLE begin seconds=%d at=%s" % (idle, time.strftime("%H:%M:%S")), flush=True)
            time.sleep(idle)
            label = "idle%d" % idle
            for i, n in enumerate(started):
                row = {"scenario": label, "i": i, "idle_seconds": idle}
                row.update(timed_exec(n, argv))
                rows.append(row)
                print("POOL_SAMPLE " + json.dumps(row, sort_keys=True), flush=True)

        summary = {"image": image, "argv": argv, "idles": idles}
        for s in ["create", "started"] + ["idle%d" % i for i in idles]:
            sel = [r for r in rows if r["scenario"] == s]
            if sel:
                summary[s] = summarise(sel)
        print("SUMMARY " + json.dumps(summary, sort_keys=True), flush=True)
        bad = [r for r in rows if r.get("exit") not in (0,)]
        return 0 if not bad else 1
    finally:
        for n in created + started:
            sh(["docker", "rm", "-f", n])


if __name__ == "__main__":
    sys.exit(main())
