// DISABLED ON PURPOSE until issue #198: this file still asserts the rule cancelled in #197
// ("a passing contract test raises the level to tested"). Since #197 the gateway derives no level: the core's
// registry is the only source. Do not take a run of this file as a verdict, and do not change the gateway to
// make it pass. The reference for the current rule is services/gateway/tests/level_source_test.mjs.
// REAL E2E: api.surface (our own static-analysis code) registered in the gateway, contract-tested and invoked on GitHub Actions.
// Staged like the deps.audit E2E because each Actions round-trip takes minutes:
//   PIN=<sha with capability-run.yml + entry> NEXUS_GH_TOKEN_FILE=... node e2e_api_surface.mjs OUTDIR verify
//   PIN=<same sha> NEXUS_GH_TOKEN_FILE=... node e2e_api_surface.mjs OUTDIR invoke
// Audit target: Ansygroup/nexus itself (our own code; it is only READ, never run).
import fs from 'node:fs'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { ActionsRuntime } from '../runtime_actions.mjs';
const OUT = process.argv[2] || '/tmp/e2e-surface'; fs.mkdirSync(OUT, { recursive: true });
const PIN = process.env.PIN; if (!/^[0-9a-f]{40}$/.test(PIN || '')) throw new Error('PIN must be a 40-hex commit containing the api.surface entry in capability-run.yml');
const TARGET_SHA = '45a39e3e39a7da2960e8f186b086054df6314e97'; // Ansygroup/nexus merge of PR #41
const STAGE = process.argv[3] || 'all';
const token = fs.readFileSync(process.env.NEXUS_GH_TOKEN_FILE, 'utf8').trim();
const data = path.join(OUT, 'data'); if (STAGE !== 'invoke') fs.rmSync(data, { recursive: true, force: true });
const chk = path.join(OUT, 'checks.json'); const prior = STAGE === 'invoke' && fs.existsSync(chk) ? JSON.parse(fs.readFileSync(chk, 'utf8')) : [];
const manifest = JSON.parse(fs.readFileSync(new URL('../../../capabilities/api-surface/nexus.manifest.json', import.meta.url), 'utf8'));
let n = prior.length, fail = prior.filter((c) => !c.ok).length; const checks = [...prior];
const check = (name, ok, d = '') => { n++; if (!ok) fail++; checks.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const gw = new Gateway({ dataDir: data, runtime: new ActionsRuntime({ owner: 'Ansygroup', repo: 'nexus', token }) });
const INPUT = { repo: 'Ansygroup/nexus', ref: TARGET_SHA };
if (STAGE !== 'invoke') {
  gw.register({ manifest, repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'api.surface': [{ input: INPUT }] } });
  check('registered as claimed at the pinned commit', gw.describe('api.surface').level === 'claimed' && gw.describe('api.surface').commit_sha === PIN);
  check('invoke refused while only claimed', (await gw.invoke('api.surface', INPUT)).error?.code === 'not_verified');
  const v = await gw.verify('api.surface'); check('contract test passed on Actions -> tested', v.ok && v.level === 'tested', JSON.stringify(v));
  fs.writeFileSync(chk, JSON.stringify(checks));
}
if (STAGE === 'verify') { console.log(`STAGE verify done ${n - fail}/${n}`); process.exit(fail ? 1 : 0); }
const r = await gw.invoke('api.surface', INPUT);
check('invocation succeeded; commit pinned to the requested ref', r.ok && r.output.commit_sha === TARGET_SHA && r.output.repo === 'Ansygroup/nexus', JSON.stringify(r).slice(0, 400));
check('no project code executed (declared and constant)', r.ok && r.output.code_executed === false);
check('nexus-core entry point detected from the nested Cargo.toml', r.ok && r.output.entry_points.some((e) => e.command === 'nexus-core'), JSON.stringify(r.output?.entry_points));
check('route surface extracted at the cap (50) with real API paths', r.ok && r.output.http_routes.count === 50 && r.output.http_routes.sample.some((x) => x.path === '/v1/health'), JSON.stringify(r.output?.http_routes?.sample?.slice(0, 3)));
check('core Cargo.lock detected', r.ok && r.output.lockfiles.includes('services/core/Cargo.lock'), JSON.stringify(r.output?.lockfiles));
const r2 = await gw.invoke('api.surface', INPUT);
check('deterministic across runs at the same pin (same routes, same entry points)', r2.ok && r2.output.http_routes.count === r.output.http_routes.count && JSON.stringify(r2.output.entry_points) === JSON.stringify(r.output.entry_points));
check('output bound to pinned commit; capability now executed', r.ok && r.execution.pinned_commit_sha === PIN && gw.describe('api.surface').level === 'executed');
check('input with extra field refused before any run', (await gw.invoke('api.surface', { ...INPUT, verbose: true })).error?.code === 'invalid_input');
// the owner/name format itself is enforced by the entrypoint (offline fixture test: bad format exits 3, private refused)
fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify({ date: new Date().toISOString(), pinned_commit: PIN, target: { repo: 'Ansygroup/nexus', ref: TARGET_SHA }, totals: r.ok ? { entry_points: r.output.entry_points.length, routes: r.output.http_routes.count, lockfiles: r.output.lockfiles } : null, checks, passed: n - fail, total: n, evidence: gw.describe('api.surface').evidence, execution: r.execution }, null, 2));
console.log(`RESULT ${n - fail}/${n} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
