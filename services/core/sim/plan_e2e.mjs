// NEXUS plan E2E (ADR-035): one task over several capabilities, against a live core.
// Registers two local fixtures (chain.upper -> chain.count, and the word fixture whose EU-region capability this
// build cannot run), boots the job surface, and drives it:
//   - a two-step plan runs and the second step receives the first step's output;
//   - a plan that cannot validate is refused before any execution exists;
//   - a producer the core refuses aborts its dependent with the producer's own code.
// Nothing is mocked beyond the core's own mock runtime; no project code runs.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const PORT = Number(process.env.NEXUS_JOBS_PORT || 18092);
const JOBS = `http://127.0.0.1:${PORT}`;
const TOKEN = `plans-${crypto.randomBytes(8).toString('hex')}`;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'plan-e2e');
let n = 0, f = 0;
const check = (name, ok, detail = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 500)}`); };
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 400);

const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `plans-${crypto.randomBytes(3).toString('hex')}` });
if (org.status !== 201) { console.error('org create failed', org.status, org.text.slice(0, 200)); process.exit(1); }
const orgToken = org.json.dev_token;
const orgCall = (method, path, body) => nx.orgCall(orgToken, method, path, body);

const register = async (fixture, name, sha) => {
  const man = JSON.parse(fs.readFileSync(new URL(`../fixtures/capability/${fixture}`, import.meta.url), 'utf8'));
  const proj = await orgCall('POST', '/v1/projects', { name, source: { kind: 'local_fixture', fixture, commit_sha: sha } });
  if (proj.status !== 201) return { status: proj.status, text: proj.text };
  return orgCall('POST', `/v1/projects/${proj.json.id}/analyze`, { manifest: man, visibility: 'private' });
};
const chain = await register('chain_tools.json', 'chain-tools', '9b1e4c7a2d5f80316274859a0c3e6b9d8f7a6c51');
check('chain fixture registered', chain.status === 201 && (chain.json?.capabilities?.length ?? 0) === 2, j(chain));
const words = await register('word_tools.json', 'word-tools', '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123');
check('word fixture registered', words.status === 201 && (words.json?.capabilities?.length ?? 0) >= 3, j(words));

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

// --- a two-step plan: the second step receives the first step's output
const twoStep = [
  { id: 'up', capability: 'chain.upper', input: { text: { $ref: '$task.text' } } },
  { id: 'count', capability: 'chain.count', input: { text: { $ref: 'up.text' } } },
];
const run1 = await api('POST', '/v1/jobs', { goal: 'uppercase this text then count its words', plan: twoStep, input: { text: 'hello world' } });
check('a two-step plan runs to one finished job',
  run1.status === 201 && run1.json.status === 'succeeded', j(run1));
check('the second step received the first step output, not the original input',
  run1.json.steps?.[1]?.input_resolved?.text === 'HELLO WORLD', j(run1));
check('the job result is the last step result', run1.json.result?.words === 2, j(run1));
check('every step kept its own execution and status',
  run1.json.steps?.length === 2 && run1.json.steps.every((s) => s.status === 'succeeded' && s.execution_id), j(run1));
check('the job summary says how many steps finished', /2\/2 steps finished/.test(String(run1.json.summary)), j(run1));
// Freshly analysed fixtures sit at "claimed": the plan still runs (the core decides) and the job says so.
check('steps below executed evidence run and are reported as a warning on the job',
  Array.isArray(run1.json.warnings) && run1.json.warnings.length >= 1 && /evidence level/.test(run1.json.warnings.join(' ')), j(run1));

// --- validation happens before anything runs
const badPlan = [
  { id: 'a', capability: 'chain.upper', input: { text: { $ref: '$task.text' } } },
  { id: 'b', capability: 'nope.not_a_capability', input: { text: { $ref: 'a.text' } } },
];
const before = (await api('GET', '/v1/jobs?limit=100')).json.jobs.length;
const refused = await api('POST', '/v1/jobs', { goal: 'broken plan', plan: badPlan, input: { text: 'x' } });
const after = (await api('GET', '/v1/jobs?limit=100')).json.jobs.length;
check('a plan naming an unknown capability is refused with every problem listed',
  refused.status === 422 && refused.json?.code === 'PLAN_INVALID' && (refused.json.errors?.length ?? 0) >= 1, j(refused));
check('a refused plan creates no job and no execution', before === after, `${before} -> ${after}`);

const badRef = await api('POST', '/v1/jobs', {
  goal: 'bad ref',
  plan: [
    { id: 'up', capability: 'chain.upper', input: { text: { $ref: '$task.text' } } },
    { id: 'count', capability: 'chain.count', input: { text: { $ref: 'up.missing_field' } } },
  ],
  input: { text: 'x' },
});
check('a reference to a field the producer does not declare is refused',
  badRef.status === 422 && badRef.json?.code === 'PLAN_INVALID' && /does not declare/.test(JSON.stringify(badRef.json.errors)), j(badRef));

// --- a producer the core refuses aborts its dependent, and keeps its own code
const euPlan = [
  { id: 'eu', capability: 'text.uppercase_eu', input: { text: { $ref: '$task.text' } } },
  { id: 'count', capability: 'chain.count', input: { text: { $ref: 'eu.text' } } },
];
const eu = await api('POST', '/v1/jobs', { goal: 'uppercase in the eu then count', plan: euPlan, input: { text: 'quiet' } });
check('a producer the core refuses makes the job failed, naming that step',
  eu.json?.status === 'failed' && eu.json.error?.step === 'eu', j(eu));
check('the dependent step is skipped, not run on a missing value',
  eu.json.steps?.[1]?.status === 'skipped' && eu.json.steps[1].error?.code === 'DEPENDENCY_FAILED', j(eu));

// --- composition: a goal and no plan; the surface builds the chain itself (ADR-035 §5)
const composed = await api('POST', '/v1/jobs', { goal: 'count the words in this text', plan: 'auto', input: { text: 'one two three' } });
check('a goal with plan:auto is composed into a plan and runs to one finished job',
  composed.status === 201 && composed.json.status === 'succeeded', j(composed));
// The catalogue here is the live one, which holds every fixture the earlier suites registered: the check is that a
// composition was made and recorded, not which capability won the goal.
check('the composed plan and the reason it was built are recorded on the job',
  composed.json.composed === true && composed.json.composition?.depth === 1
  && Array.isArray(composed.json.composition?.chain) && composed.json.composition.chain.length === 1
  && typeof composed.json.composition?.reason === 'string', j(composed));
check('the composed job returns the answer, not the working', composed.json.result?.words === 3, j(composed));

const unfed = await api('POST', '/v1/jobs', { goal: 'uppercase the text', plan: 'auto' });
check('a goal whose best match nothing in the catalogue can feed is refused as NO_CHAIN, not substituted',
  unfed.status === 422 && unfed.json?.code === 'NO_CHAIN' && typeof unfed.json.message === 'string', j(unfed));

const noRoute = await api('POST', '/v1/jobs', { goal: 'book me a flight to cairo', plan: 'auto', input: { text: 'x' } });
check('a goal nothing in the catalogue matches is refused with the reason',
  noRoute.status === 422 && noRoute.json?.code === 'GOAL_NOT_ROUTABLE' && typeof noRoute.json.message === 'string', j(noRoute));

const autoNeedsGoal = await api('POST', '/v1/jobs', { plan: 'auto', input: { text: 'x' } });
check('plan:auto without a goal is a 400', autoNeedsGoal.status === 400 && autoNeedsGoal.json?.code === 'BAD_FIELD', j(autoNeedsGoal));

check('the refusals created no job record', [unfed, noRoute, autoNeedsGoal].every((r) => !r.json?.job_id && !r.json?.status),
  [unfed, noRoute, autoNeedsGoal].map(j).join(' | '));

stop();
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f === 0 ? 0 : 1);
