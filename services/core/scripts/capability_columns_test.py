#!/usr/bin/env python3
"""Every column a row read names must be a column that row actually has.

2026-12-10: a new line read `cap.get::<Value,_>("io")` and the core panicked with
`called Result::unwrap() on an Err value: ColumnNotFound("io")` - `io` lives in the manifest JSON, not in a column.
A panic in production is the wrong shape for "that column is not there": the run should come back failed, and a
test should have caught the read long before either.

This check is static and narrow on purpose. It reads the columns each table really has from the migrations, then
compares them with the columns the code reads on a row of that table. Run it with no arguments to check every row
kind, or with `--row <kind>` to check one.

Row kinds, and how much each one can prove:
  cap  strict. `cap` rows come from the `cap_select!()` macro, so the allowed columns are exactly `c.*` (the
       capabilities table) plus the columns that macro joins in. A read of anything else fails.
  p    strict. Every `let p = sqlx::query(...)` in the file selects from one table, so the allowed columns are that
       table's.
  r    union. `r` is reused for rows of several tables (and for rows handed to a helper as `&PgRow`), so this kind
       can only prove a read names a column of *some* row the file builds. It catches a name that exists nowhere
       (`io`); it cannot catch a read of one table's column on another table's row. Keeping the strict check on
       `cap` and `p` is what covers that case.
"""
import argparse, re, sys, pathlib

HERE = pathlib.Path(__file__).resolve().parent
SRC = HERE.parent / "src" / "capabilities.rs"
MIG = HERE.parent / "migrations"

# table -> every column the migrations give it
SCHEMA = {}
for f in sorted(MIG.glob("*.sql")):
    sql = f.read_text()
    for m in re.finditer(r"CREATE TABLE (?:IF NOT EXISTS )?([a-z_]+)\s*\((.*?)\n\);", sql, re.S):
        table, body = m.group(1), m.group(2)
        cols = SCHEMA.setdefault(table, set())
        for line in body.splitlines():
            line = line.strip()
            if not line or line.startswith("--") or line.upper().startswith(
                ("UNIQUE", "CHECK", "PRIMARY", "FOREIGN", "CONSTRAINT")
            ):
                continue
            name = line.split()[0].strip(",")
            if re.fullmatch(r"[a-z_]+", name):
                cols.add(name)
    # one ALTER TABLE statement can add several columns, and they are not always on the table's first line
    for stmt in re.finditer(r"ALTER TABLE (?:IF EXISTS )?([a-z_]+)(.*?);", sql, re.S):
        cols = SCHEMA.setdefault(stmt.group(1), set())
        for add in re.finditer(r"ADD COLUMN (?:IF NOT EXISTS )?([a-z_]+)", stmt.group(2)):
            cols.add(add.group(1))

READ = r'\b{var}\.get(?:::<[^(]*)?\("([a-z_]+)"\)'


def reads(text, var):
    return set(re.findall(READ.format(var=re.escape(var)), text))


def table_cols(tables):
    out = set()
    for t in tables:
        if t not in SCHEMA:
            return None, t
        out |= SCHEMA[t]
    return out, None


def cap_select_cols(text):
    macro = re.search(r"macro_rules! cap_select \{ \(\) => \{ \"(.*?)\" \}; \}", text, re.S)
    if not macro:
        return None, "cap_select!() not found: this check cannot know what a cap row returns"
    select = macro.group(1)
    if "c.*" not in select:
        return None, f"cap_select!() no longer selects c.*: {select[:120]}"
    cols, missing = table_cols(["capabilities"])
    if missing:
        return None, f"table capabilities is not in the migrations"
    for m in re.finditer(r"p\.[a-z_]+\s+AS\s+([a-z_]+)", select):
        cols.add(m.group(1))
    for name in ("commit_sha", "project_name", "trust_level", "project_id"):
        if re.search(rf"\b{name}\b", select):
            cols.add(name)
    return cols, None


def check_cap(text):
    cols, err = cap_select_cols(text)
    if err:
        return False, err, 0, 0
    r = reads(text, "cap")
    missing = sorted(r - cols)
    msg = f"cap rows: cap_select!() returns {len(cols)} columns, the file reads {len(r)} of them"
    if missing:
        return False, msg + "".join(
            f'\nFAIL cap.get("{n}") reads a column the query does not return - this is a panic waiting for its first caller'
            for n in missing
        ), len(r), len(cols)
    return True, msg + f"; every one is a column the query returns: {', '.join(sorted(r))}", len(r), len(cols)


def check_strict(text, var):
    tables = sorted(set(re.findall(rf"let\s+(?:mut\s+)?{var}\s*:[^=;]*?=\s*sqlx::query[^;]{{0,400}}?FROM\s+([a-z_]+)", text))
                    | set(re.findall(rf"let\s+{var}\s*=\s*sqlx::query[^;]{{0,400}}?FROM\s+([a-z_]+)", text)))
    if not tables:
        return False, f'{var} rows: no `let {var} = sqlx::query(... FROM <table>)` found, so this check cannot know what a {var} row is', 0, 0
    cols, missing_table = table_cols(tables)
    if missing_table:
        return False, f"{var} rows: table {missing_table} is not in the migrations", 0, 0
    r = reads(text, var)
    missing = sorted(r - cols)
    msg = f"{var} rows: {', '.join(tables)} gives {len(cols)} columns, the file reads {len(r)} of them"
    if missing:
        return False, msg + "".join(
            f'\nFAIL {var}.get("{n}") reads a column {"/".join(tables)} does not have - this is a panic waiting for its first caller'
            for n in missing
        ), len(r), len(cols)
    return True, msg + f"; every one is a column of those tables: {', '.join(sorted(r))}", len(r), len(cols)


def check_union(text, var):
    """A row variable reused across tables: allow any column of a table the file selects from, and any alias the
    file's own SQL defines, and fail on a name that exists nowhere."""
    tables = sorted(set(re.findall(r"\bFROM\s+([a-z_]+)", text)))
    cols, missing_table = table_cols(tables)
    if missing_table:
        return False, f"{var} rows: the file selects from {missing_table}, which is not in the migrations", 0, 0
    aliases = set(re.findall(r"\bAS\s+([a-z_]+)", text))
    allowed = cols | aliases
    r = reads(text, var)
    missing = sorted(r - allowed)
    msg = (
        f"{var} rows: {len(tables)} row tables ({', '.join(tables)}) give {len(cols)} columns plus {len(aliases)} "
        f"aliases, the file reads {len(r)}"
    )
    if missing:
        return False, msg + "".join(
            f'\nFAIL {var}.get("{n}") names a column or alias no row this file builds has - this is a panic waiting for its first caller'
            for n in missing
        ), len(r), len(allowed)
    return True, msg + f"; every one exists on some row this file builds: {', '.join(sorted(r))}", len(r), len(allowed)


KINDS = {
    "cap": lambda t: check_cap(t),
    "p": lambda t: check_strict(t, "p"),
    "r": lambda t: check_union(t, "r"),
}

ap = argparse.ArgumentParser()
ap.add_argument("--src", default=str(SRC), help="source file to check")
ap.add_argument("--row", action="append", choices=sorted(KINDS), help="row kind to check (repeatable; default all)")
args = ap.parse_args()
src = pathlib.Path(args.src)
if not src.exists():
    print(f"FAIL {src} does not exist")
    print("RESULT 0/1 passed, 1 failed")
    sys.exit(1)
text = src.read_text()

kinds = args.row or sorted(KINDS)
failed = 0
for kind in kinds:
    ok, msg, n_reads, n_cols = KINDS[kind](text)
    print(("PASS " if ok else "FAIL ") + msg)
    failed += 0 if ok else 1
print(f"RESULT {len(kinds) - failed}/{len(kinds)} passed, {failed} failed")
sys.exit(1 if failed else 0)
