#!/usr/bin/env python3
"""Guard for a class of workflow bug, not one instance of it.

A job-level `defaults.run.working-directory` applies to EVERY `run:` step, including steps that execute before
`actions/checkout`. On a fresh runner that directory does not exist yet, so the step dies with
"No such file or directory" and every later step is skipped — which is how the first scheduled scout run failed
on 2026-12-04 (run 47273223571) while the workflow file looked correct.

This fails when any workflow has a `run:` step before the first `actions/checkout` inside a job that sets a
working-directory, unless that step sets its own `working-directory`.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WORKFLOWS = ROOT / '.github' / 'workflows'

problems = []
for path in sorted(WORKFLOWS.glob('*.yml')):
    lines = path.read_text().splitlines()
    job_wd = False
    seen_checkout = False
    i = 0
    while i < len(lines):
        line = lines[i]
        if re.match(r'^    defaults:\s*$', line):
            j = i + 1
            block = []
            while j < len(lines) and (lines[j].startswith('      ') or not lines[j].strip()):
                block.append(lines[j]); j += 1
            job_wd = any('working-directory:' in b for b in block)
            i = j
            continue
        if re.match(r'^  [A-Za-z0-9_-]+:\s*$', line):      # a new job
            job_wd = False
            seen_checkout = False
        if 'actions/checkout' in line:
            seen_checkout = True
        m = re.match(r'^      - name:\s*(.+)$', line)
        if m and not seen_checkout and job_wd:
            j = i + 1
            has_run = own_wd = False
            while j < len(lines) and not re.match(r'^      - (name:|uses:)', lines[j]) and not re.match(r'^  [A-Za-z0-9_-]+:\s*$', lines[j]):
                if re.match(r'^        run:', lines[j]):
                    has_run = True
                if re.match(r'^        working-directory:', lines[j]):
                    own_wd = True
                j += 1
            if has_run and not own_wd:
                problems.append(f'{path.name}: step "{m.group(1).strip()}" runs before actions/checkout and would '
                                f'inherit a working-directory that does not exist yet')
        i += 1

if problems:
    for p in problems:
        print('FAIL', p)
    print(f'RESULT {len(problems)} workflow ordering problem(s)')
    sys.exit(1)
print(f'RESULT checked {len(list(WORKFLOWS.glob("*.yml")))} workflows: no run step before checkout inherits a missing working-directory')
