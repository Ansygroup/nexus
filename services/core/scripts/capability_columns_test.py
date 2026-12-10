#!/usr/bin/env python3
"""Every column the capability code reads must be a column the query returns.

2026-12-10: a new line read `cap.get::<Value,_>("io")` and the core panicked with
`called Result::unwrap() on an Err value: ColumnNotFound("io")` - `io` lives in the manifest JSON, not in a column.
A panic in production is the wrong shape for "that column is not there": the run should come back failed, and a
test should have caught the read long before either.

So this check is static and narrow on purpose: `cap` rows come from the `cap_select!()` macro, so every
`cap.get...("name")` in capabilities.rs must name a column that macro returns - `c.*` (the capabilities table, read
from the migrations) plus the three it joins in.
"""
import re, sys, pathlib

HERE = pathlib.Path(__file__).resolve().parent
SRC = HERE.parent / "src" / "capabilities.rs"
MIG = HERE.parent / "migrations"

text = SRC.read_text()

# columns of the capabilities table, from the migrations that create and extend it
cols = set()
for f in sorted(MIG.glob("*.sql")):
    sql = f.read_text()
    for m in re.finditer(r"CREATE TABLE capabilities\s*\((.*?)\n\);", sql, re.S):
        for line in m.group(1).splitlines():
            line = line.strip()
            if not line or line.startswith("--") or line.upper().startswith(("UNIQUE", "CHECK", "PRIMARY", "FOREIGN", "CONSTRAINT")):
                continue
            name = line.split()[0].strip(",")
            if re.fullmatch(r"[a-z_]+", name):
                cols.add(name)
    for m in re.finditer(r"ALTER TABLE capabilities\s+ADD COLUMN\s+([a-z_]+)", sql):
        cols.add(m.group(1))
# what cap_select!() adds on top of c.*
macro = re.search(r"macro_rules! cap_select \{ \(\) => \{ \"(.*?)\" \}; \}", text, re.S)
if not macro:
    print("FAIL cap_select!() not found: this check cannot know what a cap row returns")
    print("RESULT 0/1 passed, 1 failed")
    sys.exit(1)
select = macro.group(1)
if "c.*" not in select:
    print(f"FAIL cap_select!() no longer selects c.*: {select[:120]}")
    print("RESULT 0/1 passed, 1 failed")
    sys.exit(1)
for m in re.finditer(r"p\.[a-z_]+\s+AS\s+([a-z_]+)", select):
    cols.add(m.group(1))
for name in ("commit_sha", "project_name", "trust_level", "project_id"):
    if re.search(rf"\b{name}\b", select):
        cols.add(name)

reads = set(re.findall(r'\bcap\.get(?:::<[^>]*>)?\("([a-z_]+)"\)', text))
missing = sorted(reads - cols)

print(f"cap_select!() returns {len(cols)} columns; capabilities.rs reads {len(reads)} of them on a cap row")
if missing:
    for name in missing:
        print(f"FAIL cap.get(\"{name}\") reads a column the query does not return - this is a panic waiting for its first caller")
    print(f"RESULT 0/1 passed, 1 failed")
    sys.exit(1)
print(f"PASS every column read on a cap row is one the query returns: {', '.join(sorted(reads))}")
print("RESULT 1/1 passed, 0 failed")
