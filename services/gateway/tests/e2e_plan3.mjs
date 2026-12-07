// REAL 3-capability E2E: one task in (a repo name), one composed result out. All three capabilities execute
// on GitHub Actions at a pinned commit: s1 repo.analyze -> layer 2: s2 manifest.draft + s3 deps.audit,
// both consuming s1's pinned commit_sha through the ref alias. Static analysis only; no third-party code runs.
// Staged: PIN=<40-hex> NEXUS_GH_TOKEN_FILE=... node e2e_plan3.mjs OUTDIR [verify|invoke] [owner/name]
import fs from 'node:fs'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { ActionsRuntime } from '../runtime_actions.mjs'; import { Planner } from '../planner.mjs';
const OUT = process.argv[2] || '/tmp/e2e-plan3'; const STAGE = process.argv[3] || 'all'; const TARGET = process.argv[4] || 'BurntSushi/ripgrep'; fs.mkdirSync(OUT, { recursive: true });
const PIN = process.env.PIN; if (!/^[0-9a-f]{40}$/.test(PIN || '')) throw new Error('PIN must be 40-hex');
const token = fs.readFileSync(process.env.NEXUS_GH_TOKEN_FILE, 'utf8').trim();
const data = path.join(OUT, 'data'); if (STAGE !== 'invoke') fs.rmSync(data, { recursive: true, force: true });
const chk = path.join(OUT, 'checks.json'); const prior = STAGE === 'invoke' && fs.existsSync(chk) ? JSON.parse(fs.readFileSync(chk, 'utf8')) : [];
const man = (d) => JSON.parse(fs.readFileSync(new URL(`../../../capabilities/${d}/nexus.manifest.json`, import.meta.url), 'utf8'));
let n = prior.length, fail = prior.filter((c) => !c.ok).length; const checks = [...prior]; const check = (name, ok, d = '') => { n++; if (!ok) fail++; checks.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const gw = new Gateway({ dataDir: data, runtime: new ActionsRuntime({ owner: 'Ansygroup', repo: 'nexus', token }) });
const RIP = '4649aa9700619f94cf9c66876e9549d83420e16c';
if (STAGE !== 'invoke') {
  gw.register({ manifest: man('repo-analyze'), repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'repo.analyze': [{ input: { repo: 'Ansygroup/nexus' } }] } });
  gw.register({ manifest: man('manifest-draft'), repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'manifest.draft': [{ input: { repo: 'Ansygroup/nexus', ref: PIN } }] } });
  gw.register({ manifest: man('deps-audit'), repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'deps.audit': [{ input: { repo: 'BurntSushi/ripgrep', ref: RIP } }] } });
  const P = new Planner(gw);
  const steps = [{ id: 's1', capability: 'repo.analyze', input: { repo: TARGET } }, { id: 's2', capability: 'manifest.draft', input: { repo: { $ref: 's1.repo' }, ref: { $ref: 's1.commit_sha' } } }, { id: 's3', capability: 'deps.audit', input: { repo: { $ref: 's1.repo' }, ref: { $ref: 's1.commit_sha' } } }];
  const early = await P.plan(steps); check('3-step plan refused while capabilities are only claimed', !early.ok && early.errors.length >= 3);
  const v1 = await gw.verify('repo.analyze'); const v2 = await gw.verify('manifest.draft'); const v3 = await gw.verify('deps.audit');
  check('all three contract tests passed on Actions and recorded evidence, and the levels stay the core\'s', v1.ok && v2.ok && v3.ok && [v1, v2, v3].every((v) => v.level === 'claimed'), JSON.stringify([v1.ok, v2.ok, v3.ok]));
  gw.applyCoreLevels([{ key: 'repo.analyze', evidence_level: 'tested' }, { key: 'manifest.draft', evidence_level: 'tested' }, { key: 'deps.audit', evidence_level: 'tested' }]); // the core reporting tested is what makes them callable
  check('the core reporting tested is what makes all three callable', ['repo.analyze', 'manifest.draft', 'deps.audit'].every((k) => gw.describe(k).level === 'tested'));
  fs.writeFileSync(chk, JSON.stringify(checks));
}
if (STAGE === 'verify') { console.log(`STAGE verify done ${n - fail}/${n}`); process.exit(fail ? 1 : 0); }
const P = new Planner(gw);
const steps = [{ id: 's1', capability: 'repo.analyze', input: { repo: TARGET } }, { id: 's2', capability: 'manifest.draft', input: { repo: { $ref: 's1.repo' }, ref: { $ref: 's1.commit_sha' } } }, { id: 's3', capability: 'deps.audit', input: { repo: { $ref: 's1.repo' }, ref: { $ref: 's1.commit_sha' } } }];
const pl = await P.plan(steps); check('3-step plan validates into 2 layers (s2+s3 parallel)', pl.ok && pl.layers.length === 2 && pl.layers[1].length === 2);
const r = await P.run(steps);
check('plan executed: 3/3 steps succeeded on Actions', r.ok && r.executed === 3, JSON.stringify(r).slice(0, 300));
check('s2 and s3 both consumed s1 pinned commit', r.ok && r.outputs.s2.commit_sha === r.outputs.s1.commit_sha && r.outputs.s3.commit_sha === r.outputs.s1.commit_sha);
check('s3 produced a real dependency inventory of the target', r.ok && r.outputs.s3.total_dependencies > 0 && r.outputs.s3.code_executed === false);
check('three distinct Actions run URLs in the trace', r.ok && new Set(r.trace.map((t) => t.run_url)).size === 3);
check('all three are still at the core level after real runs (no local executed claim)', ['repo.analyze', 'manifest.draft', 'deps.audit'].every((k) => gw.describe(k).level === 'tested'));
// goal planning on the REAL registry: give only the target capability and the user field; the planner derives the chain
const ap = await P.autoplan({ target: 'deps.audit', provided: { repo: TARGET } });
check('autoplan keeps deps.audit single-step when repo is provided (no unneeded producer added)', ap.ok && ap.steps.length === 1 && ap.steps[0].capability === 'deps.audit', JSON.stringify(ap).slice(0, 300));
const ar = ap.ok ? await P.run(ap.steps) : { ok: false };
check('autoplan single step ran for real on Actions with a real inventory', ar.ok && ar.executed === 1 && ar.outputs.s1.total_dependencies > 0, JSON.stringify(ar).slice(0, 300));
const ap2 = await P.autoplan({ target: 'manifest.draft', provided: { repo: TARGET } });
check('autoplan derives a 2-step chain into manifest.draft when ref is required (ref wired from a producer commit_sha)', ap2.ok && ap2.steps.length === 2 && ap2.steps[1].capability === 'manifest.draft' && ap2.steps[1].input.ref.$ref === 's1.commit_sha', JSON.stringify(ap2).slice(0, 300));
const ev = { date: new Date().toISOString(), pinned_commit: PIN, target: TARGET, checks, passed: n - fail, total: n, plan_result: r, autoplan: { steps: ap.steps, result: ar } };
fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(ev, null, 2));
console.log(`RESULT ${n - fail}/${n} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
