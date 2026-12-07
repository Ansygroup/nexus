#!/usr/bin/env python3
"""The in-container half of text.search: run the pinned ripgrep on the corpus and print the capability's result JSON.

ADR-025 runs a `command` capability inside a digest-pinned image with no network, a read-only root and a
non-root user, and reads stdout as the result. So the work and the result shape live in one program, and the
image (not the runner's checkout) is what decides which binary ran.

argv: run_search.py <pattern> [corpus_dir] [commit_sha]
"""
import json
import subprocess
import sys

pattern = sys.argv[1] if len(sys.argv) > 1 else "hello"
corpus = sys.argv[2] if len(sys.argv) > 2 else "/corpus"
commit = sys.argv[3] if len(sys.argv) > 3 else "unknown"

version = subprocess.run(["/usr/local/bin/rg", "--version"], capture_output=True, text=True).stdout.splitlines()[0]
proc = subprocess.run(
    ["/usr/local/bin/rg", "--json", "-n", "-F", "-e", pattern, corpus],
    capture_output=True, text=True, timeout=50,
)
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
}, indent=None))
