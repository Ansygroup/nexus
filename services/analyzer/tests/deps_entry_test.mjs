// Offline unit test for the deps.audit entrypoint: runs the real entry against a FIXTURE_DIR (no network).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-fix-'));
const key = (url) => url.replace(/[^A-Za-z0-9._-]+/g, '_');
const put = (url, text) => fs.writeFileSync(path.join(DIR, key(url)), text);
const SHA = 'b'.repeat(40), TREESHA = 'c'.repeat(40);
const CARGO = '[package]\nname = "rg"\n\n[dependencies]\nanyhow = "1"\nserde = { version = "1", features = ["derive"] }\nregex = "1.10"\n\n[dev-dependencies]\ncc = "1"\n\n[build-dependencies]\ncc = "1"\n';
const PKG = JSON.stringify({ name: 'x', dependencies: { express: '^4', chalk: '5' }, devDependencies: { vitest: '1' } });
put(`https://api.github.com/repos/o/r`, JSON.stringify({ private: false, default_branch: 'main' }));
put(`https://api.github.com/repos/o/r/commits/main`, JSON.stringify({ sha: SHA, commit: { tree: { sha: TREESHA } } }));
put(`https://api.github.com/repos/o/r/git/trees/${TREESHA}?recursive=1`, JSON.stringify({ tree: [
  { path: 'Cargo.toml', type: 'blob', sha: '1' }, { path: 'Cargo.lock', type: 'blob', sha: '2' },
  { path: 'web/package.json', type: 'blob', sha: '3' }, { path: 'web/yarn.lock', type: 'blob', sha: '4' },
  { path: 'src/main.rs', type: 'blob', sha: '5' },
] }));
put(`https://raw.githubusercontent.com/o/r/${SHA}/Cargo.toml`, CARGO);
put(`https://raw.githubusercontent.com/o/r/${SHA}/web/package.json`, PKG);
// private repo fixture
put(`https://api.github.com/repos/o/priv`, JSON.stringify({ private: true, default_branch: 'main' }));
const run = (input) => {
  fs.writeFileSync(path.join(DIR, 'in.json'), JSON.stringify(input));
  try { execFileSync('node', ['services/analyzer/capability-entry-deps.mjs', path.join(DIR, 'in.json'), path.join(DIR, 'out.json')], { env: { ...process.env, FIXTURE_DIR: DIR }, stdio: 'pipe' }); return { code: 0, out: JSON.parse(fs.readFileSync(path.join(DIR, 'out.json'), 'utf8')) }; }
  catch (e) { return { code: e.status, err: String(e.stderr) }; }
};
let r = run({ repo: 'o/r' });
t('fixture run succeeds', r.code === 0, r.err);
t('commit pinned to fixture sha', r.out?.commit_sha === SHA);
const crates = r.out?.ecosystems.find((e) => e.kind === 'crates');
t('crates parsed: 4 unique (anyhow, serde, regex, cc deduped across sections)', crates?.dependency_count === 4, JSON.stringify(r.out?.ecosystems));
t('Cargo.lock paired to crates', crates?.lockfile === 'Cargo.lock');
const npm = r.out?.ecosystems.find((e) => e.kind === 'npm');
t('npm parsed from web/package.json: 3 deps, yarn.lock paired in same dir', npm?.dependency_count === 3 && npm?.lockfile === 'web/yarn.lock', JSON.stringify(npm));
t('lockfiles_present lists both', JSON.stringify(r.out?.lockfiles_present) === JSON.stringify(['Cargo.lock', 'web/yarn.lock']));
t('dependency rows carry name/ecosystem/source', r.out?.dependencies.length === 7 && r.out.dependencies.every((d) => d.name && d.ecosystem && d.source));
t('code_executed is false', r.out?.code_executed === false);
t('bad repo format exits 3', run({ repo: 'x' }).code === 3);
t('private repo refused (exit 4)', run({ repo: 'o/priv' }).code === 4);
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
