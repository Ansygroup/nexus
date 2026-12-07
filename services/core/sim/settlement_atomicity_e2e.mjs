// Settlement atomicity: the settle posting and the SETTLED transition must commit together.
//
// Why this file exists. The chaos test proves the money survives a SIGKILL, but it can only fail if a kill
// happens to land inside the pass. This one is deterministic: it makes the *second* half of the settlement
// fail on purpose (a trigger refuses the SETTLED transition), and then asks whether the first half survived.
//
//   ATOM-1  the state update fails -> nothing is posted: no settle transaction, no ledger entries, the ledger
//           still sums to 0, the escrow still holds the credits, and the task is still VERIFIED.
//           If someone ever splits the posting and the state update into two transactions, the posting is
//           already committed when the trigger fires and this check fails.
//   ATOM-2  with the trap removed the same queued settlement settles exactly once: one settle posting of
//           three entries, the task SETTLED, the escrow empty, the ledger sums to 0.
//   ATOM-3  running the pass again posts nothing new: the settle key task:<id>:settle is what makes the
//           retry safe, and it is written in the same transaction as the posting.
//
// Needs: a running core at NEXUS_BASE with NEXUS_ROOT_TOKEN, and psql at PSQL against the same NEXUS_DB_URL.
import { execFileSync } from 'node:child_process';
import { Nexus, mintSuiteTokens, SandboxAgent, canonical, money } from './nexus_client.mjs';
import { A, B, C, MUSE, CAPABILITY, startFixtureSite } from './agents.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18081';
const ROOT = process.env.NEXUS_ROOT_TOKEN;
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
const settleStatus = (id) => sql(`SELECT status FROM payment_settlements WHERE task_id='${id}'`);
const nx = new Nexus(BASE, ROOT);
const runSettlements = () => nx.adminCall('POST', '/v1/sandbox/run-settlements', {});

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

// The trap: any attempt to move a task into SETTLED raises. Nothing else about the pass changes.
const TRAP_ON = `CREATE OR REPLACE FUNCTION trap_settle() RETURNS trigger AS $$
BEGIN
  IF NEW.state = 'SETTLED' AND OLD.state IS DISTINCT FROM 'SETTLED' THEN
    RAISE EXCEPTION 'atomicity trap: refusing the SETTLED transition' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS atomicity_trap ON task_requests;
CREATE TRIGGER atomicity_trap BEFORE UPDATE ON task_requests FOR EACH ROW EXECUTE FUNCTION trap_settle();`;
const TRAP_OFF = 'DROP TRIGGER IF EXISTS atomicity_trap ON task_requests;';

async function main() {
  const site = await startFixtureSite(Number(process.env.FIXTURE_PORT || 18093));
  const target = site.base + '/';
  await mintSuiteTokens(nx, 'atom');
  console.log(`# settlement atomicity ${new Date().toISOString()} | core ${BASE} | fixture ${site.base}`);

  const oA = await org('Atom A', 20 * C1, [5 * C1, 20 * C1, 100 * C1]);
  const oB = await org('Atom B');
  const oC = await org('Atom C');
  const a = await agent(oA, 'atom-a', 'Client A');
  const b = await worker(oB, 'atom-b', 3 * C1);
  const c = await agent(oC, 'atom-c', 'Verifier C');
  const notAfter = new Date(Date.now() + 3600_000).toISOString();
  const scope = { capabilities: [CAPABILITY], max_amount_micro: 5 * C1 };
  const dsig = a.key.signB64url(canonical({ purpose: 'nexus-delegation', org_id: oA.id, grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter }));
  await nx.orgCall(oA.token, 'POST', '/v1/delegations', { grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter, signature: dsig });

  // one task, all the way to a queued settlement
  const t = await a.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
  const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
  const au = await a.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(a, t.json, q.json, c.id), { ifMatch: q.json.state_version });
  const task = t.json.id;
  await b.call('POST', `/v1/tasks/${task}/accept`, B.acceptBody(b, au.json.terms_hash), { ifMatch: au.json.state_version });
  const { report, evidence } = await B.analyse(target);
  const d = await b.call('POST', `/v1/tasks/${task}/deliverables`, B.deliverableBody(b, 1, report, evidence));
  const full = (await c.call('GET', `/v1/tasks/${task}`)).json.latest_deliverable;
  const { verdict, checks } = await C.check(t.json, full);
  await c.call('POST', `/v1/tasks/${task}/verifications`, C.body(c, d.json.deliverable_id, verdict, checks));
  await nx.adminCall('POST', `/v1/tasks/${task}/review`, MUSE.reviewBody('approve', 'ok'));
  const heldBefore = balOf(oA.escrow);
  console.log(`# queued: state=${stateOf(task)} settlement=${settleStatus(task)} escrow=${heldBefore} sum=${ledgerSum()}`);

  // ---- ATOM-1: the second half fails, so the first half must not survive ---------------------------
  sql(TRAP_ON);
  const failPass = await runSettlements();
  const after = { state: stateOf(task), settle: txns(task, 'settle'), rows: entries(task, 'settle'), escrow: balOf(oA.escrow), sum: ledgerSum(), row: settleStatus(task) };
  check('ATOM-1', 'the SETTLED transition fails, so nothing is posted: no settle transaction, no entries, the ledger still sums to 0, the escrow still holds the credits, the task is still VERIFIED, and the settlement is still queued',
    failPass.status >= 400 && after.settle === 0 && after.rows === 0 && after.sum === 0 && after.escrow === heldBefore && after.state === 'VERIFIED' && after.row === 'pending',
    `pass=${failPass.status} ${JSON.stringify(after)}`);

  // ---- ATOM-2: with the trap removed the same queued settlement settles exactly once --------------
  sql(TRAP_OFF);
  const okPass = await runSettlements();
  const done = { state: stateOf(task), settle: txns(task, 'settle'), rows: entries(task, 'settle'), escrow: balOf(oA.escrow), sum: ledgerSum(), row: settleStatus(task) };
  check('ATOM-2', 'with the trap removed the queued settlement settles exactly once: one settle posting of three entries, the task SETTLED, the escrow empty, the ledger sums to 0',
    okPass.status === 200 && done.state === 'SETTLED' && done.settle === 1 && done.rows === 3 && done.escrow === 0 && done.sum === 0 && done.row === 'settled',
    `pass=${okPass.status} ${JSON.stringify(done)}`);

  // ---- ATOM-3: the retry is safe, and that is the key, not luck -----------------------------------
  const again = await runSettlements();
  const twice = { settle: txns(task, 'settle'), rows: entries(task, 'settle'), sum: ledgerSum() };
  check('ATOM-3', 'running the pass again posts nothing new: still one settle posting of three entries and the ledger still sums to 0',
    again.status === 200 && twice.settle === 1 && twice.rows === 3 && twice.sum === 0, JSON.stringify(twice));

  site.srv.close();
  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e?.stack || e); process.exit(2); });
