// E2E-1 repeated N times (08_ACCEPTANCE_CRITERIA M2: "E2E-1 100/100"). Same steps and invariants as E2E-1.1-1.8 in
// sim/e2e.mjs, with balances checked as per-iteration deltas because the same orgs/agents are reused.
// Run via: E2E_REPEAT=100 scripts/run_e2e.sh <log>   (the script raises the per-agent write limit for this mode only).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { Nexus, SandboxAgent, canonical, money, mintSuiteTokens } from './nexus_client.mjs';
import { A, B, C, MUSE, CAPABILITY, startFixtureSite } from './agents.mjs';

const N = Number(process.argv[2] || 100);
const nx = new Nexus(process.env.NEXUS_BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'e2e1-repeat');
const sql = (q) => execFileSync(process.env.PSQL, [process.env.NEXUS_DB_URL, '-X', '-At', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const C1 = 1_000_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bal = async (token, w) => (await nx.orgCall(token, 'GET', `/v1/wallets/${w}`)).json?.balance?.amount_micro;
const fees = () => Number(sql("SELECT balance_micro FROM wallet_balances WHERE kind='nexus_fees'"));

async function org(name, mint, policy) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available, escrow: r.json.wallets.escrow };
  if (mint) await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint });
  if (policy) o.policy = (await nx.orgCall(o.token, 'POST', '/v1/policies', { per_task_max: money(policy[0]), daily_max: money(policy[1]), monthly_max: money(policy[2]) })).json.id;
  return o;
}
async function agent(o, handle, name) { const a = new SandboxAgent(nx, handle, name); await a.register(o.id, o.token); await a.verifyEndpoint(); return a; }

async function main() {
  const site = await startFixtureSite(Number(process.env.FIXTURE_PORT || 18090));
  const target = site.base + '/';
  const oA = await org('Org A (client, repeat)', (3 * N + 10) * C1, [5 * C1, (3 * N + 10) * C1, (3 * N + 10) * C1]);
  const oB = await org('Org B (specialist, repeat)');
  const oC = await org('Org C (verifier, repeat)');
  const a = await agent(oA, 'agent-a', 'Client A');
  const b = await agent(oB, 'site-analysis-b', 'Site Analyst B');
  const cap = await b.call('POST', `/v1/agents/${b.id}/capabilities`, { key: CAPABILITY, description: 'Website analysis of local test sites with evidence', tags: ['web'],
    input_schema: { type: 'object', required: ['target_url'] }, output_schema: { type: 'object', required: ['performance', 'seo'] }, verifier_kind: 'agent' });
  await b.call('POST', '/v1/offers', { capability_id: cap.json.id, pricing_model: 'per_task', price: money(3 * C1) });
  const c = await agent(oC, 'verifier-c', 'Verifier C');
  const notAfter = new Date(Date.now() + 6 * 3600_000).toISOString();
  const scope = { capabilities: [CAPABILITY], max_amount_micro: 5 * C1 };
  const dsig = a.key.signB64url(canonical({ purpose: 'nexus-delegation', org_id: oA.id, grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter }));
  const del = await nx.orgCall(oA.token, 'POST', '/v1/delegations', { grantee_agent_id: a.id, policy_id: oA.policy, scope, not_after: notAfter, signature: dsig });
  const nk = (await nx.raw('GET', '/v1/nexus/key')).json;
  const pub = crypto.createPublicKey({ key: nk.jwk, format: 'jwk' });
  console.log(`# E2E-1 x${N} ${new Date().toISOString()} | sandbox credits only | local, preliminary (VM /dev/null not a device)`);
  let pass = 0;
  const t0 = Date.now();
  for (let i = 1; i <= N; i++) {
    const fail = [];
    const [av0, bb0, f0] = [await bal(oA.token, oA.avail), await bal(oB.token, oB.avail), fees()];
    const t = await a.call('POST', '/v1/tasks', A.taskBody(target, { delegation: del.json.id }));
    if (!(t.status === 201 && t.json.state === 'DISCOVERING')) fail.push('1.1');
    if (t.json.candidates?.[0]?.agent_id !== b.id) fail.push('1.2');
    const q = await b.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(b, t.json.id, 3 * C1));
    if (q.json?.state !== 'QUOTED') fail.push('1.3');
    const au = await a.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(a, t.json, q.json, c.id), { ifMatch: q.json.state_version });
    if (!(au.json?.state === 'AUTHORIZED' && av0 - (await bal(oA.token, oA.avail)) === 3 * C1 && (await bal(oA.token, oA.escrow)) === 3 * C1)) fail.push('1.4');
    const ac = await b.call('POST', `/v1/tasks/${t.json.id}/accept`, B.acceptBody(b, au.json.terms_hash), { ifMatch: au.json.state_version });
    const { report, evidence } = await B.analyse(target);
    const dv = await b.call('POST', `/v1/tasks/${t.json.id}/deliverables`, B.deliverableBody(b, 1, report, evidence));
    if (!(ac.json?.state === 'RUNNING' && dv.json?.state === 'SUBMITTED')) fail.push('1.5');
    const full = (await c.call('GET', `/v1/tasks/${t.json.id}`)).json.latest_deliverable;
    const { verdict, checks } = await C.check(t.json, full);
    const v = await c.call('POST', `/v1/tasks/${t.json.id}/verifications`, C.body(c, dv.json.deliverable_id, verdict, checks));
    if (!(verdict === 'pass' && checks.evidence_rehash_matched === 3 && v.json?.state === 'VERIFIED')) fail.push('1.6');
    const rv = await nx.adminCall('POST', `/v1/tasks/${t.json.id}/review`, MUSE.reviewBody('approve', `repeat ${i}`));
    if (rv.status !== 201) fail.push('review');
    let st = '';
    for (let k = 0; k < 100 && st !== 'SETTLED'; k++) { st = sql(`SELECT state FROM task_requests WHERE id='${t.json.id}'`); if (st !== 'SETTLED') await sleep(100); }
    const rc = await a.call('GET', `/v1/tasks/${t.json.id}/receipt`);
    const { nexus_signature, ...unsigned } = rc.json;
    const sigOk = crypto.verify(null, Buffer.from(canonical(unsigned)), pub, Buffer.from(nexus_signature, 'base64url'));
    const trust = (await nx.raw('GET', `/v1/agents/${b.id}`)).json.trust;
    if (!(st === 'SETTLED' && (await bal(oB.token, oB.avail)) - bb0 === 2_850_000 && fees() - f0 === 150_000 && (await bal(oA.token, oA.escrow)) === 0 && sigOk
          && rc.json.fee.amount_micro === 150_000 && trust.sample_size === i && trust.success_rate === 1)) fail.push('1.7');
    const nev = Number(sql(`SELECT count(*) FROM task_events WHERE task_id='${t.json.id}'`));
    const sum = Number(sql('SELECT coalesce(sum(amount_micro),0) FROM ledger_entries'));
    const chain = (await nx.adminCall('GET', '/v1/audit/verify')).json;
    if (!(sum === 0 && nev === 8 && chain.chain_ok)) fail.push('1.8');
    if (fail.length === 0) pass++; else console.log(`iteration ${i} FAIL at ${fail.join(',')}`);
  }
  console.log(`RESULT E2E-1 ${pass}/${N} passed (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  site.srv.close();
  process.exit(pass === N ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(2); });
