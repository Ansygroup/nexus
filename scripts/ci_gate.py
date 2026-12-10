#!/usr/bin/env python3
"""The merge gate: every expected check must be present BY NAME and green before a merge.

Why this exists. A poll that counted check-runs said "8/8 done, all green" from a partial API response and a
merge went through while the `core` job was still running. The count was true and the answer was wrong: the
question was "how many finished", not "are all the ones that matter here and green". A count cannot tell a
complete green run from a response that has not listed every job yet.

So the gate compares NAMES against a fixed list. A name that is absent is NOT success - it means the run has
not reported it yet - and the gate stays closed until every expected name appears. Anything but `success` for a
present name also keeps it closed, and a failure is reported as a failure rather than as "not ready", because
those two call for different actions.

Usage:
  python3 scripts/ci_gate.py --sha <sha> [--repo Ansygroup/nexus] [--expect boot,core,...] [--json]
  python3 scripts/ci_gate.py --from-file runs.json --sha <sha>      # offline, for tests

Token: $GITHUB_TOKEN, or the file named by $CI_GATE_TOKEN_FILE. It is never printed.

Exit codes: 0 all expected present and green; 2 not ready (missing or still running); 1 a check failed.
"""
import argparse, json, os, sys, urllib.request

# The jobs a merge waits for. `boot` comes from its own workflow, which is why a count of the main workflow's
# jobs is not enough on its own; the gate reads every check-run on the commit and matches these names.
DEFAULT_EXPECTED = [
    "boot", "core", "supply-chain", "keychain", "analyzer", "sdk", "docker-deploy", "quickstart",
    "sandbox-negative",
]


def verdict(expected, runs):
    """Pure decision, so the rule can be tested without a network or a repository.

    runs: [{"name": str, "status": str, "conclusion": str|None}]
    Returns {"ready": bool, "missing": [...], "pending": [...], "failed": [...]}.
    A name missing from `runs` is missing, never green. A duplicate name is judged by its worst result.
    """
    by_name = {}
    for r in runs:
        name = r.get("name")
        if name not in expected:
            continue
        prev = by_name.get(name)
        # worst wins: one failing run of a name is a failure even if another instance of it passed
        rank = {"failure": 3, "cancelled": 3, "timed_out": 3, "action_required": 3, "skipped": 2,
                "neutral": 2, "success": 0, None: 1}
        if prev is None or rank.get(r.get("conclusion"), 1) > rank.get(prev.get("conclusion"), 1):
            by_name[name] = r
    missing = [n for n in expected if n not in by_name]
    pending = [n for n, r in by_name.items() if r.get("status") != "completed"]
    failed = [n for n, r in by_name.items()
              if r.get("status") == "completed" and r.get("conclusion") != "success"]
    return {"ready": not missing and not pending and not failed,
            "missing": missing, "pending": pending, "failed": failed}


def fetch_runs(repo, sha, token):
    url = f"https://api.github.com/repos/{repo}/commits/{sha}/check-runs?per_page=100"
    req = urllib.request.Request(url, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r).get("check_runs", [])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sha", required=True)
    ap.add_argument("--repo", default="Ansygroup/nexus")
    ap.add_argument("--expect", default=",".join(DEFAULT_EXPECTED))
    ap.add_argument("--from-file", help="read the check-runs JSON from this file instead of the API")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    expected = [n.strip() for n in a.expect.split(",") if n.strip()]

    if a.from_file:
        runs = json.load(open(a.from_file)).get("check_runs", [])
    else:
        token = os.environ.get("GITHUB_TOKEN")
        if not token:
            path = os.environ.get("CI_GATE_TOKEN_FILE")
            if not path or not os.path.exists(path):
                print("no token: set GITHUB_TOKEN or CI_GATE_TOKEN_FILE", file=sys.stderr)
                return 3
            token = open(path).read().strip()
        runs = fetch_runs(a.repo, a.sha, token)

    v = verdict(expected, runs)
    if a.json:
        print(json.dumps(v))
    else:
        for n in expected:
            r = next((x for x in runs if x.get("name") == n), None)
            state = "MISSING" if r is None else (r.get("conclusion") or r.get("status"))
            print(f"{n:18s} {state}")
        print(f"expected {len(expected)}: missing {len(v['missing'])}, pending {len(v['pending'])}, failed {len(v['failed'])}")
        print("READY TO MERGE" if v["ready"] else "NOT READY: " + ", ".join(v["missing"] + v["pending"] + v["failed"]))
    if v["failed"]:
        return 1
    return 0 if v["ready"] else 2


if __name__ == "__main__":
    sys.exit(main())
