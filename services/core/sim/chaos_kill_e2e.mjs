// Chaos for E2E-3: a real SIGKILL, not a forced commit failure.
//
// What is real here: the core binary, PostgreSQL, TCP, and the kill. The sim spawns its own core against the
// suite's Postgres and kills the process with SIGKILL while it is serving. Only the payment provider is a stand-in
// (SimulatedProvider, the same one the M2 worker uses), and that is the one thing this file does not claim.
//
// Case A: the crash lands while escrow is held (task AUTHORIZED, the requester's credits reserved). After the
// restart the ledger must still sum to 0, the hold must be intact, the task must still be AUTHORIZED, and the
// settlement must then run to completion with exactly one posting of each kind.
//
// Case B: the crash lands inside a settlement pass. A partial posting is the worst failure a money system can
// have, so the assertion is binary: for the task, the ledger holds either zero or exactly one complete settle
// posting, the task state agrees with that count, and the ledger sums to 0.
//
// Needs: a fresh database at NEXUS_DB_URL, psql at PSQL, and the built binary at ./target/debug/nexus-core.
//
// Negative control (2026-12-07): the check is only worth its line if it fails when the protection is removed.
// Removing the single transaction around the settle posting (commit the ledger post on its own, then a 60ms
// pause so a SIGKILL can land in the widened window, then finish the state update in a second transaction)
// produced these lines on a real run:
//   FAIL [CHAOS-3.1] ... -> state=VERIFIED settle=1 entries=3 sum=0
//   FAIL [CHAOS-3.2] ... -> state=VERIFIED settle=1 entries=3 sum=0
//   RESULT 6/8 passed, 2 failed
// i.e. a complete settle posting with the task not SETTLED: the half-posted state this file exists to catch.
//
// Which protection we actually depend on (measured 2026-12-07, one removal at a time, a real kill each time):
//   - the settle key `task:<id>:settle` is the primary protection: a retry after a half-posted settle finishes
//     the task without paying again (removing only the transaction still ends at 2.85 -> 8.55);
//   - the deferred `ledger_nonnegative` trigger is the backstop: with the key also gone it blocks the second
//     payment, at the cost of leaving the settlement queued (7/8);
//   - the single transaction is what stops the half-posted state from existing at all.
// Removing any one of the three alone never doubled the money (2.85 -> 8.55 in every run). Removing all three
// did: 2.85 -> 17.10, five postings over three rounds. Do not trade the key for the trigger.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { Nexus, mintSuiteTokens, SandboxAgent, canonical, money } from './nexus_client.mjs';
import { A, B, C, MUSE, CAPABILITY, startFixtureSite } from './agents.mjs';

const BASE = 'http://127.0.0.1:18084';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const C1 = 1_000_000;
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const ledgerSum = () => Number(sql('SELECT coalesce(sum(amount_micro),0) FROM ledger_entries'));
const balOf = (w) => Number(sql(`SELECT coalesce(sum(amount_micro),0) FROM ledger_entries WHERE wallet_id='${w}'`));
const txns = (id, kind) => Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${id}' AND kind='${kind}'`));
const entries = (id, kind) => Number(sql(`SELECT count(*) FROM ledger_entries e JOIN transactions t ON t.id=e.transaction_id WHERE t.task_id='${id}' AND t.kind='${kind}'`));
const stateOf = (id) => sql(`SELECT state FROM task_requests WHERE id='${id}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ROOT = crypto.randomBytes(16).toString('hex');
let core = null;
async function startCore(extra = {}) {
  core = spawn('./target/debug/nexus-core', [], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, NEXUS_BIND: '127.0.0.1:18084', NEXUS_APPLY_MIGRATIONS: '1', NEXUS_ROOT_TOKEN: ROOT, NEXUS_ALLOW_ROOT_TOKEN: '1', NEXUS_SETTLE_INTERVAL_MS: '0', ...extra },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  core.stderr.on('data', (d) => { err += d; });
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${BASE}/v1/health`); if (r.ok) return; } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error('core did not start: ' + err.slice(-800));
}
function kill9() { const pid = core?.pid; if (core && !core.killed) core.kill('SIGKILL'); return pid; }
const nx = new Nexus(BASE, ROOT);

async function org(name, mint = 0, policy) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available, escrow: r.json.wallets.escrow };
  if (mint) await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint });
  if (policy) { const p = await nx.orgCall(o.token, 'POST', '/v1/policies', { per_task_max: money(policy[0]), daily_max: money(policy[1]), monthly_max: money(policy[2]) }); o.policy = p.json?.id; }
  return o;
}
async function agent(o, handle, name) {
  const a = new SandboxAgent(nx, handle, name);
  await a.register(o.id, o.token);
  const v = await a.verifyEndpoint();
  if (v.status !== 200) throw new Error('verify ' + v.text);
  return a;
}
async function worker(o, handle, price) {
  const b = await agent(o, handle, 'Site Analyst ' + handle);
  const cap = await b.call('POST', `/v1/agents/${b.id}/capabilities`, { key: CAPABILITY, description: 'Website analysis of local or owned test sites (performance, SEO basics, accessibility) with evidence', tags: ['web', 'audit'],
    input_schema: { type: 'object', required: ['target_url'] }, output_schema: { type: 'object', required: ['performance', 'seo'] }, verifier_kind: 'agent' });
  await b.call('POST', '/v1/offers', { capability_id: cap.json.id, pricing_model: 'per_task', price: money(price) });
  return b;
}
const runSettlements = () => nx.adminCall('POST', '/v1/sandbox/run-settlements', {});

async function main() {
  const site = await startFixtureSite(Number(process.env.FIXTURE_PORT || 18092));
  const target = site.base + '/';
  await startCore();
  await mintSuiteTokens(nx, 'chaos');
  console.log(`# E2E-3 chaos: real SIGKILL ${new Date().toISOString()} | core ${BASE} | fixture ${site.base}`);

  const oA = await org('Chaos A', 20 * C1, [5 * C1, 20 * C1, 100 * C1]);
  const oB = await org('Chaos B');
  const oC = await org('Chaos C');
  const a = await agent(oA, 'chaos-a', 'Client A');
  const b = await worker(oB, 'chaos-b', 3 * C1);
  const c = await agent(oC, 'chaos-c', 'Verifier C');
  const notAfter = new Date(Date.now() + 3600_000).toISOString();
  const scope = { capabilities: [CAPABILITY], max_amount_micro: 5 * C1 };
  const dsig = a.key.signB64url(canonical({ purpose: 'nexus-delegation', org_id: oA.id, grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter }));
  await nx.orgCall(oA.token, 'POST', '/v1/delegations', { grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter, signature: dsig });

  // ---- Case A: the crash lands while escrow is held ------------------------------------------------
  const t1 = await a.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
  const q1 = await b.call('POST', `/v1/tasks/${t1.json.id}/quotes`, B.quoteBody(b, t1.json.id, 3 * C1));
  const au1 = await a.call('POST', `/v1/tasks/${t1.json.id}/authorize`, A.authorizeBody(a, t1.json, q1.json, c.id), { ifMatch: q1.json.state_version });
  const task1 = t1.json.id;
  const heldBefore = balOf(oA.escrow);
  check('CHAOS-0', 'setup: the task is AUTHORIZED and the escrow holds exactly 3.0 of the requester\'s credits',
    au1.status === 200 && stateOf(task1) === 'AUTHORIZED' && heldBefore === 3 * C1 && ledgerSum() === 0, `state=${stateOf(task1)} escrow=${heldBefore} sum=${ledgerSum()}`);

  const pidA = kill9();
  await sleep(300);
  await startCore();
  check('CHAOS-1', 'after SIGKILL and restart: the ledger still sums to 0, the escrow hold is intact, the task is still AUTHORIZED, and there is still one reserve posting',
    ledgerSum() === 0 && balOf(oA.escrow) === heldBefore && stateOf(task1) === 'AUTHORIZED' && txns(task1, 'reserve') === 1 && entries(task1, 'reserve') === 2,
    `pid=${pidA} sum=${ledgerSum()} escrow=${balOf(oA.escrow)} state=${stateOf(task1)} reserve=${txns(task1, 'reserve')}`);

  // the work continues after the restart, and settles exactly once
  const ac1 = await b.call('POST', `/v1/tasks/${task1}/accept`, B.acceptBody(b, au1.json.terms_hash), { ifMatch: au1.json.state_version });
  const { report, evidence } = await B.analyse(target);
  const d1 = await b.call('POST', `/v1/tasks/${task1}/deliverables`, B.deliverableBody(b, 1, report, evidence));
  const full = (await c.call('GET', `/v1/tasks/${task1}`)).json.latest_deliverable;
  const { verdict, checks } = await C.check(t1.json, full);
  await c.call('POST', `/v1/tasks/${task1}/verifications`, C.body(c, d1.json.deliverable_id, verdict, checks));
  await nx.adminCall('POST', `/v1/tasks/${task1}/review`, MUSE.reviewBody('approve', 'ok'));
  await runSettlements();
  check('CHAOS-2', 'the settlement runs after the restart: the task reaches SETTLED with exactly one settle posting, the escrow is empty again and the ledger still sums to 0',
    ac1.status === 200 && stateOf(task1) === 'SETTLED' && txns(task1, 'settle') === 1 && entries(task1, 'settle') === 3 && balOf(oA.escrow) === 0 && ledgerSum() === 0,
    `accept=${ac1.status} state=${stateOf(task1)} settle=${txns(task1, 'settle')}/${entries(task1, 'settle')} escrow=${balOf(oA.escrow)}`);

  // ---- Case B: the crash lands inside a settlement pass ---------------------------------------------
  const bStart = balOf(oB.avail);
  let worstCase = null;
  for (let round = 1; round <= 3; round++) {
    const t = await a.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
    const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
    const au = await a.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(a, t.json, q.json, c.id), { ifMatch: q.json.state_version });
    const task = t.json.id;
    await b.call('POST', `/v1/tasks/${task}/accept`, B.acceptBody(b, au.json.terms_hash), { ifMatch: au.json.state_version });
    const { report: r2, evidence: e2 } = await B.analyse(target);
    const d = await b.call('POST', `/v1/tasks/${task}/deliverables`, B.deliverableBody(b, 1, r2, e2));
    const f2 = (await c.call('GET', `/v1/tasks/${task}`)).json.latest_deliverable;
    const v2 = await C.check(t.json, f2);
    await c.call('POST', `/v1/tasks/${task}/verifications`, C.body(c, d.json.deliverable_id, v2.verdict, v2.checks));
    await nx.adminCall('POST', `/v1/tasks/${task}/review`, MUSE.reviewBody('approve', 'ok'));

    // fire the settlement pass and kill the process inside it
    const inFlight = runSettlements().catch(() => null);
    await sleep(round === 1 ? 5 : round === 2 ? 30 : 120);
    kill9();
    await inFlight;
    await sleep(200);
    await startCore();

    const settled = txns(task, 'settle');
    const rows = entries(task, 'settle');
    const st = stateOf(task);
    const ok = ledgerSum() === 0 && (settled === 0 || (settled === 1 && rows === 3)) && ((st === 'SETTLED') === (settled === 1)) && (st === 'VERIFIED' || st === 'SETTLED');
    check(`CHAOS-3.${round}`, `kill inside a settlement pass (round ${round}): the ledger holds either zero or one complete settle posting, the task state agrees, and the ledger sums to 0`,
      ok, `state=${st} settle=${settled} entries=${rows} sum=${ledgerSum()}`);
    if (!ok && !worstCase) worstCase = { round, st, settled, rows };
    // let the pass finish so the next round starts clean
    await runSettlements();
    await runSettlements();
  }
  check('CHAOS-4', 'every task settled exactly once across the crashes: the provider gained exactly 3 rounds x 2.85 and the ledger still sums to 0',
    ledgerSum() === 0 && balOf(oB.avail) - bStart === 3 * 2_850_000, `provider ${bStart}->${balOf(oB.avail)} sum=${ledgerSum()} worst=${JSON.stringify(worstCase)}`);

  const audit = await nx.adminCall('GET', '/v1/audit/verify');
  check('CHAOS-5', 'the audit hash chain still verifies after the crashes', audit.status === 200 && (audit.json?.ok === true || audit.json?.valid === true || audit.json?.chain_ok === true), JSON.stringify(audit.json).slice(0, 300));

  kill9();
  site.srv.close();
  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error(e); try { kill9(); } catch {} process.exit(1); });
