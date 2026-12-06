// NEXUS goal routing E2E (ADR-033): a task in, the right capability picked, one finished result out.
// Boots services/gateway/server.mjs against the running core with a fresh org, registers the local word
// fixture (word_count, sha256, uppercase_eu), then sends goals with no capability named and checks that
// the surface routes each one, refuses a tie and a miss, and keeps the routing evidence on the record.
// Nothing is mocked beyond the core's own mock runtime (the same one capability_e2e uses); no project code runs.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const PORT = Number(process.env.NEXUS_JOBS_PORT || 18091);
const JOBS = `http://127.0.0.1:${PORT}`;
const TOKEN = `goals-${crypto.randomBytes(8).toString('hex')}`;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'goal-route-e2e');
let n = 0, f = 0;
const check = (name, ok, detail = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);

const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `goals-${crypto.randomBytes(3).toString('hex')}` });
if (org.status !== 201) { console.error('org create failed', org.status, org.text.slice(0, 200)); process.exit(1); }
const orgToken = org.json.dev_token;
const orgCall = (method, path, body) => nx.orgCall(orgToken, method, path, body);

const man = JSON.parse(fs.readFileSync(new URL('../fixtures/capability/word_tools.json', import.meta.url), 'utf8'));
const proj = await orgCall('POST', '/v1/projects', { name: 'goal-routing', source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123' } });
const an = await orgCall('POST', `/v1/projects/${proj.json.id}/analyze`, { manifest: man, visibility: 'private' });
check('fixture capabilities registered for the routing org', an.status === 201 && (an.json?.capabilities?.length ?? 0) >= 3, j(an));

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
check('surface is up', true);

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

// --- the point: a goal, no capability named, a finished result back
const wc = await api('POST', '/v1/jobs', { goal: 'count the words in this text', input: { text: 'one two three' } });
check('a goal with no capability named runs the matching capability and comes back finished',
  wc.status === 201 && wc.json.status === 'succeeded' && wc.json.result?.words === 3, j(wc));
check('the routing is on the record: source, chosen capability, score and matched terms',
  wc.json.routing?.source === 'goal' && wc.json.routing?.chosen === 'text.word_count' && wc.json.routing.score > 0 && wc.json.routing.matched_terms?.length > 0, j(wc));
check('the job carries a readable one-line summary of the finished result',
  typeof wc.json.summary === 'string' && wc.json.summary.includes('text.word_count') && wc.json.summary.includes('words=3'), j(wc));
// A freshly analysed fixture is at "claimed", not "executed": routing still runs it (the core decides what
// runs) and the record says plainly that the result is not evidence-backed.
check('a choice below executed evidence runs and says so on the record',
  wc.json.routing?.evidence_level === 'claimed' && wc.json.routing?.runnable === false
  && typeof wc.json.routing?.warning === 'string' && wc.json.routing.warning.includes('not evidence-backed'), j(wc));

const sha = await api('POST', '/v1/jobs', { goal: 'sha256 digest of the text', input: { text: 'abc' } });
check('a different goal routes to a different capability',
  sha.status === 201 && sha.json.routing?.chosen === 'text.sha256' && String(sha.json.result?.sha256 || '').length === 64, j(sha));

// The EU-region fixture routes correctly but this build has no runtime profile in region "eu", so the core
// refuses the execution. Both halves are checked: the routing is right, and the core's own code comes back
// unchanged instead of being swallowed or dressed up as a result.
const up1 = await api('POST', '/v1/jobs', { goal: 'uppercase the text in the eu region', input: { text: 'quiet' } });
const euRefused = up1.status !== 201 && up1.json?.code === 'RUNTIME_UNAVAILABLE';
check('a third goal routes to the third capability',
  up1.json?.routing?.chosen === 'text.uppercase_eu' && (up1.status === 201 ? up1.json.result?.text === 'QUIET' : euRefused), j(up1));
check('when the core cannot run the routed capability its own code comes back, with the job id',
  up1.status === 201 || (euRefused && typeof up1.json.message === 'string' && 'job_id' in up1.json), j(up1));

// --- refusals: a tie is a tie, a miss is a miss, and neither invents a job
const tie = await api('POST', '/v1/jobs', { goal: 'text', input: { text: 'x' } });
check('a goal that matches several capabilities equally is answered as ambiguous, not guessed',
  tie.status === 409 && tie.json?.code === 'GOAL_AMBIGUOUS' && (tie.json.candidates?.length ?? 0) >= 2, j(tie));
const miss = await api('POST', '/v1/jobs', { goal: 'book me a flight to cairo', input: {} });
check('a goal nothing matches is a 422 GOAL_NOT_ROUTABLE', miss.status === 422 && miss.json?.code === 'GOAL_NOT_ROUTABLE', j(miss));
const neither = await api('POST', '/v1/jobs', { input: {} });
check('neither a goal nor a capability is a 400 BAD_FIELD', neither.status === 400 && neither.json?.code === 'BAD_FIELD', j(neither));

// --- an explicit capability still wins, and says so by carrying no routing
const explicit = await api('POST', '/v1/jobs', { goal: 'hash this text', capability: 'text.word_count', input: { text: 'a b' } });
check('a named capability is used as named, and the record shows no routing',
  explicit.status === 201 && explicit.json.capability?.key === 'text.word_count' && explicit.json.routing === null, j(explicit));

// --- a task that carries a link: the input gate is wired into the surface, and a metadata address never leaves
const meta = await api('POST', '/v1/jobs', { capability: 'text.word_count', goal: 'count the words at http://169.254.169.254/latest/meta-data/', input: {} });
check('a task pointing at the cloud metadata address is refused before any fetch',
  meta.status === 422 && meta.json?.code === 'ADDRESS_BLOCKED', j(meta));
const loop = await api('POST', '/v1/jobs', { capability: 'text.word_count', goal: 'count the words at http://127.0.0.1:8080/admin', input: {} });
check('a task pointing at loopback on another port is refused',
  loop.status === 422 && ['URL_PORT_BLOCKED', 'ADDRESS_BLOCKED', 'HOST_BLOCKED'].includes(loop.json?.code), j(loop));

// --- the evidence survives the request
const stored = await api('GET', `/v1/jobs/${wc.json.job_id}`);
check('the stored record still shows how the capability was chosen',
  stored.status === 200 && stored.json.routing?.chosen === 'text.word_count' && stored.json.summary?.includes('words=3'), j(stored));

stop();
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f === 0 ? 0 : 1);
