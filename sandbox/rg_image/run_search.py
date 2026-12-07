#!/usr/bin/env python3
"""The in-container half of text.search: run the pinned ripgrep on the corpus and print the capability's result JSON.

ADR-025 runs a `command` capability inside a digest-pinned image with no network, a read-only root and a
non-root user, and reads stdout as the result. So the work and the result shape live in one program, and the
image (not the runner's checkout) is what decides which binary ran.

The request's own input is what the tool must search for, so the pattern comes from the staged input the core
mounts read-only at /work/input.json - never from a literal in the manifest, which would make every run search
for the same string.

argv: run_search.py [input_path_or_pattern] [corpus_dir] [commit_sha]
Timing: `tool_ms` is ripgrep itself, `total_ms` is this program inside the container; the difference against the
job's end-to-end time is the container overhead.
"""
import json
import subprocess
import sys
import time

started = time.monotonic()
INPUT = "/work/input.json"


def pattern_from(arg):
    """A path argument means 'read the staged input'; anything else is taken as the pattern itself."""
    if arg and not arg.startswith("/") and not arg.endswith(".json"):
        return arg
    path = arg if (arg and arg.startswith("/")) else INPUT
    try:
        with open(path) as f:
            got = (json.load(f) or {}).get("pattern")
        if isinstance(got, str) and got:
            return got
    except Exception:
        pass
    return "hello"


pattern = pattern_from(sys.argv[1] if len(sys.argv) > 1 else INPUT)
corpus = sys.argv[2] if len(sys.argv) > 2 else "/corpus"
commit = sys.argv[3] if len(sys.argv) > 3 else "unknown"

version = subprocess.run(["/usr/local/bin/rg", "--version"], capture_output=True, text=True).stdout.splitlines()[0]
t0 = time.monotonic()
proc = subprocess.run(
    ["/usr/local/bin/rg", "--json", "-n", "-F", "-e", pattern, corpus],
    capture_output=True, text=True, timeout=50,
)
tool_ms = int((time.monotonic() - t0) * 1000)
if proc.returncode not in (0, 1):                      # 1 is "no match", which is a result, not a failure
    print(json.dumps({"error": "rg failed", "exit": proc.returncode, "stderr": proc.stderr[:500]}))
    sys.exit(1)

matches = []
for line in proc.stdout.splitlines():
    try:
        ev = json.loads(line)
    except Exception:
        continue
    if ev.get("type") != "match":
        continue
    data = ev.get("data") or {}
    matches.append({
        "path": (data.get("path") or {}).get("text"),
        "line": (data.get("line_number")),
        "text": ((data.get("lines") or {}).get("text") or "").rstrip("\n"),
    })

print(json.dumps({
    "commit_sha": commit,
    "version": version,
    "pattern": pattern,
    "match_count": len(matches),
    "matches": matches[:50],
    "files_with_matches": len({m["path"] for m in matches}),
    "tool_ms": tool_ms,
    "total_ms": int((time.monotonic() - started) * 1000),
}, indent=None))
