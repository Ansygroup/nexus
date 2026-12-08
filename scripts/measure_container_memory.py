#!/usr/bin/env python3
"""What idle containers cost on the host: the number the warm-container design could not state.

For K in {1, 10, 50}, from the same pinned image, with the runner's policy flags:
  created  K containers that were never started - is there a cgroup at all, and how much memory does it hold
  started  K containers running `sleep 300` - the case a pool would actually keep alive

Per container it reads the container's own cgroup (`memory.current`) when one exists, and always reads
`docker stats --no-stream` for the same set, so the two numbers can be compared instead of trusted.
Host memory is sampled before and after each K with `free -m`.

usage: measure_container_memory.py <image@sha256:...> [--image-size] [--sizes 1,10,50]
"""
import json, subprocess, sys, time


def run(cmd: list, **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def free_mib() -> dict:
    out = run(["free", "-m"]).stdout
    for line in out.splitlines():
        if line.lower().startswith("mem:"):
            parts = line.split()
            return {"total": int(parts[1]), "used": int(parts[2]), "available": int(parts[6]) if len(parts) > 6 else None}
    return {}


def cgroup_current_mib(cid: str):
    """The container's own cgroup, if the runtime created one. None means: nothing to measure."""
    for path in (f"/sys/fs/cgroup/system.slice/docker-{cid}.scope/memory.current",
                 f"/sys/fs/cgroup/docker/{cid}/memory.current"):
        try:
            with open(path) as f:
                return round(int(f.read().strip()) / (1024 * 1024), 2)
        except OSError:
            continue
    return None


def stats_mib(names: list) -> dict:
    if not names:
        return {}
    out = run(["docker", "stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}"] + names).stdout
    got = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        value = parts[1].split("/")[0]
        for unit, factor in (("GiB", 1024.0), ("MiB", 1.0), ("KiB", 1 / 1024.0), ("B", 1 / 1048576.0)):
            if value.endswith(unit):
                got[parts[0]] = round(float(value[: -len(unit)]) * factor, 2)
                break
    return got


def make(image: str, k: int, started: bool, tag: str) -> list:
    flags = ["--network", "none", "--read-only", "--user", "65534:65534",
             "--cap-drop", "ALL", "--security-opt", "no-new-privileges"]
    names = []
    for i in range(k):
        name = f"nexus-mem-{tag}-{i}"
        cmd = ["docker", "create", "--name", name] + flags + [image] + (["sleep", "300"] if started else ["rg", "--version"])
        if run(cmd).returncode != 0:
            continue
        names.append(name)
        if started:
            run(["docker", "start", name])
    return names


def ids(names: list) -> list:
    return [run(["docker", "inspect", "-f", "{{.Id}}", n]).stdout.strip() for n in names]


def measure(image: str, k: int) -> dict:
    before = free_mib()
    created = make(image, k, started=False, tag=f"c{k}")
    time.sleep(0.5)
    created_cg = [cgroup_current_mib(cid) for cid in ids(created)]
    created_stats = stats_mib(created)
    for n in created:
        run(["docker", "rm", "-f", n])

    started = make(image, k, started=True, tag=f"s{k}")
    time.sleep(2)                      # let the processes settle so the number is not a snapshot of startup
    started_cg = [cgroup_current_mib(cid) for cid in ids(started)]
    started_stats = stats_mib(started)
    after = free_mib()
    for n in started:
        run(["docker", "rm", "-f", n])

    def total(vals):
        nums = [v for v in vals if isinstance(v, (int, float))]
        return round(sum(nums), 2) if nums else None

    return {
        "k": k,
        "created_with_cgroup": sum(1 for v in created_cg if v is not None),
        "created_total_mib": total(created_cg),
        "created_stats_total_mib": total(created_stats.values()),
        "started_total_mib": total(started_cg),
        "started_stats_total_mib": total(started_stats.values()),
        "started_per_container_mib": round(total(started_cg) / k, 2) if total(started_cg) else None,
        "host_available_before_mib": before.get("available"),
        "host_available_after_mib": after.get("available"),
    }


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    image = sys.argv[1]
    sizes = [1, 10, 50]
    if "--sizes" in sys.argv:
        sizes = [int(x) for x in sys.argv[sys.argv.index("--sizes") + 1].split(",")]
    size = run(["docker", "image", "inspect", "-f", "{{.Size}}", image]).stdout.strip()
    print("MEMORY " + json.dumps({"image": image, "image_bytes": int(size) if size.isdigit() else None, "sizes": sizes}))
    rc = 0
    for k in sizes:
        row = measure(image, k)
        print("MEMORY_SAMPLE " + json.dumps(row, sort_keys=True), flush=True)
        if row["started_total_mib"] is None:
            rc = 1
    return rc


if __name__ == "__main__":
    sys.exit(main())
