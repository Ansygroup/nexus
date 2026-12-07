// REAL multi-capability E2E: two capabilities, both executed on GitHub Actions at a pinned commit, chained by the planner.
// plan: s1 repo.analyze(target) -> s2 manifest.draft(repo=s1.repo, ref=s1.commit_sha). Static analysis only; no third-party code runs.
// Usage: PIN=<40-hex> NEXUS_GH_TOKEN_FILE=... node tests/e2e_plan.mjs OUTDIR [owner/name]
import fs from 'node:fs'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { ActionsRuntime } from '../runtime_actions.mjs'; import { Planner } from '../planner.mjs';
const OUT = process.argv[2] || '/tmp/e2e-plan'; const TARGET = process.argv[3] || 'BurntSushi/ripgrep'; fs.mkdirSync(OUT, { recursive: true });
const PIN = process.env.PIN; if (!/^[0-9a-f]{40}$/.test(PIN || '')) throw new Error('PIN must be 40-hex');
const token = fs.readFileSync(process.env.NEXUS_GH_TOKEN_FILE, 'utf8').trim();
const STAGE = process.argv[4] || 'all'; const data = path.join(OUT, 'data'); if (STAGE !== 'plans') fs.rmSync(data, { recursive: true, force: true });
const chk = path.join(OUT, 'checks.json'); const prior = STAGE === 'plans' && fs.existsSync(chk) ? JSON.parse(fs.readFileSync(chk, 'utf8')) : [];
const man = (d) => JSON.parse(fs.readFileSync(new URL(`../../../capabilities/${d}/nexus.manifest.json`, import.meta.url), 'utf8'));
let n = prior.length, fail = prior.filter((c) => !c.ok).length; const checks = [...prior]; const check = (name, ok, d = '') => { n++; if (!ok) fail++; checks.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const gw = new Gateway({ dataDir: data, runtime: new ActionsRuntime({ owner: 'Ansygroup', repo: 'nexus', token }) });
if (STAGE !== 'plans') gw.register({ manifest: man('repo-analyze'), repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'repo.analyze': [{ input: { repo: 'Ansygroup/nexus' } }] } });
if (STAGE !== 'plans') gw.register({ manifest: man('manifest-draft'), repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'manifest.draft': [{ input: { repo: 'Ansygroup/nexus', ref: PIN } }] } });
const P = new Planner(gw);
const steps = [{ id: 's1', capability: 'repo.analyze', input: { repo: TARGET } }, { id: 's2', capability: 'manifest.draft', input: { repo: { $ref: 's1.repo' }, ref: { $ref: 's1.commit_sha' } } }];
if (STAGE !== 'plans') {
const early = await P.plan(steps); check('plan refused while capabilities are only claimed', !early.ok && early.errors.length >= 2);
const v1 = await gw.verify('repo.analyze'); const v2 = await gw.verify('manifest.draft');
check('both contract tests passed on Actions and recorded evidence, and the levels stay the core\'s', v1.ok && v2.ok && v1.level === 'claimed' && v2.level === 'claimed', JSON.stringify([v1, v2]));
gw.applyCoreLevels([{ key: 'repo.analyze', evidence_level: 'tested' }, { key: 'manifest.draft', evidence_level: 'tested' }]); // the core reporting tested is what makes them callable
check('the core reporting tested is what makes both callable', gw.describe('repo.analyze').level === 'tested' && gw.describe('manifest.draft').level === 'tested');
fs.writeFileSync(chk, JSON.stringify(checks));
}
if (STAGE === 'verify') { console.log(`STAGE verify done ${n - fail}/${n}`); process.exit(fail ? 1 : 0); }
const pl = await P.plan(steps); check('plan validates and has 2 layers', pl.ok && pl.layers.length === 2);
const r = await P.run(steps);
check('plan executed, 2/2 steps succeeded', r.ok && r.executed === 2, JSON.stringify(r));
check('step 2 consumed step 1 output (same repo + commit)', r.ok && r.outputs.s2.commit_sha === r.outputs.s1.commit_sha && r.outputs.s2.repo === r.outputs.s1.repo);
check('no code executed, drafts stay unverified', r.ok && r.outputs.s1.code_executed === false && r.outputs.s2.code_executed === false && r.outputs.s2.unverified === true && r.outputs.s2.trust_level === 'claimed');
check('each step has a distinct Actions run URL', r.ok && new Set(r.trace.map((t) => t.run_url)).size === 2 && r.trace.every((t) => /actions\/runs\/\d+/.test(t.run_url || '')));
check('both capabilities are still at the core level after real runs (no local executed claim)', gw.describe('repo.analyze').level === 'tested' && gw.describe('manifest.draft').level === 'tested');
// goal planning on the REAL registry: only a target and the user-provided field are given; the planner finds the producer itself
const ap = await P.autoplan({ target: 'manifest.draft', provided: { repo: TARGET } });
check('autoplan derives repo.analyze -> manifest.draft from the target alone', ap.ok && ap.steps.map((x) => x.capability).join() === 'repo.analyze,manifest.draft', JSON.stringify(ap));
const ar = ap.ok ? await P.run(ap.steps) : { ok: false };
check('autoplan plan ran for real on Actions (2/2)', ar.ok && ar.executed === 2 && ar.outputs.s2.commit_sha === ar.outputs.s1.commit_sha, JSON.stringify(ar).slice(0, 300));
const bad = await P.run([{ id: 'x', capability: 'manifest.draft', input: { repo: TARGET, ref: 'main' } }]);
check('invalid plan (ref not 40-hex) refused before any run', !bad.ok && bad.phase === 'plan' && bad.executed === 0);
const ev = { date: new Date().toISOString(), pinned_commit: PIN, target: TARGET, checks, passed: n - fail, total: n, plan_result: r, autoplan: { steps: ap.steps, result: ar }, caps: { 'repo.analyze': gw.describe('repo.analyze').evidence, 'manifest.draft': gw.describe('manifest.draft').evidence } };
fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(ev, null, 2));
console.log(`RESULT ${n - fail}/${n} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
