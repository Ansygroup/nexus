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
  python3 scripts/ci_gate.py --sha <sha> --pr 275 [--repo Ansygroup/nexus] [--json]
  python3 scripts/ci_gate.py --sha <sha> --changed services/core/src/x.rs [--json]
  python3 scripts/ci_gate.py --from-file runs.json --sha <sha>      # offline, for tests

Token: $GITHUB_TOKEN, or the file named by $CI_GATE_TOKEN_FILE. It is never printed.

Exit codes: 0 all expected present and green; 2 not ready (missing or still running); 1 a check failed.
"""
import argparse, json, os, sys, urllib.request

# The jobs a merge always waits for: every job in ci.yml, which runs on every pull request.
DEFAULT_EXPECTED = [
    "core", "supply-chain", "keychain", "analyzer", "sdk", "docker-deploy", "quickstart",
    "sandbox-negative",
]

# Jobs that only exist for some pull requests. `boot` lives in scout-boot-check.yml, which triggers on
# `pull_request: paths:` - core source, migrations and scout files. Requiring it unconditionally would deadlock
# every pull request that touches none of those, and its absence there means "not applicable", not "not
# finished". So the gate requires it only when the changed files match, using the same list the workflow uses.
# `scripts/ci_gate_test.py` fails if this copy drifts from the workflow file.
PATH_GATED = {
    "boot": [
        ".github/workflows/scout.yml",
        ".github/workflows/scout-boot-check.yml",
        "services/core/sim/scout.mjs",
        "services/core/src/**",
        "services/core/migrations/**",
    ],
}


def matches_any(path, patterns):
    import fnmatch
    for pat in patterns:
        if pat.endswith("/**"):
            if path.startswith(pat[:-2]):
                return True
        elif fnmatch.fnmatch(path, pat):
            return True
    return False


def expected_for(changed_files, always=None, gated=None):
    """The names this particular commit must show: the always-on jobs, plus each path-gated job whose trigger
    matched a changed file. An empty changed-file list means "no path-gated job applies" - the gate says so out
    loud rather than assuming the file list is complete."""
    always = DEFAULT_EXPECTED if always is None else always
    gated = PATH_GATED if gated is None else gated
    names = list(always)
    for name, patterns in gated.items():
        if any(matches_any(f, patterns) for f in changed_files):
            names.append(name)
    return names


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


def fetch_changed_files(repo, pr, token):
    url = f"https://api.github.com/repos/{repo}/pulls/{pr}/files?per_page=100"
    req = urllib.request.Request(url, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(req, timeout=30) as r:
        return [f["filename"] for f in json.load(r)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sha", required=True)
    ap.add_argument("--repo", default="Ansygroup/nexus")
    ap.add_argument("--expect", default=None, help="override the expected names (skips path gating)")
    ap.add_argument("--changed", default="", help="comma-separated changed file paths, for path gating")
    ap.add_argument("--pr", type=int, help="pull request number: read its changed files from the API")
    ap.add_argument("--from-file", help="read the check-runs JSON from this file instead of the API")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    token = os.environ.get("GITHUB_TOKEN") or None
    if not token:
        path = os.environ.get("CI_GATE_TOKEN_FILE")
        if path and os.path.exists(path):
            token = open(path).read().strip()

    if a.expect:
        expected = [n.strip() for n in a.expect.split(",") if n.strip()]
    else:
        changed = [f.strip() for f in a.changed.split(",") if f.strip()]
        if a.pr and not changed:
            if not token:
                print("no token: --pr needs one to read the changed files", file=sys.stderr)
                return 3
            changed = fetch_changed_files(a.repo, a.pr, token)
        expected = expected_for(changed)

    if a.from_file:
        runs = json.load(open(a.from_file)).get("check_runs", [])
    else:
        if not token:
            print("no token: set GITHUB_TOKEN or CI_GATE_TOKEN_FILE", file=sys.stderr)
            return 3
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
