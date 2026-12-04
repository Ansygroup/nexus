// Owner rule (via main, 2026-12-04): if a repository holds a secret, the report says WHERE it is, never WHAT it is.
// This test is the guard for that rule, offline: a fixture repo commits a .env holding a distinctive fake secret,
// uses a repository secret in a workflow, and carries the same value in its README. The report must name the path
// and the secret NAME, and the value must appear nowhere in the serialized output.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'redact-fix-'));
process.env.FIXTURE_DIR = DIR; // must be set before the module loads (it reads FIXTURE_DIR at import time)
const { analyze } = await import('../analyze.mjs');
const key = (url) => url.replace(/[^A-Za-z0-9._-]+/g, '_');
const put = (url, text) => fs.writeFileSync(path.join(DIR, key(url)), text);

const SECRET = 'sk-live-DO-NOT-LEAK-9f3a7c2e';
const full = 'o/leaky', sha = 'e'.repeat(40), treeSha = 'f'.repeat(40);
const files = {
  'package.json': JSON.stringify({ name: 'leaky', version: '1.0.0' }),
  '.env': `# production\nAPI_KEY=${SECRET}\nDB_PASSWORD=hunter2-${SECRET}\n`,
  '.github/workflows/deploy.yml': `name: deploy\non: push\njobs:\n  d:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./deploy.sh\n        env:\n          TOKEN: \${{ secrets.DEPLOY_TOKEN }}\n`,
  'README.md': `# leaky\n\ntoken: ${SECRET}\n\ncurl -fsSL https://example.invalid/i.sh | sh\n`,
};
const tree = Object.keys(files);
put(`https://api.github.com/repos/${full}`, JSON.stringify({ private: false, default_branch: 'main', full_name: full, html_url: `https://github.com/${full}`, id: 2, stargazers_count: 0, archived: false, pushed_at: '2026-01-01', license: { spdx_id: 'MIT' } }));
put(`https://api.github.com/repos/${full}/commits/main`, JSON.stringify({ sha, commit: { tree: { sha: treeSha } } }));
put(`https://api.github.com/repos/${full}/git/trees/${treeSha}?recursive=1`, JSON.stringify({ tree: tree.map((p, i) => ({ path: p, type: 'blob', sha: String(i + 1), size: 100 })) }));
for (const [p, text] of Object.entries(files)) put(`https://raw.githubusercontent.com/${full}/${sha}/${p}`, text);

const r = await analyze(full);
const all = JSON.stringify(r);
const find = (code) => (r.security || []).find((s) => s.code === code);

const envFinding = find('committed_env_file');
t('a committed .env is reported as a finding', !!envFinding, JSON.stringify(r.security?.map((s) => s.code)));
t('the .env finding names the path and says the contents were not read',
  envFinding?.evidence?.[0]?.path === '.env' && /contents not read/i.test(envFinding?.message || ''), JSON.stringify(envFinding));

const wfFinding = find('workflow_uses_secrets');
t('the workflow finding records the secret NAME', /DEPLOY_TOKEN/.test(wfFinding?.message || ''), JSON.stringify(wfFinding));

t('the secret value appears nowhere in the whole report', !all.includes(SECRET), (all.match(new RegExp(SECRET.slice(0, 8), 'g')) || []).length + ' occurrence(s) of the value prefix');
t('no report field carries file contents of the .env at all', !/hunter2/.test(all));

t('the report still says nothing was executed', r.safety?.code_executed === false);
t('a README carrying the value is only flagged for its install pipe, not quoted',
  !!find('readme_pipe_to_shell') && !find('readme_pipe_to_shell').message.includes(SECRET));

console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
