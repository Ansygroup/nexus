#!/usr/bin/env python3
"""Where the ~468 ms of "container start" actually goes.

`docker run` prepares a container and then starts it, in one call, so the adapter's clock cannot tell the two
apart. This does the same two steps as two commands against the same image, with the runner's policy flags, and
runs the real entrypoint once:

    prep_ms        = `docker create` (image resolution, layers, container record) - nothing runs yet
    first_byte_ms  = `docker start -a` until the first byte on stdout - what a caller waits for before anything
                     useful is visible
    run_ms         = `docker start -a` until the process exits - this contains the program's own time

usage: measure_container_start.py <image@sha256:...> [argv...]
"""
import json, subprocess, sys, time

def ms(t0):
    return int((time.time() - t0) * 1000)

def main() -> int:
    if len(sys.argv) < 2:
        print("usage: measure_container_start.py <image@sha256:...> [argv...]", file=sys.stderr)
        return 2
    image, argv = sys.argv[1], sys.argv[2:]
    name = "nexus-probe-%d" % int(time.time() * 1000)
    flags = ["--network", "none", "--read-only", "--user", "65534:65534",
             "--cap-drop", "ALL", "--security-opt", "no-new-privileges"]

    t0 = time.time()
    created = subprocess.run(["docker", "create", "--name", name] + flags + [image] + argv,
                             capture_output=True, text=True)
    prep = ms(t0)
    if created.returncode != 0:
        print("CONTAINER_START error=create_failed " + (created.stderr or "").strip()[:200])
        return 1

    t1 = time.time()
    p = subprocess.Popen(["docker", "start", "-a", name], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    p.stdout.read(1)                      # first byte: the earliest sign the program is alive
    first = ms(t1)
    p.stdout.read()                       # drain, then wait for the exit
    p.wait()
    run = ms(t1)
    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    print("CONTAINER_START " + json.dumps({
        "prep_ms": prep, "first_byte_ms": first, "run_ms": run,
        "total_ms": prep + run, "image": image, "argv": argv,
    }, sort_keys=True))
    return 0

if __name__ == "__main__":
    sys.exit(main())
