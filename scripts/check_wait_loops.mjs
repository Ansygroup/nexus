// A wait on a service must be able to fail (2026-12-07).
//
// The defect this exists to stop: `for i in $(seq 1 60); do curl -sf .../health && break; sleep 1; done` as the
// last line of a step. The step's exit status is the loop's, which is the last `sleep`, so sixty failed health
// checks still ended the step green. Two evidence workflows booted a core that had panicked at startup and then
// ran their suites against nothing; the failure surfaced later as a connection error and read like a test problem.
//
// Rule: any `for`/`while` loop whose body curls a service and breaks or exits on success must be followed, in the
// same step, by a check that exits non-zero when the service never came up.
//
// Usage: node scripts/check_wait_loops.mjs [dir]   (default .github/workflows)
//        node scripts/check_wait_loops.mjs --self-test   (proves the checker can fail)
import fs from 'node:fs';
import path from 'node:path';

const WAIT_LOOP = /^\s*(for|while)\b.*\bcurl\b/;
const BREAKS_ON_SUCCESS = /\bbreak\b|\bexit 0\b|\breturn 0\b/;
const FAILS_AFTER = /\bexit 1\b|\breturn 1\b|\|\| \{|\bFAIL\b|SERVER_FAILED|did not start/;

/** Lines of a file that open a service wait which nothing after it can fail. */
export function findUncheckedWaits(text) {
  const lines = String(text).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!WAIT_LOOP.test(line)) continue;
    // The loop body may span lines: take the next 3 as part of it.
    const body = lines.slice(i, i + 4).join('\n');
    if (!BREAKS_ON_SUCCESS.test(body)) continue;
    // Then the same step must carry a failure path within a few lines (the step ends at a new `- name:` or `#`).
    const after = [];
    for (let k = i + 1; k < Math.min(lines.length, i + 14); k += 1) {
      if (/^\s{0,6}- name:/.test(lines[k])) break;
      after.push(lines[k]);
    }
    if (!FAILS_AFTER.test(after.join('\n'))) out.push({ line: i + 1, code: line.trim() });
  }
  return out;
}

export function scanDir(dir) {
  const problems = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.yml') || x.endsWith('.yaml')).sort()) {
    const file = path.join(dir, f);
    for (const p of findUncheckedWaits(fs.readFileSync(file, 'utf8'))) problems.push({ file, ...p });
  }
  return problems;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  if (process.argv.includes('--self-test')) {
    const bad = 'steps:\n  - name: boot\n    run: |\n      for i in $(seq 1 60); do curl -sf http://127.0.0.1:1/health && break; sleep 1; done\n  - name: next\n    run: echo ok\n';
    const good = 'steps:\n  - name: boot\n    run: |\n      for i in $(seq 1 60); do curl -sf http://127.0.0.1:1/health > /dev/null && break; sleep 1; done\n      if ! curl -sf http://127.0.0.1:1/health > /dev/null; then echo "did not start"; exit 1; fi\n  - name: next\n    run: echo ok\n';
    const badFound = findUncheckedWaits(bad).length;
    const goodFound = findUncheckedWaits(good).length;
    console.log(`self-test: unchecked wait flagged ${badFound} (must be 1), checked wait flagged ${goodFound} (must be 0)`);
    process.exit(badFound === 1 && goodFound === 0 ? 0 : 1);
  }
  const dir = process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : '.github/workflows';
  const problems = scanDir(dir);
  if (problems.length) {
    for (const p of problems) console.error(`${p.file}:${p.line}: a wait on a service with no failure path after it -> ${p.code}`);
    console.error(`${problems.length} unchecked wait(s). A step that cannot fail is not a check.`);
    process.exit(1);
  }
  console.log(`every service wait in ${dir} has a failure path after it`);
}
