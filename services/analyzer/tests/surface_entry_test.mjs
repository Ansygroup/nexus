// Offline unit test for the api.surface entrypoint: runs the real entry against a FIXTURE_DIR (no network).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-fix-'));
const key = (url) => url.replace(/[^A-Za-z0-9._-]+/g, '_');
const put = (url, text) => fs.writeFileSync(path.join(DIR, key(url)), text);
const SHA = 'b'.repeat(40), TREESHA = 'c'.repeat(40);
put(`https://api.github.com/repos/o/svc`, JSON.stringify({ private: false, default_branch: 'main', full_name: 'o/svc', html_url: '', id: 1, stargazers_count: 0, archived: false, pushed_at: '', license: { spdx_id: 'MIT' } }));
put(`https://api.github.com/repos/o/svc/commits/main`, JSON.stringify({ sha: SHA, commit: { tree: { sha: TREESHA } } }));
put(`https://api.github.com/repos/o/svc/git/trees/${TREESHA}?recursive=1`, JSON.stringify({ tree: [
  { path: 'package.json', type: 'blob', sha: '1', size: 100 }, { path: 'src/routes.js', type: 'blob', sha: '2', size: 100 }, { path: 'yarn.lock', type: 'blob', sha: '3', size: 100 },
] }));
put(`https://raw.githubusercontent.com/o/svc/${SHA}/package.json`, JSON.stringify({ name: 'svc', bin: { svc: './cli.js' }, dependencies: { express: '^4' } }));
put(`https://raw.githubusercontent.com/o/svc/${SHA}/src/routes.js`, "app.get('/users', h);\nrouter.delete('/old', h2);\n");
put(`https://api.github.com/repos/o/priv`, JSON.stringify({ private: true, default_branch: 'main' }));
const run = (input) => {
  fs.writeFileSync(path.join(DIR, 'in.json'), JSON.stringify(input));
  try { execFileSync('node', ['services/analyzer/capability-entry-surface.mjs', path.join(DIR, 'in.json'), path.join(DIR, 'out.json')], { env: { ...process.env, FIXTURE_DIR: DIR }, stdio: 'pipe' }); return { code: 0, out: JSON.parse(fs.readFileSync(path.join(DIR, 'out.json'), 'utf8')) }; }
  catch (e) { return { code: e.status, err: String(e.stderr) }; }
};
const r = run({ repo: 'o/svc' });
t('fixture run succeeds', r.code === 0, r.err);
t('commit pinned to fixture sha', r.out?.commit_sha === SHA);
t('entry point extracted (svc)', r.out?.entry_points.some((e) => e.kind === 'cli' && e.command === 'svc' && e.trust === 'detected'), JSON.stringify(r.out?.entry_points));
t('routes extracted (GET /users, DELETE /old)', r.out?.http_routes.count === 2 && r.out.http_routes.sample.some((x) => x.method === 'GET' && x.path === '/users') && r.out.http_routes.sample.some((x) => x.method === 'DELETE' && x.path === '/old'), JSON.stringify(r.out?.http_routes));
t('lockfile listed (yarn.lock)', JSON.stringify(r.out?.lockfiles) === JSON.stringify(['yarn.lock']));
t('wrapper kind is a string', typeof r.out?.wrapper_kind === 'string');
t('code_executed is false', r.out?.code_executed === false);
t('bad repo format exits 3', run({ repo: 'x' }).code === 3);
t('private repo refused (exit 1: analyze throws)', run({ repo: 'o/priv' }).code === 1);
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
