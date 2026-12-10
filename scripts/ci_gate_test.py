#!/usr/bin/env python3
"""The merge gate's own control: every way the gate can be wrong is a case here.

The bug this file guards against is the one that actually happened: a partial response (eight check-runs, all
green) read as "8/8" while the ninth had not been reported yet. So the central case is "all the names I have
are green, one expected name is absent" - which must NOT be ready, and must say which name is missing.
"""
import json, subprocess, sys, tempfile, os, pathlib

HERE = pathlib.Path(__file__).resolve().parent
GATE = HERE / "ci_gate.py"
EXPECTED = ["boot", "core", "supply-chain"]
results = []

def check(name, ok, detail=""):
    results.append((name, ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}{'' if ok else '  -> ' + str(detail)[:300]}")

def run_gate(runs):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump({"check_runs": runs}, f)
        path = f.name
    try:
        p = subprocess.run([sys.executable, str(GATE), "--sha", "deadbeef", "--from-file", path,
                            "--expect", ",".join(EXPECTED), "--json"], capture_output=True, text=True)
        return p.returncode, (json.loads(p.stdout) if p.stdout.strip() else {})
    finally:
        os.unlink(path)

def ok(name):
    return {"name": name, "status": "completed", "conclusion": "success"}

# the positive control first: if a complete green set is not ready, every other case proves nothing
rc, v = run_gate([ok("boot"), ok("core"), ok("supply-chain")])
check("a_complete_green_set_is_ready", rc == 0 and v.get("ready") is True, f"rc={rc} {v}")

# the failure that happened: eight green, one expected name absent from the response
rc, v = run_gate([ok("boot"), ok("supply-chain")])
check("a_missing_name_keeps_the_gate_closed_even_though_everything_present_is_green",
      rc == 2 and v.get("ready") is False and v.get("missing") == ["core"], f"rc={rc} {v}")

# a name that is present but still running is not green either
rc, v = run_gate([ok("boot"), {"name": "core", "status": "in_progress", "conclusion": None}, ok("supply-chain")])
check("a_pending_name_keeps_the_gate_closed", rc == 2 and v.get("pending") == ["core"], f"rc={rc} {v}")

# a real failure is reported as a failure, not as "not ready": different action, different exit code
rc, v = run_gate([ok("boot"), {"name": "core", "status": "completed", "conclusion": "failure"}, ok("supply-chain")])
check("a_failed_name_is_reported_as_a_failure", rc == 1 and v.get("failed") == ["core"], f"rc={rc} {v}")

# a cancelled or timed-out job is not a pass
for conclusion in ("cancelled", "timed_out", "skipped", "neutral", "action_required"):
    rc, v = run_gate([ok("boot"), {"name": "core", "status": "completed", "conclusion": conclusion}, ok("supply-chain")])
    check(f"{conclusion}_is_not_a_pass", rc == 1 and v.get("failed") == ["core"], f"rc={rc} {v}")

# an extra check-run the gate was not told about cannot make it ready on its own
rc, v = run_gate([ok("boot"), ok("core"), ok("supply-chain"), ok("something-new")])
check("an_unexpected_green_name_does_not_change_the_answer", rc == 0 and v.get("ready") is True, f"rc={rc} {v}")

# the same name twice: the worst instance wins, so a rerun cannot launder a failure
rc, v = run_gate([ok("boot"), ok("core"), {"name": "core", "status": "completed", "conclusion": "failure"}, ok("supply-chain")])
check("a_duplicate_name_is_judged_by_its_worst_result", rc == 1 and v.get("failed") == ["core"], f"rc={rc} {v}")

# an empty response is the partial-response case taken to its limit
rc, v = run_gate([])
check("an_empty_response_is_never_ready", rc == 2 and sorted(v.get("missing") or []) == sorted(EXPECTED), f"rc={rc} {v}")

passed = sum(1 for _, okk in results if okk)
print(f"\nRESULT {passed}/{len(results)} passed, {len(results) - passed} failed")
sys.exit(0 if passed == len(results) else 1)
