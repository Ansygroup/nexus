// `locally_proved` (owner decision 2026-12-07): a capability can be proved on THIS machine, by running its
// built-in handler through the core's own mock runtime, and the core stores what it saw.
//
// What this suite is really guarding: the new level must never behave like `executed`. A capability proved this
// way is still `runnable: false` (that flag means executed evidence), it cannot carry a `local_proof` record for
// a handler that is not built in, and the stored evidence must name the script, the core version and the time.
// The control at the end runs the same capability on a one-character input and expects zero words, so "a real
// result" and "an empty result" are told apart by the result itself.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const SHA = '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
await mintSuiteTokens(nx, 'local-proof');
let n = 0, f = 0;
const check = (name, ok, detail = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const j = (r) => JSON.stringify(r?.json ?? r?.text ?? null).slice(0, 300);

const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `proof-${crypto.randomBytes(3).toString('hex')}` });
if (org.status !== 201) { console.error('org create failed', org.status, org.text.slice(0, 200)); process.exit(1); }
const orgToken = org.json.dev_token;
const call = (method, path, body) => nx.orgCall(orgToken, method, path, body);

const man = JSON.parse(fs.readFileSync(new URL('../fixtures/capability/word_tools.json', import.meta.url), 'utf8'));
const proj = await call('POST', '/v1/projects', { name: 'local-proof', source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: SHA } });
const an = await call('POST', `/v1/projects/${proj.json.id}/analyze`, { manifest: man, visibility: 'private' });
const cap = (an.json?.capabilities ?? []).find((c) => c.key === 'text.word_count');
check('LP-1 the built-in word-count capability is registered', an.status === 201 && !!cap, j(an));
if (!cap) process.exit(1);

const before = await call('GET', `/v1/capabilities/${cap.id}`);
check('LP-2 it starts at claimed and is not runnable',
  before.json?.evidence_level === 'claimed' && before.json?.runnable === false, j(before));

const proof = await call('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/local-proof`,
  { script_path: 'scripts/goal.sh', input: { text: 'the quick brown fox' } });
check('LP-3 the handler really ran here: 201 with level locally_proved and a stored execution',
  proof.status === 201 && proof.json?.level === 'locally_proved' && !!proof.json?.execution_id, j(proof));
check('LP-4 the stored proof names the script, the core version and the time',
  proof.json?.details?.script_path === 'scripts/goal.sh' && !!proof.json?.details?.core_version && !!proof.json?.details?.proved_at,
  j(proof.json?.details));

const after = await call('GET', `/v1/capabilities/${cap.id}`);
check('LP-5 the level moved to locally_proved', after.json?.evidence_level === 'locally_proved', j(after));
check('LP-6 `runnable` is STILL false: this level is not executed evidence',
  after.json?.runnable === false && after.json?.locally_proved === true, j({ runnable: after.json?.runnable, locally_proved: after.json?.locally_proved }));

// A handler that is not built in cannot be proved this way: the level must never cover third-party code.
const cmdCap = (an.json?.capabilities ?? []).find((c) => c.key === 'video.thumbnail');
if (cmdCap) {
  const refused = await call('POST', `/v1/sandbox/capabilities/${cmdCap.id}/evidence/local-proof`,
    { script_path: 'scripts/goal.sh', input: {} });
  check('LP-7 a command capability cannot be locally proved (nothing third-party runs here)',
    refused.status === 422 && refused.json?.code === 'NOT_A_LOCAL_HANDLER', j(refused));
} else {
  check('LP-7 a command capability cannot be locally proved (nothing third-party runs here)', false, 'fixture has no command capability');
}

// The proof must come from a script under scripts/, not from a caller's say-so alone.
const noScript = await call('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/local-proof`, { input: { text: 'x' } });
check('LP-8 a proof without script_path is refused', noScript.status === 422 && noScript.json?.code === 'SCRIPT_PATH_REQUIRED', j(noScript));

const ran = await call('POST', `/v1/capabilities/${cap.id}/executions`, { input: { text: 'the quick brown fox' }, timeout_seconds: 30 });
check('LP-9 the capability answers on this machine: words >= 1',
  ran.status === 201 && ran.json?.status === 'succeeded' && Number(ran.json?.result?.words) >= 1, j(ran));

// Negative control: one character, zero words. Without it, "words >= 1" would not prove the result is real.
const ctrl = await call('POST', `/v1/capabilities/${cap.id}/executions`, { input: { text: ' ' }, timeout_seconds: 30 });
check('LP-10 negative control: a one-character input finishes with words == 0',
  ctrl.status === 201 && ctrl.json?.status === 'succeeded' && Number(ctrl.json?.result?.words) === 0, j(ctrl));

console.log(`RESULT ${n - f}/${n} checks passed, ${f} failed`);
process.exit(f === 0 ? 0 : 1);
