// Goal -> plan -> real tool -> result -> record, in ONE run (2026-12-07).
//
// Until now the two halves were proven apart: goal routing ran the core's mock runtime, and the real dispatch
// path (runner-evidence) was invoked directly against the core, never through the job surface. This closes the
// join: a goal in human words goes to the job surface, the surface routes it with no capability named, the
// chosen capability dispatches capability-dispatch.yml for real, the runner builds and runs ripgrep in the
// NEXUS sandbox, and the core reads the result from that run's log itself. The job record must end `succeeded`
// with the provider's run id on it and a real match count - not "succeeded" with nothing behind it.
//
// Env: NEXUS_BASE, NEXUS_ROOT_TOKEN, NEXUS_RUN_URL, NEXUS_RESULT_FILE, NEXUS_MANIFEST, NEXUS_RUNNER_PRIV_JWK,
//      NEXUS_JOBS_PORT (default 18092).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const PORT = Number(process.env.NEXUS_JOBS_PORT || 18092);
const JOBS = `http://127.0.0.1:${PORT}`;
const TOKEN = `g2r-${crypto.randomBytes(8).toString('hex')}`;
const SHA = '4649aa9700619f94cf9c66876e9549d83420e16c';
const RUN_URL = process.env.NEXUS_RUN_URL;
const privJwk = JSON.parse(process.env.NEXUS_RUNNER_PRIV_JWK);
const PATTERN = process.env.NEXUS_GOAL_PATTERN || 'hello';

// The goal a person would type. It names no capability key: no "text.search", no dot-key of any kind. If the
// router needs the key to work, that is the defect this run exists to expose.
const GOAL = `search the sandbox corpus for ${PATTERN}`;

const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
await mintSuiteTokens(nx, 'goal-to-real-run');
let n = 0, f = 0;
const check = (id, name, ok, detail = '') => {
  n++; if (!ok) f++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 500)}`);
};
const j = (r) => (JSON.stringify(r?.json ?? r?.text ?? r ?? null) ?? 'null').slice(0, 500);
const canon = (v) => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x);
const sign = (msg) => crypto.sign(null, Buffer.from(canon(msg)), crypto.createPrivateKey({ key: privJwk, format: 'jwk' })).toString('base64url');

// ---------------------------------------------------------------- core side: a capability that really ran
const adapter = await nx.adminCall('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'github_actions' });
check('G2R-1', 'github_actions approved as an isolated adapter', adapter.status === 201, j(adapter));

const o = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `g2r-${Date.now()}` });
if (o.status !== 201) { console.error('org create failed', o.status, o.text.slice(0, 300)); process.exit(1); }
const orgToken = o.json.dev_token;

const p = await nx.orgCall(orgToken, 'POST', '/v1/projects/github', {
  provider: 'github', visibility: 'public', owner: 'BurntSushi', repository: 'ripgrep', branch: SHA, name: 'ripgrep-pinned',
});
check('G2R-2', 'ripgrep registered through the live GitHub API at the pinned SHA', p.status === 201 && p.json.version?.commit_sha === SHA, j(p));
if (p.status !== 201) process.exit(1);

const manifest = JSON.parse(fs.readFileSync(process.env.NEXUS_MANIFEST, 'utf8'));
const an = await nx.orgCall(orgToken, 'POST', `/v1/projects/${p.json.project.id}/analyze`, { manifest });
const cap = an.json?.capabilities?.find((c) => c.key === 'text.search');
check('G2R-3', 'the in-repo manifest yields text.search', an.status === 201 && !!cap, j(an));
if (!cap) process.exit(1);

const resFile = fs.readFileSync(process.env.NEXUS_RESULT_FILE);
const resJson = JSON.parse(resFile.toString());
const envelope = {
  artifact_sha256: crypto.createHash('sha256').update(resFile).digest('hex'),
  capability_id: cap.id,
  details: { pattern: resJson.pattern, image: resJson.image, exits: resJson.runs?.map((r) => r.exit) },
  level: 'executed',
  pinned_commit_sha: SHA,
  run_url: RUN_URL,
};
const imp = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/import`, { ...envelope, signature: sign(envelope) });
check('G2R-4', 'signed executed evidence imported (the capability may now dispatch)', imp.status === 201 && imp.json?.level === 'executed', j(imp));
const after = await nx.orgCall(orgToken, 'GET', `/v1/capabilities/${cap.id}`);
check('G2R-5', 'capability is executed and dispatchable in this build', after.json?.evidence_level === 'executed' && after.json?.dispatchable === true, j(after));

// ---------------------------------------------------------------- the surface: a goal in, a real run out
const server = spawn(process.execPath, [new URL('../../gateway/server.mjs', import.meta.url).pathname], {
  env: {
    ...process.env, NEXUS_BASE: BASE, NEXUS_JOBS_PORT: String(PORT), NEXUS_JOBS_TOKEN: TOKEN,
    NEXUS_CORE_TOKEN: process.env.NEXUS_ROOT_TOKEN, NEXUS_JOBS_ORG_TOKEN: orgToken,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });
const stop = () => { try { server.kill('SIGTERM'); } catch { /* already gone */ } };
process.on('exit', stop);
let up = false;
for (let i = 0; i < 80 && !up; i++) {
  try { up = (await fetch(`${JOBS}/v1/health`)).ok; } catch { /* not yet */ }
  if (!up) await new Promise((r) => setTimeout(r, 250));
}
if (!up) { console.error('job surface did not start\n' + serverLog.slice(0, 800)); process.exit(1); }
check('G2R-6', 'the job surface is up against the live core', true);

const api = async (method, path, body) => {
  const r = await fetch(`${JOBS}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { status: r.status, json, text };
};

console.log(`GOAL ${JSON.stringify(GOAL)}`);
// The capability's own policy caps this at 1200 s (TIMEOUT_ABOVE_POLICY, 400). The dispatch rebuilds ripgrep on a
// fresh runner, so ask for the whole budget the policy allows rather than a number above it.
const started = await api('POST', '/v1/jobs', { goal: GOAL, input: { pattern: PATTERN }, timeout_seconds: 1200 });
if (started.status !== 201 && started.status !== 202) {
  console.error('job refused', started.status, started.text.slice(0, 500));
  process.exit(1);
}

// The dispatch rebuilds ripgrep on a fresh runner (~8-12 min), so the surface may hand back 202 "running".
// Poll the job record itself; the record is the thing under test.
let job = started.json;
const deadline = Date.now() + 30 * 60 * 1000;
while (job?.status === 'running' && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 15000));
  const got = await api('GET', `/v1/jobs/${job.job_id}`);
  if (got.status === 200) job = got.json;
}

console.log('JOB ' + JSON.stringify(job));
const providerId = String(job?.provider_execution_id ?? '');
const runUrl = `https://github.com/Ansygroup/nexus/actions/runs/${providerId}`;

check('G2R-7', 'the goal routed with no capability named (source=goal, chosen=text.search)',
  job?.routing?.source === 'goal' && job?.routing?.chosen === 'text.search', j(job?.routing));
check('G2R-8', 'the job finished succeeded', job?.status === 'succeeded', j(job));
check('G2R-9', 'the record carries a real GitHub Actions run id (numeric, not a mock id)',
  /^\d+$/.test(providerId) && Number(providerId) > 0, `provider_execution_id=${providerId}`);
check('G2R-10', 'the result came from that run: sandbox.run_url ends with the provider run id',
  String(job?.result?.sandbox?.run_url ?? '').endsWith(`/actions/runs/${providerId}`), j(job?.result?.sandbox));
check('G2R-11', 'the result is real work, not an empty success: match_count >= 1 at the pinned sha',
  Number(job?.result?.match_count) >= 1 && job?.result?.commit_sha === SHA
  && String(job?.result?.version ?? '').startsWith('ripgrep 14.1.1'), j(job?.result));

console.log(`RUN_URL ${runUrl}`);
console.log(`RESULT ${n - f}/${n} checks passed, ${f} failed`);
process.exit(f === 0 ? 0 : 1);
