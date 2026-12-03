"""Static checks for the scout guard and the schedule heartbeat (config lint, offline).

These assert the shape of the two workflows, not their behaviour at GitHub: the guard must be able to
dispatch the scout, must alert only past a 3-day streak, must dedupe its own issue, and neither file may
run a project's code. Behaviour is proven by the runs themselves (GUARD_* lines in the job log).
"""
import pathlib, sys, yaml

ROOT = pathlib.Path(__file__).resolve().parents[2]
WF = ROOT / ".github" / "workflows"
fails = 0


def check(name, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + name)
    if not ok:
        fails += 1


def on_of(wf):
    # PyYAML reads the bare `on:` key as boolean True (YAML 1.1); keep both spellings working.
    return wf.get(True) or wf.get("on") or {}


guard = yaml.safe_load((WF / "scout-guard.yml").read_text())
beat = yaml.safe_load((WF / "schedule-heartbeat.yml").read_text())

crons = [e["cron"] for e in on_of(guard)["schedule"]]
check("guard has a daily schedule", len(crons) == 1)
check("guard also allows a manual dispatch", "workflow_dispatch" in on_of(guard))

perms = guard.get("permissions", {})
check("guard may dispatch workflows (actions: write)", perms.get("actions") == "write")
check("guard may open its alert issue (issues: write)", perms.get("issues") == "write")
check("guard keeps contents read-only", perms.get("contents") == "read")

steps = guard["jobs"]["guard"]["steps"]
alert = next((s for s in steps if "GUARD_MISSED_DAYS" in str(s.get("run", ""))), None)
dispatch = next((s for s in steps if "gh workflow run scout.yml" in str(s.get("run", ""))), None)
check("guard has the streak-alert step", alert is not None)
check("guard has the fallback dispatch step", dispatch is not None)

alert_run = str(alert.get("run", "")) if alert else ""
check("alert counts completed days only (starts at 1 day back)", "range(1, 8)" in alert_run)
check("alert fires at 3 missed days, not sooner", '"$MISSED" -lt 3' in alert_run)
check("alert names the failure mode in the log", "GUARD_ALERT_CRON_BROKEN" in alert_run)
check("alert dedupes an existing open issue", "gh issue list" in alert_run and "GUARD_ALERT_DEDUPED" in alert_run)
check("alert opens exactly one issue per streak", "gh issue create" in alert_run)

dispatch_run = str(dispatch.get("run", "")) if dispatch else ""
check("dispatch skips a day that already has a scout run", "GUARD_OK" in dispatch_run)
check("dispatch records when it stands in for the schedule", "GUARD_DISPATCH" in dispatch_run)

beat_crons = [e["cron"] for e in on_of(beat)["schedule"]]
check("heartbeat has its own schedule", len(beat_crons) == 1)
check("heartbeat is read-only", (beat.get("permissions") or {}).get("contents") == "read")
check("heartbeat prints the firing time and event", "HEARTBEAT_UTC" in str(beat["jobs"]["beat"]["steps"][0]["run"]))

scout = yaml.safe_load((WF / "scout.yml").read_text())
run_name = str(scout.get("run-name", ""))
# `inputs` is defined only for workflow_dispatch; a run-name reading it is invalid on a schedule event.
check("scout run-name never reads the dispatch-only inputs context", "${{ inputs" not in run_name)
check("scout run-name reads github.event.inputs instead", "github.event.inputs" in run_name)

for name, wf in (("guard", guard), ("heartbeat", beat)):
    runs = " ".join(str(s.get("run", "")) for j in wf["jobs"].values() for s in j["steps"])
    check(f"{name} never installs or builds a project", not any(x in runs for x in ("npm install", "npm ci", "pip install", "cargo ")))

print(f"RESULT {'ok' if not fails else 'failures'} {fails}")
sys.exit(1 if fails else 0)
