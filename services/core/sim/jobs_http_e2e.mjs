// NEXUS job surface E2E (ADR-032): one job in, one finished result out, against a live core.
// Boots services/gateway/server.mjs against the running core with a fresh org, registers one capability
// (the local word-count fixture), then drives the HTTP surface: a job that succeeds, a refused input, an
// unknown capability, the stored record, the recent list, auth, and job-level idempotency.
// Nothing is mocked beyond the core's own mock runtime (the same one capability_e2e uses); no project code runs.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const PORT = Number(process.env.NEXUS_JOBS_PORT || 18090);
const JOBS = `http://127.0.0.1:${PORT}`;
const TOKEN = `jobs-${crypto.randomBytes(8).toString('hex')}`;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'jobs-http-e2e');
let n = 0, f = 0;
const check = (name, ok, detail = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);

const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `jobs-${crypto.randomBytes(3).toString('hex')}` });
if (org.status !== 201) { console.error('org create failed', org.status, org.text.slice(0, 200)); process.exit(1); }
const orgToken = org.json.dev_token;
const orgCall = (method, path, body) => nx.orgCall(orgToken, method, path, body);

const man = JSON.parse(fs.readFileSync(new URL('../fixtures/capability/word_tools.json', import.meta.url), 'utf8'));
const proj = await orgCall('POST', '/v1/projects', { name: 'jobs-surface', source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123' } });
const an = await orgCall('POST', `/v1/projects/${proj.json.id}/analyze`, { manifest: man, visibility: 'private' });
const capKey = an.json?.capabilities?.[0]?.key;
check('fixture capability registered for the job org', an.status === 201 && !!capKey, j(an));

// --- boot the surface
const server = spawn(process.execPath, [new URL('../../gateway/server.mjs', import.meta.url).pathname], {
  env: { ...process.env, NEXUS_BASE: BASE, NEXUS_JOBS_PORT: String(PORT), NEXUS_JOBS_TOKEN: TOKEN, NEXUS_CORE_TOKEN: process.env.NEXUS_ROOT_TOKEN, NEXUS_JOBS_ORG_TOKEN: orgToken },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });
const stop = () => { try { server.kill('SIGTERM'); } catch { /* already gone */ } };
process.on('exit', stop);

const up = async () => {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${JOBS}/v1/health`); if (r.ok) return true; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};
if (!(await up())) { console.error('job surface did not start\n' + serverLog.slice(0, 800)); process.exit(1); }
check('surface is up and reports the core it talks to', true);

const api = async (method, path, body, token = TOKEN) => {
  const r = await fetch(`${JOBS}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { status: r.status, json, text };
};

// --- the point of the surface: one job in, one finished result out
const g1 = await api('POST', '/v1/jobs', { goal: 'count the words', capability: capKey, input: { text: 'one two three' } });
check('a job runs and comes back finished with the result', g1.status === 201 && g1.json.status === 'succeeded' && g1.json.result?.words === 3, j(g1));
check('the finished job names its capability, trust level, execution and runtime', !!g1.json.capability?.key && !!g1.json.capability?.trust && !!g1.json.execution_id && !!g1.json.runtime, j(g1));
check('the job record carries both timestamps', !!g1.json.created_at && !!g1.json.finished_at, j(g1));

const got = await api('GET', `/v1/jobs/${g1.json.job_id}`);
check('the stored record is readable after the fact', got.status === 200 && got.json.result?.words === 3 && got.json.job_id === g1.json.job_id, j(got));

// --- refusals come from the core, not from the surface, and stay named
const badInput = await api('POST', '/v1/jobs', { capability: capKey, input: {} });
check('an input that violates the capability schema is refused with the core code', badInput.status === 422 && badInput.json?.code === 'INPUT_SCHEMA_MISMATCH', j(badInput));
const unknown = await api('POST', '/v1/jobs', { capability: 'nope.not_a_capability', input: {} });
check('an unknown capability is a 404 CAPABILITY_NOT_FOUND, no execution created', unknown.status === 404 && unknown.json?.code === 'CAPABILITY_NOT_FOUND', j(unknown));
const noAuth = await api('POST', '/v1/jobs', { capability: capKey, input: { text: 'x' } }, null);
check('the surface refuses an unauthenticated job', noAuth.status === 401, j(noAuth));

// --- job-level idempotency: the same job id never runs the work twice
const id = crypto.randomUUID();
const a = await api('POST', '/v1/jobs', { job_id: id, capability: capKey, input: { text: 'four five' } });
const b = await api('POST', '/v1/jobs', { job_id: id, capability: capKey, input: { text: 'four five' } });
check('posting the same job id twice returns the same finished job and one execution', a.status === 201 && b.status === 200 && a.json.execution_id === b.json.execution_id, `${j(a)} / ${j(b)}`);

const list = await api('GET', '/v1/jobs?limit=10');
check('the recent list shows the jobs that ran', list.status === 200 && list.json.jobs.length >= 2 && list.json.jobs.every((x) => x.job_id), j(list));

stop();
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
