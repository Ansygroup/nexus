#!/usr/bin/env python3
"""Every migration file must be listed in the array that actually applies them.

`MIGRATIONS` in services/core/src/main.rs is a fixed array of `include_str!` entries. A new .sql file on disk
therefore runs nowhere, and nothing says so: 0011_settlement_ledger_invariant.sql sat in the directory, unapplied,
for as long as it existed, and 0012 was written and still did not run. This test closes that gap in both
directions: every file is listed, and every listed file exists.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
MIGRATIONS = ROOT / 'services' / 'core' / 'migrations'
MAIN = ROOT / 'services' / 'core' / 'src' / 'main.rs'

text = MAIN.read_text()
block = re.search(r'const MIGRATIONS: \[\(&str, &str\); (\d+)\] = \[(.*?)\n\];', text, re.S)
if not block:
    print('FAIL could not find the MIGRATIONS array in services/core/src/main.rs')
    sys.exit(1)
declared_len = int(block.group(1))
listed = re.findall(r'\("([0-9]{4}_[a-z0-9_]+)",\s*include_str!\("\.\./migrations/([a-z0-9_]+)\.sql"\)\)', block.group(2))
files = sorted(p.stem for p in MIGRATIONS.glob('*.sql'))

problems = []
if len(listed) != declared_len:
    problems.append(f'the array declares {declared_len} entries but lists {len(listed)}')
names = [n for n, _ in listed]
if names != sorted(names):
    problems.append(f'entries are not in order: {names}')
for name, included in listed:
    if name != included:
        problems.append(f'{name} includes {included}.sql')
for f in files:
    if f not in names:
        problems.append(f'{f}.sql is on disk and NOT listed, so it never runs')
for n in names:
    if n not in files:
        problems.append(f'{n} is listed but {n}.sql does not exist')

if problems:
    for p in problems:
        print('FAIL', p)
    print(f'RESULT {len(problems)} migration listing problem(s)')
    sys.exit(1)
print(f'RESULT {len(files)} migration files, all listed in order and applied')
