// Guard against the failure this service kept having: a module the image forgot to copy.
// Walks every local import reachable from server.mjs and fails if a target does not exist, and checks that the
// Dockerfile copies the tree instead of a hand-maintained file list (a list is what drifted three times).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const localImports = (file) => {
  const src = fs.readFileSync(file, 'utf8');
  const out = [];
  const re = /(?:^|\n)\s*(?:import|export)[^'"\n]*?from\s+['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(src))) out.push(m[1]);
  const dyn = /import\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  while ((m = dyn.exec(src))) out.push(m[1]);
  return out;
};

const walk = (entry) => {
  const seen = new Set();
  const missing = [];
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of localImports(file)) {
      const target = path.resolve(path.dirname(file), spec);
      if (!fs.existsSync(target)) { missing.push(`${path.relative(ROOT, file)} imports ${spec}, which does not exist`); continue; }
      if (fs.statSync(target).isDirectory()) continue;
      queue.push(target);
    }
  }
  return { files: [...seen], missing };
};

test('every local import reachable from server.mjs exists on disk', () => {
  const { files, missing } = walk(path.join(ROOT, 'server.mjs'));
  assert.deepEqual(missing, []);
  assert.ok(files.length >= 5, `expected the surface to import several modules, walked ${files.length}`);
});

test('the surface imports its plan, router and fetch modules, so those files must exist', () => {
  const { files } = walk(path.join(ROOT, 'server.mjs'));
  const names = files.map((f) => path.basename(f));
  for (const needed of ['jobs.mjs', 'plan.mjs', 'goal_router.mjs', 'input_fetch.mjs', 'validate.mjs']) {
    assert.ok(names.includes(needed), `${needed} must be reachable from server.mjs`);
  }
});

test('the image copies the service tree instead of a hand-maintained file list', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const copies = dockerfile.split('\n').filter((l) => /^\s*COPY\s/.test(l));
  assert.ok(copies.some((l) => /COPY\s+\.\s+\.\//.test(l)), 'the Dockerfile must COPY the whole service directory');
  const handListed = copies.filter((l) => /\.mjs/.test(l));
  assert.deepEqual(handListed, [], 'no COPY may list individual .mjs files: that list is what drifted');
});

test('every module the image would contain resolves its imports', () => {
  // The image copies the service minus tests/; check the same set the image gets.
  const entries = fs.readdirSync(ROOT).filter((f) => f.endsWith('.mjs'));
  const missing = [];
  for (const entry of entries) {
    const { missing: m } = walk(path.join(ROOT, entry));
    missing.push(...m);
  }
  assert.deepEqual(missing, []);
});
