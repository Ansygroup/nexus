// T-X402-SIM-1: the x402 v2 escrow flow, mapped onto the real task lifecycle and the real settlement worker.
// No new money path: this proves that what NEXUS already does IS the escrow flow the spec describes, with numbers.
//
//   first settle  = the reserve posting at QUOTED -> AUTHORIZED   (requester available -> requester escrow)
//   the resource  = RUNNING -> SUBMITTED -> VERIFIED              (the worker's deliverable, then C's verdict)
//   second settle = the final posting at VERIFIED -> SETTLED      (escrow -> provider + fee wallet)
//   settlement_pending is non-terminal: the task stays VERIFIED, nothing is posted, and the retry with the same
//   idempotency key ("task:<id>:settle") is a no-op until the provider stops answering pending.
//
// Needs: nexus-core on NEXUS_BASE, Postgres at NEXUS_DB_URL, psql at PSQL, NEXUS_ROOT_TOKEN. Prints PASS/FAIL.
import { execFileSync } from 'node:child_process';
import { Nexus, mintSuiteTokens, SandboxAgent, canonical, money } from './nexus_client.mjs';
import { A, B, C, MUSE, CAPABILITY, startFixtureSite } from './agents.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const C1 = 1_000_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stateOf = (id) => sql(`SELECT state FROM task_requests WHERE id='${id}'`);
const balOf = (w) => Number(sql(`SELECT coalesce(sum(amount_micro),0) FROM ledger_entries WHERE wallet_id='${w}'`));
const txns = (id, kind) => Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${id}' AND kind='${kind}'`));
const ledger = () => sql("SELECT count(*) || ':' || coalesce(sum(amount_micro),0) FROM ledger_entries");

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
const settlementOf = (id) => nx.adminCall('GET', `/v1/tasks/${id}/settlement`);

async function main() {
  const site = await startFixtureSite(Number(process.env.FIXTURE_PORT || 18091));
  const target = site.base + '/';
  await mintSuiteTokens(nx, 'x402-escrow');
  console.log(`# T-X402-SIM-1 escrow mapping ${new Date().toISOString()} | core ${BASE} | fixture ${site.base}`);

  const oA = await org('Org A (escrow payer)', 10 * C1, [5 * C1, 20 * C1, 100 * C1]);
  const oB = await org('Org B (escrow payee)');
  const oC = await org('Org C (verifier)');
  const a = await agent(oA, 'agent-a', 'Client A');
  const b = await worker(oB, 'site-analysis-b', 3 * C1);
  const c = await agent(oC, 'verifier-c', 'Verifier C');
  const notAfter = new Date(Date.now() + 3600_000).toISOString();
  const scope = { capabilities: [CAPABILITY], max_amount_micro: 5 * C1 };
  const dsig = a.key.signB64url(canonical({ purpose: 'nexus-delegation', org_id: oA.id, grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter }));
  await nx.orgCall(oA.token, 'POST', '/v1/delegations', { grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter, signature: dsig });

  // ---- first settle: the reserve posting at QUOTED -> AUTHORIZED --------------------------------------
  const availBefore = balOf(oA.avail), escrowBefore = balOf(oA.escrow);
  const t = await a.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
  if (t.status !== 201) throw new Error('task ' + t.text);
  const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
  if (q.status !== 201) throw new Error('quote ' + q.text);
  const au = await a.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(a, t.json, q.json, c.id), { ifMatch: q.json.state_version });
  if (au.status !== 200) throw new Error('authorize ' + au.text);
  const taskId = t.json.id;
  const reserveTxn = sql(`SELECT id FROM transactions WHERE idempotency_key='task:${taskId}:reserve'`);
  check('X402E-1', 'first settle = the reserve posting: exactly one reserve transaction, requester available -3.0, requester escrow +3.0',
    txns(taskId, 'reserve') === 1 && balOf(oA.avail) === availBefore - 3 * C1 && balOf(oA.escrow) === escrowBefore + 3 * C1 && au.json?.escrow_transaction_id === reserveTxn,
    `reserve=${txns(taskId, 'reserve')} avail ${availBefore}->${balOf(oA.avail)} escrow ${escrowBefore}->${balOf(oA.escrow)}`);

  const ac = await b.call('POST', `/v1/tasks/${taskId}/accept`, B.acceptBody(b, au.json.terms_hash), { ifMatch: au.json.state_version });
  const { report, evidence } = await B.analyse(target);
  const d = await b.call('POST', `/v1/tasks/${taskId}/deliverables`, B.deliverableBody(b, 1, report, evidence));
  if (d.status !== 201) throw new Error('deliverable ' + d.text);
  const full = (await c.call('GET', `/v1/tasks/${taskId}`)).json.latest_deliverable;
  const { verdict, checks } = await C.check(t.json, full);
  const v = await c.call('POST', `/v1/tasks/${taskId}/verifications`, C.body(c, d.json.deliverable_id, verdict, checks));
  if (v.status !== 201) throw new Error('verification ' + v.text);

  // ---- the facilitator's /verify is read-only: reading the task and the settlement moves nothing ---------
  const snap = { ledger: ledger(), state: stateOf(taskId), version: sql(`SELECT state_version FROM task_requests WHERE id='${taskId}'`) };
  await c.call('GET', `/v1/tasks/${taskId}`);
  const st0 = await settlementOf(taskId);
  check('X402E-2', 'verify is read-only: reading the task and its settlement changes no ledger entry, no state and no state_version',
    ledger() === snap.ledger && stateOf(taskId) === snap.state && sql(`SELECT state_version FROM task_requests WHERE id='${taskId}'`) === snap.version,
    `settlement=${JSON.stringify(st0.json)}`);

  // ---- settlement_pending is non-terminal ---------------------------------------------------------------
  const rv = await nx.adminCall('POST', `/v1/tasks/${taskId}/review`, MUSE.reviewBody('approve', 'ok', { simulate_pending_rounds: 2 }));
  check('X402E-3', 'the review queues the settlement and the task waits in VERIFIED, nothing posted yet',
    rv.status === 201 && stateOf(taskId) === 'VERIFIED' && txns(taskId, 'settle') === 0, `state=${stateOf(taskId)} review=${rv.status}`);

  const p1 = await runSettlements();
  const s1 = await settlementOf(taskId);
  check('X402E-4', 'settlement_pending #1: the provider answers pending, the task stays VERIFIED, no posting',
    s1.json?.status === 'settlement_pending' && stateOf(taskId) === 'VERIFIED' && txns(taskId, 'settle') === 0 && s1.json?.attempts === 1,
    `run=${JSON.stringify(p1.json)} settlement=${JSON.stringify(s1.json)}`);

  const p2 = await runSettlements();
  const s2 = await settlementOf(taskId);
  check('X402E-5', 'settlement_pending #2: still non-terminal, still no posting, the retry is keyed on the same task',
    s2.json?.status === 'settlement_pending' && stateOf(taskId) === 'VERIFIED' && txns(taskId, 'settle') === 0 && s2.json?.attempts === 2,
    `run=${JSON.stringify(p2.json)} settlement=${JSON.stringify(s2.json)}`);

  // ---- second settle: the final posting at VERIFIED -> SETTLED -----------------------------------------
  const bBefore = balOf(oB.avail);
  const p3 = await runSettlements();
  const s3 = await settlementOf(taskId);
  const settledTxn = s3.json?.ledger_transaction_id;
  check('X402E-6', 'second settle = the final posting: escrow -3.0, provider +2.85, fee wallet +0.15, one settle transaction, task SETTLED',
    s3.json?.status === 'settled' && stateOf(taskId) === 'SETTLED' && txns(taskId, 'settle') === 1
      && balOf(oA.escrow) === escrowBefore && balOf(oB.avail) === bBefore + 2_850_000,
    `run=${JSON.stringify(p3.json)} settlement=${JSON.stringify(s3.json)} escrow=${balOf(oA.escrow)} b=${bBefore}->${balOf(oB.avail)}`);
  const split = sql(`SELECT string_agg(amount_micro::text, ',' ORDER BY amount_micro) || '|' || count(*) FROM ledger_entries WHERE transaction_id='${settledTxn}'`);
  check('X402E-7', 'the final posting is the escrow release: -3000000 from escrow, +2850000 to the provider, +150000 to fees, and it sums to 0',
    split === '-3000000,150000,2850000|3' && sql(`SELECT sum(amount_micro) FROM ledger_entries WHERE transaction_id='${settledTxn}'`) === '0', split);

  // ---- a retry after settlement is a no-op ---------------------------------------------------------------
  const after = { b: balOf(oB.avail), escrow: balOf(oA.escrow), txns: txns(taskId, 'settle'), state: stateOf(taskId) };
  await runSettlements();
  await runSettlements();
  check('X402E-8', 'a settle retry after SETTLED is a no-op: same balances, still exactly one settle transaction, task still SETTLED',
    balOf(oB.avail) === after.b && balOf(oA.escrow) === after.escrow && txns(taskId, 'settle') === after.txns && stateOf(taskId) === 'SETTLED',
    `b ${after.b}->${balOf(oB.avail)} escrow ${after.escrow}->${balOf(oA.escrow)} txns ${after.txns}->${txns(taskId, 'settle')} state=${stateOf(taskId)}`);

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  site.srv.close();
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
