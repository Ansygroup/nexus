"""Capability manifest contract test (ADR-016): every fixture and parity case gets the expected verdict from
contracts/capability-manifest.schema.json. The Rust side of the same cases runs in manifest::tests::schema_parity_cases.
Usage: python3 contracts/manifest_parity_test.py   (needs jsonschema; offline)."""
import json, pathlib, sys
from jsonschema import Draft202012Validator

HERE = pathlib.Path(__file__).resolve().parent
schema = json.loads((HERE / "capability-manifest.schema.json").read_text())
Draft202012Validator.check_schema(schema)
v = Draft202012Validator(schema)
results = []
def check(name, ok, detail=""):
    results.append(ok); print(("PASS" if ok else "FAIL"), name, "" if ok else detail)

# Structural verdicts for the fixtures (trust/licence decisions are policy, not schema).
fx = HERE.parent / "fixtures" / "capability"
expected = {"word_tools.json": True, "wants_secrets.json": True, "wants_open_network.json": True, "copyleft_tools.json": True, "invalid_manifest.json": False}
for f, want in expected.items():
    errs = list(v.iter_errors(json.loads((fx / f).read_text())))
    check(f"fixture {f} valid={want}", (not errs) == want, [e.message for e in errs][:3])
for c in json.loads((HERE / "manifest_cases.json").read_text())["cases"]:
    errs = list(v.iter_errors(c["manifest"]))
    check(f"case {c['name']} valid={c['valid']}", (not errs) == c["valid"], [e.message for e in errs][:3])
p = sum(results)
print(f"RESULT {p}/{len(results)} passed, {len(results) - p} failed")
sys.exit(0 if p == len(results) else 1)
