// Offline unit tests: validator, trust ladder, SHA-change reset, output-schema enforcement. Uses a fake runtime (labelled: NOT a real execution).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { validate } from '../lib/validate.mjs';
import { Gateway } from '../gateway.mjs';
let n = 0, f = 0; const t = (name, ok) => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };
const S = { type: 'object', required: ['a'], additionalProperties: false, properties: { a: { type: 'string', minLength: 2 }, b: { type: 'integer', minimum: 0, maximum: 5 }, c: { type: 'array', maxItems: 2, items: { type: 'string' } } } };
t('valid object', validate(S, { a: 'xy' }).length === 0);
t('missing required', validate(S, {}).length === 1);
t('extra property refused', validate(S, { a: 'xy', z: 1 }).length === 1);
t('minLength', validate(S, { a: 'x' }).length === 1);
t('integer bounds', validate(S, { a: 'xy', b: 9 }).length === 1 && validate(S, { a: 'xy', b: 1.5 }).length === 1);
t('array maxItems+items', validate(S, { a: 'xy', c: ['a', 'b', 'c'] }).length === 1 && validate(S, { a: 'xy', c: [1] }).length === 1);
t('unsupported keyword is an error', validate({ type: 'string', pattern: '^a' }, 'a').length === 1);
const SHA1 = 'a'.repeat(40), SHA2 = 'b'.repeat(40);
const man = { capabilities: [{ key: 'x.y', description: 'd', input_schema: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } }, output_schema: { type: 'object', required: ['r'], properties: { r: { type: 'string' } } }, runtime: { kinds: ['github_actions'] }, permissions: {}, execution_policy: {}, entrypoint: {} }] };
let mode = 'ok'; let calls = 0;
const rt = { async execute({ commitSha }) { calls++; return mode === 'fail' ? { status: 'failed', conclusion: 'failure', run_id: 1, events: [] } : { status: 'succeeded', output: mode === 'badout' ? { r: 5 } : { r: 'ok' }, meta: { pinned_commit_sha: mode === 'shamismatch' ? SHA2 : commitSha }, run_id: 2, run_url: 'https://example.invalid/run/2', run_head_sha: 'c'.repeat(40), events: [], duration_ms: 1 }; } };
const gw = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gw-')), runtime: rt });
gw.register({ manifest: man, repo: 'o/r', commitSha: SHA1, examples: { 'x.y': [{ input: { q: 'hi' } }] } });
t('starts claimed', gw.describe('x.y').level === 'claimed');
t('refuses invoke when claimed, no runtime call', !(await gw.invoke('x.y', { q: 'a' })).ok && calls === 0);
mode = 'fail'; t('failed contract test keeps level', !(await gw.verify('x.y')).ok && gw.describe('x.y').level === 'claimed');
mode = 'badout'; t('output violating schema is not accepted', !(await gw.verify('x.y')).ok && gw.describe('x.y').level === 'claimed');
mode = 'shamismatch'; t('run on a different SHA is not accepted', !(await gw.verify('x.y')).ok);
mode = 'ok';
t('a passing contract test records evidence and raises nothing: the level is the core\'s',
  (await gw.verify('x.y')).level === 'claimed' && gw.describe('x.y').level === 'claimed' && gw.describe('x.y').evidence.some((e) => e.type === 'contract_test'));
gw.applyCoreLevels([{ key: 'x.y', evidence_level: 'tested' }]);
t('the level the core reports is the level the gateway uses', gw.describe('x.y').level === 'tested');
t('search honours min_level', (await gw.search({ query: 'x', min_level: 'executed' })).length === 0 && (await gw.search({ query: 'x', min_level: 'tested' })).length === 1);
const r = await gw.invoke('x.y', { q: 'a' });
t('invoke at the core level records invocation evidence and claims no level of its own',
  r.ok && r.level === 'tested' && gw.describe('x.y').level === 'tested' && gw.describe('x.y').evidence.some((e) => e.type === 'invocation'));
t('invalid input refused', (await gw.invoke('x.y', { q: 5 })).error.code === 'invalid_input');
gw.register({ manifest: man, repo: 'o/r', commitSha: SHA2 });
t('source commit change resets trust and logs why', gw.describe('x.y').level === 'claimed' && gw.describe('x.y').evidence.some((e) => e.type === 'reset'));
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`); process.exit(f ? 1 : 0);
