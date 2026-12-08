// Goal -> plan -> real tool -> result -> record, in ONE run (2026-12-07).
//
// Until now the two halves were proven apart: goal routing ran the core's mock runtime, and the real dispatch
// path (runner-evidence) was invoked directly against the core, never through the job surface. This closes the
// join: a goal in human words goes to the job surface, the surface routes it with no capability named, the
// chosen capability runs the tool for real, and the core reads the result itself. The job record must end
// `succeeded` with the provider's id on it and a real match count - not "succeeded" with nothing behind it.
//
// Two adapters, one request: NEXUS_EXPECT_ADAPTER=github_actions (default) dispatches a second Actions run;
// NEXUS_EXPECT_ADAPTER=container runs the digest-pinned image in this same job (owner decision 2026-12-07).
// The container path prints TIMINGS: end-to-end, dispatch, container overhead and the tool's own work, which is
// what decides whether the in-job path is the one to build on.
//
// Env: NEXUS_BASE, NEXUS_ROOT_TOKEN, NEXUS_RUN_URL, NEXUS_RESULT_FILE, NEXUS_MANIFEST, NEXUS_RUNNER_PRIV_JWK,
//      NEXUS_JOBS_PORT (default 18092), NEXUS_EXPECT_ADAPTER, NEXUS_GOAL_PATTERN.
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
const ADAPTER = process.env.NEXUS_EXPECT_ADAPTER || 'github_actions';
const IN_JOB = ADAPTER === 'container';
// The container runtime's policy ceiling is 60 s (ADR-021); a dispatched run rebuilds ripgrep, so it asks for
// the whole budget the capability's own policy allows (1200 s).
const TIMEOUT = IN_JOB ? 60 : 1200;
const privJwk = JSON.parse(process.env.NEXUS_RUNNER_PRIV_JWK);
const PATTERN = process.env.NEXUS_GOAL_PATTERN || 'hello';
// A string the corpus cannot contain: the negative control for G2R-11.
const NEG_PATTERN = process.env.NEXUS_NEGATIVE_PATTERN || 'zzz_absent_9f3c1';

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
const adapter = await nx.adminCall('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: ADAPTER });
check('G2R-1', `${ADAPTER} approved as an isolated adapter`, adapter.status === 201, j(adapter));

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
  details: { pattern: resJson.pattern, image: resJson.image, exits: resJson.runs?.map((r) => r.exit), runtime: ADAPTER },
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
console.log(`ADAPTER ${ADAPTER} timeout_seconds=${TIMEOUT}`);
const t0 = Date.now();
const started = await api('POST', '/v1/jobs', { goal: GOAL, input: { pattern: PATTERN }, timeout_seconds: TIMEOUT });
const dispatchMs = Date.now() - t0;
if (started.status !== 201 && started.status !== 202) {
  // The record itself says why: print all of it, plus the execution error when the surface returned one.
  console.error('JOB_START ' + JSON.stringify(started.json));
  console.error('job refused', started.status, started.text);
  process.exit(1);
}

// A dispatched run rebuilds ripgrep on a fresh runner (~8-12 min), so the surface may hand back 202 "running";
// the in-job container answers in seconds. Poll the job record itself; the record is the thing under test.
let job = started.json;
const deadline = Date.now() + 30 * 60 * 1000;
const pollMs = IN_JOB ? 200 : 15000;
let polls = 0;
while (job?.status === 'running' && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, pollMs));
  polls++;
  const got = await api('GET', `/v1/jobs/${job.job_id}`);
  if (got.status === 200) job = got.json;
}
const endToEndMs = Date.now() - t0;

console.log('JOB ' + JSON.stringify(job));
console.log('ROUTING ' + JSON.stringify(job?.routing));
const providerId = String(job?.provider_execution_id ?? '');
const runUrl = IN_JOB ? (process.env.NEXUS_RUN_URL ?? '') : `https://github.com/Ansygroup/nexus/actions/runs/${providerId}`;

check('G2R-7', 'the goal routed with no capability named (source=goal, chosen=text.search)',
  job?.routing?.source === 'goal' && job?.routing?.chosen === 'text.search', j(job?.routing));
check('G2R-8', 'the job finished succeeded', job?.status === 'succeeded', j(job));
check('G2R-9', IN_JOB
  ? 'the record carries a container provider id (docker-<uuid>), not a GitHub Actions run id'
  : 'the record carries a real GitHub Actions run id (numeric, not a mock id)',
  IN_JOB ? /^docker-[0-9a-f-]{36}$/.test(providerId) : (/^\d+$/.test(providerId) && Number(providerId) > 0),
  `provider_execution_id=${providerId}`);
check('G2R-10', IN_JOB
  ? 'the result came from inside the pinned image: the tool timed itself there (tool_ms present)'
  : 'the result came from that run: sandbox.run_url ends with the provider run id',
  IN_JOB ? Number(job?.result?.tool_ms) >= 0 && job?.result?.tool_ms !== undefined
    : String(job?.result?.sandbox?.run_url ?? '').endsWith(`/actions/runs/${providerId}`),
  j(IN_JOB ? { tool_ms: job?.result?.tool_ms, total_ms: job?.result?.total_ms } : job?.result?.sandbox));
check('G2R-11', 'the result is real work, not an empty success: match_count >= 1 at the pinned sha',
  Number(job?.result?.match_count) >= 1 && job?.result?.commit_sha === SHA
  && String(job?.result?.version ?? '').startsWith('ripgrep 14.1.1'), j(job?.result));
// The goal router picks the capability; the runtime router picks the profile, and that decision is on the
// execution record (`routing` = Decision::to_json). Read it there: the job record's routing is the goal's.
// The core reads it with the caller's own scope: try the root token, then the org token, and say which answered.
let exec = { status: 0, json: null, text: 'no execution id' };
if (job?.execution_id) {
  exec = await nx.adminCall('GET', `/v1/executions/${job.execution_id}`);
  if (exec.status !== 200) exec = await nx.orgCall(orgToken, 'GET', `/v1/executions/${job.execution_id}`);
}
const execRouting = exec.json?.routing;
console.log(`EXECUTION_ROUTING status=${exec.status} ` + JSON.stringify(execRouting ?? exec.text?.slice(0, 300)));
const EXPECT_PROFILE = process.env.NEXUS_EXPECT_PROFILE || (IN_JOB ? 'container-eu' : 'gha-standard');
check('G2R-12', `the runtime router chose ${EXPECT_PROFILE} (the manifest's first kind that is enabled here)`,
  execRouting?.chosen?.profile === EXPECT_PROFILE && execRouting?.chosen?.adapter === ADAPTER,
  j({ runtime: job?.runtime, execution_routing: execRouting }));

// Negative control, same run, same surface: an absent pattern must come back match_count 0 - exactly what would
// turn G2R-11 red. Without it, "match_count >= 1" says nothing about the wiring being real.
const negT0 = Date.now();
const negStarted = await api('POST', '/v1/jobs', {
  goal: `search the sandbox corpus for ${NEG_PATTERN}`, input: { pattern: NEG_PATTERN }, timeout_seconds: TIMEOUT,
});
let negJob = negStarted.json;
const negDeadline = Date.now() + 5 * 60 * 1000;
while (negJob?.status === 'running' && Date.now() < negDeadline) {
  await new Promise((r) => setTimeout(r, pollMs));
  const got = await api('GET', `/v1/jobs/${negJob.job_id}`);
  if (got.status === 200) negJob = got.json;
}
console.log('NEGATIVE_CONTROL ' + JSON.stringify({ status: negJob?.status, pattern: negJob?.result?.pattern, match_count: negJob?.result?.match_count, ms: Date.now() - negT0 }));
check('G2R-13', 'negative control: an absent pattern finishes with match_count 0, so G2R-11 can fail',
  negJob?.status === 'succeeded' && Number(negJob?.result?.match_count) === 0 && negJob?.result?.pattern === NEG_PATTERN, j(negJob?.result));

// The four numbers. end_to_end = the whole job request; dispatch = POST -> the surface accepting it;
// tool_ms = ripgrep itself, measured inside the container; overhead = everything else in the run.
// What each number is: end_to_end = POST -> terminal record; dispatch = POST -> the surface answering (it
// answers only when the job is already terminal for a run this short, so the two can be equal);
// program_ms = the tool program inside the container (result.total_ms); tool_ms = ripgrep itself;
// overhead = everything that is neither (docker start, staging, schema gate, HTTP).
const toolMs = Number(job?.result?.tool_ms ?? 0);
const programMs = Number(job?.result?.total_ms ?? 0);

// The split of the overhead, from numbers that are already recorded - no new instrumentation:
//   dispatch_ms      = the whole POST to the job surface (gateway + core + the adapter's run, since the surface
//                      answers only when the run is terminal for a job this short)
//   container_ms     = the container adapter's own clock for that run (`usage.duration_ms`): docker start plus
//                      the program inside it
//   core_gateway_ms  = dispatch_ms - container_ms: routing, the execution row, audit, outbox, HTTP
// A split that does not add up is not evidence, so G2R-14 checks the ordering instead of trusting it.
const containerMs = Number(exec.json?.usage?.duration_ms ?? NaN);
const coreGatewayMs = Number.isFinite(containerMs) ? dispatchMs - containerMs : null;
// The core's own split of `container_ms` (NEXUS_RUNNER_TIMINGS=1): prep = validate/slot/workspace quota/staging,
// handoff = thread spawn, child_wall = the whole python3 runner process, post = parse + schema gate + cleanup,
// runner = the runner's own marks passed through. G2R-15 checks the containment rather than trusting the parts.
const coreTimings = exec.json?.usage?.extra?.timings ?? null;
if (coreTimings) console.log('CORE_TIMINGS ' + JSON.stringify(coreTimings));
console.log(`SPLIT dispatch_ms=${dispatchMs} container_ms=${Number.isFinite(containerMs) ? containerMs : 'n/a'} ` +
  `core_gateway_ms=${coreGatewayMs ?? 'n/a'} program_ms=${programMs} tool_ms=${toolMs}`);
if (ADAPTER === 'container' && coreTimings) {
  const parts = ['prep_ms', 'handoff_ms', 'child_wall_ms', 'post_ms'].map((k) => Number(coreTimings[k] ?? NaN));
  const runnerSpan = Number(coreTimings?.runner?.gates_to_exit_ms ?? NaN);
  check('G2R-15', 'the core timings contain the run: the four parts add up to the adapter clock, and the runner span sits inside the child',
    parts.every(Number.isFinite) && Math.abs(parts.reduce((a, b) => a + b, 0) - containerMs) <= 50
      && Number.isFinite(runnerSpan) && runnerSpan <= coreTimings.child_wall_ms,
    `container=${containerMs} parts=${JSON.stringify(coreTimings)}`);
}
if (ADAPTER === 'container') {
  check('G2R-14', 'the split adds up: the container run sits inside the dispatch, and the program inside the container',
    Number.isFinite(containerMs) && containerMs <= dispatchMs && programMs <= containerMs,
    `dispatch=${dispatchMs} container=${containerMs} program=${programMs}`);
}
// The same machine's speed, measured on the thing that actually varies: a DB read through the same core, not a
// memory ping. /v1/health was tried first and rejected - it answered in 0-2 ms on every runner, including the one
// whose request path was 2x slower, so a ratio to it was the absolute number under another name. Twenty round
// trips, p50 and p95, printed so the artifact carries what the ratio was measured against.
const BASELINE_N = 20;
const dbTimes = [];
for (let i = 0; i < BASELINE_N && job?.job_id; i++) {
  const b0 = Date.now();
  const r = await api('GET', `/v1/jobs/${job.job_id}`);
  if (r.status === 200) dbTimes.push(Date.now() - b0);   // a failed sample is not a time
}
dbTimes.sort((a, b) => a - b);
const pct = (q) => (dbTimes.length ? dbTimes[Math.min(dbTimes.length - 1, Math.floor(q * dbTimes.length))] : NaN);
const baselineP50 = pct(0.5);
const baselineP95 = pct(0.95);
console.log(`BASELINE db_read_p50_ms=${baselineP50} p95_ms=${baselineP95} n=${dbTimes.length} min=${dbTimes[0]} max=${dbTimes[dbTimes.length - 1]}`);

// G2R-16: the request path is guarded on ABSOLUTE ceilings derived from a checked-in distribution, because the
// two normalisations that were tried - /v1/health and a single-row DB read - both answered in ~1 ms on every
// runner, including the ones whose request path was 2x slower (2026-12-08). The variance is not in a small
// operation, so there is nothing cheap to normalise against. What does the work: the MEDIAN OF THREE samples in
// this job (a transient spike falls out on its own: [551,551,1050] -> 551; a slow machine does not:
// [1063,1059,1171] -> 1063), ceilings read from docs/phase2/request-path-baseline.json, and one automatic
// re-dispatch at the workflow level, so a compressed machine costs a re-run instead of a widened ceiling.
// NEXUS_GUARD_CEILING_SCALE shrinks the ceilings so the guard can be shown failing on purpose.
const BASELINE_FILE = process.env.NEXUS_BASELINE_FILE
  || new URL('../../../docs/phase2/request-path-baseline.json', import.meta.url).pathname;
const GUARD_SAMPLES = process.env.NEXUS_GUARD_SAMPLES || '/tmp/nexus-guard-samples.jsonl';
const ARTIFACT_FILE = process.env.NEXUS_ARTIFACT_FILE || '/tmp/request-path-artifact.json';
function coreLogText() {
  for (const p of [process.env.NEXUS_CORE_LOG, '/tmp/nexus-core.log'].filter(Boolean)) {
    try { return fs.readFileSync(p, 'utf8'); } catch { /* try the next path */ }
  }
  return null;
}
function baselineDistribution() {
  try { return JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')); } catch { return null; }
}
if (ADAPTER === 'container') {
  const log = coreLogText();
  const warmed = log !== null && /WARMUP image=\S+ create_ms=\d+ ok=true/.test(log);
  const scale = Number(process.env.NEXUS_GUARD_CEILING_SCALE ?? 1) || 1;
  const dist = baselineDistribution();
  const sample = { dispatch_ms: dispatchMs, container_ms: containerMs, core_gateway_ms: coreGatewayMs, db_read_p50_ms: baselineP50, db_read_p95_ms: baselineP95 };
  const artifact = {
    generated_at: new Date().toISOString(),
    run_url: process.env.NEXUS_RUN_URL || null,
    runner_name: process.env.NEXUS_RUNNER_NAME || null,
    adapter: ADAPTER,
    warmed,
    baseline_distribution: dist,
    ceiling_scale: scale,
    db_read: { p50_ms: baselineP50, p95_ms: baselineP95, n: dbTimes.length },
    samples: null, median_of: null, ceilings: null, verdict: null, reason: null,
  };
  // Kept in the log on purpose: normalisation was tried and withdrawn, and a reader must not think it is active.
  console.log('GUARD ratio_not_guarded reason=normalisation_withdrawn normalised_by=null');
  if (!warmed) {
    artifact.verdict = 'not_measured';
    artifact.reason = log === null ? 'no core log at NEXUS_CORE_LOG or /tmp/nexus-core.log' : 'no WARMUP ok=true line';
    console.log(`GUARD not_measured reason=${artifact.reason}`);
  } else if (dist === null) {
    artifact.verdict = 'not_measured';
    artifact.reason = `no baseline distribution at ${BASELINE_FILE}`;
    console.log(`GUARD not_measured reason=${artifact.reason}`);
  } else {
    try { fs.appendFileSync(GUARD_SAMPLES, JSON.stringify(sample) + '\n'); } catch (e) { console.log('GUARD sample_not_recorded ' + e.message); }
    let rows = [];
    try { rows = fs.readFileSync(GUARD_SAMPLES, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { rows = []; }
    const last = rows.slice(-3);
    // p90 by nearest rank over the raw between-jobs samples in the file, times the file's factor: no ceiling is a
    // constant here, and a moved distribution moves the ceiling without anyone editing the code.
    const p90 = (arr) => { const v = [...arr].map(Number).sort((a, b) => a - b); return v[Math.max(0, Math.ceil(0.9 * v.length) - 1)]; };
    const ceilings = Object.fromEntries(Object.entries(dist.samples).map(([k, arr]) => [k, Math.round(p90(arr) * dist.factor * scale)]));
    artifact.samples = last;
    artifact.median_of = last.length;
    artifact.ceilings = ceilings;
    if (last.length < 3) {
      artifact.verdict = 'not_measured';
      artifact.reason = `need 3 samples in this job, have ${last.length}`;
      console.log(`GUARD not_measured reason=${artifact.reason} ceilings=${JSON.stringify(ceilings)}`);
    } else {
      const median = (k) => { const v = last.map((r) => Number(r[k])).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
      const med = { dispatch_ms: median('dispatch_ms'), container_ms: median('container_ms'), core_gateway_ms: median('core_gateway_ms') };
      const over = Object.entries(ceilings).filter(([k, ceiling]) => !Number.isFinite(med[k]) || med[k] > ceiling);
      artifact.median = med;
      artifact.verdict = over.length === 0 ? 'pass' : 'fail';
      artifact.reason = over.length === 0 ? null : JSON.stringify(over.map(([k, c]) => ({ [k]: med[k], ceiling: c })));
      check('G2R-16', `the request path's median of ${last.length} stays inside the ceilings from ${BASELINE_FILE} (scale=${scale})`,
        over.length === 0,
        `median_of_${last.length}=${JSON.stringify(med)} samples=${JSON.stringify(last)} ceilings=${JSON.stringify(ceilings)} over=${artifact.reason}`);
    }
  }
  try { fs.writeFileSync(ARTIFACT_FILE, JSON.stringify(artifact, null, 2) + '\n'); console.log(`GUARD_ARTIFACT ${ARTIFACT_FILE} verdict=${artifact.verdict}`); } catch (e) { console.log('GUARD artifact_not_written ' + e.message); }
}
console.log(`TIMINGS end_to_end_ms=${endToEndMs} dispatch_ms=${dispatchMs} program_ms=${programMs} tool_ms=${toolMs} overhead_ms=${endToEndMs - programMs} polls=${polls} poll_ms=${pollMs}`);

console.log(`RUN_URL ${runUrl}`);
console.log(`RESULT ${n - f}/${n} checks passed, ${f} failed`);
process.exit(f === 0 ? 0 : 1);
