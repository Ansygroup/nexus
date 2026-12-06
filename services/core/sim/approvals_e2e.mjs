// Approvals E2E (M3): the human-approval 202 path for gated actions. An org agent files a pending approval,
// a root decision executes or denies it. Real server + Postgres in CI; no mocks. Prints PASS/FAIL + RESULT.
import crypto from 'node:crypto';
import { Nexus, SandboxAgent, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'approvals-e2e');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sfx = crypto.randomBytes(3).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);

async function main() {
  const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `appr-${sfx}` });
  if (org.status !== 201) throw new Error('org ' + org.text);
  const a = new SandboxAgent(nx, `appr-agent-${sfx}`, 'Approval requester');
  await a.register(org.json.org_id, org.json.dev_token);
  const v = await a.verifyEndpoint();
  check('SETUP', 'org + active agent', v.status === 200, j(v));

  const r1 = await a.call('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'container' });
  const apId = r1.json?.approval_id;
  check('T-APPR-1', 'org agent request returns 202 with a pending approval', r1.status === 202 && r1.json?.status === 'pending' && !!apId, j(r1));

  const lst0 = await nx.adminCall('GET', '/v1/sandbox/runtime/isolated-adapters');
  check('T-APPR-2', 'adapter is NOT active before the decision', lst0.status === 200 && !lst0.json.adapters.some((x) => x.adapter === 'container'), j(lst0));

  const deniedList = await nx.orgCall(org.json.dev_token, 'GET', '/v1/approvals');
  check('T-APPR-3', 'GET /v1/approvals refuses non-root', deniedList.status === 401 || deniedList.status === 403, j(deniedList));

  const pend = await nx.adminCall('GET', '/v1/approvals?status=pending');
  check('T-APPR-4', 'root lists the pending approval', pend.status === 200 && pend.json.approvals.some((x) => x.approval_id === apId), j(pend));

  const r2 = await a.call('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'gpu' });
  const denied = await nx.adminCall('POST', `/v1/approvals/${r2.json.approval_id}/decision`, { decision: 'denied', notes: 'not now', reviewer: 'sim' });
  check('T-APPR-5', 'denied decision recorded, nothing executed', denied.status === 200 && denied.json?.status === 'denied' && denied.json?.executed === false, j(denied));
  const lst1 = await nx.adminCall('GET', '/v1/sandbox/runtime/isolated-adapters');
  check('T-APPR-5b', 'denied adapter did not activate', !lst1.json.adapters.some((x) => x.adapter === 'gpu'), j(lst1));

  const okD = await nx.adminCall('POST', `/v1/approvals/${apId}/decision`, { decision: 'approved', reviewer: 'sim' });
  check('T-APPR-6', 'approved decision executes the action in the same transaction', okD.status === 200 && okD.json?.executed === true, j(okD));
  const lst2 = await nx.adminCall('GET', '/v1/sandbox/runtime/isolated-adapters');
  check('T-APPR-7', 'adapter active after approval, credited to the approval', lst2.status === 200 && lst2.json.adapters.some((x) => x.adapter === 'container' && x.approved_by === `approval:${apId}`), j(lst2));

  const twice = await nx.adminCall('POST', `/v1/approvals/${apId}/decision`, { decision: 'approved' });
  check('T-APPR-8', 'second decision refused (409 APPROVAL_DECIDED)', twice.status === 409 && twice.json?.code === 'APPROVAL_DECIDED', j(twice));

  const missing = await nx.adminCall('POST', `/v1/approvals/${crypto.randomUUID()}/decision`, { decision: 'approved' });
  check('T-APPR-9', 'unknown approval -> 404', missing.status === 404, j(missing));

  const bogus = await a.call('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'nonsense' });
  check('T-APPR-10', 'unknown adapter refused at request time (no approval filed)', bogus.status === 400, j(bogus));

  const direct = await nx.adminCall('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'local' });
  check('T-APPR-11', 'root direct approval unchanged (201 immediate)', direct.status === 201 && direct.json?.approved === true, j(direct));

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
