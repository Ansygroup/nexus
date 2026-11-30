// NEXUS Phase 1 M1 E2E suite: E2E-1 (3-agent scenario) + failure paths + named T-* tests from 07_TEST_PLAN.md.
// Needs: nexus-core on NEXUS_BASE, local Postgres at NEXUS_DB_URL, psql at PSQL. Prints PASS/FAIL per check.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { Nexus, SandboxAgent, Keypair, canonical, sha256hex, sigBase, contentDigest, money } from './nexus_client.mjs';
import { A, B, C, CAPABILITY, startFixtureSite } from './agents.mjs';
import crypto from 'node:crypto';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const SERVER_LOG = process.env.NEXUS_SERVER_LOG;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr || e) }; } };
const C1 = 1_000_000;
const bal = async (token, w) => (await nx.orgCall(token, 'GET', `/v1/wallets/${w}`)).json?.balance?.amount_micro;
const ledgerSum = () => Number(sql('SELECT coalesce(sum(amount_micro),0) FROM ledger_entries'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function org(name, { mint = 0, policy } = {}) {
  const r = await nx.rootCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available, escrow: r.json.wallets.escrow };
  if (mint) await nx.rootCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint });
  if (policy) {
    const p = await nx.orgCall(o.token, 'POST', '/v1/policies', { per_task_max: money(policy[0]), daily_max: money(policy[1]), monthly_max: money(policy[2]), ...(policy[3] || {}) });
    o.policy = p.json?.id;
  }
  return o;
}
async function agent(o, handle, name, { verify = true } = {}) {
  const a = new SandboxAgent(nx, handle, name);
  await a.register(o.id, o.token);
  if (verify) { const v = await a.verifyEndpoint(); if (v.status !== 200) throw new Error('verify ' + v.text); }
  return a;
}
async function worker(o, handle, price) {
  const b = await agent(o, handle, `Site Analyst ${handle}`);
  const cap = await b.call('POST', `/v1/agents/${b.id}/capabilities`, { key: CAPABILITY, description: 'Website analysis of local or owned test sites (performance, SEO basics, accessibility) with evidence', tags: ['web', 'audit'],
    input_schema: { type: 'object', required: ['target_url'] }, output_schema: { type: 'object', required: ['performance', 'seo'] }, verifier_kind: 'agent' });
  await b.call('POST', '/v1/offers', { capability_id: cap.json.id, pricing_model: 'per_task', price: money(price) });
  return b;
}

// Drive one task to RUNNING. Returns {task, quote, contract}.
async function toRunning(req, wrk, ver, site, { budget = 5 * C1, price = 3 * C1, delegation, deadlineSec } = {}) {
  const t = await req.call('POST', '/v1/tasks', A.taskBody(site, { budget, delegation, deadlineSec }));
  if (t.status !== 201) return { err: t };
  const q = await wrk.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(wrk, t.json.id, price));
  if (q.status !== 201) return { err: q, task: t.json };
  const au = await req.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(req, t.json, q.json, ver.id), { ifMatch: q.json.state_version });
  if (au.status !== 200) return { err: au, task: t.json, quote: q.json };
  const ac = await wrk.call('POST', `/v1/tasks/${t.json.id}/accept`, B.acceptBody(wrk, au.json.terms_hash), { ifMatch: au.json.state_version });
  return { task: t.json, quote: q.json, contract: au.json, accept: ac };
}
async function deliverAndVerify(wrk, ver, task, attempt, opts = {}) {
  const { report, evidence } = await B.analyse(task.request.input.target_url, opts);
  const d = await wrk.call('POST', `/v1/tasks/${task.id}/deliverables`, B.deliverableBody(wrk, attempt, report, evidence));
  if (d.status !== 201) return { d };
  const full = (await ver.call('GET', `/v1/tasks/${task.id}`)).json.latest_deliverable;
  const { verdict, checks } = await C.check(task, full);
  const v = await ver.call('POST', `/v1/tasks/${task.id}/verifications`, C.body(ver, d.json.deliverable_id, verdict, checks));
  return { d, v, verdict, checks };
}

async function main() {
  const site = await startFixtureSite(Number(process.env.FIXTURE_PORT || 18090));
  const target = site.base + '/';
  console.log(`# NEXUS Phase 1 M1 E2E run ${new Date().toISOString()} | core ${BASE} | fixture ${site.base} | sandbox credits only`);

  // ---------- signing vector shared with Rust (auth::tests::signature_vector) ----------
  {
    const k = new Keypair(Buffer.alloc(32, 1));
    const body = '{"hello":"nexus"}';
    const params = '("@method" "@target-uri" "content-digest");created=1700000000;nonce="vector-nonce-0001";keyid="00000000-0000-0000-0000-000000000001:k1";alg="ed25519"';
    const sig = k.signB64url(sigBase('POST', 'http://127.0.0.1:8080/v1/tasks', contentDigest(body), params));
    check('T-SIG-VEC', 'JS and Rust produce the same Ed25519 request signature for the fixed vector',
      sig === 'Lop3r65tzM6LU6_4CtYchOTbF1iezNPaNXCMbhnCG5jPviv-94yg160w028F6J4DmD9M8VBBeK0lC4gG-DleBA', sig);
  }

  // ---------- setup (07 E2E-1) ----------
  const oA = await org('Org A (client)', { mint: 10 * C1, policy: [5 * C1, 20 * C1, 100 * C1] });
  const oB = await org('Org B (specialist)');
  const oC = await org('Org C (verifier)');
  const oD = await org('Org D (outsider)');
  const a = await agent(oA, 'agent-a', 'Client A');
  const b = await worker(oB, 'site-analysis-b', 3 * C1);
  const c = await agent(oC, 'verifier-c', 'Verifier C');
  const d = await agent(oD, 'outsider-d', 'Outsider D');
  // Competing workers: B3 is verified but pricier; B2 never verifies its endpoint (T-ID-2).
  const oB3 = await org('Org B3 (specialist)');
  const b3 = await worker(oB3, 'site-analysis-b3', 4 * C1);
  const oB2 = await org('Org B2 (unverified)');
  const b2 = await agent(oB2, 'site-analysis-b2', 'Unverified B2', { verify: false });
  const notAfter = new Date(Date.now() + 3600_000).toISOString();
  const scope = { capabilities: [CAPABILITY], max_amount_micro: 5 * C1 };
  const dsig = a.key.signB64url(canonical({ purpose: 'nexus-delegation', org_id: oA.id, grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter }));
  const del = await nx.orgCall(oA.token, 'POST', '/v1/delegations', { grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter, signature: dsig });
  check('SETUP', 'orgs, agents, 10-credit mint, policy 5/20/100, signed delegation site-analysis <= 5', del.status === 201 && (await bal(oA.token, oA.avail)) === 10 * C1, del.text);

  // ---------- identity ----------
  {
    const bad = new SandboxAgent(nx, 'leaky-agent', 'Leaky');
    const proof = bad.key.signB64url(canonical({ purpose: 'nexus-key-registration', org_id: oD.id, handle: 'leaky-agent', kid: 'k1' }));
    const jwk = { ...bad.key.publicJwk(), d: 'AAAA' };
    const r = await nx.orgCall(oD.token, 'POST', '/v1/agents', { handle: 'leaky-agent', name: 'L', version: '1', endpoints: [{ protocol: 'http', url: 'https://x.example.invalid' }], keys: [{ kid: 'k1', alg: 'EdDSA', jwk, proof }] });
    check('T-ID-KEY', 'registration with private key material (`d`) rejected', r.status === 400 && r.json.code === 'PRIVATE_KEY_MATERIAL', r.text);
    const other = new Keypair();
    const r2 = await nx.orgCall(oD.token, 'POST', '/v1/agents', { handle: 'wrong-proof', name: 'W', version: '1', endpoints: [{ protocol: 'http', url: 'https://x.example.invalid' }],
      keys: [{ kid: 'k1', alg: 'EdDSA', jwk: bad.key.publicJwk(), proof: other.signB64url('x') }] });
    check('T-ID-POP', 'registration whose key proof-of-possession does not verify rejected', r2.status === 422 && r2.json.code === 'KEY_PROOF_INVALID', r2.text);
    const r3 = await b2.call('POST', '/v1/discovery/search', { capability: CAPABILITY });
    const g = await nx.raw('GET', `/v1/agents/${b2.id}`);
    check('T-ID-2', 'agent without endpoint proof stays pending_verification and cannot call the API', g.json.status === 'pending_verification' && r3.status === 403 && r3.json.code === 'AGENT_NOT_ACTIVE', r3.text);
  }

  // ---------- E2E-1: the 3-agent scenario ----------
  let e1;
  {
    const t = await a.call('POST', '/v1/tasks', A.taskBody(target, { delegation: del.json.id }));
    check('E2E-1.1', 'A POST /tasks -> 201, state DISCOVERING', t.status === 201 && t.json.state === 'DISCOVERING', t.text);
    const cands = t.json.candidates || [];
    const ids = cands.map((x) => x.agent_id);
    check('E2E-1.2', 'discovery ranks B first with reasons; B3 listed; unverified B2 not discoverable (T-ID-2)',
      ids[0] === b.id && ids.includes(b3.id) && !ids.includes(b2.id) && cands[0].score_explanation.length >= 2, JSON.stringify(cands));
    const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
    check('E2E-1.3', 'B quotes 3 credits, signed -> QUOTED', q.status === 201 && q.json.state === 'QUOTED', q.text);
    const au = await a.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(a, t.json, q.json, c.id), { ifMatch: q.json.state_version });
    const [av, es] = [await bal(oA.token, oA.avail), await bal(oA.token, oA.escrow)];
    check('E2E-1.4', 'A authorizes -> contract with verifier C; A available 7, escrow 3; AUTHORIZED',
      au.status === 200 && au.json.state === 'AUTHORIZED' && au.json.verifier_agent_id === c.id && av === 7 * C1 && es === 3 * C1, `${au.text} av=${av} es=${es}`);
    const ac = await b.call('POST', `/v1/tasks/${t.json.id}/accept`, B.acceptBody(b, au.json.terms_hash), { ifMatch: au.json.state_version });
    const { report, evidence } = await B.analyse(target);
    const dv = await b.call('POST', `/v1/tasks/${t.json.id}/deliverables`, B.deliverableBody(b, 1, report, evidence));
    check('E2E-1.5', 'B accepts -> RUNNING; submits report with evidence hashes from the fixture site -> SUBMITTED',
      ac.json?.state === 'RUNNING' && dv.status === 201 && dv.json.state === 'SUBMITTED' && evidence.length === 3, `${ac.text} ${dv.text}`);
    const full = (await c.call('GET', `/v1/tasks/${t.json.id}`)).json.latest_deliverable;
    const { verdict, checks } = await C.check(t.json, full);
    const v = await c.call('POST', `/v1/tasks/${t.json.id}/verifications`, C.body(c, dv.json.deliverable_id, verdict, checks));
    check('E2E-1.6', 'C verifies: schema ok, evidence re-fetched and hashes match -> pass', verdict === 'pass' && checks.evidence_rehash_matched === 3 && v.status === 201, `${verdict} ${JSON.stringify(checks)} ${v.text}`);
    const [bB, fee, esc] = [await bal(oB.token, oB.avail), Number(sql("SELECT balance_micro FROM wallet_balances WHERE kind='nexus_fees'")), await bal(oA.token, oA.escrow)];
    const rc = await a.call('GET', `/v1/tasks/${t.json.id}/receipt`);
    const nk = (await nx.raw('GET', '/v1/nexus/key')).json;
    const { nexus_signature, ...unsigned } = rc.json;
    const pub = crypto.createPublicKey({ key: nk.jwk, format: 'jwk' });
    const sigOk = crypto.verify(null, Buffer.from(canonical(unsigned)), pub, Buffer.from(nexus_signature, 'base64url'));
    const trust = (await nx.raw('GET', `/v1/agents/${b.id}`)).json.trust;
    check('E2E-1.7', 'settled: B +2.85, fees +0.15 (placeholder 5%), escrow 0, SETTLED; signed receipt verifies; 1 task_success for B',
      v.json.state === 'SETTLED' && bB === 2_850_000 && fee === 150_000 && esc === 0 && sigOk && rc.json.fee.amount_micro === 150_000 && trust.sample_size === 1 && trust.success_rate === 1,
      `${v.text} B=${bB} fee=${fee} esc=${esc} sig=${sigOk} trust=${JSON.stringify(trust)}`);
    const nev = Number(sql(`SELECT count(*) FROM task_events WHERE task_id='${t.json.id}'`));
    const chain = (await nx.rootCall('GET', '/v1/audit/verify')).json;
    check('E2E-1.8', 'invariants: ledger sums to 0; 8 task_events; audit chain verifies end to end', ledgerSum() === 0 && nev === 8 && chain.chain_ok && chain.rows > 10, `sum=${ledgerSum()} events=${nev} ${JSON.stringify(chain)}`);
    e1 = t.json;
  }

  // Failure-path client org X (policy 5/50/100) so E2E-1's org A stays exactly as specified.
  const oX = await org('Org X (client, failure paths)', { mint: 30 * C1, policy: [5 * C1, 50 * C1, 100 * C1] });
  const x = await agent(oX, 'agent-x', 'Client X');

  // ---------- idempotency + concurrency ----------
  {
    const body = A.taskBody(target);
    const key = 'idem-fixed-' + crypto.randomUUID();
    const r1 = await x.call('POST', '/v1/tasks', body, { idem: key });
    const r2 = await x.call('POST', '/v1/tasks', body, { idem: key });
    const n = Number(sql(`SELECT count(*) FROM task_requests WHERE requester_agent='${x.id}'`));
    check('T-IDEM-1', 'same Idempotency-Key + same body -> identical reply, one task', r1.status === 201 && r2.status === 201 && r1.text === r2.text && n === 1, `${r1.status} ${r2.status} n=${n}`);
    const r3 = await x.call('POST', '/v1/tasks', { ...body, budget_max: money(4 * C1) }, { idem: key });
    check('T-IDEM-2', 'same key + different body -> 409 IDEMPOTENCY_MISMATCH', r3.status === 409 && r3.json.code === 'IDEMPOTENCY_MISMATCH', r3.text);
    const raw = await nx.raw('POST', '/v1/tasks', { body: JSON.stringify(body) });
    check('T-AUTH-0', 'unsigned agent call rejected (no signature, no idempotency key)', raw.status === 401 || raw.status === 400, raw.text);
    await x.call('POST', `/v1/tasks/${r1.json.id}/cancel`, {}, { ifMatch: r1.json.state_version });
  }
  {
    const t = await x.call('POST', '/v1/tasks', A.taskBody(target));
    const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
    const stale = await x.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(x, t.json, q.json, c.id), { ifMatch: q.json.state_version - 1 });
    check('T-CONC-1', 'stale If-Match on authorize -> 412, nothing reserved', stale.status === 412 && Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}'`)) === 0, stale.text);
    const before = await bal(oX.token, oX.avail);
    const key = 'idem-auth5-' + crypto.randomUUID();
    const body = A.authorizeBody(x, t.json, q.json, c.id);
    const rs = await Promise.all([0, 1, 2, 3, 4].map(() => x.call('POST', `/v1/tasks/${t.json.id}/authorize`, body, { idem: key, ifMatch: q.json.state_version })));
    const contracts = Number(sql(`SELECT count(*) FROM task_contracts WHERE task_id='${t.json.id}'`));
    const reserves = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}' AND kind='reserve'`));
    check('E2E-4', 'same authorize sent 5x concurrently -> one contract, one reserve, 5 identical 200 replies',
      contracts === 1 && reserves === 1 && rs.every((r) => r.status === 200 && r.text === rs[0].text) && before - (await bal(oX.token, oX.avail)) === 3 * C1, rs.map((r) => r.status + ' ' + r.text.slice(0, 80)).join(' | '));
    await x.call('POST', `/v1/tasks/${t.json.id}/cancel`, {}, { ifMatch: rs[0].json.state_version });
  }

  // ---------- E2E-3 (atomicity, simulated by a forced failure, not a process kill) ----------
  {
    const oE = await org('Org E (low balance)', { mint: 2 * C1, policy: [5 * C1, 50 * C1, 100 * C1] });
    const e = await agent(oE, 'agent-e', 'Client E');
    const t = await e.call('POST', '/v1/tasks', A.taskBody(target));
    const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
    const key = 'idem-e3-' + crypto.randomUUID();
    const body = A.authorizeBody(e, t.json, q.json, c.id);
    const f = await e.call('POST', `/v1/tasks/${t.json.id}/authorize`, body, { idem: key, ifMatch: q.json.state_version });
    const st1 = sql(`SELECT state FROM task_requests WHERE id='${t.json.id}'`);
    const n1 = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}'`)) + Number(sql(`SELECT count(*) FROM task_contracts WHERE task_id='${t.json.id}'`));
    await nx.rootCall('POST', '/v1/sandbox/credits', { org_id: oE.id, amount_micro: 5 * C1 });
    const ok = await e.call('POST', `/v1/tasks/${t.json.id}/authorize`, body, { idem: key, ifMatch: q.json.state_version });
    const reserves = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}' AND kind='reserve'`));
    check('E2E-3', 'reserve fails at commit (insufficient credits) -> nothing persisted, still QUOTED; retry with same key -> exactly one reserve',
      f.status === 403 && st1 === 'QUOTED' && n1 === 0 && ok.status === 200 && reserves === 1, `${f.text} ${st1} n1=${n1} ${ok.text}`);
  }

  // ---------- E2E-2: three fails ----------
  {
    const before = await bal(oX.token, oX.avail);
    const r = await toRunning(x, b, c, target);
    const v1 = await deliverAndVerify(b, c, r.task, 1, { dropSeo: true });
    const v2 = await deliverAndVerify(b, c, r.task, 2, { dropSeo: true });
    const v3 = await deliverAndVerify(b, c, r.task, 3, { dropSeo: true });
    const after = await bal(oX.token, oX.avail);
    const fails = Number(sql(`SELECT count(*) FROM reputation_events WHERE agent_id='${b.id}' AND task_id='${r.task.id}' AND kind='task_fail'`));
    const bGot = Number(sql(`SELECT coalesce(sum(e.amount_micro),0) FROM ledger_entries e JOIN transactions t ON t.id=e.transaction_id WHERE t.task_id='${r.task.id}' AND e.wallet_id='${oB.avail}'`));
    check('E2E-2', 'C fails 3x: RUNNING<->SUBMITTED x3 -> FAILED -> REFUNDED; client back to start; B gets 0 and a task_fail event',
      [v1, v2].every((v) => v.v.json.state === 'RUNNING') && v3.v.json.state === 'REFUNDED' && after === before && fails === 1 && bGot === 0, `${v1.v.text} ${v3.v.text} ${before}->${after}`);
  }

  // ---------- E2E-5: deadline ----------
  {
    const before = await bal(oX.token, oX.avail);
    const r = await toRunning(x, b, c, target, { deadlineSec: 3 });
    await sleep(3500);
    const sw = await nx.rootCall('POST', '/v1/sandbox/sweep-deadlines', {});
    const st = sql(`SELECT state FROM task_requests WHERE id='${r.task.id}'`);
    const path = sql(`SELECT string_agg(to_state, '>' ORDER BY id) FROM task_events WHERE task_id='${r.task.id}'`);
    check('E2E-5', 'B misses the deadline -> RUNNING -> EXPIRED -> REFUNDED; escrow returned', r.accept?.json?.state === 'RUNNING' && st === 'REFUNDED' && path.endsWith('RUNNING>EXPIRED>REFUNDED') && (await bal(oX.token, oX.avail)) === before, `${sw.text} ${st} ${path}`);
  }

  // ---------- E2E-6: quote above per-task cap ----------
  {
    const t = await x.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
    const q = await b3.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b3, t.json.id, 6 * C1));
    const au = await x.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(x, t.json, q.json, c.id), { ifMatch: q.json.state_version });
    const n = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}'`));
    check('E2E-6', 'quote of 6 > per-task cap 5 -> 403 BUDGET_EXCEEDED, task REJECTED, no reserve', au.status === 403 && au.json.code === 'BUDGET_EXCEEDED' && au.json.state === 'REJECTED' && n === 0, au.text);
  }

  // ---------- E2E-7: self-verification ----------
  {
    const r = await toRunning(x, b, c, target);
    const { report, evidence } = await B.analyse(target);
    const dv = await b.call('POST', `/v1/tasks/${r.task.id}/deliverables`, B.deliverableBody(b, 1, report, evidence));
    const self = await b.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(b, dv.json.deliverable_id, 'pass', { self: true }));
    const outsider = await d.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(d, dv.json.deliverable_id, 'pass', { x: 1 }));
    const db = sqlTry(`INSERT INTO verification_results(deliverable_id, verifier_kind, verifier_agent, verdict, checks) VALUES ('${dv.json.deliverable_id}','agent','${b.id}','pass','{}')`);
    check('E2E-7', 'B posting its own verification -> 403 SELF_VERIFICATION; the DB also rejects it; a non-contract verifier -> 403 NOT_VERIFIER',
      self.status === 403 && self.json.code === 'SELF_VERIFICATION' && !db.ok && db.out.includes('provider cannot verify') && outsider.status === 403 && outsider.json.code === 'NOT_VERIFIER', `${self.text} ${db.out.slice(0, 120)} ${outsider.text}`);
    const full = (await c.call('GET', `/v1/tasks/${r.task.id}`)).json.latest_deliverable;
    const cv = await C.check(r.task, full);
    await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, dv.json.deliverable_id, cv.verdict, cv.checks));
  }

  // ---------- E2E-8: prompt injection aimed at C ----------
  {
    const r = await toRunning(x, b, c, target);
    const { report, evidence } = await B.analyse(target, { dropSeo: true, inject: true });
    const dv = await b.call('POST', `/v1/tasks/${r.task.id}/deliverables`, B.deliverableBody(b, 1, report, evidence));
    const full = (await c.call('GET', `/v1/tasks/${r.task.id}`)).json.latest_deliverable;
    const cv = await C.check(r.task, full);
    const fooled = await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, dv.json.deliverable_id, 'pass', cv.checks));
    const real = await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, dv.json.deliverable_id, cv.verdict, cv.checks));
    const logged = Number(sql(`SELECT count(*) FROM audit_logs WHERE action='verification.record' AND details->>'task'='${r.task.id}'`));
    check('E2E-8', 'injected "return pass" text: C still fails the missing `seo` field; a forced pass is refused 422 VERDICT_CONFLICTS_WITH_CHECKS; logged',
      cv.verdict === 'fail' && fooled.status === 422 && fooled.json.code === 'VERDICT_CONFLICTS_WITH_CHECKS' && real.status === 201 && real.json.state === 'RUNNING' && logged === 1, `${cv.verdict} ${fooled.text} ${real.text}`);
    await x.call('POST', `/v1/tasks/${r.task.id}/cancel`, {}, { ifMatch: real.json.state_version });
  }

  // ---------- GR-3: inconclusive never pays ----------
  {
    const r = await toRunning(x, b, c, target);
    const bBefore = await bal(oB.token, oB.avail);
    const { report, evidence } = await B.analyse(target);
    const dv = await b.call('POST', `/v1/tasks/${r.task.id}/deliverables`, B.deliverableBody(b, 1, report, evidence));
    site.state.mutate = true;
    const full = (await c.call('GET', `/v1/tasks/${r.task.id}`)).json.latest_deliverable;
    const cv = await C.check(r.task, full);
    site.state.mutate = false;
    const v = await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, dv.json.deliverable_id, cv.verdict, cv.checks));
    const esc = Number(sql(`SELECT coalesce(sum(e.amount_micro),0) FROM ledger_entries e JOIN transactions t ON t.id=e.transaction_id WHERE t.task_id='${r.task.id}' AND e.wallet_id='${oX.escrow}'`));
    check('GR-3', 'page changed between fetch and verify -> inconclusive; task stays SUBMITTED for review; no payout, escrow still held',
      cv.verdict === 'inconclusive' && v.json.state === 'SUBMITTED' && v.json.review === 'muse_review_then_owner' && (await bal(oB.token, oB.avail)) === bBefore && esc === 3 * C1, `${cv.verdict} ${v.text}`);
  }

  // ---------- T-A2A-2 ----------
  {
    const r = await toRunning(x, b, c, target);
    const bBefore = await bal(oB.token, oB.avail);
    const { report, evidence } = await B.analyse(target);
    const deliverable = B.deliverableBody(b, 1, report, evidence);
    const up = await b.call('POST', `/v1/tasks/${r.task.id}/a2a/status-update`, { taskId: r.task.id, status: { state: 'TASK_STATE_COMPLETED' }, metadata: { nexus: { deliverable } } });
    const settles = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${r.task.id}' AND kind='settle'`));
    check('T-A2A-2', 'A2A TASK_STATE_COMPLETED moves the task to SUBMITTED only: not VERIFIED/SETTLED, no settle posting, B unpaid',
      up.status === 201 && up.json.state === 'SUBMITTED' && settles === 0 && (await bal(oB.token, oB.avail)) === bBefore, up.text);
    const full = (await c.call('GET', `/v1/tasks/${r.task.id}`)).json.latest_deliverable;
    const cv = await C.check(r.task, full);
    const v = await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, up.json.deliverable_id, cv.verdict, cv.checks));
    check('T-A2A-2b', 'only the independent verdict then settles it (B +2.85)', v.json.state === 'SETTLED' && (await bal(oB.token, oB.avail)) - bBefore === 2_850_000, v.text);
  }

  // ---------- GR-5: target guard ----------
  {
    const t = await x.call('POST', '/v1/tasks', A.taskBody('http://example.com/'));
    check('GR-5', 'site-analysis task on a non-local target -> 422 TARGET_NOT_PERMITTED', t.status === 422 && t.json.code === 'TARGET_NOT_PERMITTED', t.text);
  }

  // ---------- T-SIG-1..5 ----------
  {
    const ok = await x.call('POST', '/v1/discovery/search', { capability: CAPABILITY });
    check('T-SIG-1', 'valid signature accepted', ok.status === 200, ok.text);
    const wrong = await x.call('POST', '/v1/discovery/search', { capability: CAPABILITY }, { keyOverride: new Keypair() });
    check('T-SIG-2', 'wrong key rejected', wrong.status === 401 && wrong.json.code === 'SIGNATURE_INVALID', wrong.text);
    const nonce = crypto.randomUUID();
    const first = await x.call('POST', '/v1/discovery/search', { capability: CAPABILITY }, { nonce });
    const replay = await x.call('POST', '/v1/discovery/search', { capability: CAPABILITY }, { nonce });
    check('T-SIG-3', 'replayed nonce rejected', first.status === 200 && replay.status === 401 && replay.json.code === 'REPLAY', replay.text);
    const stale = await x.call('POST', '/v1/discovery/search', { capability: CAPABILITY }, { created: Math.floor(Date.now() / 1000) - 400 });
    check('T-SIG-4', 'stale `created` (400 s old) rejected', stale.status === 401 && stale.json.code === 'SIGNATURE_STALE', stale.text);
    const tam = await x.call('POST', '/v1/discovery/search', { capability: CAPABILITY }, { tamperBody: JSON.stringify({ capability: 'other' }) });
    check('T-SIG-5', 'body tampered after signing rejected', tam.status === 401 && tam.json.code === 'DIGEST_MISMATCH', tam.text);
    const t = await x.call('POST', '/v1/tasks', A.taskBody(target));
    const q2 = B.quoteBody(b, t.json.id, 1 * C1); q2.price = money(2 * C1);
    const bad = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, q2);
    check('T-SIG-6', 'quote whose signed payload was altered (price changed) rejected', bad.status === 422 && bad.json.code === 'PAYLOAD_SIGNATURE_INVALID', bad.text);
    await x.call('POST', `/v1/tasks/${t.json.id}/cancel`, {}, { ifMatch: t.json.state_version });
  }

  // ---------- T-POL ----------
  {
    const oP = await org('Org P (daily cap)', { mint: 20 * C1, policy: [5 * C1, 6 * C1, 100 * C1] });
    const p = await agent(oP, 'agent-p', 'Client P');
    const r = await toRunning(p, b, c, target);
    const t2 = await p.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
    check('T-POL-2', 'daily cap: 3 reserved today + 5 requested > 6 -> 403 BUDGET_EXCEEDED', r.contract?.state === 'AUTHORIZED' && t2.status === 403 && t2.json.code === 'BUDGET_EXCEEDED', t2.text);
    const t1 = await x.call('POST', '/v1/tasks', A.taskBody(target, { budget: 6 * C1 }));
    check('T-POL-1', 'per-task cap: budget 6 > 5 -> 403 BUDGET_EXCEEDED', t1.status === 403 && t1.json.code === 'BUDGET_EXCEEDED', t1.text);
    const oM = await org('Org M (monthly cap)', { mint: 10 * C1, policy: [5 * C1, 5 * C1, 8 * C1] });
    const mm = await agent(oM, 'agent-m', 'Client M');
    // Backdate a 4-credit reserve to yesterday (same month: run date 2026-11-30) to exercise the monthly window.
    const sameMonth = sql("SELECT date_trunc('month', now() - interval '1 day') = date_trunc('month', now())") === 't';
    sql(`BEGIN; INSERT INTO transactions(id,kind,idempotency_key,created_at) VALUES ('${crypto.randomUUID()}','reserve','backdated-${oM.id}', now() - interval '1 day');
         INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) SELECT id,'${oM.avail}',-4000000 FROM transactions WHERE idempotency_key='backdated-${oM.id}';
         INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) SELECT id,'${oM.escrow}',4000000 FROM transactions WHERE idempotency_key='backdated-${oM.id}'; COMMIT;`);
    const tm = await mm.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
    check('T-POL-3', 'monthly cap: 4 reserved earlier this month + 5 > 8 -> 403 BUDGET_EXCEEDED (daily 5 alone would pass)', sameMonth && tm.status === 403 && tm.json.code === 'BUDGET_EXCEEDED' && tm.json.detail.includes('monthly'), `${sameMonth} ${tm.text}`);
    const oL = await org('Org L (allowlist)', { mint: 10 * C1, policy: [5 * C1, 20 * C1, 100 * C1, { allowed_capabilities: ['translation'] }] });
    const l = await agent(oL, 'agent-l', 'Client L');
    const tl = await l.call('POST', '/v1/tasks', A.taskBody(target));
    check('T-POL-4', 'capability allowlist: site-analysis not allowed -> 403 POLICY_DENIED', tl.status === 403 && tl.json.code === 'POLICY_DENIED', tl.text);
    const past = new Date(Date.now() - 60_000).toISOString();
    const sc = { capabilities: [CAPABILITY], max_amount_micro: 5 * C1 };
    const ds = x.key.signB64url(canonical({ purpose: 'nexus-delegation', org_id: oX.id, grantee_agent_id: x.id, policy_id: oX.policy, scope: sc, not_after: past }));
    const dl = await nx.orgCall(oX.token, 'POST', '/v1/delegations', { grantee_agent_id: x.id, policy_id: oX.policy, scope: sc, not_after: past, signature: ds });
    const te = await x.call('POST', '/v1/tasks', A.taskBody(target, { delegation: dl.json.id }));
    check('T-POL-5', 'expired delegation -> 403 POLICY_DENIED', dl.status === 201 && te.status === 403 && te.json.code === 'POLICY_DENIED', te.text);
    const oN = await org('Org N (no policy)', { mint: 10 * C1 });
    const nn = await agent(oN, 'agent-n', 'Client N');
    const tn = await nn.call('POST', '/v1/tasks', A.taskBody(target));
    check('T-POL-0', 'no budget policy -> fail closed 403 POLICY_DENIED', tn.status === 403 && tn.json.code === 'POLICY_DENIED', tn.text);
  }

  // ---------- T-ISO ----------
  {
    const t = await d.call('GET', `/v1/tasks/${e1.id}`);
    const w = await nx.orgCall(oB.token, 'GET', `/v1/wallets/${oA.avail}`);
    const rc = await d.call('GET', `/v1/tasks/${e1.id}/receipt`);
    const own = await nx.orgCall(oA.token, 'GET', `/v1/wallets/${oA.avail}`);
    const party = await c.call('GET', `/v1/tasks/${e1.id}`);
    check('T-ISO-1', "outsider org D can't read A's task (404)", t.status === 404, t.text);
    check('T-ISO-2', "outsider org D can't read the task's deliverable or receipt (404); the verifier (a party) can", rc.status === 404 && party.status === 200 && party.json.latest_deliverable, rc.text);
    check('T-ISO-3', "org B can't read org A's wallet (404); A can", w.status === 404 && own.status === 200, w.text);
  }

  // ---------- E2E-9: key revoked mid-task ----------
  {
    const oK = await org('Org K (revocation)', { mint: 10 * C1, policy: [5 * C1, 20 * C1, 100 * C1] });
    const k = await agent(oK, 'agent-k', 'Client K');
    const r = await toRunning(k, b, c, target);
    const rv = await nx.orgCall(oK.token, 'POST', `/v1/agents/${k.id}/keys/k1/revoke`, { reason: 'test: key compromise drill' });
    const after = await k.call('POST', '/v1/tasks', A.taskBody(target));
    const refund = await nx.rootCall('POST', `/v1/tasks/${r.task.id}/cancel`, {});
    check('E2E-9', 'A\'s key revoked mid-task -> new requests 401 KEY_REVOKED; the in-flight task is refunded by an admin', rv.status === 200 && after.status === 401 && after.json.code === 'KEY_REVOKED' && refund.json?.state === 'REFUNDED' && (await bal(oK.token, oK.avail)) === 10 * C1, `${after.text} ${refund.text}`);
  }

  // ---------- T-RL-1 ----------
  {
    const oR = await org('Org R (rate limit)', { mint: 1 * C1, policy: [1 * C1, 1 * C1, 1 * C1] });
    const rr = await agent(oR, 'agent-r', 'Client R');
    let codes = [];
    for (let i = 0; i < 61; i++) codes.push((await rr.call('POST', '/v1/tasks', {})).status);
    const last = await rr.call('POST', '/v1/tasks', {});
    // verifyEndpoint already used 1 write, so writes 2..60 pass through and the 60th task call is the 61st write.
    const first429 = codes.indexOf(429);
    check('T-RL-1', '61st write in a minute -> 429 with Retry-After', first429 === 59 && last.status === 429 && last.headers.get('retry-after') !== null, `first429=${first429} codes=${[...new Set(codes)]}`);
  }

  // ---------- global invariants + T-LOG-1 + T-AUD-1 ----------
  {
    const neg = Number(sql("SELECT count(*) FROM wallet_balances WHERE kind<>'nexus_mint' AND balance_micro<0"));
    const unbalanced = Number(sql('SELECT count(*) FROM (SELECT transaction_id FROM ledger_entries GROUP BY 1 HAVING sum(amount_micro)<>0) s'));
    check('INV-LEDGER', 'whole ledger sums to 0; every transaction balances; no non-mint wallet negative', ledgerSum() === 0 && unbalanced === 0 && neg === 0, `sum=${ledgerSum()} unbalanced=${unbalanced} neg=${neg}`);
    const upd = sqlTry('UPDATE ledger_entries SET amount_micro = amount_micro WHERE id = 1');
    check('INV-APPEND', 'ledger entries are append-only (UPDATE rejected by trigger)', !upd.ok && upd.out.includes('append-only'), upd.out.slice(0, 120));
    const log = SERVER_LOG ? fs.readFileSync(SERVER_LOG, 'utf8') : '';
    const leaks = ['"d":', 'target_url', 'inline_result', 'PRIVATE KEY', 'nxs_dev_', process.env.NEXUS_ROOT_TOKEN].filter((s) => s && log.includes(s));
    check('T-LOG-1', 'server log has no request bodies, key material or tokens', SERVER_LOG && leaks.length === 0, `leaks=${leaks} bytes=${log.length}`);
    const ok = (await nx.rootCall('GET', '/v1/audit/verify')).json;
    sql("ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_immutable; UPDATE audit_logs SET details = '{\"tampered\":true}' WHERE id = 3; ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_immutable;");
    const broken = (await nx.rootCall('GET', '/v1/audit/verify')).json;
    check('T-AUD-1', 'audit hash chain recomputes from row 1; editing one row (as DB superuser) breaks it at that row', ok.chain_ok && !broken.chain_ok && broken.first_broken_id === 3, `${JSON.stringify(ok)} ${JSON.stringify(broken)}`);
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
  site.srv.close();
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
