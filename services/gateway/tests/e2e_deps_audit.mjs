// DISABLED ON PURPOSE until issue #198: this file still asserts the rule cancelled in #197
// ("a passing contract test raises the level to tested"). Since #197 the gateway derives no level: the core's
// registry is the only source. Do not take a run of this file as a verdict, and do not change the gateway to
// make it pass. The reference for the current rule is services/gateway/tests/level_source_test.mjs.
// REAL E2E: deps.audit (our own static-analysis code) registered in the gateway, contract-tested and invoked on GitHub Actions.
// Staged like the manifest.validate E2E because each Actions round-trip takes minutes:
//   PIN=<sha with capability-run.yml + entry> NEXUS_GH_TOKEN_FILE=... node e2e_deps_audit.mjs OUTDIR verify
//   PIN=<same sha> NEXUS_GH_TOKEN_FILE=... node e2e_deps_audit.mjs OUTDIR invoke
// Audit target: BurntSushi/ripgrep at the pinned sha (approved third-party target; it is only READ, never run).
import fs from 'node:fs'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { ActionsRuntime } from '../runtime_actions.mjs';
const OUT = process.argv[2] || '/tmp/e2e-deps'; fs.mkdirSync(OUT, { recursive: true });
const PIN = process.env.PIN; if (!/^[0-9a-f]{40}$/.test(PIN || '')) throw new Error('PIN must be a 40-hex commit containing the deps.audit entry in capability-run.yml');
const RIP_SHA = '4649aa9700619f94cf9c66876e9549d83420e16c';
const STAGE = process.argv[3] || 'all';
const token = fs.readFileSync(process.env.NEXUS_GH_TOKEN_FILE, 'utf8').trim();
const data = path.join(OUT, 'data'); if (STAGE !== 'invoke') fs.rmSync(data, { recursive: true, force: true });
const chk = path.join(OUT, 'checks.json'); const prior = STAGE === 'invoke' && fs.existsSync(chk) ? JSON.parse(fs.readFileSync(chk, 'utf8')) : [];
const manifest = JSON.parse(fs.readFileSync(new URL('../../../capabilities/deps-audit/nexus.manifest.json', import.meta.url), 'utf8'));
let n = prior.length, fail = prior.filter((c) => !c.ok).length; const checks = [...prior];
const check = (name, ok, d = '') => { n++; if (!ok) fail++; checks.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const gw = new Gateway({ dataDir: data, runtime: new ActionsRuntime({ owner: 'Ansygroup', repo: 'nexus', token }) });
if (STAGE !== 'invoke') {
  gw.register({ manifest, repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'deps.audit': [{ input: { repo: 'BurntSushi/ripgrep', ref: RIP_SHA } }] } });
  check('registered as claimed at the pinned commit', gw.describe('deps.audit').level === 'claimed' && gw.describe('deps.audit').commit_sha === PIN);
  check('invoke refused while only claimed', (await gw.invoke('deps.audit', { repo: 'BurntSushi/ripgrep', ref: RIP_SHA })).error?.code === 'not_verified');
  const v = await gw.verify('deps.audit'); check('contract test passed on Actions -> tested', v.ok && v.level === 'tested', JSON.stringify(v));
  fs.writeFileSync(chk, JSON.stringify(checks));
}
if (STAGE === 'verify') { console.log(`STAGE verify done ${n - fail}/${n}`); process.exit(fail ? 1 : 0); }
const r = await gw.invoke('deps.audit', { repo: 'BurntSushi/ripgrep', ref: RIP_SHA });
check('invocation succeeded; commit pinned to the requested ref', r.ok && r.output.commit_sha === RIP_SHA && r.output.repo === 'BurntSushi/ripgrep', JSON.stringify(r).slice(0, 400));
check('no project code executed (declared and constant)', r.ok && r.output.code_executed === false);
const crates = r.ok && r.output.ecosystems.find((e) => e.kind === 'crates');
check('crates ecosystem found with a real dependency count', !!crates && crates.dependency_count >= 20, JSON.stringify(r.output?.ecosystems));
check('Cargo.lock detected as the crates lockfile', !!crates && crates.lockfile === 'Cargo.lock' && r.output.lockfiles_present.includes('Cargo.lock'));
check('dependency list is bounded and well-formed', r.ok && r.output.dependencies.length === Math.min(r.output.total_dependencies, 300) && r.output.dependencies.every((d) => d.name && d.ecosystem && d.source));
const r2 = await gw.invoke('deps.audit', { repo: 'BurntSushi/ripgrep', ref: RIP_SHA });
check('deterministic across runs at the same pin (same totals, same ecosystems)', r2.ok && r2.output.total_dependencies === r.output.total_dependencies && JSON.stringify(r2.output.ecosystems) === JSON.stringify(r.output.ecosystems));
check('output bound to pinned commit; capability now executed', r.ok && r.execution.pinned_commit_sha === PIN && gw.describe('deps.audit').level === 'executed');
check('input with extra field refused before any run', (await gw.invoke('deps.audit', { repo: 'BurntSushi/ripgrep', ref: RIP_SHA, verbose: true })).error?.code === 'invalid_input');
// the owner/name format itself is enforced by the entrypoint (offline fixture test: bad format exits 3, private refused)
fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify({ date: new Date().toISOString(), pinned_commit: PIN, target: { repo: 'BurntSushi/ripgrep', ref: RIP_SHA }, totals: r.ok ? { total_dependencies: r.output.total_dependencies, ecosystems: r.output.ecosystems } : null, checks, passed: n - fail, total: n, evidence: gw.describe('deps.audit').evidence, execution: r.execution }, null, 2));
console.log(`RESULT ${n - fail}/${n} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
