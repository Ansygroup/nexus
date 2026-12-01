"""Validate every draft manifest against the v1 contract schema (offline). Drafts with manifest=null are counted, not failed."""
import json, pathlib, sys
from jsonschema import Draft202012Validator
H = pathlib.Path(__file__).resolve().parent
v = Draft202012Validator(json.loads((H.parent / "core/contracts/capability-manifest.schema.json").read_text()))
ok = bad = skipped = 0
for f in sorted((H / "results/drafts").glob("*.draft.json")):
    d = json.loads(f.read_text())
    if d["manifest"] is None:
        skipped += 1; print("SKIP", f.name, "-", d["reason"]); continue
    errs = [e.message for e in v.iter_errors(d["manifest"])]
    assert d["sidecar"]["io"]["input_mode"] == "unknown"
    if errs: bad += 1; print("FAIL", f.name, errs[:2])
    else: ok += 1; print("PASS", f.name, [c["key"] for c in d["manifest"]["capabilities"]])
print(f"RESULT valid={ok} invalid={bad} no_manifest={skipped}")
sys.exit(1 if bad else 0)
