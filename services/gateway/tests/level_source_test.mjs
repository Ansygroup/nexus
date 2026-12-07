// One source of truth for the trust level (decision 2026-12-07). The gateway records evidence and never derives a
// level: the level it uses to decide callability is the one the core's registry reports. This test is written to fail
// without that rule: with a local raise, a passing contract test would make a `claimed` capability callable.
// Offline: the fake runtime is labelled, and the "core" is a resolver the test controls.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { Gateway } from '../gateway.mjs';

let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(d).slice(0, 300)}`); };
const SHA = 'a'.repeat(40);
const man = { capabilities: [{ key: 'x.y', description: 'd', input_schema: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } }, output_schema: { type: 'object', required: ['r'], properties: { r: { type: 'string' } } }, runtime: { kinds: ['github_actions'] }, permissions: {}, execution_policy: {}, entrypoint: {} }] };
let calls = 0;
const rt = { async execute({ commitSha }) { calls++; return { status: 'succeeded', output: { r: 'ok' }, meta: { pinned_commit_sha: commitSha }, run_id: 2, run_url: 'https://example.invalid/run/2', run_head_sha: 'c'.repeat(40), events: [], duration_ms: 1 }; } };

// `coreLevel` is what the core's registry says. The gateway may only use this.
let coreLevel = 'claimed';
const gw = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lvl-')), runtime: rt, levelOf: async () => coreLevel });
gw.register({ manifest: man, repo: 'o/r', commitSha: SHA, examples: { 'x.y': [{ input: { q: 'hi' } }] } });

const v = await gw.verify('x.y');
const afterVerify = calls; // the contract test itself ran the runtime once
t('a passing contract test records evidence', v.ok && gw.describe('x.y').evidence.some((e) => e.type === 'contract_test'));
t('...and does not raise the level: the core still says claimed', v.level === 'claimed' && gw.describe('x.y').level === 'claimed', JSON.stringify(v.level));
const refused = await gw.invoke('x.y', { q: 'a' });
t('capability claimed in the core is not callable from the gateway, even after a passing contract test',
  refused.ok === false && refused.error?.code === 'not_verified' && /claimed/.test(refused.error?.message || '') && calls === afterVerify, JSON.stringify(refused));

coreLevel = 'tested';
const allowed = await gw.invoke('x.y', { q: 'a' });
t('once the core reports tested, the same call goes through', allowed.ok === true && allowed.level === 'tested' && calls === afterVerify + 1, JSON.stringify(allowed).slice(0, 200));
t('a successful invocation claims no level of its own', gw.describe('x.y').level === 'claimed' && allowed.level === 'tested');

coreLevel = 'claimed';
t('and if the core falls back, callability falls back with it', (await gw.invoke('x.y', { q: 'a' })).error?.code === 'not_verified');

// The cached level a search result shows says when the core last reported it, so a stale level reads as
// "as of then" instead of contradicting the live answer the invocation gives.
coreLevel = 'tested';
gw.applyCoreLevels([{ key: 'x.y', evidence_level: 'tested' }]);
const s = (await gw.search({ query: 'x', min_level: 'tested' }))[0];
t('a search result carries the as-of time of the level it shows', typeof s?.level_as_of === 'string' && !Number.isNaN(Date.parse(s.level_as_of)), JSON.stringify(s?.level_as_of));

// A local caller cannot write a level: register() takes no level argument, so a capability can never arrive above claimed.
const gw2 = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lvl2-')), runtime: rt, levelOf: async () => 'claimed' });
gw2.register({ manifest: man, repo: 'o/r', commitSha: 'b'.repeat(40), level: 'executed' });
t('register cannot be handed a level: a fresh capability is claimed whatever the caller passes', gw2.describe('x.y').level === 'claimed', gw2.describe('x.y').level);

// Discovery reads the core too: the cache says tested, the core says claimed, so a tested-only search must come back empty.
coreLevel = 'claimed';
gw.applyCoreLevels([{ key: 'x.y', evidence_level: 'tested' }]);
const liveSearch = await gw.search({ query: 'x', min_level: 'tested' });
t('search filters on the level the core reports now, not the cached copy', liveSearch.length === 0, JSON.stringify(liveSearch.map((c) => [c.key, c.level])));
t('...and still lists the capability at the level the core does report', (await gw.search({ query: 'x', min_level: 'claimed' })).length === 1);

console.log(`RESULT ${n - f}/${n} passed, ${f} failed`); process.exit(f ? 1 : 0);
