#!/usr/bin/env python3
"""Turn a `cargo audit --json` report into GitHub annotations, and never pass when the report is unusable.

Why this is a file and not an inline heredoc (2026-12-07): the step that calls it must be provably able to fail
when the report cannot be read. Inline, that behaviour could only be checked by breaking a real advisory run; here
it has a self-test that runs in CI on every push.

Exit codes: 0 = the report was read (advisories are printed as ::error annotations, the caller decides what to do
with the count), 1 = the report could not be read or is not a cargo-audit report. A gate that cannot read its own
input has not passed.

Usage: audit_report.py <path-to-audit.json>
       audit_report.py --self-test
"""
import json
import sys
import tempfile
import os


def annotate(path):
    """Print one ::error line per advisory. Returns (ok, advisories)."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            d = json.load(fh)
    except FileNotFoundError:
        print(f"::error title=cargo audit::the JSON report was not written ({path}); cargo audit itself failed")
        return False, []
    except Exception as e:                                  # unreadable or not JSON
        print(f"::error title=cargo audit::could not parse the JSON report ({e})")
        return False, []
    if not isinstance(d, dict) or "vulnerabilities" not in d:
        print("::error title=cargo audit::the JSON report has no `vulnerabilities` key; not a cargo-audit report")
        return False, []
    vulns = (d.get("vulnerabilities") or {}).get("list") or []
    for v in vulns:
        a = v.get("advisory") or {}
        p = v.get("package") or {}
        patched = (v.get("versions") or {}).get("patched") or []
        fix = ", ".join(patched) if patched else (a.get("patched_versions") or "no patched version listed")
        line = f"{a.get('id')}: {p.get('name')} {p.get('version')} is affected; patched: {fix}"
        print(f"::error title={a.get('id')} {p.get('name')}::{line}")
        print(line)
    return True, vulns


def self_test():
    """Prove both directions: an unreadable report fails, a readable one with an advisory is annotated."""
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        missing = os.path.join(tmp, "not-written.json")
        ok, _ = annotate(missing)
        print(f"self-test: missing report -> ok={ok} (must be False)")
        if ok:
            failures.append("a missing report passed")

        garbage = os.path.join(tmp, "garbage.json")
        with open(garbage, "w", encoding="utf-8") as fh:
            fh.write("{not json")
        ok, _ = annotate(garbage)
        print(f"self-test: unparseable report -> ok={ok} (must be False)")
        if ok:
            failures.append("an unparseable report passed")

        wrong = os.path.join(tmp, "wrong.json")
        with open(wrong, "w", encoding="utf-8") as fh:
            json.dump({"database": {}}, fh)
        ok, _ = annotate(wrong)
        print(f"self-test: report without `vulnerabilities` -> ok={ok} (must be False)")
        if ok:
            failures.append("a report that is not a cargo-audit report passed")

        real = os.path.join(tmp, "real.json")
        with open(real, "w", encoding="utf-8") as fh:
            json.dump({"vulnerabilities": {"list": [{
                "advisory": {"id": "RUSTSEC-0000-0000"},
                "package": {"name": "example", "version": "1.0.0"},
                "versions": {"patched": ["1.0.1"]},
            }]}}, fh)
        ok, vulns = annotate(real)
        print(f"self-test: real report -> ok={ok} advisories={len(vulns)} (must be True/1)")
        if not ok or len(vulns) != 1:
            failures.append("a readable report with one advisory was not annotated")

    if failures:
        for f in failures:
            print(f"::error title=audit_report self-test::{f}")
        return 1
    print("audit_report self-test: all four directions hold")
    return 0


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--self-test":
        sys.exit(self_test())
    if len(sys.argv) != 2:
        print("usage: audit_report.py <path-to-audit.json> | --self-test", file=sys.stderr)
        sys.exit(2)
    ok, _ = annotate(sys.argv[1])
    sys.exit(0 if ok else 1)
