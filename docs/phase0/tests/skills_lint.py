#!/usr/bin/env python3
"""Offline lint for the NEXUS SKILL.md files (docs/skills/*/SKILL.md).

Checks per file:
  1. YAML frontmatter with name (= folder), description, license MIT, version, status.
  2. Required sections: Purpose, Inputs, Steps, Outputs, Guardrails, Tests,
     Worked example, Failure and edge cases, Step -> test checklist.
  3. The five shared guardrails GR-1..GR-5 appear inside the Guardrails section.
  4. Every ```json block parses. Blocks tagged `schema=<Name>` validate against
     components.schemas.<Name> in 03_openapi.yaml. Blocks tagged `ledger`
     have postings that sum to zero per transaction.
  5. Every test id cited in the checklist exists in 07_TEST_PLAN.md.
  6. Failure table covers: timeout, inconclusive, dispute, retry/idempotency,
     settlement_pending.
No network. Needs PyYAML + jsonschema. MIT.
Usage: python3 skills_lint.py [skills_dir] [phase0_dir]
"""
import json, re, sys, pathlib
import yaml
from jsonschema import Draft202012Validator, RefResolver

HERE = pathlib.Path(__file__).resolve().parent
PHASE0 = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else HERE.parent
CANDIDATES = [pathlib.Path(sys.argv[1])] if len(sys.argv) > 1 else [PHASE0.parent / "skills", PHASE0.parent.parent / "skills", PHASE0.parent / "nexus" / "skills"]
SKILLS = next((p for p in CANDIDATES if p.is_dir()), None)

SECTIONS = ["## Purpose", "## Inputs", "## Steps", "## Outputs", "## Guardrails", "## Tests",
            "## Worked example", "## Failure and edge cases", "## Step → test checklist"]
GUARDRAILS = ["GR-1 Sandbox only", "GR-2 No self-verification", "GR-3 `inconclusive` never auto-pays",
              "GR-4 Evidence for every claim", "GR-5 Local or owned test sites only"]
EDGE_TERMS = ["timeout", "inconclusive", "dispute", "idempotency", "settlement_pending"]

failures, passes = [], 0

def check(cond, msg):
    global passes
    if cond:
        passes += 1
    else:
        failures.append(msg)

def main():
    if SKILLS is None:
        print("FAIL: skills dir not found"); return 1
    spec = yaml.safe_load((PHASE0 / "03_openapi.yaml").read_text())
    resolver = RefResolver(base_uri="", referrer=spec)
    schemas = spec["components"]["schemas"]
    test_plan = (PHASE0 / "07_TEST_PLAN.md").read_text()
    files = sorted(SKILLS.glob("*/SKILL.md"))
    check(len(files) == 4, f"expected 4 SKILL.md files, found {len(files)}")
    n_json = n_schema = 0
    for f in files:
        rel = f"{f.parent.name}/SKILL.md"
        text = f.read_text()
        m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
        check(m is not None, f"{rel}: no frontmatter")
        if m:
            fm = yaml.safe_load(m.group(1)) or {}
            check(fm.get("name") == f.parent.name, f"{rel}: name != folder")
            check(bool(fm.get("description")), f"{rel}: no description")
            check(fm.get("license") == "MIT", f"{rel}: license not MIT")
            check(bool(fm.get("version")) and bool(fm.get("status")), f"{rel}: version/status missing")
        for s in SECTIONS:
            check(s in text, f"{rel}: missing section '{s}'")
        g = re.search(r"\n## Guardrails\n(.*?)(?=\n## )", text, re.S)
        gtext = g.group(1) if g else ""
        for gr in GUARDRAILS:
            check(gr in gtext, f"{rel}: guardrail '{gr}' not in Guardrails section")
        e = re.search(r"\n## Failure and edge cases\n(.*?)(?=\n## )", text, re.S)
        etext = (e.group(1) if e else "").lower()
        for term in EDGE_TERMS:
            check(term in etext, f"{rel}: edge cases miss '{term}'")
        for info, body in re.findall(r"```json([^\n]*)\n(.*?)\n```", text, re.S):
            n_json += 1
            try:
                obj = json.loads(body)
            except json.JSONDecodeError as ex:
                check(False, f"{rel}: invalid JSON block ({ex})"); continue
            check(True, "")
            sm = re.search(r"schema=(\w+)", info)
            if sm:
                name = sm.group(1)
                check(name in schemas, f"{rel}: unknown schema {name}")
                if name in schemas:
                    n_schema += 1
                    v = Draft202012Validator({"$ref": f"#/components/schemas/{name}"}, resolver=resolver)
                    errs = [er.message for er in v.iter_errors(obj)]
                    check(not errs, f"{rel}: {name} example invalid: {errs[:3]}")
            if "ledger" in info:
                for tx in obj:
                    total = sum(p["amount_micro"] for p in tx["postings"])
                    check(total == 0, f"{rel}: ledger tx {tx.get('transaction_id')} sums to {total}")
        c = re.search(r"\n## Step → test checklist[^\n]*\n(.*)", text, re.S)
        ctext = c.group(1) if c else ""
        ids = set(re.findall(r"\b(E2E-\d+|T-[A-Z0-9]+(?:-[A-Z0-9]+)*?-\d+)\b", ctext))
        check(len(ids) >= 3, f"{rel}: checklist cites fewer than 3 test ids")
        for tid in sorted(ids):
            base = re.sub(r"(-\d+)$", "", tid)
            check(tid in test_plan or (base + "-1") in test_plan or (base + "-1..") in test_plan,
                  f"{rel}: test id {tid} not in 07_TEST_PLAN.md")
    print(f"skills dir: {SKILLS}")
    print(f"files: {len(files)}, json blocks: {n_json}, schema-validated: {n_schema}")
    for msg in failures:
        print("FAIL:", msg)
    print(f"RESULT: {passes} passed, {len(failures)} failed")
    return 1 if failures else 0

if __name__ == "__main__":
    sys.exit(main())
