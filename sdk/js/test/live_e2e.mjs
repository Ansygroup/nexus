// SDK live test: a full task lifecycle against a running nexus-core, executed ENTIRELY
// through the SDK (no sim client). Proves the SDK's wire format works against the real
// server: registration, endpoint verification, create/quote/authorize/accept/deliver/
// verify/review/settle, receipt and balances. Needs: nexus-core on NEXUS_BASE with
// NEXUS_ROOT_TOKEN. Fixture site and analysis code come from the sim's shared agents module.
import { NexusClient, Agent } from '../src/index.js';
import { B, C, MUSE, startFixtureSite } from '../../../services/core/sim/agents.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const nx = new NexusClient(BASE, {
  adminToken: process.env.NEXUS_ADMIN_TOKEN,
  rootToken: process.env.NEXUS_ROOT_TOKEN,
});
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const C1 = 1_000_000;

async function org(name, mint, policy) {
  const r = await nx.rootCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available };
  if (mint) await nx.rootCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint });
  if (policy) await nx.orgCall(o.token, 'POST', '/v1/policies', {
    per_task_max: { currency: 'NXC_SANDBOX', amount_micro: policy[0] },
    daily_max: { currency: 'NXC_SANDBOX', amount_micro: policy[1] },
    monthly_max: { currency: 'NXC_SANDBOX', amount_micro: policy[2] },
  });
  return o;
}

// A run id keeps agent handles unique, so the test can run again against the same database.
const RUN = Date.now().toString(36);
const site = await startFixtureSite(39711);
try {
  const oA = await org('Org SDK-A', 10 * C1, [5 * C1, 20 * C1, 100 * C1]);
  const oB = await org('Org SDK-B', 0);
  const oC = await org('Org SDK-C', 0);
  const a = await new Agent(nx, { handle: `sdk-client-a-${RUN}`, name: 'SDK Client A' }).register(oA.id, oA.token);
  const b = await new Agent(nx, { handle: `sdk-worker-b-${RUN}`, name: 'SDK Worker B' }).register(oB.id, oB.token);
  const c = await new Agent(nx, { handle: `sdk-verifier-c-${RUN}`, name: 'SDK Verifier C' }).register(oC.id, oC.token);
  for (const [n, ag] of [['a', a], ['b', b], ['c', c]]) {
    const v = await nx.signed(ag, 'POST', `/v1/agents/${ag.id}/endpoints/${ag.endpointId}/verify`, {});
    check('SDK-REG-' + n, `agent ${n} registered and endpoint verified`, v.status === 200, v.text);
  }
  const cap = await b.addCapability({ key: 'site-analysis', description: 'Website analysis with evidence', inputSchema: { type: 'object', required: ['target_url'] }, outputSchema: { type: 'object', required: ['performance', 'seo'] } });
  const offer = await b.addOffer(cap.id, 3 * C1);
  check('SDK-OFFER', 'worker capability + offer registered through the SDK', Boolean(cap.id) && Boolean(offer.id), JSON.stringify(offer).slice(0, 200));

  const task = await a.createTask({ targetUrl: site.base, budgetMicro: 5 * C1 });
  check('SDK-CREATE', 'task created through the SDK', Boolean(task.id) && task.state === 'DISCOVERING', JSON.stringify(task).slice(0, 200));

  const quote = await b.postQuote(task.id, 3 * C1);
  check('SDK-QUOTE', 'quote posted through the SDK', Boolean(quote.id), JSON.stringify(quote).slice(0, 200));

  const fullTask = await a.task(task.id);
  const contract = await a.authorize(task.id, fullTask, quote, c.id);
  check('SDK-AUTH', 'authorized through the SDK (terms hash signed)', contract.state === 'AUTHORIZED' && Boolean(contract.terms_hash), JSON.stringify(contract).slice(0, 200));

  const accepted = await b.accept(task.id, contract.terms_hash, contract.state_version);
  check('SDK-ACCEPT', 'accepted through the SDK -> RUNNING', accepted.state === 'RUNNING', JSON.stringify(accepted).slice(0, 200));

  const { report, evidence } = await B.analyse(site.base);
  const d = await b.deliver(task.id, 1, report, evidence);
  check('SDK-DELIVER', 'deliverable posted through the SDK', Boolean(d.deliverable_id), JSON.stringify(d).slice(0, 200));

  const full = (await c.task(task.id)).latest_deliverable;
  const { verdict, checks } = await C.check(fullTask, full);
  const v = await c.verify(task.id, d.deliverable_id, verdict, checks);
  check('SDK-VERIFY', `verified through the SDK (${verdict})`, verdict === 'pass', JSON.stringify(v).slice(0, 200));

  const rv = await nx.rootCall('POST', `/v1/tasks/${task.id}/review`, MUSE.reviewBody('approve', 'sdk live test'));
  check('SDK-REVIEW', 'Muse review queued the settlement', rv.status === 201 && rv.json.settlement?.status === 'pending', rv.text);

  const bBefore = await b.balance(oB.avail);
  const finalState = await a.waitState(task.id, 'SETTLED', 30000);
  const bAfter = await b.balance(oB.avail);
  const aAfter = await a.balance(oA.avail);
  check('SDK-SETTLE', 'settled: worker +2.85cr, client spent 3cr of 10cr', finalState === 'SETTLED' && bAfter - bBefore === 2_850_000 && aAfter === 10 * C1 - 3 * C1, `b=${bAfter - bBefore} a=${aAfter}`);

  const receipt = await a.receipt(task.id);
  check('SDK-RECEIPT', 'receipt reads through the SDK', Boolean(receipt.task_id) && receipt.state === 'SETTLED', JSON.stringify(receipt).slice(0, 200));
} catch (e) {
  check('SDK-FATAL', `lifecycle threw: ${e.message}`, false, e.stack?.slice(0, 300));
} finally {
  site.srv.close();
}

const pass = results.filter((r) => r.ok).length;
console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
process.exit(pass === results.length ? 0 : 1);
