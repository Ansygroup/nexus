// The 500-task pilot: N full lifecycles (real server + Postgres, fixture site, no mocks)
// with bounded in-flight concurrency. Asserts the platform's invariants at scale:
// every task SETTLED exactly once, exact money movement (client spent N*3cr, workers
// +N*2.85cr, fees +N*0.15cr), balanced ledger, no 5xx, and prints throughput/latency.
// Env: NEXUS_BASE, NEXUS_ROOT_TOKEN, NEXUS_DB_URL, PSQL, PILOT_N (default 500), PILOT_CONCURRENCY (default 20).
// Rate limits are expected to be lifted by the runner (NEXUS_RL_WRITES=100000); T-RL-1 covers limiting itself.
import { execFileSync } from 'node:child_process';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';
import { A, B, C, MUSE, CAPABILITY, startFixtureSite } from './agents.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const N = Number(process.env.PILOT_N || 500);
const CONC = Number(process.env.PILOT_CONCURRENCY || 20);
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'pilot-500');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const C1 = 1_000_000;
const bal = async (token, w) => (await nx.orgCall(token, 'GET', `/v1/wallets/${w}`)).json?.balance?.amount_micro;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function org(name, mint) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available };
  // Mints are capped at 1000cr per call (BAD_AMOUNT 1..1e9): chunk, and fail fast on a refused mint
  // (silently ignoring it turned a clear 400 into N confusing BUDGET_EXCEEDEDs - the first pilot run).
  for (let left = mint; left > 0; left -= 1_000_000_000) {
    const m = await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: Math.min(left, 1_000_000_000) });
    if (m.status !== 201) throw new Error(`mint refused (${m.status}): ${m.text}`);
  }
  return o;
}
async function agent(o, handle, name) {
  const { SandboxAgent } = await import('./nexus_client.mjs');
  const a = new SandboxAgent(nx, handle, name);
  const r = await a.register(o.id, o.token);
  if (r.status !== 201) throw new Error(`register ${handle}: ${r.text}`);
  const v = await a.verifyEndpoint();
  if (v.status !== 200) throw new Error(`verify ${handle}: ${v.text}`);
  return a;
}
async function worker(o, handle, price) {
  const w = await agent(o, handle, `Pilot worker ${handle}`);
  const cap = await w.call('POST', `/v1/agents/${w.id}/capabilities`, { key: CAPABILITY, description: 'pilot capability', input_schema: { type: 'object', required: ['target_url'] }, output_schema: { type: 'object', required: ['performance', 'seo'] }, verifier_kind: 'agent' });
  await w.call('POST', '/v1/offers', { capability_id: cap.json.id, pricing_model: 'per_task', price: { currency: 'NXC_SANDBOX', amount_micro: price } });
  return w;
}

async function toRunning(req, wrk, ver, site) {
  const t = await req.call('POST', '/v1/tasks', A.taskBody(site, {}));
  if (t.status !== 201) return { err: t };
  const q = await wrk.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(wrk, t.json.id));
  if (q.status !== 201) return { err: q };
  const au = await req.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(req, t.json, q.json, ver.id), { ifMatch: q.json.state_version });
  if (au.status !== 200) return { err: au };
  const ac = await wrk.call('POST', `/v1/tasks/${t.json.id}/accept`, B.acceptBody(wrk, au.json.terms_hash), { ifMatch: au.json.state_version });
  if (ac.status !== 200) return { err: ac };
  return { task: t.json };
}
async function deliverAndVerify(wrk, ver, task) {
  const { report, evidence } = await B.analyse(task.request.input.target_url);
  const d = await wrk.call('POST', `/v1/tasks/${task.id}/deliverables`, B.deliverableBody(wrk, 1, report, evidence));
  if (d.status !== 201) return { err: d };
  const full = (await ver.call('GET', `/v1/tasks/${task.id}`)).json.latest_deliverable;
  const { verdict, checks } = await C.check(task, full);
  const v = await ver.call('POST', `/v1/tasks/${task.id}/verifications`, C.body(ver, d.json.deliverable_id, verdict, checks));
  if (v.status !== 201) return { err: v };
  return {};
}
const waitState = async (id, want, ms = 60000) => { const end = Date.now() + ms; let st; while (Date.now() < end) { st = sql(`SELECT state FROM task_requests WHERE id='${id}'`); if (st === want) return st; await sleep(150); } return st; };

const site = await startFixtureSite(39714);
try {
  const mint = N * 5 * C1;
  const oP = await org('Org PILOT', mint);
  const oW = await org('Org PILOT-W', 0);
  const oV = await org('Org PILOT-V', 0);
  await nx.orgCall(oP.token, 'POST', '/v1/policies', { per_task_max: { currency: 'NXC_SANDBOX', amount_micro: 5 * C1 }, daily_max: { currency: 'NXC_SANDBOX', amount_micro: mint }, monthly_max: { currency: 'NXC_SANDBOX', amount_micro: mint } });
  const client = await agent(oP, 'pilot-client', 'Pilot Client');
  const workers = [];
  for (let i = 0; i < 5; i++) workers.push(await worker(oW, `pilot-worker-${i}`, 3 * C1));
  const verifiers = [];
  for (let i = 0; i < 2; i++) verifiers.push(await agent(oV, `pilot-verifier-${i}`, `Pilot Verifier ${i}`));

  const lat = [];
  const errs = [];
  let done = 0;
  const started = Date.now();
  const queue = Array.from({ length: N }, (_, i) => i);
  await Promise.all(Array.from({ length: CONC }, () => (async () => {
    while (queue.length) {
      const i = queue.shift();
      const t0 = Date.now();
      const w = workers[i % workers.length], v = verifiers[i % verifiers.length];
      const r = await toRunning(client, w, v, site.base);
      if (r.err) { errs.push({ i, stage: 'toRunning', text: r.err.text?.slice(0, 120) }); continue; }
      const dv = await deliverAndVerify(w, v, r.task);
      if (dv.err) { errs.push({ i, stage: 'deliver', text: dv.err.text?.slice(0, 120) }); continue; }
      const rv = await nx.adminCall('POST', `/v1/tasks/${r.task.id}/review`, MUSE.reviewBody('approve', 'pilot'));
      if (rv.status !== 201) { errs.push({ i, stage: 'review', text: rv.text?.slice(0, 120) }); continue; }
      const st = await waitState(r.task.id, 'SETTLED');
      if (st !== 'SETTLED') { errs.push({ i, stage: 'settle', text: `stuck at ${st}` }); continue; }
      lat.push(Date.now() - t0);
      if (++done % 50 === 0) console.log(`.. ${done}/${N} settled`);
    }
  })()));
  const secs = (Date.now() - started) / 1000;
  lat.sort((a, b) => a - b);
  const p50 = lat[Math.floor(lat.length * 0.5)], p95 = lat[Math.floor(lat.length * 0.95)];

  check('PILOT-1', `${N} full lifecycles: all settled, zero errors (${secs.toFixed(0)}s, ${(N / secs).toFixed(1)} tasks/s, p50 ${p50}ms, p95 ${p95}ms)`,
    errs.length === 0 && lat.length === N, `errs=${JSON.stringify(errs.slice(0, 3))} settled=${lat.length}/${N}`);

  const doubleSettle = Number(sql("SELECT count(*) FROM (SELECT task_id FROM transactions WHERE kind='settle' GROUP BY 1 HAVING count(*)>1) s"));
  check('PILOT-2', 'every task settled exactly once (no double-settle at scale)', doubleSettle === 0 && lat.length === N, `double=${doubleSettle}`);

  const clientAfter = await bal(oP.token, oP.avail);
  const workerGain = (await bal(oW.token, oW.avail)) - 0;
  const fees = Number(sql("SELECT balance_micro FROM wallet_balances WHERE kind='nexus_fees'"));
  const ledgerSum = Number(sql('SELECT coalesce(sum(amount_micro),0) FROM ledger_entries'));
  check('PILOT-3', `money exact at scale: client ${mint / C1}cr -> ${clientAfter / C1}cr, workers +${workerGain / C1}cr, fees +${fees / C1}cr, ledger sums 0`,
    clientAfter === mint - N * 3 * C1 && workerGain === N * 2_850_000 && fees === N * 150_000 && ledgerSum === 0,
    `client=${clientAfter} workers=${workerGain} fees=${fees} ledger=${ledgerSum}`);

  const health = await nx.raw('GET', '/v1/health');
  check('PILOT-4', 'server healthy after the pilot', health.status === 200, health.text);
} catch (e) {
  check('PILOT-FATAL', `pilot threw: ${e.message}`, false, e.stack?.slice(0, 300));
} finally {
  site.srv.close();
}

const pass = results.filter((r) => r.ok).length;
console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
process.exit(pass === results.length ? 0 : 1);
