// Offline planner tests with a labeled FAKE runtime (not a real execution). Real-runtime planner evidence is a separate step.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { Planner } from '../planner.mjs';
let n = 0, f = 0; const t = (name, ok) => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };
const SHA = 'a'.repeat(40);
const cap = (key, inp, outp) => ({ key, description: key, input_schema: { type: 'object', required: Object.keys(inp), properties: inp }, output_schema: { type: 'object', required: Object.keys(outp), properties: outp }, runtime: { kinds: ['github_actions'] }, permissions: {}, execution_policy: {}, entrypoint: {} });
const man = { capabilities: [cap('a.fetch', { q: { type: 'string' } }, { text: { type: 'string' } }), cap('b.count', { text: { type: 'string' } }, { n: { type: 'integer' } }), cap('c.lowtrust', { n: { type: 'integer' } }, { ok: { type: 'boolean' } }), cap('d.typed', { code: { type: 'string', pattern: '^[0-9a-f]{40}$' } }, { ok: { type: 'boolean' } }), cap('e.numb', {}, { code: { type: 'integer' } }), cap('f.hasher', { digest: { type: 'string', minLength: 64, maxLength: 64 } }, { ok: { type: 'boolean' } }), cap('g.hash', {}, { hex: { type: 'string', minLength: 64, maxLength: 64 } })] };
const log = []; let boom = false;
const rt = { async execute({ capability, commitSha, input }) { log.push(capability); if (boom && capability === 'b.count') return { status: 'failed', events: [] };
  const output = capability === 'a.fetch' ? { text: 'hello ' + input.q } : capability === 'b.count' ? { n: input.text.length } : capability === 'e.numb' ? { code: 7 } : capability === 'g.hash' ? { hex: 'a'.repeat(64) } : capability === 'h.hash2' ? { hex2: 'b'.repeat(64) } : { ok: true };
  return { status: 'succeeded', output, meta: { pinned_commit_sha: commitSha }, run_id: 1, run_url: 'https://example.invalid/1', events: [] }; } };
const gw = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pl-')), runtime: rt });
gw.register({ manifest: man, repo: 'o/r', commitSha: SHA, examples: { 'a.fetch': [{ input: { q: 'x' } }], 'b.count': [{ input: { text: 'xy' } }], 'd.typed': [{ input: { code: 'a'.repeat(40) } }], 'e.numb': [{ input: {} }], 'f.hasher': [{ input: { digest: 'a'.repeat(64) } }], 'g.hash': [{ input: {} }] } });
await gw.verify('a.fetch'); await gw.verify('b.count'); await gw.verify('d.typed'); await gw.verify('e.numb'); await gw.verify('f.hasher'); await gw.verify('g.hash'); // c.lowtrust stays claimed
gw.applyCoreLevels(['a.fetch', 'b.count', 'd.typed', 'e.numb', 'f.hasher', 'g.hash'].map((key) => ({ key, evidence_level: 'tested' }))); // the core is what makes them callable
const P = new Planner(gw); const chain = [{ id: 's1', capability: 'a.fetch', input: { q: 'world' } }, { id: 's2', capability: 'b.count', input: { text: { $ref: 's1.text' } } }];
log.length = 0; const r = await P.run(chain);
t('chain runs in order, ref wired (hello world = 11)', r.ok && r.outputs.s2.n === 11 && log.join() === 'a.fetch,b.count');
t('trace has run urls per step', r.trace.every((x) => x.run_url && x.execution_id));
let pl = await P.plan([{ id: 's1', capability: 'c.lowtrust', input: { n: 1 } }]); t('claimed capability refused at plan time', !pl.ok && /needs tested/.test(pl.errors[0]));
pl = await P.plan([{ id: 's1', capability: 'nope.x', input: {} }]); t('unknown capability refused', !pl.ok);
pl = await P.plan([{ id: 's2', capability: 'b.count', input: { text: { $ref: 's1.text' } } }]); t('ref to unknown step refused', !pl.ok);
pl = await P.plan([{ id: 's1', capability: 'a.fetch', input: { q: { $ref: 's2.nothing' } } }, { id: 's2', capability: 'b.count', input: { text: { $ref: 's1.text' } } }]); t('cycle refused', !pl.ok && pl.errors.some((e) => /cycle/.test(e)));
pl = await P.plan([{ id: 's1', capability: 'a.fetch', input: { q: 'x' } }, { id: 's2', capability: 'b.count', input: { text: { $ref: 's1.missing' } } }]); t('ref to field not in output_schema refused', !pl.ok);
pl = await P.plan([{ id: 's1', capability: 'a.fetch', input: { q: 5 } }]); t('literal violating input_schema refused', !pl.ok);
log.length = 0; const bad = await P.run([{ id: 's1', capability: 'a.fetch', input: { q: 5 } }]); t('invalid plan executes nothing', !bad.ok && bad.executed === 0 && log.length === 0);
boom = true; log.length = 0; const f2 = await P.run([...chain, { id: 's3', capability: 'a.fetch', input: { q: { $ref: 's2.n' } } }]);
t('failed step aborts dependents (s3 skipped, never called)', !f2.ok && f2.failed_step === 's2' && f2.trace.some((x) => x.step === 's3' && x.status === 'skipped') && log.join() === 'a.fetch,b.count');
boom = false; log.length = 0; const par = await P.run([{ id: 'p1', capability: 'a.fetch', input: { q: '1' } }, { id: 'p2', capability: 'a.fetch', input: { q: '2' } }]);
t('independent steps both run (parallel layer)', par.ok && log.length === 2 && (await P.plan([{ id: 'p1', capability: 'a.fetch', input: { q: '1' } }, { id: 'p2', capability: 'a.fetch', input: { q: '2' } }])).layers.length === 1);
t('max steps enforced', !(await P.plan(Array.from({ length: 21 }, (_, i) => ({ id: 'x' + i, capability: 'a.fetch', input: { q: 'a' } })))).ok);
// ---- retry + goal planning
let flaky = 0; const rt2 = { async execute(req) { if (req.capability === 'b.count' && flaky-- > 0) return { status: 'failed', events: [] }; return rt.execute(req); } };
gw.runtime = rt2;
flaky = 1; let rr = await P.run([{ id: 'r1', capability: 'a.fetch', input: { q: 'x' } }, { id: 'r2', capability: 'b.count', retries: 1, input: { text: { $ref: 'r1.text' } } }]);
t('transient runtime failure retried once, then succeeds (attempts=2)', rr.ok && rr.trace.find((x) => x.step === 'r2').attempts === 2);
flaky = 5; rr = await P.run([{ id: 'r1', capability: 'a.fetch', input: { q: 'x' } }, { id: 'r2', capability: 'b.count', retries: 9, input: { text: { $ref: 'r1.text' } } }]);
t('retries capped at 2 (3 attempts max), then fails and aborts', !rr.ok && rr.trace.find((x) => x.step === 'r2').attempts === 3);
flaky = 0; let calls2 = 0; gw.runtime = { async execute(req) { calls2++; return rt.execute(req); } };
rr = await P.run([{ id: 'r1', capability: 'a.fetch', retries: 2, input: { q: 'x' } }, { id: 'r2', capability: 'a.fetch', retries: 2, input: { q: { $ref: 'r1.nothing' } } }]); t('deterministic failure (bad plan) is never retried or run', !rr.ok && rr.phase === 'plan' && calls2 === 0);
const ap = await P.autoplan({ target: 'b.count', provided: { q: 'hi' } });
t('autoplan builds a.fetch -> b.count from required-field matching', ap.ok && ap.steps.length === 2 && ap.steps[0].capability === 'a.fetch' && ap.steps[1].input.text.$ref === 's1.text', JSON.stringify(ap));
const apr = await P.run(ap.steps); t('autoplan result runs and produces the right output (hello hi = 8)', apr.ok && apr.outputs.s2.n === 8);
t('autoplan refuses when a required field has no verified producer', !(await P.autoplan({ target: 'a.fetch', provided: {} })).ok);
t('autoplan refuses an unverified (claimed) target even when its inputs could be produced', !(await P.autoplan({ target: 'c.lowtrust', provided: {} })).ok);
t('autoplan unknown target refused', !(await P.autoplan({ target: 'zzz.none' })).ok);
// shape-aware producer matching
t('autoplan refuses a same-named field of the wrong type (d.typed.code string vs e.numb.code integer)', !(await P.autoplan({ target: 'd.typed', provided: {} })).ok);
const aph = await P.autoplan({ target: 'f.hasher', provided: {} });
t('autoplan wires a uniquely shape-compatible field (f.hasher.digest <- g.hash.hex)', aph.ok && aph.steps.length === 2 && aph.steps[0].capability === 'g.hash' && aph.steps[1].input.digest.$ref === 's1.hex');
gw.register({ manifest: { capabilities: [cap('h.hash2', {}, { hex2: { type: 'string', minLength: 64, maxLength: 64 } })] }, repo: 'o/r', commitSha: SHA, examples: { 'h.hash2': [{ input: {} }] } });
await gw.verify('h.hash2'); gw.applyCoreLevels([{ key: 'h.hash2', evidence_level: 'tested' }]);
const amb = await P.autoplan({ target: 'f.hasher', provided: {} });
t('autoplan refuses an ambiguous shape match instead of guessing', !amb.ok && /refusing to guess/.test(amb.errors[0]));
// The plan gate reads the core, not the gateway's own copy: the cache says tested, the core says claimed.
const gwL = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'plvl-')), runtime: rt, levelOf: async () => 'claimed' });
gwL.register({ manifest: { capabilities: [cap('z.run', {}, { ok: { type: 'boolean' } })] }, repo: 'o/r', commitSha: SHA, examples: { 'z.run': [{ input: {} }] } });
gwL.applyCoreLevels([{ key: 'z.run', evidence_level: 'tested' }]);
const gate = await new Planner(gwL).plan([{ id: 's1', capability: 'z.run', input: {} }]);
t('plan refuses what the core calls claimed even when the cache says tested', !gate.ok && /needs tested/.test(gate.errors.join(' ')));

// autoplan picks producers by the core's level too: the cache says tested, the core says claimed.
const gwA = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'papl-')), runtime: rt, levelOf: async (c) => (c.key === 'p.prod' ? 'claimed' : 'tested') });
gwA.register({ manifest: { capabilities: [cap('p.prod', {}, { q: { type: 'string' } }), cap('p.cons', { q: { type: 'string' } }, { ok: { type: 'boolean' } })] }, repo: 'o/r', commitSha: SHA, examples: { 'p.prod': [{ input: {} }], 'p.cons': [{ input: { q: 'x' } }] } });
gwA.applyCoreLevels([{ key: 'p.prod', evidence_level: 'tested' }, { key: 'p.cons', evidence_level: 'tested' }]);
const apc = await new Planner(gwA).autoplan({ target: 'p.cons', provided: {} });
t('autoplan does not pick a producer the core calls claimed just because the cache says tested', !apc.ok && /no verified capability produces/.test((apc.errors || []).join(' ')), JSON.stringify(apc));

console.log(`RESULT ${n - f}/${n} passed, ${f} failed`); process.exit(f ? 1 : 0);
