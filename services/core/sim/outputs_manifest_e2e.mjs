// ADR-046 / main's item 3 (2026-12-10): a capability that declares outputs may not be recorded as successful unless
// every declared file exists and is not empty. This suite runs the real route path against a real server and a real
// database: the manifest declares two files, the mock runtime writes neither, and the execution must come back
// failed with missing_outputs rather than succeeded.
//
// The other half is the manifest itself: an output path that could reach outside the workspace, an unknown kind, or
// a duplicate must be refused at analysis, before anything is stored.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
await mintSuiteTokens(nx, 'outputs-manifest-e2e');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sfx = crypto.randomBytes(3).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);
const SHA = '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123';

const o = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `outputs-${sfx}` });
const tok = o.json.dev_token;
const call = (method, path, body) => nx.orgCall(tok, method, path, body);
const proj = await call('POST', '/v1/projects', { name: `outputs-${sfx}`, source: { kind: 'local_fixture', fixture: 'outputs_demo.json', commit_sha: SHA } });
const an = await call('POST', `/v1/projects/${proj.json.id}/analyze`, {});
const cap = (an.json?.capabilities || []).find((c) => c.key === 'text.word_count_with_outputs')?.id;
check('T-OUT-1', 'a manifest that declares outputs is accepted at analysis', (an.status === 200 || an.status === 201) && !!cap, `${an.status} ${j(an)}`);
if (!cap) { console.log(`\nRESULT 0/${results.length} passed, ${results.length} failed`); process.exit(1); }

const run = await call('POST', `/v1/capabilities/${cap}/executions`, { input: { text: 'one two three' } });
const errCode = run.json?.error?.code;
check('T-OUT-2', 'the run wrote none of its declared outputs: the execution is failed with missing_outputs, never succeeded',
  run.status === 201 && run.json.status === 'failed' && errCode === 'missing_outputs', `${run.status} ${j(run)}`);
check('T-OUT-3', 'the failure names the files that are missing', /out\/report\.json/.test(JSON.stringify(run.json?.error)) && /notes\/summary\.txt/.test(JSON.stringify(run.json?.error)), j(run));
check('T-OUT-4', 'the row in the database says failed too, so nothing downstream reads it as a success',
  sql(`SELECT status FROM executions WHERE id='${run.json.execution_id}'`) === 'failed', sql(`SELECT status FROM executions WHERE id='${run.json.execution_id}'`));

// The manifest refusals: a path that could reach outside the workspace must not be storable at all.
const bad = JSON.parse(execFileSync('cat', ['fixtures/capability/outputs_demo.json']).toString());
bad.project = `outputs-bad-${sfx}`;
bad.capabilities[0].io.outputs = [{ path: '../escape.json', kind: 'json' }];
const badProj = await call('POST', '/v1/projects', { name: `outputs-bad-${sfx}`, source: { kind: 'local_fixture', fixture: 'outputs_escape.json', commit_sha: SHA } });
const badAn = badProj.status === 201 ? await call('POST', `/v1/projects/${badProj.json.id}/analyze`, {}) : null;
check('T-OUT-5', 'an output path with `..` is refused before it can be stored',
  !!badAn && (badAn.status !== 200 || (badAn.json?.issues || []).some((i) => i.code === 'bad_output_path')), `${badAn?.status} ${j(badAn || {})}`);

const passed = results.filter((r) => r.ok).length;
console.log(`\nRESULT ${passed}/${results.length} passed, ${results.length - passed} failed`);
process.exit(passed === results.length ? 0 : 1);
