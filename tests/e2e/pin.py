#!/usr/bin/env python3
"""Pin the fixtures: build each as a deterministic one-commit git repo and compare its commit SHA with fixtures.lock.json.
  python3 tests/e2e/pin.py --check   (default; exit 1 on drift)      python3 tests/e2e/pin.py --write   (regenerate lock)
Any content change to a fixture changes its SHA, so the lock is the pin the tests and the lifecycle use."""
import json, sys
import fxlib
cur = fxlib.compute_all()
if "--write" in sys.argv:
    fxlib.LOCK.write_text(json.dumps({"note": "deterministic fixture commits; regenerate with pin.py --write", "fixtures": cur}, indent=2) + "\n")
    print("wrote", fxlib.LOCK)
want = fxlib.load_lock()["fixtures"]
bad = [n for n in fxlib.NAMES if want.get(n) != cur[n]]
for n in fxlib.NAMES: print(("OK   " if n not in bad else "DRIFT"), n, cur[n]["commit_sha"])
print("RESULT", "pinned" if not bad else f"DRIFT in {bad}")
sys.exit(1 if bad else 0)
