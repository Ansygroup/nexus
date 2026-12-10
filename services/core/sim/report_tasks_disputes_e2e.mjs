// ADR-045: task and dispute events reach the digest, end to end, through the production path only.
// Every row is written by a real request to the real binary: a task cancelled through POST /v1/tasks/{id}/cancel,
// a dispute opened and resolved through POST /v1/tasks/{id}/disputes and POST /v1/disputes/{id}/resolve. Nothing
// here writes report_events by hand; the suite only reads it back to prove the event landed, then asks the real
// digest route for one message and reads that message off a loopback stand-in receiver.
// Needs: Postgres at NEXUS_DB_URL, psql at PSQL. Prints PASS/FAIL per check and a RESULT line.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { Nexus, SandboxAgent, money } from './nexus_client.mjs';
import { A, B, C, MUSE, CAPABILITY, startFixtureSite } from './agents.mjs';

const BASE = 'http://127.0.0.1:18080';
// Assigned by the OS on the first listen and reused after a restart, so a fixed port can never collide with
// whatever else the runner has open (the dashboard suites died on exactly that) and the core's env keeps
// pointing at the port this receiver actually holds.
let PORT = 0;
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const CHAT_ID = '-100123';
const BOT = 'ci-stand-in-token';
const C1 = 1_000_000;
const sfx = crypto.randomBytes(3).toString('hex');

const results = [];
const check = (id, name, ok, detail = '') => {
  results.push({ id, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`);
};
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

// ---- loopback stand-in for the report channel
const received = [];
let receiver = null;
const listen = () => new Promise((resolve) => {
  receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ path: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: received.length } }));
    });
  });
  receiver.listen(PORT, '127.0.0.1', () => { PORT = receiver.address().port; resolve(); });
});
const stopReceiver = () => new Promise((resolve) => { receiver.close(() => resolve()); });

// ---- the core, started here so the report channel env is the one the process was born with
const ROOT = crypto.randomBytes(16).toString('hex');
let core = null;
async function startCore() {
  core = spawn('./target/debug/nexus-core', [], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      NEXUS_BIND: '127.0.0.1:18080',
      NEXUS_APPLY_MIGRATIONS: '1',
      NEXUS_ROOT_TOKEN: ROOT,
      NEXUS_ALLOW_ROOT_TOKEN: '1',
      NEXUS_TELEGRAM_API_BASE: `http://127.0.0.1:${PORT}`,
      NEXUS_TELEGRAM_BOT_TOKEN: BOT,
      NEXUS_TELEGRAM_CHAT_ID: CHAT_ID,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  core.stderr.on('data', (d) => { err += d; });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/v1/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('core did not start: ' + err.slice(-800));
}

const nx = new Nexus(BASE, ROOT);

async function org(name, { mint = 0, policy } = {}) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available, escrow: r.json.wallets.escrow };
  if (mint) await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint });
  if (policy) {
    const p = await nx.orgCall(o.token, 'POST', '/v1/policies', { per_task_max: money(policy[0]), daily_max: money(policy[1]), monthly_max: money(policy[2]) });
    o.policy = p.json?.id;
  }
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
  const b = await agent(o, handle, `Site Analyst ${handle}`);
  const cap = await b.call('POST', `/v1/agents/${b.id}/capabilities`, { key: CAPABILITY, description: 'Website analysis of local or owned test sites (performance, SEO basics, accessibility) with evidence', tags: ['web', 'audit'],
    input_schema: { type: 'object', required: ['target_url'] }, output_schema: { type: 'object', required: ['performance', 'seo'] }, verifier_kind: 'agent' });
  await b.call('POST', '/v1/offers', { capability_id: cap.json.id, pricing_model: 'per_task', price: money(price) });
  return b;
}
async function toRunning(req, wrk, ver, site) {
  const t = await req.call('POST', '/v1/tasks', A.taskBody(site, { budget: 5 * C1 }));
  if (t.status !== 201) throw new Error('task ' + t.text);
  const q = await wrk.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(wrk, t.json.id, 3 * C1));
  if (q.status !== 201) throw new Error('quote ' + q.text);
  const au = await req.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(req, t.json, q.json, ver.id), { ifMatch: q.json.state_version });
  if (au.status !== 200) throw new Error('authorize ' + au.text);
  const ac = await wrk.call('POST', `/v1/tasks/${t.json.id}/accept`, B.acceptBody(wrk, au.json.terms_hash), { ifMatch: au.json.state_version });
  if (ac.status !== 200) throw new Error('accept ' + ac.text);
  return { task: t.json, quote: q.json, contract: au.json, accept: ac };
}
async function deliverAndVerify(wrk, ver, task, attempt = 1) {
  const { report, evidence } = await B.analyse(task.request.input.target_url);
  const d = await wrk.call('POST', `/v1/tasks/${task.id}/deliverables`, B.deliverableBody(wrk, attempt, report, evidence));
  if (d.status !== 201) throw new Error('deliverable ' + d.text);
  const full = (await ver.call('GET', `/v1/tasks/${task.id}`)).json.latest_deliverable;
  const { verdict, checks } = await C.check(task, full);
  const v = await ver.call('POST', `/v1/tasks/${task.id}/verifications`, C.body(ver, d.json.deliverable_id, verdict, checks));
  if (v.status !== 200 && v.status !== 201) throw new Error('verification ' + v.text);
  return { d, v };
}

const rowsFor = (kind, subject) => sql(`SELECT coalesce(string_agg(status, ',' ORDER BY id), '') FROM report_events WHERE kind='${kind}' AND subject_id='${subject}'`);
const taskState = (id) => sql(`SELECT state FROM task_requests WHERE id='${id}'`);
const disputeStatus = (id) => sql(`SELECT status FROM disputes WHERE id='${id}'`);

async function run() {
  try { execFileSync('pkill', ['-x', 'nexus-core']); } catch { /* nothing was running */ }
  await new Promise((r) => setTimeout(r, 700));
  await listen();
  await startCore();

  // A clean report table, and no approval left pending by the suites before this one, so the counts below are
  // this suite's own.
  sql('DELETE FROM report_events');
  sql("UPDATE approvals SET status='expired' WHERE status='pending'");

  const site = await startFixtureSite(Number(process.env.FIXTURE_PORT || 18090));
  const target = site.base + '/';
  const oA = await org(`Org RD client ${sfx}`, { mint: 10 * C1, policy: [5 * C1, 20 * C1, 100 * C1] });
  const oB = await org(`Org RD worker ${sfx}`);
  const oC = await org(`Org RD verifier ${sfx}`);
  const a = await agent(oA, `rd-client-${sfx}`, 'Client');
  const b = await worker(oB, `rd-analyst-${sfx}`, 3 * C1);
  const c = await agent(oC, `rd-verifier-${sfx}`, 'Verifier');

  // ---------- 1. a task that stops: one row, written by the transition itself
  const t1 = await a.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
  if (t1.status !== 201) throw new Error('task ' + t1.text);
  const cancel = await a.call('POST', `/v1/tasks/${t1.json.id}/cancel`, {}, { ifMatch: t1.json.state_version });
  check('T-TD-1', 'a cancelled task is one report row, at the state the task is actually in',
    cancel.status === 200 && taskState(t1.json.id) === 'CANCELLED' && rowsFor('task', t1.json.id) === 'cancelled',
    `${cancel.status} state=${taskState(t1.json.id)} rows=${rowsFor('task', t1.json.id)}`);

  // A refused move must leave nothing behind: the row is written inside the transition's transaction.
  const before = Number(sql(`SELECT count(*) FROM report_events WHERE kind='task' AND subject_id='${t1.json.id}'`));
  const again = await a.call('POST', `/v1/tasks/${t1.json.id}/cancel`, {}, { ifMatch: t1.json.state_version });
  const after = Number(sql(`SELECT count(*) FROM report_events WHERE kind='task' AND subject_id='${t1.json.id}'`));
  check('T-TD-2', 'a refused transition writes no report row', again.status >= 400 && after === before,
    `${again.status} before=${before} after=${after} ${again.text.slice(0, 200)}`);

  // ---------- 2. a dispute: opened through the API, resolved through the API
  const r = await toRunning(a, b, c, target);
  await deliverAndVerify(b, c, r.task);
  const dp = await a.call('POST', `/v1/tasks/${r.task.id}/disputes`, { reason: 'the report misses the about page images' });
  if (dp.status !== 201) throw new Error('dispute ' + dp.text);
  const did = dp.json.dispute_id;
  check('T-TD-3', 'opening a dispute records one dispute row, and the task row follows the money state',
    disputeStatus(did) === 'open' && rowsFor('dispute', did) === 'open', `status=${disputeStatus(did)} rows=${rowsFor('dispute', did)}`);

  const rs = await nx.adminCall('POST', `/v1/disputes/${did}/resolve`, { resolution: 'refund', reviewer: MUSE.reviewer, notes: 'requester is right' });
  check('T-TD-4', 'resolving it records the resolution, and the refunded task records its own final state',
    rs.status === 200 && disputeStatus(did) === 'resolved_refund' && rowsFor('dispute', did) === 'open,resolved' && rowsFor('task', r.task.id) === 'refunded',
    `${rs.status} dispute=${disputeStatus(did)} rows=${rowsFor('dispute', did)} task=${rowsFor('task', r.task.id)}`);

  // ---------- 3. the digest the owner would get, produced by the production route on the real binary
  const d = await nx.adminCall('POST', '/v1/sandbox/notifications/digest', {});
  const text = d.json?.text || '';
  const wire = received[0] ? JSON.parse(received[0].body) : {};
  check('T-TD-5', 'the digest counts what the rows say: two tasks by their final state, one dispute at its last state',
    d.status === 200 && d.json?.sent === true && d.json?.events === 3 && d.json?.rows === 4 &&
      text.includes('nexus digest - 3 event(s)') && text.includes('tasks: 2 (cancelled 1, refunded 1)') && text.includes('disputes: 1 (resolved 1)'),
    `${d.status} ${text.slice(0, 400)}`);
  check('T-TD-6', 'exactly one message left the core and its body is that digest text',
    received.length === 1 && wire.chat_id === CHAT_ID && wire.text === text && /\/sendMessage$/.test(received[0].path),
    `messages=${received.length} ${JSON.stringify(wire).slice(0, 300)}`);

  // Nothing is reported twice: the same rows are not in the next digest.
  const d2 = await nx.adminCall('POST', '/v1/sandbox/notifications/digest', {});
  check('T-TD-7', 'a second digest sends nothing and does not repeat the same rows',
    d2.status === 200 && d2.json?.events === 0 && d2.json?.sent === false && received.length === 1,
    `${d2.status} ${d2.text.slice(0, 200)} messages=${received.length}`);

  // ---------- 4. an appeal is its own event, and the digest says so
  const ap = await a.call('POST', `/v1/disputes/${did}/appeal`, { reason: 'the refund leaves the worker unpaid for delivered work' });
  check('T-TD-8', 'an appeal is recorded as its own state, not as a second dispute',
    ap.status === 201 && rowsFor('dispute', did) === 'open,resolved,appealed', `${ap.status} rows=${rowsFor('dispute', did)}`);
  const d3 = await nx.adminCall('POST', '/v1/sandbox/notifications/digest', {});
  const t3 = d3.json?.text || '';
  check('T-TD-9', 'the next digest shows the dispute once, at its newest state',
    d3.status === 200 && d3.json?.sent === true && t3.includes('disputes: 1 (appealed 1)') && t3.includes('nexus digest - 1 event(s)'),
    `${d3.status} ${t3.slice(0, 300)}`);
}

try {
  await run();
} catch (e) {
  check('T-TD-0', 'suite ran to the end', false, String(e.message || e));
}
if (core && !core.killed) core.kill('SIGKILL');
if (receiver && receiver.listening) await stopReceiver();
const pass = results.filter((x) => x.ok).length;
console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
process.exit(results.length - pass);
