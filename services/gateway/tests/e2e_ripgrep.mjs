// DISABLED ON PURPOSE until issue #198: this file still asserts the rule cancelled in #197
// ("a passing contract test raises the level to tested"). Since #197 the gateway derives no level: the core's
// registry is the only source. Do not take a run of this file as a verdict, and do not change the gateway to
// make it pass. The reference for the current rule is services/gateway/tests/level_source_test.mjs.
// REAL E2E: third-party project (ripgrep, approved sha) registered in the gateway and invoked through the registry on Actions.
// The build stage has network (crates.io, no secrets); the run stage is the NEXUS sandbox (--network none). Usage: NEXUS_GH_TOKEN_FILE=... node e2e_ripgrep.mjs OUTDIR
import fs from 'node:fs'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { DispatchRuntime } from '../runtime_actions.mjs';
const OUT = process.argv[2] || '/tmp/e2e-rg'; fs.mkdirSync(OUT, { recursive: true });
const SHA = '4649aa9700619f94cf9c66876e9549d83420e16c';
const token = fs.readFileSync(process.env.NEXUS_GH_TOKEN_FILE, 'utf8').trim(); const STAGE = process.argv[3] || 'all'; const data = path.join(OUT, 'data'); if (STAGE !== 'invoke') fs.rmSync(data, { recursive: true, force: true });
const chk = path.join(OUT, 'checks.json'); const prior = STAGE === 'invoke' && fs.existsSync(chk) ? JSON.parse(fs.readFileSync(chk, 'utf8')) : [];
const manifest = JSON.parse(fs.readFileSync(new URL('../../../capabilities/ripgrep-search/nexus.manifest.json', import.meta.url), 'utf8'));
let n = prior.length, fail = prior.filter((c) => !c.ok).length; const checks = [...prior]; const check = (name, ok, d = '') => { n++; if (!ok) fail++; checks.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const gw = new Gateway({ dataDir: data, runtime: new DispatchRuntime({ owner: 'Ansygroup', repo: 'nexus', token, ref: process.env.DISPATCH_REF || 'main', mapInput: (i) => ({ pattern: i.pattern }) }) });
if (STAGE !== 'invoke') {
gw.register({ manifest, repo: 'BurntSushi/ripgrep', commitSha: SHA, examples: { 'text.search': [{ input: { pattern: 'hello' } }] } });
check('registered as claimed at the pinned third-party commit', gw.describe('text.search').level === 'claimed' && gw.describe('text.search').commit_sha === SHA);
check('invoke refused while only claimed', (await gw.invoke('text.search', { pattern: 'hello' })).error?.code === 'not_verified');
const v = await gw.verify('text.search'); check('contract test passed on Actions -> tested', v.ok && v.level === 'tested', JSON.stringify(v));
  fs.writeFileSync(chk, JSON.stringify(checks));
}
if (STAGE === 'verify') { console.log(`STAGE verify done ${n - fail}/${n}`); process.exit(fail ? 1 : 0); }
const r = await gw.invoke('text.search', { pattern: 'world' });
check('invocation succeeded, schema-valid output', r.ok && r.output.version.startsWith('ripgrep 14.1.1'), JSON.stringify(r).slice(0, 400));
check('real result: "world" matches exactly 1 line in the corpus', r.ok && r.output.match_count === 1 && r.output.matches[0].path === 'a.txt' && r.output.matches[0].line === 1);
check('output bound to pinned commit; capability now executed', r.ok && r.output.commit_sha === SHA && gw.describe('text.search').level === 'executed');
check('input with extra field refused before any run', (await gw.invoke('text.search', { pattern: 'x', flags: '--pre' })).error?.code === 'invalid_input');
fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify({ date: new Date().toISOString(), pinned_commit: SHA, checks, passed: n - fail, total: n, evidence: gw.describe('text.search').evidence, execution: r.execution }, null, 2));
console.log(`RESULT ${n - fail}/${n} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
