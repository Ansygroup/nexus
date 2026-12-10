// NEXUS Phase 1 E2E suite: E2E-1 (3-agent scenario + Muse review + settlement worker), failure paths, M2 pilot +
// payment-seam cases (M2-*), and named T-* tests from 07_TEST_PLAN.md. E2E_MODE=repeat E2E_REPEAT=N runs E2E-1 only, N times.
// Needs: nexus-core on NEXUS_BASE, local Postgres at NEXUS_DB_URL, psql at PSQL. Prints PASS/FAIL per check.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens, SandboxAgent, Keypair, canonical, sha256hex, sigBase, contentDigest, money } from './nexus_client.mjs';
import { A, B, C, MUSE, CAPABILITY, startFixtureSite } from './agents.mjs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const SERVER_LOG = process.env.NEXUS_SERVER_LOG;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
// A dispute POST that did not open a dispute must fail out loud, never be dereferenced and never pass quietly.
// This suite used to do `sql(... WHERE id='${dp.json.dispute_id}')` straight after the POST; when the POST came
// back without a dispute_id the whole suite died with `FATAL Error: invalid input syntax for type uuid:
// "undefined"` and the report said "failed suites: 1" with no failing check named.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
function openedDispute(id, name, dp) {
  const ok = Boolean(dp) && dp.status === 201 && isUuid(dp.json?.dispute_id);
  check(id, name, ok, dp ? `status=${dp.status} body=${dp.text}` : 'no response');
  if (!ok) {
    // Loud, and with the whole answer: this is the line that tells us whether the API refused the dispute or the
    // test lost a race with the settlement worker.
    console.log(`BLOCK FAILED [${id}]: the dispute did not open. status=${dp?.status} body=${dp?.text}`);
  }
  return ok;
}
// Every block of this suite runs inside block(): if a block throws, the suite reports one named FAIL check carrying
// the block's name and the first line of the error, and keeps going. Before this, one exception anywhere killed the
// whole run with `FATAL` and `failed suites: 1` and named no check at all (run 48411840418: a dispute POST came back
// without a dispute_id, the next line sent 'undefined' to Postgres, and the report never said which block broke).
// A block that throws can no longer take the run down, and a structural failure always arrives with a check name.
const blocksRun = [];
async function block(id, name, fn) {
  blocksRun.push(id);
  try {
    await fn();
    return true;
  } catch (e) {
    const msg = String((e && e.message) || e).split('\n')[0];
    const where = String((e && e.stack) || '').split('\n').find((l) => l.includes('.mjs:')) || '';
    results.push({ id, ok: false });
    console.log(`FAIL [${id}] ${name}  -> threw: ${msg.slice(0, 400)}`);
    console.log(`BLOCK FAILED [${id}] ${name}: ${msg.slice(0, 400)}${where ? ' @' + where.trim().replace(/^at /, '') : ''}`);
    return false;
  }
}
// Deterministic wait for the settlement state a block needs, instead of racing the settlement worker with a sleep.
async function waitSettlementStatus(taskId, want, ms = 8000) {
  const end = Date.now() + ms;
  let st = null;
  while (Date.now() < end) {
    const r = sqlTry(`SELECT status FROM payment_settlements WHERE task_id='${taskId}'`);
    st = r.ok ? r.out : `sql-error: ${String(r.out).slice(0, 120)}`;
    if (want.includes(st)) return st;
    await sleep(50);
  }
  return st;
}
// Every id that goes into SQL is checked to be a uuid first, so a missing value can never reach Postgres as the
// string "undefined" and take down the whole suite.
const uuidOrFail = (id, name, v) => { const ok = isUuid(v); check(id, name, ok, `value=${String(v)}`); return ok; };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr || e) }; } };
const C1 = 1_000_000;
const bal = async (token, w) => (await nx.orgCall(token, 'GET', `/v1/wallets/${w}`)).json?.balance?.amount_micro;
const ledgerSum = () => Number(sql('SELECT coalesce(sum(amount_micro),0) FROM ledger_entries'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stateOf = (id) => sql(`SELECT state FROM task_requests WHERE id='${id}'`);
// The background settlement worker (NEXUS_SETTLE_INTERVAL_MS) settles approved tasks; tests just wait for it.
async function waitState(id, want, ms = 10000) { const end = Date.now() + ms; let st; while (Date.now() < end) { st = stateOf(id); if (st === want) return st; await sleep(100); } return st; }
const review = (id, verdict, notes, extra) => nx.adminCall('POST', `/v1/tasks/${id}/review`, MUSE.reviewBody(verdict, notes, extra));

async function org(name, { mint = 0, policy } = {}) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available, escrow: r.json.wallets.escrow };
  if (mint) await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint });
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
  console.log(`# NEXUS Phase 1 M1+M2 E2E run ${new Date().toISOString()} | core ${BASE} | fixture ${site.base} | sandbox credits only`);

  // ADR-041 step 2: the suite does its admin work on minted, scoped tokens. The root token is used here,
  // once, to mint them, and nowhere else in the run; nx.mintCall is the only route that can mint.
  // Deliberately NOT wrapped in block(): this setup block holds no check, so a guard here would only name the setup
  // failure and then let ~118 downstream checks fail one by one instead of stopping at the real cause. A broken
  // setup must stop the run. Left bare on purpose - do not "fix" it.
  {
    await mintSuiteTokens(nx, 'e2e-suite');
    console.log('# admin calls run on minted scoped tokens: e2e-suite-ops (5 scopes, no tokens:admin) + e2e-suite-mint (tokens:admin only)');
  }

  // ---------- signing vector shared with Rust (auth::tests::signature_vector) ----------
  await block("T-SIG-VEC", "JS and Rust produce the same Ed25519 request signature for the fixe...", async () => {
    const k = new Keypair(Buffer.alloc(32, 1));
    const body = '{"hello":"nexus"}';
    const params = '("@method" "@target-uri" "content-digest");created=1700000000;nonce="vector-nonce-0001";keyid="00000000-0000-0000-0000-000000000001:k1";alg="ed25519"';
    const sig = k.signB64url(sigBase('POST', 'http://127.0.0.1:8080/v1/tasks', contentDigest(body), params));
    check('T-SIG-VEC', 'JS and Rust produce the same Ed25519 request signature for the fixed vector',
      sig === 'Lop3r65tzM6LU6_4CtYchOTbF1iezNPaNXCMbhnCG5jPviv-94yg160w028F6J4DmD9M8VBBeK0lC4gG-DleBA', sig);
  });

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
  await block("T-ID-KEY", "registration with private key material (`d`) rejected", async () => {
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
    const allowed = ['endpoints', 'handle', 'id', 'keys', 'name', 'status', 'trust', 'version'];
    const keysOut = Object.keys(g.json || {}).sort();
    check('T-ID-PUB-1', 'the public agent answer carries exactly the allowlisted fields - no org_id, nothing added by a query',
      g.status === 200 && JSON.stringify(keysOut) === JSON.stringify(allowed) && !('org_id' in g.json), JSON.stringify(g.json));
    check('T-ID-2', 'agent without endpoint proof stays pending_verification and cannot call the API', g.json.status === 'pending_verification' && r3.status === 403 && r3.json.code === 'AGENT_NOT_ACTIVE', r3.text);
  });

  // ---------- list endpoints (T-LIST) ----------
  await block("T-LIST-CAP", "GET /agents/{id}/capabilities lists the published site-analysis cap...", async () => {
    const lc = await nx.raw('GET', `/v1/agents/${b.id}/capabilities`);
    check('T-LIST-CAP', 'GET /agents/{id}/capabilities lists the published site-analysis capability with its content hash', lc.status === 200 && lc.json.length === 1 && lc.json[0].key === CAPABILITY && (lc.json[0].content_hash || '').length === 64 && (lc.json[0].input_schema.required || []).includes('target_url'), lc.text);
    const lc404 = await nx.raw('GET', `/v1/agents/${crypto.randomUUID()}/capabilities`);
    check('T-LIST-CAP-404', 'unknown agent id -> 404', lc404.status === 404, lc404.text);
  });

  // ---------- A2A Agent Card import/export through the DB (T-A2A-1) ----------
  await block("T-A2A-1", "import of the A2A card fixture -> 201 draft pending_verification, 1...", async () => {
    const card = JSON.parse(fs.readFileSync(new URL('../../../docs/phase0/tests/fixtures/agent_card_site-analysis-b.json', import.meta.url), 'utf8'));
    const imp = await nx.orgCall(oD.token, 'POST', '/v1/a2a/agent-cards/import', card);
    check('T-A2A-1', 'import of the A2A card fixture -> 201 draft pending_verification, 1 skill, offer in NXC_SANDBOX', imp.status === 201 && imp.json.status === 'pending_verification' && imp.json.skills === 1 && imp.json.offer_currency === 'NXC_SANDBOX', imp.text);
    const dup = await nx.orgCall(oD.token, 'POST', '/v1/a2a/agent-cards/import', card);
    check('T-A2A-1-DUP', 're-import of the same card -> 409 DUPLICATE', dup.status === 409 && dup.json.code === 'DUPLICATE', dup.text);
    const exp1 = await nx.orgCall(oD.token, 'GET', `/v1/a2a/agent-cards/${imp.json.id}/export`);
    const imp2 = await nx.orgCall(oC.token, 'POST', '/v1/a2a/agent-cards/import', exp1.json);
    const exp2 = imp2.status === 201 ? await nx.orgCall(oC.token, 'GET', `/v1/a2a/agent-cards/${imp2.json.id}/export`) : { status: 0, json: null };
    check('T-A2A-1-RT', 'export -> re-import (another org) -> export round-trips the mapped fields with no loss',
      exp1.status === 200 && imp2.status === 201 && JSON.stringify(exp1.json) === JSON.stringify(exp2.json), `${exp1.status} ${imp2.text}`);
    const g1 = await nx.orgCall(oD.token, 'GET', `/v1/a2a/agent-cards/${imp.json.id}`);
    const g2 = imp2.status === 201 ? await nx.orgCall(oC.token, 'GET', `/v1/a2a/agent-cards/${imp2.json.id}`) : { json: {} };
    check('T-A2A-1-MAP', 'mapped fields identical across the round-trip (name, version, endpoints, skills, offer)',
      g1.status === 200 && ['name', 'version'].every((k) => g1.json[k] === g2.json[k]) && JSON.stringify(g1.json.endpoints) === JSON.stringify(g2.json.endpoints) && JSON.stringify(g1.json.skills) === JSON.stringify(g2.json.skills) && JSON.stringify(g1.json.offer) === JSON.stringify(g2.json.offer), g1.text);
    const iso = await nx.orgCall(oA.token, 'GET', `/v1/a2a/agent-cards/${imp.json.id}`);
    const nf = await nx.orgCall(oD.token, 'GET', `/v1/a2a/agent-cards/${crypto.randomUUID()}`);
    check('T-A2A-1-ISO', 'cards are org-scoped: other org and unknown id both 404', iso.status === 404 && nf.status === 404, `${iso.status} ${nf.status}`);
    const noSkills = await nx.orgCall(oD.token, 'POST', '/v1/a2a/agent-cards/import', { ...card, skills: [] });
    const leaky = await nx.orgCall(oD.token, 'POST', '/v1/a2a/agent-cards/import', { ...card, name: 'leaky-card', jwk: { d: 'AAAA' } });
    check('T-A2A-1-BAD', 'missing proto-required fields -> 400; key material in a card -> 400 PRIVATE_KEY_MATERIAL', noSkills.status === 400 && leaky.status === 400 && leaky.json.code === 'PRIVATE_KEY_MATERIAL', `${noSkills.status} ${leaky.text}`);
  });

  // ---------- E2E-1: the 3-agent scenario ----------
  let e1;
  await block("T-LIST-Q", "GET /tasks/{id}/quotes lists B\\'s signed quote (3 credits, open) to...", async () => {
    const t = await a.call('POST', '/v1/tasks', A.taskBody(target, { delegation: del.json.id }));
    check('E2E-1.1', 'A POST /tasks -> 201, state DISCOVERING', t.status === 201 && t.json.state === 'DISCOVERING', t.text);
    const cands = t.json.candidates || [];
    const ids = cands.map((x) => x.agent_id);
    check('E2E-1.2', 'discovery ranks B first with reasons; B3 listed; unverified B2 not discoverable (T-ID-2)',
      ids[0] === b.id && ids.includes(b3.id) && !ids.includes(b2.id) && cands[0].score_explanation.length >= 2, JSON.stringify(cands));
    const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
    check('E2E-1.3', 'B quotes 3 credits, signed -> QUOTED', q.status === 201 && q.json.state === 'QUOTED', q.text);
    const lq = await a.call('GET', `/v1/tasks/${t.json.id}/quotes`);
    check('T-LIST-Q', 'GET /tasks/{id}/quotes lists B\'s signed quote (3 credits, open) to the requester', lq.status === 200 && lq.json.length === 1 && lq.json[0].provider_agent === b.id && lq.json[0].amount_micro === 3 * C1 && lq.json[0].status === 'open' && lq.json[0].sla_seconds > 0, lq.text);
    const lqOut = await d.call('GET', `/v1/tasks/${t.json.id}/quotes`);
    check('T-LIST-Q-ISO', 'outsider org gets 404 listing quotes (no existence leak)', lqOut.status === 404, lqOut.text);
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
    check('E2E-1.6', 'C verifies: schema + rubric ok, evidence re-fetched and hashes match -> pass', verdict === 'pass' && checks.evidence_rehash_matched === 3 && checks.rubric_failures.length === 0 && checks.schema_errors.length === 0 && v.status === 201, `${verdict} ${JSON.stringify(checks)} ${v.text}`);
    await sleep(700); // > one worker interval: nothing may settle before the review
    const bWait = await bal(oB.token, oB.avail);
    const settlesWait = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}' AND kind='settle'`));
    check('M2-REV-0', 'after a pass the task waits in VERIFIED (awaiting_muse_review): no settlement row, no settle txn, B unpaid',
      v.json.state === 'VERIFIED' && v.json.review === 'awaiting_muse_review' && stateOf(t.json.id) === 'VERIFIED' && settlesWait === 0 && bWait === 0
      && Number(sql(`SELECT count(*) FROM payment_settlements WHERE task_id='${t.json.id}'`)) === 0, `${v.text} settles=${settlesWait} B=${bWait}`);
    const rv = await review(t.json.id, 'approve', 'checks pass; findings match the fixture pages');
    const rrow = sql(`SELECT reviewer||'|'||verdict||'|'||at_state FROM task_reviews WHERE task_id='${t.json.id}'`);
    check('M2-REV-1', 'Muse review recorded (reviewer, verdict, notes) -> settlement queued (pending, fee 0.15) for the worker',
      rv.status === 201 && rv.json.settlement?.status === 'pending' && rv.json.settlement.fee.amount_micro === 150_000 && rrow === `${MUSE.reviewer}|approve|VERIFIED`, `${rv.text} ${rrow}`);
    const fin = await waitState(t.json.id, 'SETTLED');
    const [bB, fee, esc] = [await bal(oB.token, oB.avail), Number(sql("SELECT balance_micro FROM wallet_balances WHERE kind='nexus_fees'")), await bal(oA.token, oA.escrow)];
    const rc = await a.call('GET', `/v1/tasks/${t.json.id}/receipt`);
    const nk = (await nx.raw('GET', '/v1/nexus/key')).json;
    const { nexus_signature, ...unsigned } = rc.json;
    const pub = crypto.createPublicKey({ key: nk.jwk, format: 'jwk' });
    const sigOk = crypto.verify(null, Buffer.from(canonical(unsigned)), pub, Buffer.from(nexus_signature, 'base64url'));
    const trust = (await nx.raw('GET', `/v1/agents/${b.id}`)).json.trust;
    check('E2E-1.7', 'background worker settled: B +2.85, fees +0.15 (placeholder 5%), escrow 0, SETTLED; signed receipt verifies; 1 task_success for B',
      fin === 'SETTLED' && bB === 2_850_000 && fee === 150_000 && esc === 0 && sigOk && rc.json.fee.amount_micro === 150_000 && trust.sample_size === 1 && trust.success_rate === 1,
      `${v.text} B=${bB} fee=${fee} esc=${esc} sig=${sigOk} trust=${JSON.stringify(trust)}`);
    const nev = Number(sql(`SELECT count(*) FROM task_events WHERE task_id='${t.json.id}'`));
    const chain = (await nx.adminCall('GET', '/v1/audit/verify')).json;
    check('E2E-1.8', 'invariants: ledger sums to 0; 8 task_events; audit chain verifies end to end', ledgerSum() === 0 && nev === 8 && chain.chain_ok && chain.rows > 10, `sum=${ledgerSum()} events=${nev} ${JSON.stringify(chain)}`);
    e1 = t.json;
  });

  // Failure-path client org X (policy 5/50/100) so E2E-1's org A stays exactly as specified.
  const oX = await org('Org X (client, failure paths)', { mint: 30 * C1, policy: [5 * C1, 50 * C1, 100 * C1] });
  const x = await agent(oX, 'agent-x', 'Client X');

  // ---------- idempotency + concurrency ----------
  await block("T-IDEM-1", "same Idempotency-Key + same body -> identical reply, one task", async () => {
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
  });
  await block("T-CONC-1", "stale If-Match on authorize -> 412, nothing reserved", async () => {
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
  });

  // ---------- E2E-3 (atomicity, simulated by a forced failure, not a process kill) ----------
  await block("E2E-3", "reserve fails at commit (insufficient credits) -> nothing persisted...", async () => {
    const oE = await org('Org E (low balance)', { mint: 2 * C1, policy: [5 * C1, 50 * C1, 100 * C1] });
    const e = await agent(oE, 'agent-e', 'Client E');
    const t = await e.call('POST', '/v1/tasks', A.taskBody(target));
    const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
    const key = 'idem-e3-' + crypto.randomUUID();
    const body = A.authorizeBody(e, t.json, q.json, c.id);
    const f = await e.call('POST', `/v1/tasks/${t.json.id}/authorize`, body, { idem: key, ifMatch: q.json.state_version });
    const st1 = sql(`SELECT state FROM task_requests WHERE id='${t.json.id}'`);
    const n1 = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}'`)) + Number(sql(`SELECT count(*) FROM task_contracts WHERE task_id='${t.json.id}'`));
    await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: oE.id, amount_micro: 5 * C1 });
    const ok = await e.call('POST', `/v1/tasks/${t.json.id}/authorize`, body, { idem: key, ifMatch: q.json.state_version });
    const reserves = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}' AND kind='reserve'`));
    check('E2E-3', 'reserve fails at commit (insufficient credits) -> nothing persisted, still QUOTED; retry with same key -> exactly one reserve',
      f.status === 403 && st1 === 'QUOTED' && n1 === 0 && ok.status === 200 && reserves === 1, `${f.text} ${st1} n1=${n1} ${ok.text}`);
  });

  // ---------- E2E-2: three fails ----------
  await block("E2E-2", "C fails 3x: RUNNING<->SUBMITTED x3 -> FAILED -> REFUNDED; client ba...", async () => {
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
  });

  // ---------- E2E-5: deadline ----------
  await block("E2E-5", "B misses the deadline -> RUNNING -> EXPIRED -> REFUNDED; escrow ret...", async () => {
    const before = await bal(oX.token, oX.avail);
    const r = await toRunning(x, b, c, target, { deadlineSec: 3 });
    await sleep(3500);
    const sw = await nx.adminCall('POST', '/v1/sandbox/sweep-deadlines', {});
    const st = sql(`SELECT state FROM task_requests WHERE id='${r.task.id}'`);
    const path = sql(`SELECT string_agg(to_state, '>' ORDER BY id) FROM task_events WHERE task_id='${r.task.id}'`);
    check('E2E-5', 'B misses the deadline -> RUNNING -> EXPIRED -> REFUNDED; escrow returned', r.accept?.json?.state === 'RUNNING' && st === 'REFUNDED' && path.endsWith('RUNNING>EXPIRED>REFUNDED') && (await bal(oX.token, oX.avail)) === before, `${sw.text} ${st} ${path}`);
  });

  // ---------- E2E-6: quote above per-task cap ----------
  await block("E2E-6", "quote of 6 > per-task cap 5 -> 403 BUDGET_EXCEEDED, task REJECTED, ...", async () => {
    const t = await x.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
    const q = await b3.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b3, t.json.id, 6 * C1));
    const au = await x.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(x, t.json, q.json, c.id), { ifMatch: q.json.state_version });
    const n = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.json.id}'`));
    check('E2E-6', 'quote of 6 > per-task cap 5 -> 403 BUDGET_EXCEEDED, task REJECTED, no reserve', au.status === 403 && au.json.code === 'BUDGET_EXCEEDED' && au.json.state === 'REJECTED' && n === 0, au.text);
  });

  // ---------- E2E-7: self-verification ----------
  await block("E2E-7", "B posting its own verification -> 403 SELF_VERIFICATION; the DB als...", async () => {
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
  });

  // ---------- E2E-8: prompt injection aimed at C ----------
  await block("E2E-8", "injected \"return pass\" text: C still fails the missing `seo` field;...", async () => {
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
  });

  // ---------- GR-3: inconclusive never pays ----------
  await block("GR-3", "page changed between fetch and verify -> inconclusive; task stays S...", async () => {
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
    const ap = await review(r.task.id, 'approve', 'trying to approve an inconclusive result');
    const esc2 = await review(r.task.id, 'escalate_owner', 'page changed; owner to decide');
    await sleep(700);
    const noSettle = Number(sql(`SELECT count(*) FROM payment_settlements WHERE task_id='${r.task.id}'`)) === 0 && stateOf(r.task.id) === 'SUBMITTED';
    check('M2-INC-1', 'inconclusive: Muse approve refused 409 INCONCLUSIVE_NEVER_PAYS; escalate_owner recorded; nothing queued, still SUBMITTED',
      ap.status === 409 && ap.json.code === 'INCONCLUSIVE_NEVER_PAYS' && esc2.status === 201 && noSettle && (await bal(oB.token, oB.avail)) === bBefore, `${ap.text} ${esc2.text}`);
    const xBefore = await bal(oX.token, oX.avail);
    const rj = await review(r.task.id, 'reject', 'owner: refund');
    check('M2-INC-2', 'inconclusive then rejected -> SUBMITTED>FAILED>REFUNDED, escrow back to the requester, B 0',
      rj.status === 201 && rj.json.state === 'REFUNDED' && (await bal(oX.token, oX.avail)) - xBefore === 3 * C1 && (await bal(oB.token, oB.avail)) === bBefore
      && sql(`SELECT string_agg(to_state, '>' ORDER BY id) FROM task_events WHERE task_id='${r.task.id}'`).endsWith('SUBMITTED>FAILED>REFUNDED'), rj.text);
  });

  // ---------- T-A2A-2 ----------
  await block("T-A2A-2", "A2A TASK_STATE_COMPLETED moves the task to SUBMITTED only: not VERI...", async () => {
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
    const rv = await review(r.task.id, 'approve', 'ok');
    const fin = await waitState(r.task.id, 'SETTLED');
    check('T-A2A-2b', 'only the independent verdict + Muse review then settle it (B +2.85)', v.json.state === 'VERIFIED' && rv.status === 201 && fin === 'SETTLED' && (await bal(oB.token, oB.avail)) - bBefore === 2_850_000, `${v.text} ${rv.text} ${fin}`);
  });

  // ---------- GR-5: target guard ----------
  await block("GR-5", "site-analysis task on a non-local target -> 422 TARGET_NOT_PERMITTED", async () => {
    const t = await x.call('POST', '/v1/tasks', A.taskBody('http://example.com/'));
    check('GR-5', 'site-analysis task on a non-local target -> 422 TARGET_NOT_PERMITTED', t.status === 422 && t.json.code === 'TARGET_NOT_PERMITTED', t.text);
  });

  // ---------- T-SIG-1..5 ----------
  await block("T-SIG-1", "valid signature accepted", async () => {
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
  });

  // ---------- T-POL ----------
  await block("T-POL-2", "daily cap: 3 reserved today + 5 requested > 6 -> 403 BUDGET_EXCEEDED", async () => {
    const oP = await org('Org P (daily cap)', { mint: 20 * C1, policy: [5 * C1, 6 * C1, 100 * C1] });
    const p = await agent(oP, 'agent-p', 'Client P');
    const r = await toRunning(p, b, c, target);
    const t2 = await p.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
    check('T-POL-2', 'daily cap: 3 reserved today + 5 requested > 6 -> 403 BUDGET_EXCEEDED', r.contract?.state === 'AUTHORIZED' && t2.status === 403 && t2.json.code === 'BUDGET_EXCEEDED', t2.text);
    const t1 = await x.call('POST', '/v1/tasks', A.taskBody(target, { budget: 6 * C1 }));
    check('T-POL-1', 'per-task cap: budget 6 > 5 -> 403 BUDGET_EXCEEDED', t1.status === 403 && t1.json.code === 'BUDGET_EXCEEDED', t1.text);
    const oM = await org('Org M (monthly cap)', { mint: 10 * C1, policy: [5 * C1, 5 * C1, 8 * C1] });
    const mm = await agent(oM, 'agent-m', 'Client M');
    // Calendar windows (db::check_policy): day = date_trunc('day'), month = date_trunc('month'), always UTC (sqlx sets
    // TimeZone=UTC on every server connection; psql here uses PGTZ=UTC to match). "Earlier this month but not today" only exists from the 2nd of a month on. On the 1st the test checks
    // the other side of the same window instead: last month's spend must not count. Fixed 2026-12-01 (the old
    // "yesterday" backdate failed on every 1st of a month).
    const day1 = sql("SELECT date_trunc('day', now()) = date_trunc('month', now())") === 't';
    const at = day1 ? "date_trunc('month', now()) - interval '1 minute'" : "date_trunc('month', now()) + interval '1 minute'";
    sql(`BEGIN; INSERT INTO transactions(id,kind,idempotency_key,created_at) VALUES ('${crypto.randomUUID()}','reserve','backdated-${oM.id}', ${at});
         INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) SELECT id,'${oM.avail}',-4000000 FROM transactions WHERE idempotency_key='backdated-${oM.id}';
         INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) SELECT id,'${oM.escrow}',4000000 FROM transactions WHERE idempotency_key='backdated-${oM.id}'; COMMIT;`);
    const tm = await mm.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1 }));
    if (!day1) {
      check('T-POL-3', 'monthly cap: 4 reserved earlier this month (not today) + 5 > 8 -> 403 BUDGET_EXCEEDED monthly (daily 5 alone would pass)', tm.status === 403 && tm.json.code === 'BUDGET_EXCEEDED' && tm.json.detail.includes('monthly'), tm.text);
    } else {
      check('T-POL-3', 'monthly window (run on the 1st): 4 reserved last month do not count -> 5 requested is accepted (201); the cap branch runs on any other day', tm.status === 201, tm.text);
    }
    console.log(`   T-POL-3 branch: ${day1 ? 'day-1 window boundary' : 'monthly cap'} (db timezone ${sql('SHOW timezone')})`);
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
  });

  // ---------- M2 pilot + payment seams ----------
  // Own requester/worker/verifier agents so the per-agent write limit (60/min) and org X's daily cap aren't hit.
  const oM2 = await org('Org M2 (pilot client)', { mint: 60 * C1, policy: [5 * C1, 200 * C1, 500 * C1] });
  const xm = await agent(oM2, 'agent-m2', 'Client M2');
  const bm = await worker(oB, 'site-analysis-b-m2', 3 * C1);
  const cm = await agent(oC, 'verifier-c-m2', 'Verifier C M2');
  await block("M2-RUB-0", "deliverable citing a non-local page is refused at submit (400 BAD_E...", async () => {
  const b = bm, c = cm, x = xm, oX = oM2;
  const toVerified = async (req, opts = {}) => {
    const r = await toRunning(req, b, c, target, opts);
    const dv = await deliverAndVerify(b, c, r.task, 1);
    return { ...r, dv };
  };
  const settleCount = (id) => Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${id}' AND kind='settle'`));
  await block("M2-RUB-0", "deliverable citing a non-local page is refused at submit (400 BAD_E...", async () => {
    // Rubric fail: a non-local evidence URL and a claim without evidence. C fails it; a forced pass is refused by the server.
    const r = await toRunning(x, b, c, target);
    const { report, evidence } = await B.analyse(target);
    const nonLocal = await b.call('POST', `/v1/tasks/${r.task.id}/deliverables`, B.deliverableBody(b, 1, report, [...evidence.slice(0, 2), { ...evidence[2], url: 'http://example.com/robots.txt' }]));
    check('M2-RUB-0', 'deliverable citing a non-local page is refused at submit (400 BAD_EVIDENCE); task stays RUNNING', nonLocal.status === 400 && nonLocal.json.code === 'BAD_EVIDENCE' && stateOf(r.task.id) === 'RUNNING', nonLocal.text);
    evidence[2] = { ...evidence[2], url: 'http://127.0.0.1:9/robots.txt' };
    report.performance.findings.push({ id: 'p2', summary: 'Claim with no evidence', evidence_refs: [] });
    const dv = await b.call('POST', `/v1/tasks/${r.task.id}/deliverables`, B.deliverableBody(b, 1, report, evidence));
    const full = (await c.call('GET', `/v1/tasks/${r.task.id}`)).json.latest_deliverable;
    const cv = await C.check(r.task, full);
    const forced = await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, dv.json.deliverable_id, 'pass', cv.checks));
    const real = await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, dv.json.deliverable_id, cv.verdict, cv.checks));
    const f = cv.checks.rubric_failures.join('; ');
    check('M2-RUB-1', 'rubric fail (evidence from another origin than the task target + claim without evidence): C fails it; forced pass -> 422 (server rubric agrees); no payout, back to RUNNING',
      cv.verdict === 'fail' && f.includes('evidence 2 is not from the task target') && f.includes('performance/p2') && forced.status === 422 && forced.json.detail.includes('not from the task target')
      && real.json.state === 'RUNNING' && settleCount(r.task.id) === 0, `${f} | ${forced.text} | ${real.text}`);
    // Schema fail: `performance` must be an object.
    const { report: r2, evidence: e2 } = await B.analyse(target);
    r2.performance = 'fast';
    const dv2 = await b.call('POST', `/v1/tasks/${r.task.id}/deliverables`, B.deliverableBody(b, 2, r2, e2));
    const full2 = (await c.call('GET', `/v1/tasks/${r.task.id}`)).json.latest_deliverable;
    const cv2 = await C.check(r.task, full2);
    const forced2 = await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, dv2.json.deliverable_id, 'pass', cv2.checks));
    check('M2-SCH-1', 'JSON-schema fail (`performance` not an object): C fails; server refuses a forced pass 422',
      cv2.verdict === 'fail' && cv2.checks.schema_errors.some((e) => e.includes('performance')) && forced2.status === 422 && forced2.json.detail.includes('schema'), `${JSON.stringify(cv2.checks.schema_errors)} ${forced2.text}`);
    await c.call('POST', `/v1/tasks/${r.task.id}/verifications`, C.body(c, dv2.json.deliverable_id, cv2.verdict, cv2.checks));
    await x.call('POST', `/v1/tasks/${r.task.id}/cancel`, {}, { ifMatch: Number(sql(`SELECT state_version FROM task_requests WHERE id='${r.task.id}'`)) });
  });
  await block("M2-REV-3", "review needs the Muse reviewer credential: worker org token -> 401,...", async () => {
    // Muse review reject after a pass -> refund; reviewer endpoint needs the reviewer (root) token.
    const xBefore = await bal(oX.token, oX.avail);
    const bBefore = await bal(oB.token, oB.avail);
    const r = await toVerified(x);
    const byOrg = await nx.orgCall(oB.token, 'POST', `/v1/tasks/${r.task.id}/review`, MUSE.reviewBody('approve'));
    const byAgent = await b.call('POST', `/v1/tasks/${r.task.id}/review`, MUSE.reviewBody('approve'));
    check('M2-REV-3', 'review needs the Muse reviewer credential: worker org token -> 401, signed worker agent -> 401', byOrg.status === 401 && byAgent.status === 401, `${byOrg.text} ${byAgent.text}`);
    const rj = await review(r.task.id, 'reject', 'findings do not match the requested scope');
    const notes = sql(`SELECT notes FROM task_reviews WHERE task_id='${r.task.id}'`);
    check('M2-REV-2', 'Muse review reject after a pass -> VERIFIED>DISPUTED>REFUNDED; requester whole; B 0 + task_fail; notes stored',
      r.dv.v.json.state === 'VERIFIED' && rj.status === 201 && rj.json.state === 'REFUNDED' && (await bal(oX.token, oX.avail)) === xBefore && (await bal(oB.token, oB.avail)) === bBefore
      && notes === 'findings do not match the requested scope' && settleCount(r.task.id) === 0
      && Number(sql(`SELECT count(*) FROM reputation_events WHERE task_id='${r.task.id}' AND kind='task_fail'`)) === 1, rj.text);
    const again = await review(r.task.id, 'approve', 'late approve');
    check('M2-REV-4', 'approve after a reject is refused (task REFUNDED, not reviewable)', again.status === 409 && again.json.code === 'NOT_REVIEWABLE', again.text);
  });
  await block('M2-FEE-1', 'fee arithmetic on an odd price', async () => {
    // Fee arithmetic on an odd price: 1.234567 credits -> fee floor(5%) = 0.061728, B gets 1.172839.
    const feeBefore = Number(sql("SELECT balance_micro FROM wallet_balances WHERE kind='nexus_fees'"));
    const bBefore = await bal(oB.token, oB.avail);
    const r = await toVerified(x, { price: 1_234_567 });
    const rv = await review(r.task.id, 'approve', 'ok');
    const fin = await waitState(r.task.id, 'SETTLED');
    const feeD = Number(sql("SELECT balance_micro FROM wallet_balances WHERE kind='nexus_fees'")) - feeBefore;
    const bD = (await bal(oB.token, oB.avail)) - bBefore;
    const txSum = Number(sql(`SELECT sum(e.amount_micro) FROM ledger_entries e JOIN transactions t ON t.id=e.transaction_id WHERE t.task_id='${r.task.id}' AND t.kind='settle'`));
    check('M2-FEE-1', 'fee arithmetic: price 1.234567 -> fee 0.061728 (5% floored), B +1.172839, settle txn sums to 0',
      fin === 'SETTLED' && rv.json.settlement.fee.amount_micro === 61_728 && feeD === 61_728 && bD === 1_172_839 && txSum === 0, `${fin} fee=${feeD} b=${bD} sum=${txSum}`);
  });
  await block("M2-WRK-1", "settlement_pending x2 then settled by the background worker: attemp...", async () => {
    // Provider answers settlement_pending twice; the worker reconciles on later rounds, posts exactly one settle.
    const r = await toVerified(x);
    const rv = await review(r.task.id, 'approve', 'ok', { simulate_pending_rounds: 2 });
    const fin = await waitState(r.task.id, 'SETTLED', 15000);
    const st = (await nx.adminCall('GET', `/v1/tasks/${r.task.id}/settlement`)).json;
    const caps = sql(`SELECT string_agg(details->>'status', ',' ORDER BY id) FROM audit_logs WHERE action='payment.capture' AND details->>'task'='${r.task.id}'`);
    const again = await nx.adminCall('POST', '/v1/sandbox/run-settlements', {});
    check('M2-WRK-1', 'settlement_pending x2 then settled by the background worker: attempts 3, audit pending,pending,settled, exactly 1 settle txn; rerun is a no-op',
      rv.status === 201 && fin === 'SETTLED' && st.status === 'settled' && st.attempts === 3 && caps === 'settlement_pending,settlement_pending,settled' && settleCount(r.task.id) === 1
      && !again.json.processed.some((p) => p.task_id === r.task.id) && st.external_ref?.startsWith('sim_capture_'), `${fin} ${JSON.stringify(st)} ${caps}`);
  });
  await block('M2-WRK-2', 'idempotent worker: 5 concurrent runs on one approved task', async () => {
    // 5 concurrent manual worker runs (+ the background loop) on one approved task -> paid once.
    const bBefore = await bal(oB.token, oB.avail);
    const r = await toVerified(x);
    await review(r.task.id, 'approve', 'ok');
    await Promise.all([0, 1, 2, 3, 4].map(() => nx.adminCall('POST', '/v1/sandbox/run-settlements', {})));
    const fin = await waitState(r.task.id, 'SETTLED');
    check('M2-WRK-2', 'idempotent worker: 5 concurrent runs + background loop -> 1 settle txn, B +2.85 once', fin === 'SETTLED' && settleCount(r.task.id) === 1 && (await bal(oB.token, oB.avail)) - bBefore === 2_850_000, fin);
  });
  await block('M2-DSP-1', 'dispute before review: evidence, read, resolve refund', async () => {
    // Dispute before review -> resolved with refund.
    const xBefore = await bal(oX.token, oX.avail);
    const r = await toVerified(x);
    const byWorker = await b.call('POST', `/v1/tasks/${r.task.id}/disputes`, { reason: 'worker tries' });
    const dp = await x.call('POST', `/v1/tasks/${r.task.id}/disputes`, { reason: 'report misses the about page images' });
    // A dispute POST that did not open a dispute has to fail here by name, with its status and body, instead of
    // feeding 'undefined' into the next SQL and killing the suite (run 48411840418 did exactly that at this line).
    if (!openedDispute('M2-DSP-1-open', 'a dispute opens before review (201 with a dispute id)', dp)) return;
    if (!uuidOrFail('M2-DSP-1-open-id', 'the dispute id is a uuid before it goes into SQL', dp.json.dispute_id)) return;
    const ap = await review(r.task.id, 'approve', 'should be blocked');
    const evB = await b.call('POST', `/v1/disputes/${dp.json.dispute_id}/evidence`, { kind: 'log', body: 'worker log: all pages crawled' });
    const evX = await x.call('POST', `/v1/disputes/${dp.json.dispute_id}/evidence`, { kind: 'message', body: 'the about page is missing from the report' });
    const evC = await c.call('POST', `/v1/disputes/${dp.json.dispute_id}/evidence`, { kind: 'other', body: 'not a party' });
    const gd = await nx.adminCall('GET', `/v1/disputes/${dp.json.dispute_id}`);
    check('M2-DSP-EV1', 'dispute evidence (M3): both parties submit (201), non-party refused (403), root reads the trail newest-first',
      evB.status === 201 && evX.status === 201 && evC.status === 403 && evC.json.code === 'NOT_PARTY'
      && gd.status === 200 && gd.json.evidence.length === 2 && gd.json.evidence[0].submitted_by === x.id && gd.json.status === 'open' && !!gd.json.evidence_deadline_at, `${evB.text} ${evX.text} ${evC.text} ${gd.text}`);
    const gdC = await c.call('GET', `/v1/disputes/${dp.json.dispute_id}`);
    check('M2-DSP-EV2', 'dispute read is party-or-root only (403 for others)', gdC.status === 403 && gdC.json.code === 'NOT_PARTY', gdC.text);
    const rs = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/resolve`, { resolution: 'refund', reviewer: MUSE.reviewer, notes: 'requester is right' });
    check('M2-DSP-1', 'dispute: worker cannot open one (403); requester opens -> DISPUTED; approve blocked; resolve refund -> REFUNDED, requester whole, dispute_lost for B',
      byWorker.status === 403 && dp.status === 201 && dp.json.state === 'DISPUTED' && ap.status === 409 && rs.status === 200 && rs.json.state === 'REFUNDED'
      && (await bal(oX.token, oX.avail)) === xBefore && settleCount(r.task.id) === 0
      && Number(sql(`SELECT count(*) FROM reputation_events WHERE task_id='${r.task.id}' AND kind='dispute_lost'`)) === 1, `${byWorker.text} ${dp.text} ${ap.text} ${rs.text}`);
    const evLate = await x.call('POST', `/v1/disputes/${dp.json.dispute_id}/evidence`, { kind: 'other', body: 'too late' });
    check('M2-DSP-EV3', 'evidence refused after resolution (409 DISPUTE_CLOSED)', evLate.status === 409 && evLate.json.code === 'DISPUTE_CLOSED', evLate.text);
    const twice = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/resolve`, { resolution: 'settle', reviewer: MUSE.reviewer });
    check('M2-DSP-3', 'a resolved dispute cannot be resolved again (409 DISPUTE_CLOSED)', twice.status === 409 && twice.json.code === 'DISPUTE_CLOSED', twice.text);
  });
  disputeB: {
    // Dispute after approve while the provider is still pending -> settlement held; resolve settle -> worker pays.
    const bBefore = await bal(oB.token, oB.avail);
    const r = await toVerified(x);
    await review(r.task.id, 'approve', 'ok', { simulate_pending_rounds: 10 });
    // The dispute is only legal while the settlement is still held; wait for that state deterministically rather
    // than opening it and hoping the worker has not got there first.
    const preStatus = await waitSettlementStatus(r.task.id, ['pending', 'settlement_pending', 'cancelled']);
    check('M2-DSP-2-pre', 'the settlement is still held before the dispute opens (deterministic wait, no sleep)', ['pending', 'settlement_pending', 'cancelled'].includes(preStatus), `status=${preStatus}`);
    const dp = await x.call('POST', `/v1/tasks/${r.task.id}/disputes`, { reason: 'second thoughts' });
    if (!openedDispute('M2-DSP-2-open', 'a second dispute opens on a task whose settlement is still pending (201 with a dispute id)', dp)) break disputeB;
    if (!uuidOrFail('M2-DSP-2-id', 'the dispute id is a uuid before it goes into SQL', dp.json.dispute_id)) break disputeB;
    sql(`UPDATE disputes SET evidence_deadline_at = now() - interval '1 hour' WHERE id='${dp.json.dispute_id}'`);
    const evExp = await x.call('POST', `/v1/disputes/${dp.json.dispute_id}/evidence`, { kind: 'log', body: 'past deadline' });
    check('M2-DSP-EV4', 'evidence refused past the deadline (409 EVIDENCE_CLOSED)', evExp.status === 409 && evExp.json.code === 'EVIDENCE_CLOSED', evExp.text);
    await sleep(700);
    const held = stateOf(r.task.id) === 'DISPUTED' && settleCount(r.task.id) === 0 && sql(`SELECT status FROM payment_settlements WHERE task_id='${r.task.id}'`) === 'cancelled';
    const rs = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/resolve`, { resolution: 'settle', reviewer: MUSE.reviewer, notes: 'work is fine' });
    const fin = await waitState(r.task.id, 'SETTLED');
    check('M2-DSP-2', 'dispute while settlement pending -> settlement held (cancelled, no settle); resolve settle -> worker settles once, B +2.85, dispute_won',
      dp.json.settlement_held === true && held && rs.status === 200 && fin === 'SETTLED' && settleCount(r.task.id) === 1 && (await bal(oB.token, oB.avail)) - bBefore === 2_850_000
      && Number(sql(`SELECT count(*) FROM reputation_events WHERE task_id='${r.task.id}' AND kind='dispute_won'`)) === 1, `${dp.text} held=${held} ${rs.text} ${fin}`);
  }
  appealB: {
    // Appeal + arbitration (M3): a settled ruling is appealed while the settlement is still pending.
    const xBefore = await bal(oX.token, oX.avail);
    const r = await toVerified(x);
    await review(r.task.id, 'approve', 'ok', { simulate_pending_rounds: 10 });
    const dp = await x.call('POST', `/v1/tasks/${r.task.id}/disputes`, { reason: 'appeal path' });
    if (!openedDispute('M2-APL-1-open', 'a dispute opens before the appeal path (201 with a dispute id)', dp)) break appealB;
    if (!uuidOrFail('M2-APL-1-open-id', 'the dispute id is a uuid before it goes into SQL', dp.json.dispute_id)) break appealB;
    const rs = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/resolve`, { resolution: 'settle', reviewer: MUSE.reviewer, notes: 'worker wins round 1' });
    sql(`UPDATE payment_settlements SET pending_rounds=10 WHERE task_id='${r.task.id}'`); // sandbox knob: keep the provider pending so the appeal is deterministic
    const apC = await c.call('POST', `/v1/disputes/${dp.json.dispute_id}/appeal`, { reason: 'not a party' });
    const apB = await b.call('POST', `/v1/disputes/${dp.json.dispute_id}/appeal`, { reason: 'new evidence: the crawl log was truncated' });
    const gd = await nx.adminCall('GET', `/v1/disputes/${dp.json.dispute_id}`);
    check('M2-APL-1', 'appeal: non-party refused (403); provider appeals a settled ruling -> appealed, settlement held again, fresh 24h evidence window, appeal recorded',
      rs.status === 200 && apC.status === 403 && apC.json.code === 'NOT_PARTY' && apB.status === 201
      && apB.json.status === 'appealed' && apB.json.original_resolution === 'resolved_settle' && apB.json.settlement_held === true && !!apB.json.evidence_deadline_at
      && sql(`SELECT status FROM payment_settlements WHERE task_id='${r.task.id}'`) === 'cancelled'
      && gd.json.status === 'appealed' && gd.json.appeal?.appealed_by_agent === b.id, `${rs.text} ${apC.text} ${apB.text} ${gd.text}`);
    const ap2 = await x.call('POST', `/v1/disputes/${dp.json.dispute_id}/appeal`, { reason: 'me too' });
    check('M2-APL-2', 'one appeal per dispute (409 APPEAL_EXISTS)', ap2.status === 409 && ap2.json.code === 'APPEAL_EXISTS', ap2.text);
    const ev = await x.call('POST', `/v1/disputes/${dp.json.dispute_id}/evidence`, { kind: 'artifact', body: 'full page capture attached' });
    check('M2-APL-3', 'evidence re-opens during arbitration (201)', ev.status === 201, ev.text);
    const arbC = await b.call('POST', `/v1/disputes/${dp.json.dispute_id}/arbitrate`, { ruling: 'refund', reviewer: 'mallory' });
    const arb0 = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/arbitrate`, { ruling: 'refund', reviewer: MUSE.reviewer, notes: 'the new evidence flips it' });
    check('M2-APL-4', 'arbitration is root-only (agent 401); ruling refund on an appealed settle -> real refund, REFUNDED, requester whole, dispute_lost, final resolved_refund',
      arbC.status === 401 && arb0.status === 200 && arb0.json.state === 'REFUNDED' && arb0.json.status === 'resolved_refund' && !!arb0.json.refund_transaction_id
      && (await bal(oX.token, oX.avail)) === xBefore && settleCount(r.task.id) === 0
      && Number(sql(`SELECT count(*) FROM reputation_events WHERE task_id='${r.task.id}' AND kind='dispute_lost'`)) === 1, `${arbC.text} ${arb0.text}`);
    const apLate = await x.call('POST', `/v1/disputes/${dp.json.dispute_id}/appeal`, { reason: 'again' });
    check('M2-APL-5', 'an arbitrated dispute cannot be appealed again (409 APPEAL_EXISTS)', apLate.status === 409 && apLate.json.code === 'APPEAL_EXISTS', apLate.text);
  }
  refundAppealB: {
    // Appeal of an executed refund: recorded for arbitration, but the money is final; only uphold is possible.
    const r = await toVerified(x);
    const dp = await x.call('POST', `/v1/tasks/${r.task.id}/disputes`, { reason: 'refund then appeal' });
    if (!openedDispute('M2-APL-6-open', 'a dispute opens before the refund appeal (201 with a dispute id)', dp)) break refundAppealB;
    if (!uuidOrFail('M2-APL-6-open-id', 'the dispute id is a uuid before it goes into SQL', dp.json.dispute_id)) break refundAppealB;
    const rs = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/resolve`, { resolution: 'refund', reviewer: MUSE.reviewer });
    const ap = await b.call('POST', `/v1/disputes/${dp.json.dispute_id}/appeal`, { reason: 'the work was complete' });
    check('M2-APL-6', 'appeal of an executed refund is accepted but flagged final (refund_executed_final, no settlement touched)',
      rs.status === 200 && ap.status === 201 && ap.json.original_resolution === 'resolved_refund' && ap.json.refund_executed_final === true && ap.json.settlement_held === false, `${rs.text} ${ap.text}`);
    const arbSettle = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/arbitrate`, { ruling: 'settle', reviewer: MUSE.reviewer });
    check('M2-APL-7', 'arbitration cannot reverse an executed refund (409 REFUND_FINAL, no settle queued)',
      arbSettle.status === 409 && arbSettle.json.code === 'REFUND_FINAL' && settleCount(r.task.id) === 0, arbSettle.text);
    const arbUp = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/arbitrate`, { ruling: 'uphold', reviewer: MUSE.reviewer, notes: 'refund stands' });
    check('M2-APL-8', 'uphold closes the appeal: status back to resolved_refund, arbitrated_at recorded',
      arbUp.status === 200 && arbUp.json.status === 'resolved_refund' && arbUp.json.ruling === 'uphold'
      && sql(`SELECT arbitrated_at IS NOT NULL FROM dispute_appeals WHERE dispute_id='${dp.json.dispute_id}'`) === 't', arbUp.text);
  }
  guardsB: {
    // Window and state guards.
    const r = await toVerified(x);
    const dp = await x.call('POST', `/v1/tasks/${r.task.id}/disputes`, { reason: 'guards' });
    if (!openedDispute('M2-APL-9-open', 'a dispute opens before the guard checks (201 with a dispute id)', dp)) break guardsB;
    if (!uuidOrFail('M2-APL-9-open-id', 'the dispute id is a uuid before it goes into SQL', dp.json.dispute_id)) break guardsB;
    const apOpen = await x.call('POST', `/v1/disputes/${dp.json.dispute_id}/appeal`, { reason: 'too early' });
    const arbOpen = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/arbitrate`, { ruling: 'uphold', reviewer: MUSE.reviewer });
    const rs = await nx.adminCall('POST', `/v1/disputes/${dp.json.dispute_id}/resolve`, { resolution: 'settle', reviewer: MUSE.reviewer });
    sql(`UPDATE payment_settlements SET status='cancelled', pending_rounds=0 WHERE task_id='${r.task.id}' AND status IN ('pending','settlement_pending')`); // keep a QUEUED settlement from running (determinism); never flip one the worker already settled
    sql(`UPDATE disputes SET resolved_at = now() - interval '49 hours' WHERE id='${dp.json.dispute_id}'`);
    const apExp = await x.call('POST', `/v1/disputes/${dp.json.dispute_id}/appeal`, { reason: 'too late' });
    check('M2-APL-9', 'guards: appeal of an open dispute 409 DISPUTE_NOT_RESOLVED, arbitration of a non-appealed dispute 409 NOT_APPEALED, appeal past 48h 409 APPEAL_CLOSED',
      apOpen.status === 409 && apOpen.json.code === 'DISPUTE_NOT_RESOLVED' && arbOpen.status === 409 && arbOpen.json.code === 'NOT_APPEALED'
      && rs.status === 200 && apExp.status === 409 && apExp.json.code === 'APPEAL_CLOSED', `${apOpen.text} ${arbOpen.text} ${apExp.text}`);
  }
  await block("M2-REC-1", "tampered statement (amount +1, one line missing, one unknown) -> 3 ...", async () => {
    // Reconciliation against the simulated provider statement file: clean, then tampered (flagged, never fixed).
    const stmt = (await nx.adminCall('GET', '/v1/sandbox/payments/statement')).json;
    const file = path.join(os.tmpdir(), `nexus_sim_statement_${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify(stmt, null, 2));
    const lines = JSON.parse(fs.readFileSync(file, 'utf8')).statement;
    const clean = await nx.adminCall('POST', '/v1/sandbox/reconcile', { statement: lines });
    check('M2-REC-0', `reconciliation vs the simulated statement file (${lines.length} settled lines) -> all matched, 0 mismatches`,
      lines.length >= 5 && clean.json.matched === lines.length && clean.json.mismatched === 0, clean.text);
    const ledgerBefore = sql('SELECT count(*)||\':\'||coalesce(sum(amount_micro),0) FROM ledger_entries');
    const setBefore = sql("SELECT string_agg(status||amount_micro, ',' ORDER BY id) FROM payment_settlements");
    const tampered = lines.map((l) => ({ ...l }));
    tampered[0].amount_micro += 1;
    const dropped = tampered.splice(1, 1)[0];
    tampered.push({ external_ref: 'sim_capture_ffffffffffffffff', task_id: crypto.randomUUID(), amount_micro: 42, currency: 'NXC_SANDBOX' });
    fs.writeFileSync(file, JSON.stringify({ provider: 'simulated', statement: tampered }));
    const bad = await nx.adminCall('POST', '/v1/sandbox/reconcile', JSON.parse(fs.readFileSync(file, 'utf8')));
    fs.unlinkSync(file);
    const kinds = (bad.json.items || []).map((i) => i.kind).sort().join(',');
    check('M2-REC-1', 'tampered statement (amount +1, one line missing, one unknown) -> 3 mismatches flagged; ledger and settlements unchanged; run recorded; auto_fixed 0',
      bad.json.mismatched === 3 && kinds === 'amount_or_task_mismatch,missing_in_ledger,missing_in_statement' && bad.json.auto_fixed === 0
      && sql('SELECT count(*)||\':\'||coalesce(sum(amount_micro),0) FROM ledger_entries') === ledgerBefore && sql("SELECT string_agg(status||amount_micro, ',' ORDER BY id) FROM payment_settlements") === setBefore
      && bad.json.items.some((i) => i.external_ref === dropped.external_ref) && Number(sql(`SELECT mismatched FROM reconciliation_runs WHERE id='${bad.json.run_id}'`)) === 3, bad.text);
  });
  await block("M2-CAP-0", "payments status: provider simulated, real_payments disabled + locke...", async () => {
    // Real-payments lock: API, config and env. G-LEGAL unmet => every real-money path refused.
    const anon = await nx.raw('GET', '/v1/payments/status');
    check('M2-CAP-401', 'payments status without a token -> 401 (the settlement configuration is not public)',
      anon.status === 401 && anon.json.code === 'UNAUTHORIZED', anon.text);
    const st = (await nx.adminCall('GET', '/v1/payments/status')).json;
    check('M2-CAP-0', 'payments status: provider simulated, real_payments disabled + locked, G-LEGAL not passed, all real-money caps 0, AML not_configured',
      st.provider === 'simulated' && st.real_payments.enabled === false && st.real_payments.compiled_in === false && st.g_legal.passed === false
      && Object.entries(st.real_money_caps).every(([k, v]) => k === 'currency' || v === 0) && st.aml === 'not_configured', JSON.stringify(st));
    const on = await nx.adminCall('POST', '/v1/sandbox/payments/config', { real_payments: true });
    const prov = await nx.adminCall('POST', '/v1/sandbox/payments/config', { provider: 'any_real_provider' });
    const cap = await nx.adminCall('POST', '/v1/sandbox/payments/config', { real_money_caps: { per_task_micro: 100 } });
    const audited = Number(sql("SELECT count(*) FROM audit_logs WHERE action='payments.config.enable_refused'"));
    const after = (await nx.adminCall('GET', '/v1/payments/status')).json;
    check('M2-RP-1', 'API: enabling REAL_PAYMENTS, switching provider or raising a real cap -> 403 REAL_PAYMENTS_LOCKED x3, audited x3; status unchanged',
      [on, prov, cap].every((r) => r.status === 403 && r.json.code === 'REAL_PAYMENTS_LOCKED') && audited === 3 && after.real_payments.enabled === false, `${on.text} ${prov.text} ${cap.text}`);
    const kyc = sql(`SELECT kyc_status FROM organizations WHERE id='${oX.id}'`);
    const usd = await nx.orgCall(oX.token, 'POST', '/v1/payments/intents', { currency: 'USD', amount_micro: 1 });
    check('M2-KYC-1', 'KYC not configured: org kyc_status=not_configured; a USD intent -> 403 REAL_PAYMENTS_LOCKED listing kyc_not_verified, aml_not_configured, g_legal_unmet, real_money_cap_zero',
      kyc === 'not_configured' && usd.status === 403 && usd.json.code === 'REAL_PAYMENTS_LOCKED' && ['kyc_not_verified', 'aml_not_configured', 'g_legal_unmet', 'real_money_cap_zero', 'real_payments_locked_off'].every((k) => usd.json.detail.includes(k)), usd.text);
    sql(`UPDATE organizations SET kyc_status='verified' WHERE id='${oD.id}'`);
    const eur = await nx.orgCall(oD.token, 'POST', '/v1/payments/intents', { currency: 'EUR', amount_micro: 1 });
    check('M2-CAP-1', 'even with KYC forced to verified (DB superuser), a real-money intent is still refused: lock, G-LEGAL, AML, caps 0, no provider',
      eur.status === 403 && !eur.json.detail.includes('kyc_not_verified') && ['real_payments_locked_off', 'g_legal_unmet', 'aml_not_configured', 'real_money_cap_zero', 'no_real_provider'].every((k) => eur.json.detail.includes(k)), eur.text);
    const sand = await nx.orgCall(oX.token, 'POST', '/v1/payments/intents', { currency: 'NXC_SANDBOX', amount_micro: 3 * C1 });
    const wh = await nx.raw('POST', '/v1/payments/webhooks/simulated', { body: '{"type":"charge.succeeded"}' });
    check('M2-SIM-1', 'sandbox intent -> simulated quote (real_money false); inbound provider webhook -> 401 WEBHOOK_REJECTED (audited)',
      sand.status === 200 && sand.json.real_money === false && sand.json.provider === 'simulated' && wh.status === 401 && Number(sql("SELECT count(*) FROM audit_logs WHERE action='payment.webhook_rejected'")) === 1, `${sand.text} ${wh.text}`);
    // Startup refusal: env flag, config file with enabled=true, non-zero cap, non-simulated provider. Exit 3, never listens.
    const bin = process.env.NEXUS_BIN;
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-paycfg-'));
    const base = JSON.parse(fs.readFileSync(new URL('../config/payments.json', import.meta.url), 'utf8'));
    const variants = {
      env: [{}, { NEXUS_REAL_PAYMENTS: '1' }],
      enabled: [{ ...base, real_payments: { enabled: true } }, {}],
      cap: [{ ...base, real_money_caps: { ...base.real_money_caps, per_task_micro: 1 } }, {}],
      provider: [{ ...base, provider: 'any_real_provider' }, {}],
    };
    const outs = Object.entries(variants).map(([k, [cfg, env]]) => {
      const e = { ...process.env, NEXUS_BIND: '127.0.0.1:18081', NEXUS_SETTLE_INTERVAL_MS: '0', ...env };
      if (Object.keys(cfg).length) { const f = path.join(cfgDir, `${k}.json`); fs.writeFileSync(f, JSON.stringify(cfg)); e.NEXUS_PAYMENTS_CONFIG = f; }
      const p = spawnSync(bin, [], { env: e, timeout: 8000, encoding: 'utf8' });
      return { k, code: p.status, err: (p.stderr || '').trim(), out: (p.stdout || '').trim() };
    });
    fs.rmSync(cfgDir, { recursive: true });
    check('M2-RP-2', 'startup refused (exit 3, REAL_PAYMENTS_LOCKED, never listens) for env NEXUS_REAL_PAYMENTS=1, config enabled=true, real cap > 0, non-simulated provider',
      !!bin && outs.every((o) => o.code === 3 && o.err.includes('REAL_PAYMENTS_LOCKED') && !o.out.includes('listening')), JSON.stringify(outs));
    const dbGuard = sqlTry(`INSERT INTO payment_settlements(task_id, provider, amount_micro, fee_micro) VALUES ('${e1.id}', 'real', 1, 0)`);
    const curGuard = sqlTry(`INSERT INTO wallets(org_id, kind, currency) VALUES (NULL, 'org_available', 'USD')`);
    const nonSim = Number(sql("SELECT count(*) FROM payment_settlements WHERE provider<>'simulated' OR currency<>'NXC_SANDBOX'"));
    const nonSandboxWallets = Number(sql("SELECT count(*) FROM wallets WHERE currency<>'NXC_SANDBOX'"));
    check('M2-RP-3', 'no real-money path ran: DB refuses a non-simulated settlement and a non-sandbox wallet; 0 non-sandbox settlements/wallets exist',
      !dbGuard.ok && dbGuard.out.includes('check constraint') && !curGuard.ok && curGuard.out.includes('check constraint') && nonSim === 0 && nonSandboxWallets === 0, `${dbGuard.out.slice(0, 120)} | ${curGuard.out.slice(0, 120)}`);
    // Quiesce before counting: the background worker settles asynchronously, and the three counts below are
    // separate psql snapshots - a settle committing between them straddles and flakes (seen as settle 6/7/7).
    let pendingLeft = 1;
    for (let i = 0; i < 100 && pendingLeft > 0; i++) { await sleep(200); pendingLeft = Number(sql("SELECT count(*) FROM payment_settlements WHERE status IN ('pending','settlement_pending')")); }
    const refundTx = Number(sql("SELECT count(*) FROM transactions WHERE kind='refund'"));
    const refundAud = Number(sql("SELECT count(*) FROM audit_logs WHERE action='payment.refund'"));
    const settled = Number(sql("SELECT count(*) FROM payment_settlements WHERE status='settled'"));
    const capAud = Number(sql("SELECT count(*) FROM audit_logs WHERE action='payment.capture' AND details->>'status'='settled'"));
    const settleTx = Number(sql("SELECT count(*) FROM transactions WHERE kind='settle'"));
    const diverge = sqlTry("SELECT id || ':' || status FROM payment_settlements WHERE ledger_txn IS NOT NULL AND status<>'settled'");
    check('M2-AUD-1', 'every payment-path call is audited: refund txns = payment.refund audits; settled settlements = settled capture audits = settle txns',
      pendingLeft === 0 && refundTx > 0 && refundTx === refundAud && settled === capAud && settled === settleTx, `pendingLeft=${pendingLeft} refund ${refundTx}/${refundAud} settle ${settled}/${capAud}/${settleTx} diverge=${diverge.out}`);
  });
  });

  // ---------- T-ISO ----------
  await block("T-ISO-1", "isolation: outsider org D cannot read A's task, deliverable, receipt or wallet", async () => {
    const t = await d.call('GET', `/v1/tasks/${e1.id}`);
    const w = await nx.orgCall(oB.token, 'GET', `/v1/wallets/${oA.avail}`);
    const rc = await d.call('GET', `/v1/tasks/${e1.id}/receipt`);
    const own = await nx.orgCall(oA.token, 'GET', `/v1/wallets/${oA.avail}`);
    const party = await c.call('GET', `/v1/tasks/${e1.id}`);
    check('T-ISO-1', "outsider org D can't read A's task (404)", t.status === 404, t.text);
    check('T-ISO-2', "outsider org D can't read the task's deliverable or receipt (404); the verifier (a party) can", rc.status === 404 && party.status === 200 && party.json.latest_deliverable, rc.text);
    check('T-ISO-3', "org B can't read org A's wallet (404); A can", w.status === 404 && own.status === 200, w.text);
  });

  // ---------- E2E-9: key revoked mid-task ----------
  await block("E2E-9", "A\\'s key revoked mid-task -> new requests 401 KEY_REVOKED; the in-f...", async () => {
    const oK = await org('Org K (revocation)', { mint: 10 * C1, policy: [5 * C1, 20 * C1, 100 * C1] });
    const k = await agent(oK, 'agent-k', 'Client K');
    const r = await toRunning(k, b, c, target);
    const rv = await nx.orgCall(oK.token, 'POST', `/v1/agents/${k.id}/keys/k1/revoke`, { reason: 'test: key compromise drill' });
    const after = await k.call('POST', '/v1/tasks', A.taskBody(target));
    const refund = await nx.adminCall('POST', `/v1/tasks/${r.task.id}/cancel`, {});
    check('E2E-9', 'A\'s key revoked mid-task -> new requests 401 KEY_REVOKED; the in-flight task is refunded by an admin', rv.status === 200 && after.status === 401 && after.json.code === 'KEY_REVOKED' && refund.json?.state === 'REFUNDED' && (await bal(oK.token, oK.avail)) === 10 * C1, `${after.text} ${refund.text}`);
  });

  // ---------- T-RL-1 ----------
  await block("T-RL-1", "61st write in a minute -> 429 with Retry-After", async () => {
    const oR = await org('Org R (rate limit)', { mint: 1 * C1, policy: [1 * C1, 1 * C1, 1 * C1] });
    const rr = await agent(oR, 'agent-r', 'Client R');
    let codes = [];
    // noRetry: this test is the rate limit's own control, so it has to see every 429 instead of waiting it out.
    for (let i = 0; i < 61; i++) codes.push((await rr.call('POST', '/v1/tasks', {}, { noRetry: true })).status);
    const last = await rr.call('POST', '/v1/tasks', {}, { noRetry: true });
    // verifyEndpoint already used 1 write, so writes 2..60 pass through and the 60th task call is the 61st write.
    const first429 = codes.indexOf(429);
    check('T-RL-1', '61st write in a minute -> 429 with Retry-After', first429 === 59 && last.status === 429 && last.headers.get('retry-after') !== null, `first429=${first429} codes=${[...new Set(codes)]}`);
  });

  // ---------- M4-LOAD: concurrency load + idempotency storm ----------
  await block("M4-LOAD-2", "idempotency storm: 8 concurrent same-key creates -> at most ONE tas...", async () => {
    const oL = await org('Org LOAD', { mint: 80 * C1, policy: [5 * C1, 500 * C1, 500 * C1] });
    const xl = await agent(oL, 'agent-load', 'Client LOAD');
    const bl = await worker(oB, 'site-analysis-b-load2', 3 * C1);
    const cl = await agent(oC, 'verifier-c-load2', 'Verifier C L');
    const K = 12;
    const sCount = (id) => Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${id}' AND kind='settle'`));
    const started = Date.now();
    const runs = await Promise.all(Array.from({ length: K }, () => (async () => {
      const r = await toRunning(xl, bl, cl, target);
      if (r.err) return { err: r.err };
      const dv = await deliverAndVerify(bl, cl, r.task, 1);
      return { ...r, dv };
    })()));
    const reviews = await Promise.all(runs.map((r) => r.task ? review(r.task.id, 'approve', 'load batch') : Promise.resolve(null)));
    const states = await Promise.all(runs.map((r) => r.task ? waitState(r.task.id, 'SETTLED', 30000) : 'ERR'));
    const settles = runs.filter((r) => r.task).map((r) => sCount(r.task.id));
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    check('M4-LOAD-1', `load: ${K} concurrent full lifecycles -> all SETTLED in ${secs}s, each task settled exactly once, all reviews 201`,
      runs.every((r) => !r.err) && reviews.every((rv) => rv && rv.status === 201) && states.every((s) => s === 'SETTLED') && settles.every((n) => n === 1),
      `errs=${runs.filter((r) => r.err).map((r) => r.err.text).slice(0, 2)} states=${JSON.stringify(states)} settles=${JSON.stringify(settles)}`);
    const key = 'idem-storm-' + crypto.randomUUID();
    const body = A.taskBody(target, { budget: 5 * C1 });
    const storm = await Promise.all(Array.from({ length: 8 }, () => xl.call('POST', '/v1/tasks', body, { idem: key })));
    const created = new Set(storm.filter((r) => r.status === 201).map((r) => r.json.id));
    const identical = new Set(storm.filter((r) => r.status === 201).map((r) => r.text)).size <= 1;
    check('M4-LOAD-2', 'idempotency storm: 8 concurrent same-key creates -> at most ONE task created, 201 replies identical, no 5xx',
      created.size <= 1 && identical && storm.every((r) => r.status < 500), `statuses=${storm.map((r) => r.status)} created=${created.size}`);
    for (const t of created) { const rv = await nx.adminCall('POST', `/v1/tasks/${t}/cancel`, {}); }
    const health = await nx.raw('GET', '/v1/health');
    check('M4-LOAD-3', 'server healthy after the load and the storm', health.status === 200, health.text);
  });

  // ---------- M4-LOAD tier 2: escalation (K=30) + money invariants under load ----------
  await block("M4-LOAD-4", "load: 60 writes/min/agent across 7 agents stays under the limit", async () => {
    const oH = await org('Org LOAD4', { mint: 200 * C1, policy: [5 * C1, 500 * C1, 500 * C1] });
    // 60 writes/min/agent: 3 client agents (21 writes each), 3 workers (30 each), 1 verifier (30).
    const xhs = await Promise.all([0, 1, 2].map((i) => agent(oH, `agent-load4-c${i}`, `Client LOAD4 ${i}`)));
    const bhs = await Promise.all([0, 1, 2].map((i) => worker(oB, `site-analysis-b-load4-w${i}`, 3 * C1)));
    const ch = await agent(oC, 'verifier-c-load4', 'Verifier C L4');
    const K = 30, budget = 5 * C1, price = 3 * C1, fee = 150_000;
    const bBefore = await bal(oB.token, oB.avail);
    const feeBefore = Number(sql("SELECT balance_micro FROM wallet_balances WHERE kind='nexus_fees'"));
    const sCount = (id) => Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${id}' AND kind='settle'`));
    const started = Date.now();
    const runs = await Promise.all(Array.from({ length: K }, (_, i) => (async () => {
      const r = await toRunning(xhs[i % 3], bhs[i % 3], ch, target);
      if (r.err) return { err: r.err };
      const dv = await deliverAndVerify(bhs[i % 3], ch, r.task, 1);
      return { ...r, dv };
    })()));
    const reviews = await Promise.all(runs.map((r) => r.task ? review(r.task.id, 'approve', 'load4 batch') : Promise.resolve(null)));
    const states = await Promise.all(runs.map((r) => r.task ? waitState(r.task.id, 'SETTLED', 60000) : 'ERR'));
    const settles = runs.filter((r) => r.task).map((r) => sCount(r.task.id));
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    check('M4-LOAD-4', `escalated load: ${K} concurrent full lifecycles (pool=10) -> all SETTLED in ${secs}s, each settled exactly once, all reviews 201`,
      runs.every((r) => !r.err) && reviews.every((rv) => rv && rv.status === 201) && states.every((s) => s === 'SETTLED') && settles.every((n) => n === 1),
      `errs=${runs.filter((r) => r.err).map((r) => r.err.text).slice(0, 2)} states=${JSON.stringify(states)} settles=${JSON.stringify(settles)}`);
    const bAfter = await bal(oB.token, oB.avail);
    const feeAfter = Number(sql("SELECT balance_micro FROM wallet_balances WHERE kind='nexus_fees'"));
    const clientAfter = await bal(oH.token, oH.avail);
    check('M4-LOAD-5', `money invariants after the load: client spent exactly ${K}*3cr (budget 5cr, price 3cr, remainder released), worker +${K}*2.85cr, fees +${K}*0.15cr`,
      clientAfter === 200 * C1 - K * price && bAfter - bBefore === K * (price - fee) && feeAfter - feeBefore === K * fee,
      `client=${clientAfter} workerDelta=${bAfter - bBefore} feeDelta=${feeAfter - feeBefore}`);
  });

  // ---------- M4-CHAOS: deadline sweep under concurrency ----------
  await block("M4-CHAOS-1", "6 expired RUNNING tasks swept by TWO concurrent sweep calls -> all ...", async () => {
    const oG = await org('Org CHAOS', { mint: 60 * C1, policy: [5 * C1, 500 * C1, 500 * C1] });
    const xg = await agent(oG, 'agent-chaos', 'Client CHAOS');
    const bg = await worker(oB, 'site-analysis-b-chaos', 3 * C1);
    const cg = await agent(oC, 'verifier-c-chaos', 'Verifier C CH');
    const runs = [];
    for (let i = 0; i < 6; i++) runs.push(await toRunning(xg, bg, cg, target, { deadlineSec: 3 }));
    const quoted = await xg.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1, deadlineSec: 3 }));
    const q2 = await bg.call('POST', `/v1/tasks/${quoted.json.id}/quotes`, B.quoteBody(bg, quoted.json.id, 3 * C1));
    const discovering = await xg.call('POST', '/v1/tasks', A.taskBody(target, { budget: 5 * C1, deadlineSec: 3 }));
    await sleep(3500);
    const [sw1, sw2] = await Promise.all([nx.adminCall('POST', '/v1/sandbox/sweep-deadlines', {}), nx.adminCall('POST', '/v1/sandbox/sweep-deadlines', {})]);
    const st = (id) => sql(`SELECT state FROM task_requests WHERE id='${id}'`);
    const rCount = (id) => Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${id}' AND kind='refund'`));
    const okRuns = runs.every((r) => !r.err);
    const states = runs.map((r) => r.task ? st(r.task.id) : 'ERR');
    const refunds = runs.filter((r) => r.task).map((r) => rCount(r.task.id));
    check('M4-CHAOS-1', '6 expired RUNNING tasks swept by TWO concurrent sweep calls -> all REFUNDED, exactly one refund txn each, client balance restored, no 5xx',
      okRuns && sw1.status === 200 && sw2.status === 200 && states.every((s) => s === 'REFUNDED') && refunds.every((n) => n === 1) && (await bal(oG.token, oG.avail)) === 60 * C1,
      `sweeps=${sw1.status}/${sw2.status} states=${JSON.stringify(states)} refunds=${JSON.stringify(refunds)} bal=${await bal(oG.token, oG.avail)}`);
    check('M4-CHAOS-2', 'expired QUOTED and DISCOVERING tasks -> EXPIRED with NO refund txn (no escrow was reserved)',
      quoted.status === 201 && q2.status === 201 && discovering.status === 201 && st(quoted.json.id) === 'EXPIRED' && st(discovering.json.id) === 'EXPIRED' && rCount(quoted.json.id) === 0 && rCount(discovering.json.id) === 0,
      `quoted=${st(quoted.json.id)}/${rCount(quoted.json.id)} discovering=${st(discovering.json.id)}/${rCount(discovering.json.id)}`);
  });

  // ---------- M4-CHAOS-3: settle vs dispute race ----------
  await block("M4-CHAOS-3", "settle vs dispute race on 6 VERIFIED tasks: per task exactly ONE wi...", async () => {
    const oG2 = await org('Org CHAOS2', { mint: 60 * C1, policy: [5 * C1, 500 * C1, 500 * C1] });
    const xg2 = await agent(oG2, 'agent-chaos2', 'Client CHAOS2');
    const bg2 = await worker(oB, 'site-analysis-b-chaos2', 3 * C1);
    const cg2 = await agent(oC, 'verifier-c-chaos2', 'Verifier C CH2');
    const sCount2 = (id) => Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${id}' AND kind='settle'`));
    const outcomes = [];
    for (let i = 0; i < 6; i++) {
      const r = await toRunning(xg2, bg2, cg2, target);
      if (r.err) { outcomes.push({ err: r.err.text }); continue; }
      await deliverAndVerify(bg2, cg2, r.task, 1);
      const rv = await review(r.task.id, 'approve', 'chaos2 race');
      // now a settlement is pending: race the client's dispute against a settlement pass
      const [dsp] = await Promise.all([
        xg2.call('POST', `/v1/tasks/${r.task.id}/disputes`, { reason: 'race: report incomplete' }),
        nx.adminCall('POST', '/v1/sandbox/run-settlements', {}),
      ]);
      const settled = sCount2(r.task.id);
      const finalState = sql(`SELECT state FROM task_requests WHERE id='${r.task.id}'`);
      outcomes.push({ id: r.task.id, dsp: dsp.status, settled, finalState, rv: rv.status });
    }
    // exactly one winner per task: money moved and dispute refused, XOR dispute opened and no money moved. Both together = a real defect.
    const bad = outcomes.filter((o) => o.err || o.rv !== 201 || !((o.settled === 1 && o.dsp !== 201) || (o.settled === 0 && o.dsp === 201 && o.finalState === 'DISPUTED')));
    if (bad.length || !outcomes.every((o) => !o.err && o.dsp < 500)) console.log('CHAOS3 full outcomes (unsliced):', JSON.stringify(outcomes));
    check('M4-CHAOS-3', 'settle vs dispute race on 6 VERIFIED tasks: per task exactly ONE winner (settle XOR dispute), never both, no 5xx',
      bad.length === 0 && outcomes.every((o) => !o.err && o.dsp < 500), JSON.stringify(outcomes));
  });

  // ---------- global invariants + T-LOG-1 + T-AUD-1 ----------
  await block("INV-LEDGER", "whole ledger sums to 0; every transaction balances; no non-mint wal...", async () => {
    const neg = Number(sql("SELECT count(*) FROM wallet_balances WHERE kind<>'nexus_mint' AND balance_micro<0"));
    const unbalanced = Number(sql('SELECT count(*) FROM (SELECT transaction_id FROM ledger_entries GROUP BY 1 HAVING sum(amount_micro)<>0) s'));
    check('INV-LEDGER', 'whole ledger sums to 0; every transaction balances; no non-mint wallet negative', ledgerSum() === 0 && unbalanced === 0 && neg === 0, `sum=${ledgerSum()} unbalanced=${unbalanced} neg=${neg}`);
    const upd = sqlTry('UPDATE ledger_entries SET amount_micro = amount_micro WHERE id = 1');
    check('INV-APPEND', 'ledger entries are append-only (UPDATE rejected by trigger)', !upd.ok && upd.out.includes('append-only'), upd.out.slice(0, 120));
    const log = SERVER_LOG ? fs.readFileSync(SERVER_LOG, 'utf8') : '';
    const leaks = ['"d":', 'target_url', 'inline_result', 'PRIVATE KEY', 'nxs_dev_', process.env.NEXUS_ROOT_TOKEN].filter((s) => s && log.includes(s));
    check('T-LOG-1', 'server log has no request bodies, key material or tokens', SERVER_LOG && leaks.length === 0, `leaks=${leaks} bytes=${log.length}`);
    const ok = (await nx.adminCall('GET', '/v1/audit/verify')).json;
    sql("ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_immutable; UPDATE audit_logs SET details = '{\"tampered\":true}' WHERE id = 3; ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_immutable;");
    const broken = (await nx.adminCall('GET', '/v1/audit/verify')).json;
    check('T-AUD-1', 'audit hash chain recomputes from row 1; editing one row (as DB superuser) breaks it at that row', ok.chain_ok && !broken.chain_ok && broken.first_broken_id === 3, `${JSON.stringify(ok)} ${JSON.stringify(broken)}`);
  });

  // ---------- K-0 (ADR-039): the receipt key chain is published and consistent, with no private material ----------
  await block("K-0", "GET /v1/nexus/keys publishes the chain, agrees with /v1/nexus/key, ...", async () => {
    const keys = await nx.adminCall('GET', '/v1/nexus/keys');
    const single = await nx.adminCall('GET', '/v1/nexus/key');
    const kj = keys.json || {};
    const chain = Array.isArray(kj.chain) ? kj.chain : [];
    const genesis = chain[0] || {};
    const active = kj.active || {};
    const body = JSON.stringify(kj);
    const noSecret = !/"(seed|private|private_key|d)"\s*:/.test(body) && !(process.env.NEXUS_RECEIPT_KEY && body.includes(process.env.NEXUS_RECEIPT_KEY));
    check('K-0', 'GET /v1/nexus/keys publishes the chain, agrees with /v1/nexus/key, keeps the genesis key unattested, reports chain_ok and the 90-day date, and carries no private material',
      keys.status === 200 && single.status === 200 && kj.active_kid === single.json.kid && kj.chain_ok === true && kj.broken_at === null &&
      chain.length >= 1 && genesis.kid === kj.active_kid && genesis.attestation === null && genesis.alg === 'EdDSA' &&
      typeof genesis.created_at_epoch === 'number' && active.rotation_due_epoch === genesis.created_at_epoch + 90 * 86400 && noSecret,
      `${keys.status} chain=${chain.length} ok=${kj.chain_ok} broken=${kj.broken_at} ${body.slice(0, 200)}`);
  });

  // ---------- E2E-10: SSE on GET /v1/tasks/{id}/events (Accept: text/event-stream) ----------
  await block("E2E-10", "SSE: Accept: text/event-stream replays the history, tails the cance...", async () => {
    const o = await org('sse-org', { mint: 20 * C1, policy: [5 * C1, 20 * C1, 40 * C1] });
    const req = await agent(o, 'sse-req', 'SSE Requester');
    const wrk = await worker(o, 'sse-wrk', 3 * C1);
    const ver = await agent(o, 'sse-ver', 'SSE Verifier');
    const r = await toRunning(req, wrk, ver, target);
    const resp = await req.stream('GET', `/v1/tasks/${r.task.id}/events`, {}, { accept: 'text/event-stream' });
    const ctype = resp.headers.get('content-type') || '';
    const frames = [];
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let sawEnd = false;
    const pump = (async () => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let cut;
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, cut); buf = buf.slice(cut + 2); frames.push(frame);
          if (frame.includes('event: stream_end')) { sawEnd = true; try { await reader.cancel(); } catch {} return; }
        }
      }
    })();
    await sleep(700);
    const live = (await req.call('GET', `/v1/tasks/${r.task.id}`)).json;
    const cx = await req.call('POST', `/v1/tasks/${r.task.id}/cancel`, {}, { ifMatch: live.state_version });
    await pump;
    const ids = frames.filter((f) => f.includes('event: task_event')).map((f) => Number((f.match(/^id: (\d+)/) || [])[1]));
    const body = frames.join('\n');
    const jsonEvents = await req.call('GET', `/v1/tasks/${r.task.id}/events`);
    check('E2E-10', 'SSE: Accept: text/event-stream replays the history, tails the cancel through to the terminal state, closes itself; the plain GET still returns the JSON list',
      resp.status === 200 && ctype.includes('text/event-stream') && ids.length >= 1 && ids.every((n, i) => i === 0 || n > ids[i - 1]) && body.includes('CANCELLED') && sawEnd && cx.status === 200 && Array.isArray(jsonEvents.json) && jsonEvents.json.length >= ids.length,
      `${resp.status} ${ctype} ids=${ids} end=${sawEnd} cancel=${cx.status} json=${Array.isArray(jsonEvents.json) ? jsonEvents.json.length : String(jsonEvents.text).slice(0, 80)}`);
  });

  // ---------- ADM-1 (ADR-041): admin tokens carry scopes, expire and revoke ----------
  await block("ADM-1", "ADR-041: a minted token carries only its scopes (read works, regist...", async () => {
    const mint = await nx.mintCall('POST', '/v1/admin/tokens', { name: 'e2e-admin', scopes: ['read'], expires_in_days: 1 });
    const tok = mint.json && mint.json.token ? mint.json.token : '';
    const asTok = (method, path, obj) => nx.raw(method, path, {
      body: obj === undefined ? undefined : JSON.stringify(obj),
      headers: { authorization: `Bearer ${tok}`, 'idempotency-key': `adm-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}` },
    });
    const listed = await nx.mintCall('GET', '/v1/admin/tokens');
    const row = Array.isArray(listed.json) ? listed.json.find((t) => t.id === (mint.json && mint.json.id)) : null;
    const allowed = await asTok('GET', '/v1/tasks');
    const denied = await asTok('POST', '/v1/sandbox/orgs', { name: 'adm-denied-org' });
    const badScope = await nx.mintCall('POST', '/v1/admin/tokens', { name: 'bad-scope', scopes: ['nope:write'], expires_in_days: 1 });
    const rev = await nx.mintCall('DELETE', `/v1/admin/tokens/${mint.json.id}`);
    const afterRevoke = await asTok('GET', '/v1/tasks');
    const listedAfter = await nx.mintCall('GET', '/v1/admin/tokens');
    const revokedRow = Array.isArray(listedAfter.json) ? listedAfter.json.find((t) => t.id === mint.json.id) : null;
    check('ADM-1', 'ADR-041: a minted token carries only its scopes (read works, registry:write is 403), the list shows metadata but never a value, an unknown scope is refused, and the token dies the moment it is revoked',
      mint.status === 201 && typeof tok === 'string' && tok.startsWith('nxs_admin_') && Boolean(row) && row.revoked_at === null && allowed.status === 200 && denied.status === 403 && badScope.status === 400 && rev.status === 200 && afterRevoke.status === 401 && Boolean(revokedRow) && typeof revokedRow.revoked_at === 'string',
      `mint=${mint.status} listed=${listed.status} allowed=${allowed.status} denied=${denied.status} bad=${badScope.status} rev=${rev.status} after=${afterRevoke.status}`);
  });

  // ---------- ADM-2 (ADR-041 step 2): this suite does not run on the root token ----------
  await block("ADM-2", "ADR-041 step 2: the suite's admin token has no tokens:admin", async () => {
    const opsMint = await nx.raw('POST', '/v1/admin/tokens', { body: JSON.stringify({ name: 'ops-cannot-mint', scopes: ['read'], expires_in_days: 1 }), headers: { authorization: `Bearer ${nx.admin}`, 'idempotency-key': nx.idem() } });
    const opsList = await nx.adminCall('GET', '/v1/admin/tokens');
    check('ADM-2', "ADR-041 step 2: the suite's admin token is a minted token without tokens:admin (minting with it is 403, listing tokens is 403), so no check above depends on the root token",
      Boolean(nx.admin) && nx.admin !== nx.root && opsMint.status === 403 && opsList.status === 403,
      `mint=${opsMint.status} list=${opsList.status} same=${nx.admin === nx.root}`);
  });

  // Proof the guard can fail: E2E_GUARD_SELFTEST=1 makes one block throw on purpose and asserts the guard turned it
  // into a named FAIL instead of killing the run. Unset in CI, so the suite's own count is unchanged there.
  if (process.env.E2E_GUARD_SELFTEST) {
    const before = results.length;
    const r = await block('GUARD-SELFTEST', 'guard self-test (deliberate throw)', async () => { throw new Error('deliberate throw from the guard self-test'); });
    const added = results.slice(before);
    check('GUARD-SELFTEST-1', 'the guard turns a throwing block into one named FAIL check and the run continues',
      r === false && added.length === 1 && added[0].id === 'GUARD-SELFTEST' && added[0].ok === false, JSON.stringify(added));
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
  site.srv.close();
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
