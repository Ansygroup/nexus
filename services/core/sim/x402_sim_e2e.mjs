// T-X402-SIM-2 (a)-(g) against the mock x402 adapter on the live core: docs/phase0/07_TEST_PLAN.md, and the
// protocol text in docs/phase0/05_CAPABILITY_TASK_PROTOCOL.md §6 (x402 v2 + transports-v2/http.md).
// (e) `settlement_pending` is a task-settlement case and stays with M2-WRK-1/2 in sim/e2e.mjs; this file covers
// the header adapter only: (a) unpaid, (b) valid payment, (c) malformed, (d) no funds, (f) v1 names, (g) CORS.
//
// MODE=v1 starts the same checks against a core started with NEXUS_X402_V1=1, where the v1 header names are live.
// Needs: nexus-core on NEXUS_BASE, Postgres at NEXUS_DB_URL, psql at PSQL, NEXUS_ROOT_TOKEN. Prints PASS/FAIL.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { Nexus, SandboxAgent, canonical } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const MODE = process.env.MODE || 'default';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const j = (r) => JSON.stringify({ status: r.status, body: r.json, text: r.text?.slice(0, 200) });

const PRICE = 1000;
const RESOURCE = '/x402/sandbox/report';
const URL_ = BASE + RESOURCE;
const b64 = (s) => Buffer.from(s).toString('base64');
const unb64 = (h) => JSON.parse(Buffer.from(String(h), 'base64').toString('utf8'));

async function org(name, mint = 0) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available };
  if (mint) { const c = await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint }); if (c.status !== 201) throw new Error('credits ' + c.text); }
  return o;
}
async function agent(o, handle, name) {
  const a = new SandboxAgent(nx, handle, name);
  await a.register(o.id, o.token);
  const v = await a.verifyEndpoint();
  if (v.status !== 200) throw new Error('verify ' + v.text);
  return a;
}
const balOf = (wallet) => Number(sql(`SELECT coalesce(sum(amount_micro),0) FROM ledger_entries WHERE wallet_id='${wallet}'`));
const txnCount = () => Number(sql("SELECT count(*) FROM transactions WHERE kind='x402_settle'"));

// The PaymentPayload a sandbox payer signs: the accepted requirement echoed back, plus the agent's NEXUS key
// signature over the payload without its own signature field (x402.rs signing_payload).
function signedPayload(accepted, agent, nonce, { tamperNonceAfterSigning = false } = {}) {
  const payload = {
    x402Version: 2,
    resource: { url: URL_ },
    accepted,
    payload: { agent_id: agent.id, nonce, signature: '' },
  };
  payload.payload.signature = agent.key.signB64url(canonical({ ...payload, payload: { agent_id: agent.id, nonce } }));
  if (tamperNonceAfterSigning) payload.payload.nonce = nonce + '-edited';
  return payload;
}
const post = (headers, body = '{}') => nx.raw('POST', RESOURCE, { body, headers });

// The challenge assertions as one function, so the self-check below can prove they reject a wrong challenge.
function assertChallenge(pr) {
  const must = (cond, msg) => { if (!cond) throw new Error(msg); };
  must(pr.x402Version === 2, `x402Version ${pr.x402Version}`);
  const a = pr.accepts?.[0];
  must(!!a, 'no accepts[0]');
  must(a.scheme === 'exact', `scheme ${a.scheme}`);
  must(a.network === 'nexus:sandbox', `network ${a.network}`);
  must(a.asset === 'NXC_SANDBOX', `asset ${a.asset}`);
  must(a.amount === String(PRICE), `amount ${a.amount}`);
  must(typeof a.payTo === 'string' && a.payTo.length > 0, 'no payTo');
  must(Number.isInteger(a.maxTimeoutSeconds) && a.maxTimeoutSeconds > 0, `maxTimeoutSeconds ${a.maxTimeoutSeconds}`);
  must(a.extra?.paymentFlow === 'upfront', 'extra.paymentFlow');
  must(pr.resource?.url === URL_, `resource.url ${pr.resource?.url}`);
  return pr;
}

async function main() {
  const o = await org(`x402 funded ${MODE}`, 5 * PRICE);
  const a = await agent(o, `x402-payer-${MODE}`, 'x402 payer');

  // ---- (a) unpaid -----------------------------------------------------------------------------------------
  const before = { txn: txnCount(), bal: balOf(o.avail) };
  const a1 = await post({ origin: 'https://client.example' });
  const prHdr = a1.headers.get('payment-required');
  let challenge = null;
  try { challenge = prHdr ? unb64(prHdr) : null; } catch { challenge = null; }
  check('X402-0', '(a) an unpaid call is 402 with a base64 PAYMENT-REQUIRED that decodes to x402Version 2 and an NXC_SANDBOX requirement',
    a1.status === 402 && !!challenge && (() => { try { assertChallenge(challenge); return true; } catch { return false; } })(), j(a1) + ' header=' + prHdr);
  check('X402-0b', '(a) the challenge carries no error field on a first ask, and no ledger posting was made',
    challenge && challenge.error === undefined && txnCount() === before.txn && balOf(o.avail) === before.bal, j(a1));

  // ---- (b) valid payment ----------------------------------------------------------------------------------
  const accepted = challenge.accepts[0];
  const nonce = 'n-' + crypto.randomUUID();
  const good = signedPayload(accepted, a, nonce);
  const b1 = await post({ 'payment-signature': b64(JSON.stringify(good)) });
  const set1 = b1.headers.get('payment-response') ? unb64(b1.headers.get('payment-response')) : null;
  const txId = set1?.transaction;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(txId));
  check('X402-1', '(b) a valid PAYMENT-SIGNATURE is 200 + PAYMENT-RESPONSE success true, transaction = a NEXUS ledger transaction id',
    b1.status === 200 && set1?.success === true && isUuid && set1.network === 'nexus:sandbox' && set1.amount === String(PRICE), j(b1) + ' settlement=' + JSON.stringify(set1));
  const posted = txId ? sql(`SELECT string_agg(amount_micro::text, ',' ORDER BY amount_micro) || '|' || count(*) FROM ledger_entries WHERE transaction_id='${txId}'`) : '';
  check('X402-1b', '(b) the ledger moved exactly the price from the org wallet and back to mint (2 entries summing to 0)',
    balOf(o.avail) === before.bal - PRICE && posted === `-${PRICE},${PRICE}|2` && b1.json?.report?.transaction_id === txId,
    `balance ${before.bal}->${balOf(o.avail)} entries=${posted} body_tx=${b1.json?.report?.transaction_id}`);
  check('X402-1c', '(b) the settlement is audited as x402.settle with the nonce and the amount',
    txId ? sql(`SELECT count(*) FROM audit_logs WHERE action='x402.settle' AND target='${txId}' AND details->>'nonce'='${nonce}' AND (details->>'amount_micro')='${PRICE}'`) === '1' : false, 'no audit row');

  // one posting per nonce: the same payment replayed buys nothing twice
  const b2 = await post({ 'payment-signature': b64(JSON.stringify(good)) });
  const set2 = b2.headers.get('payment-response') ? unb64(b2.headers.get('payment-response')) : null;
  check('X402-1d', '(b) replaying the same nonce returns the same transaction and charges nothing again',
    b2.status === 200 && set2?.transaction === txId && balOf(o.avail) === before.bal - PRICE && txnCount() === before.txn + 1,
    j(b2) + ' balance=' + balOf(o.avail));

  // ---- (c) malformed: every rejection is 400 and none of them posts --------------------------------------
  const ledgerBefore = txnCount();
  const balBefore = balOf(o.avail);
  const cRaw = await post({ 'payment-signature': 'not base64 at all !!!' });
  const cJson = await post({ 'payment-signature': b64('this is not json') });
  const v1 = signedPayload(accepted, a, 'n-' + crypto.randomUUID()); v1.x402Version = 1;
  const cVer = await post({ 'payment-signature': b64(JSON.stringify(v1)) });
  const cheap = signedPayload({ ...accepted, amount: '999' }, a, 'n-' + crypto.randomUUID());
  const cAmt = await post({ 'payment-signature': b64(JSON.stringify(cheap)) });
  const tampered = signedPayload(accepted, a, 'n-' + crypto.randomUUID(), { tamperNonceAfterSigning: true });
  const cSig = await post({ 'payment-signature': b64(JSON.stringify(tampered)) });
  check('X402-2', '(c) a header that is not base64 is 400 BAD_PAYMENT_PAYLOAD', cRaw.status === 400 && cRaw.json?.code === 'BAD_PAYMENT_PAYLOAD', j(cRaw));
  check('X402-2b', '(c) base64 that is not JSON is 400 BAD_PAYMENT_PAYLOAD', cJson.status === 400 && cJson.json?.code === 'BAD_PAYMENT_PAYLOAD', j(cJson));
  check('X402-2c', '(c) x402Version 1 is 400 UNSUPPORTED_VERSION', cVer.status === 400 && cVer.json?.code === 'UNSUPPORTED_VERSION', j(cVer));
  check('X402-2d', '(c) a requirement that is not the one offered (amount 999) is 400 REQUIREMENT_MISMATCH', cAmt.status === 400 && cAmt.json?.code === 'REQUIREMENT_MISMATCH', j(cAmt));
  check('X402-2e', '(c) a payload edited after it was signed is 400 PAYMENT_SIGNATURE_INVALID (the signature covers the nonce)', cSig.status === 400 && cSig.json?.code === 'PAYMENT_SIGNATURE_INVALID', j(cSig));
  check('X402-2f', '(c) none of the five rejections posted to the ledger or moved a credit',
    txnCount() === ledgerBefore && balOf(o.avail) === balBefore, `txns ${ledgerBefore}->${txnCount()} balance ${balBefore}->${balOf(o.avail)}`);

  // ---- (d) no funds ---------------------------------------------------------------------------------------
  const poor = await org(`x402 empty ${MODE}`, 0);
  const pa = await agent(poor, `x402-broke-${MODE}`, 'x402 broke');
  const d1 = await post({ 'payment-signature': b64(JSON.stringify(signedPayload(accepted, pa, 'n-' + crypto.randomUUID()))) });
  const dSet = d1.headers.get('payment-response') ? unb64(d1.headers.get('payment-response')) : null;
  const dReq = d1.headers.get('payment-required') ? unb64(d1.headers.get('payment-required')) : null;
  check('X402-3', '(d) insufficient sandbox balance is 402 + PAYMENT-RESPONSE success false, errorReason insufficient_funds, transaction ""',
    d1.status === 402 && dSet?.success === false && dSet.errorReason === 'insufficient_funds' && dSet.transaction === '' && dSet.network === 'nexus:sandbox',
    j(d1) + ' settlement=' + JSON.stringify(dSet));
  check('X402-3b', '(d) the 402 also re-issues the challenge with error insufficient_funds, and nothing was posted',
    dReq?.error === 'insufficient_funds' && balOf(poor.avail) === 0 && txnCount() === ledgerBefore, 'challenge=' + JSON.stringify(dReq));

  // ---- (f) v1 header names, only while the flag is on -----------------------------------------------------
  const v1nonce = 'n-' + crypto.randomUUID();
  const v1pay = signedPayload(accepted, a, v1nonce);
  const f1 = await post({ 'x-payment': b64(JSON.stringify(v1pay)) });
  if (MODE === 'v1') {
    const fSet = f1.headers.get('payment-response') ? unb64(f1.headers.get('payment-response')) : null;
    const fV1 = f1.headers.get('x-payment-response') ? unb64(f1.headers.get('x-payment-response')) : null;
    check('X402-4', '(f) NEXUS_X402_V1=1: the v1 name X-PAYMENT is accepted (200) and the answer carries X-PAYMENT-RESPONSE too',
      f1.status === 200 && fSet?.success === true && fV1?.transaction === fSet.transaction, j(f1));
  } else {
    check('X402-4', '(f) with the v1 flag off, X-PAYMENT buys nothing: the call is still 402 and nothing was posted',
      f1.status === 402 && f1.headers.get('payment-required') && txnCount() === ledgerBefore, j(f1));
  }

  // ---- (g) CORS -------------------------------------------------------------------------------------------
  const opt = await nx.raw('OPTIONS', RESOURCE, { headers: { origin: 'https://client.example', 'access-control-request-method': 'POST' } });
  const allowHdrs = String(opt.headers.get('access-control-allow-headers') || '');
  const allowMethods = String(opt.headers.get('access-control-allow-methods') || '');
  check('X402-5', '(g) OPTIONS answers without payment (204) and allows POST + the PAYMENT-SIGNATURE header with a Max-Age',
    opt.status === 204 && /POST/.test(allowMethods) && /OPTIONS/.test(allowMethods) && /PAYMENT-SIGNATURE/i.test(allowHdrs) && /Content-Type/i.test(allowHdrs) && opt.headers.get('access-control-max-age') === '600',
    j(opt) + ' allow=' + allowHdrs + ' methods=' + allowMethods);
  check('X402-5b', '(g) the 402 carries Allow-Origin (echoed), Vary: Origin, no-store, and exposes PAYMENT-REQUIRED + PAYMENT-RESPONSE',
    a1.headers.get('access-control-allow-origin') === 'https://client.example'
      && /Origin/i.test(String(a1.headers.get('vary')))
      && /no-store/i.test(String(a1.headers.get('cache-control')))
      && /PAYMENT-REQUIRED/i.test(String(a1.headers.get('access-control-expose-headers')))
      && /PAYMENT-RESPONSE/i.test(String(a1.headers.get('access-control-expose-headers'))),
    j(a1) + ' cors=' + JSON.stringify({ origin: a1.headers.get('access-control-allow-origin'), vary: a1.headers.get('vary'), cc: a1.headers.get('cache-control'), expose: a1.headers.get('access-control-expose-headers') }));

  // ---- the checks above can fail --------------------------------------------------------------------------
  let rejected = 0;
  for (const wrong of [{ x402Version: 1, accepts: [] }, { ...challenge, x402Version: 2, accepts: [{ ...accepted, asset: 'USDC' }] }, { ...challenge, accepts: [{ ...accepted, amount: '999999' }] }]) {
    try { assertChallenge(wrong); } catch { rejected++; }
  }
  check('X402-6', 'the (a) assertions reject a v1 challenge, a wrong asset and a wrong amount, so X402-0 can fail',
    rejected === 3, `${rejected}/3 wrong challenges rejected`);

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
