// E2E for the generic HTTP worker adapter (sim/http_worker.mjs) against LOCAL MOCKS of hermes, agno, crawl4ai and
// docling. Real services are NOT run. Flow per profile: accepted task -> adapter calls the mock -> deliverable ->
// independent verifier C -> Muse review -> settlement worker, in NXC_SANDBOX test credits only.
// Run: E2E_SUITE=http_workers scripts/run_e2e.sh <log>
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, SandboxAgent, canonical, money, mintSuiteTokens } from './nexus_client.mjs';
import { A, B, C, MUSE, CAPABILITY, startFixtureSite } from './agents.mjs';
import { HttpWorker, PROFILES, taskText, pageUrls } from './http_worker.mjs';
import { startMock } from './mocks/http_worker_mocks.mjs';

const nx = new Nexus(process.env.NEXUS_BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the script does not run on the root token.
await mintSuiteTokens(nx, 'http-workers-e2e');
const sql = (q) => execFileSync(process.env.PSQL, [process.env.NEXUS_DB_URL, '-X', '-At', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const C1 = 1_000_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const perProfile = {};
const check = (id, name, ok, detail = '') => {
  results.push({ id, ok });
  const p = id.split('-')[1]; perProfile[p] = perProfile[p] || [0, 0]; perProfile[p][1]++; if (ok) perProfile[p][0]++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`);
};
const bal = async (token, w) => (await nx.orgCall(token, 'GET', `/v1/wallets/${w}`)).json?.balance?.amount_micro;
const stateOf = (id) => sql(`SELECT state FROM task_requests WHERE id='${id}'`);
const nDeliv = (id) => Number(sql(`SELECT count(*) FROM task_deliverables d JOIN task_contracts c ON c.id=d.contract_id WHERE c.task_id='${id}'`));
async function waitState(id, want, ms = 10000) { const end = Date.now() + ms; let st; while (Date.now() < end) { st = stateOf(id); if (st === want) return st; await sleep(100); } return st; }

async function org(name, mint, policy) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  const o = { id: r.json.org_id, token: r.json.dev_token, avail: r.json.wallets.available, escrow: r.json.wallets.escrow };
  if (mint) await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint });
  if (policy) await nx.orgCall(o.token, 'POST', '/v1/policies', { per_task_max: money(policy[0]), daily_max: money(policy[1]), monthly_max: money(policy[2]) });
  return o;
}
async function agent(o, handle, name) { const a = new SandboxAgent(nx, handle, name); await a.register(o.id, o.token); await a.verifyEndpoint(); return a; }
async function registerWorker(o, handle) {
  const w = await agent(o, handle, `${handle} (HTTP worker adapter)`);
  const cap = await w.call('POST', `/v1/agents/${w.id}/capabilities`, { key: CAPABILITY, description: 'Website analysis via a configured HTTP worker service (sandbox, local targets only)', tags: ['web', 'adapter'],
    input_schema: { type: 'object', required: ['target_url'] }, output_schema: { type: 'object', required: ['performance', 'seo'] }, verifier_kind: 'agent' });
  await w.call('POST', '/v1/offers', { capability_id: cap.json.id, pricing_model: 'per_task', price: money(3 * C1) });
  return w;
}
async function toRunning(req, wrk, ver, target) {
  const t = await req.call('POST', '/v1/tasks', A.taskBody(target));
  const q = await wrk.call('POST', `/v1/tasks/${t.json.id}/quotes`, B.quoteBody(wrk, t.json.id, 3 * C1));
  const au = await req.call('POST', `/v1/tasks/${t.json.id}/authorize`, A.authorizeBody(req, t.json, q.json, ver.id), { ifMatch: q.json.state_version });
  const ac = await wrk.call('POST', `/v1/tasks/${t.json.id}/accept`, B.acceptBody(wrk, au.json.terms_hash), { ifMatch: au.json.state_version });
  if (ac.json?.state !== 'RUNNING') throw new Error('toRunning ' + ac.text);
  return t.json;
}

async function main() {
  const site = await startFixtureSite(Number(process.env.FIXTURE_PORT || 18090));
  const target = site.base + '/';
  console.log(`# NEXUS HTTP worker adapter E2E ${new Date().toISOString()} | mocks only, real services NOT run | sandbox credits only | local, preliminary (VM /dev/null not a device)`);
  const oV = await org('Org V (verifier, workers)');
  const ver = await agent(oV, 'verifier-c-workers', 'Verifier C (workers)');
  const ports = { hermes: 18101, agno: 18102, crawl4ai: 18103, docling: 18104 };
  const allLogs = [];
  const secrets = [];
  for (const profile of Object.keys(PROFILES)) {
    const P = profile.toUpperCase();
    const key = 'mock-' + crypto.randomBytes(18).toString('hex'); // throwaway mock credential, never a real key
    secrets.push(key);
    const mock = await startMock(profile, ports[profile], key);
    const pf = PROFILES[profile];
    const env = { [pf.env.base]: mock.base, [pf.env.key]: key, ...(pf.env.agent ? { [pf.env.agent]: 'site-analyst' } : {}) };
    const logs = [];
    const mk = (over = {}, opts = {}) => new HttpWorker(profile, { env: { ...env, ...over }, timeoutMs: 400, retries: 2, backoffMs: 50, log: (l) => { logs.push(l); allLogs.push(l); }, ...opts });
    const oR = await org(`Org R ${profile} (client)`, 60 * C1, [5 * C1, 200 * C1, 500 * C1]);
    const req = await agent(oR, `agent-r-${profile}`, `Client R ${profile}`);
    const oW = await org(`Org W ${profile} (worker)`);
    const wa = await registerWorker(oW, `${profile}-worker`);
    const cleanFail = async (id, label, res, code, wBefore) => {
      const noDeliv = nDeliv(id) === 0 && stateOf(id) === 'RUNNING';
      const t = (await req.call('GET', `/v1/tasks/${id}`)).json;
      const cn = await req.call('POST', `/v1/tasks/${id}/cancel`, {}, { ifMatch: t.state_version });
      check(`HW-${P}-${label}`, `${profile}: ${code} -> clean fail: nothing submitted, task RUNNING; requester cancel -> REFUNDED; worker paid 0`,
        res.ok === false && res.code === code && noDeliv && cn.json?.state === 'REFUNDED' && (await bal(oW.token, oW.avail)) === wBefore, `${JSON.stringify(res)} ${cn.text}`);
    };

    // 1 + 2: happy path, and the request carries only the task text
    {
      const wBefore = await bal(oW.token, oW.avail);
      const t = await toRunning(req, wa, ver, target);
      const n0 = mock.state.received.length;
      const res = await mk().run(wa, t, 1);
      const got = mock.state.received.slice(n0);
      const full = (await ver.call('GET', `/v1/tasks/${t.id}`)).json.latest_deliverable;
      const cv = await C.check(t, full);
      const v = await ver.call('POST', `/v1/tasks/${t.id}/verifications`, C.body(ver, res.submitted?.json?.deliverable_id, cv.verdict, cv.checks));
      const rv = await nx.adminCall('POST', `/v1/tasks/${t.id}/review`, MUSE.reviewBody('approve', `${profile} adapter output checked`));
      const fin = await waitState(t.id, 'SETTLED');
      check(`HW-${P}-1`, `${profile}: accepted task -> adapter -> mock -> deliverable -> C pass -> Muse review -> settled; worker +2.85 test credits`,
        res.ok && cv.verdict === 'pass' && v.json?.state === 'VERIFIED' && rv.status === 201 && fin === 'SETTLED' && (await bal(oW.token, oW.avail)) - wBefore === 2_850_000,
        `${JSON.stringify(res.code)} ${cv.verdict} ${JSON.stringify(cv.checks.rubric_failures)} ${v.text} ${fin}`);
      const text = taskText(t);
      const pages = pageUrls(target);
      const idem = `nexus-${t.id}-a1`;
      let shapeOk;
      if (profile === 'hermes') shapeOk = got.length === 1 && got[0].path === '/v1/chat/completions' && canonical(got[0].body) === canonical({ model: 'hermes-agent', messages: [{ role: 'user', content: text }] }) && got[0].idem === idem;
      if (profile === 'agno') shapeOk = got.length === 1 && got[0].path === '/agents/site-analyst/runs' && got[0].content_type === 'multipart/form-data'
        // multipart/form-data normalises newlines to CRLF (HTML spec), so compare with LF restored
        && canonical({ ...got[0].body, message: String(got[0].body.message).replace(/\r\n/g, '\n') }) === canonical({ message: text, user_id: 'nexus-worker', session_id: idem }) && got[0].idem === idem;
      if (profile === 'crawl4ai') shapeOk = got.length === 3 && got.every((g, i) => g.path === '/md' && canonical(g.body) === canonical({ url: pages[i] }) && g.idem === `${idem}-p${i}`);
      if (profile === 'docling') shapeOk = got.length === 2 && got.every((g, i) => g.path === '/v1/convert/source' && canonical(g.body) === canonical({ sources: [{ kind: 'http', url: pages[i] }], options: { to_formats: ['md'], do_ocr: false } }));
      const sent = JSON.stringify(got.map((g) => g.body));
      const forbidden = [oR.id, oW.id, req.id, wa.id, oR.avail, oR.escrow, oW.avail, oR.token, oW.token, 'budget', 'wallet', 'ledger', 'amount_micro', process.env.NEXUS_ROOT_TOKEN, key].filter((f) => f && sent.includes(f));
      check(`HW-${P}-2`, `${profile}: the service received ONLY the task text/spec (exact body asserted), auth ok, Idempotency-Key per attempt; no org/agent/wallet/ledger/budget data or keys`,
        shapeOk && forbidden.length === 0 && got.every((g) => g.auth_ok), `${sent.slice(0, 300)} forbidden=${forbidden.length}`);
    }
    // 3: wrong key -> 401, no retry
    {
      const wBefore = await bal(oW.token, oW.avail);
      const t = await toRunning(req, wa, ver, target);
      const n0 = mock.state.received.length;
      const res = await mk({ [pf.env.key]: 'wrong-key' }).run(wa, t, 1);
      const tries = mock.state.received.length - n0;
      await cleanFail(t.id, '3', res, 'auth_rejected', wBefore);
      check(`HW-${P}-3b`, `${profile}: 401 is not retried (exactly 1 request)`, tries === 1, `tries=${tries}`);
    }
    // 4: timeout -> bounded retries with the same Idempotency-Key
    {
      const wBefore = await bal(oW.token, oW.avail);
      const t = await toRunning(req, wa, ver, target);
      mock.state.mode = 'hang';
      const n0 = mock.state.received.length;
      const t0 = Date.now();
      const res = await mk().run(wa, t, 1);
      const ms = Date.now() - t0;
      const got = mock.state.received.slice(n0);
      mock.state.mode = 'ok';
      await cleanFail(t.id, '4', res, 'timeout', wBefore);
      check(`HW-${P}-4b`, `${profile}: timeout retried a bounded 3 times (1 + 2 retries) with one Idempotency-Key, then gave up (${ms} ms)`,
        got.length === 3 && new Set(got.map((g) => g.idem)).size === 1 && ms < 3000, `n=${got.length} ms=${ms}`);
    }
    // 5: malformed, empty
    for (const [label, mode, code] of [['5', 'malformed', 'malformed_response'], ['5b', 'empty', 'empty_response']]) {
      const wBefore = await bal(oW.token, oW.avail);
      const t = await toRunning(req, wa, ver, target);
      mock.state.mode = mode;
      const res = await mk().run(wa, t, 1);
      mock.state.mode = 'ok';
      await cleanFail(t.id, label, res, code, wBefore);
    }
    // 6: oversized -> capped
    {
      const wBefore = await bal(oW.token, oW.avail);
      const t = await toRunning(req, wa, ver, target);
      mock.state.mode = 'oversized';
      const res = await mk({}, { maxBytes: 64 * 1024 }).run(wa, t, 1);
      mock.state.mode = 'ok';
      await cleanFail(t.id, '6', res, 'oversized_response', wBefore);
    }
    // 7 + 8: idempotent retry (timeout once, then ok), then a second run of the same attempt -> no double submit;
    // the worker trying to verify its own deliverable is refused; then the real flow settles exactly once.
    {
      const wBefore = await bal(oW.token, oW.avail);
      const t = await toRunning(req, wa, ver, target);
      const w = mk();
      mock.state.mode = 'hang-once';
      const n0 = mock.state.received.length;
      const r1 = await w.run(wa, t, 1);
      const n1 = mock.state.received.length;
      const r2 = await w.run(wa, t, 1);
      const n2 = mock.state.received.length;
      mock.state.mode = 'ok';
      const firstKey = mock.state.received[n0].idem;
      const sameKeyTries = mock.state.received.slice(n0, n1).filter((g) => g.idem === firstKey).length;
      check(`HW-${P}-7`, `${profile}: timeout once -> retried with the same Idempotency-Key -> ok; running the same attempt again re-sends the identical deliverable (NEXUS replay): 1 deliverable, no new service call`,
        r1.ok && r2.ok && r2.replay === true && sameKeyTries === 2 && n2 === n1 && nDeliv(t.id) === 1 && r1.submitted.json.deliverable_id === r2.submitted.json.deliverable_id,
        `r1=${r1.code} r2=${r2.code} same=${sameKeyTries} n1=${n1} n2=${n2} d=${nDeliv(t.id)}`);
      const did = r1.submitted.json.deliverable_id;
      const self = await wa.call('POST', `/v1/tasks/${t.id}/verifications`, C.body(wa, did, 'pass', { self: true }));
      check(`HW-${P}-8`, `${profile}: the worker can never verify its own work (403 SELF_VERIFICATION)`, self.status === 403 && self.json.code === 'SELF_VERIFICATION', self.text);
      const full = (await ver.call('GET', `/v1/tasks/${t.id}`)).json.latest_deliverable;
      const cv = await C.check(t, full);
      await ver.call('POST', `/v1/tasks/${t.id}/verifications`, C.body(ver, did, cv.verdict, cv.checks));
      await nx.adminCall('POST', `/v1/tasks/${t.id}/review`, MUSE.reviewBody('approve', 'ok'));
      const fin = await waitState(t.id, 'SETTLED');
      const settles = Number(sql(`SELECT count(*) FROM transactions WHERE task_id='${t.id}' AND kind='settle'`));
      check(`HW-${P}-7b`, `${profile}: that task settles exactly once (1 settle txn, worker +2.85)`, fin === 'SETTLED' && settles === 1 && (await bal(oW.token, oW.avail)) - wBefore === 2_850_000, `${fin} ${settles}`);
    }
    // 9: non-local target refused before any call
    {
      const n0 = mock.state.received.length;
      const fake = { id: crypto.randomUUID(), request: { capability: CAPABILITY, input: { target_url: 'http://example.com/' }, acceptance_criteria: { required_fields: ['performance', 'seo'] } } };
      const res = await mk().run(wa, fake, 1);
      let badBase; try { mk({ [pf.env.base]: 'https://api.example.com' }); badBase = false; } catch { badBase = true; }
      check(`HW-${P}-9`, `${profile}: non-local target URL rejected before any service call (target_not_local); a non-local service base URL is refused`,
        res.ok === false && res.code === 'target_not_local' && mock.state.received.length === n0 && badBase, JSON.stringify(res));
    }
    // 10: key never logged / never stored
    {
      const leaked = logs.filter((l) => l.includes(key) || l.includes('wrong-key')).length;
      const w = mk();
      const ser = JSON.stringify(w) + Object.keys(w).join(',');
      check(`HW-${P}-10`, `${profile}: the service key is never logged (${logs.length} log lines) or serialised with the worker; the mock never stores it`,
        leaked === 0 && !ser.includes(key) && !JSON.stringify(mock.state.received).includes(key), `leaked=${leaked}`);
    }
    mock.srv.closeAllConnections(); mock.srv.close();
  }

  // Global: REAL_PAYMENTS still refused with the workers in place.
  {
    const st = (await nx.adminCall('GET', '/v1/payments/status')).json;
    const on = await nx.adminCall('POST', '/v1/sandbox/payments/config', { real_payments: true });
    const oX = await org('Org X (worker payouts)', 0, null);
    const usd = await nx.orgCall(oX.token, 'POST', '/v1/payments/intents', { currency: 'USD', amount_micro: 2_850_000 });
    const p = spawnSync(process.env.NEXUS_BIN, [], { env: { ...process.env, NEXUS_BIND: '127.0.0.1:18081', NEXUS_REAL_PAYMENTS: 'true' }, timeout: 8000, encoding: 'utf8' });
    check('HW-ALL-RP', 'REAL_PAYMENTS still refused: status locked; config enable -> 403; real-currency payout intent -> 403; NEXUS_REAL_PAYMENTS=true -> exit 3',
      st.real_payments.enabled === false && on.status === 403 && on.json.code === 'REAL_PAYMENTS_LOCKED' && usd.status === 403 && p.status === 3 && (p.stderr || '').includes('REAL_PAYMENTS_LOCKED'), `${on.text} ${usd.text} ${p.status}`);
    const sum = Number(sql('SELECT coalesce(sum(amount_micro),0) FROM ledger_entries'));
    const log = fs.readFileSync(process.env.NEXUS_SERVER_LOG, 'utf8');
    const leaks = secrets.filter((s) => log.includes(s) || allLogs.some((l) => l.includes(s))).length;
    check('HW-ALL-INV', 'ledger sums to 0; no service key in the server log or adapter logs; audit chain verifies',
      sum === 0 && leaks === 0 && (await nx.adminCall('GET', '/v1/audit/verify')).json.chain_ok, `sum=${sum} leaks=${leaks}`);
  }
  const pass = results.filter((r) => r.ok).length;
  console.log('\nPER PROFILE ' + Object.entries(perProfile).map(([k, [a, b]]) => `${k} ${a}/${b}`).join(' | '));
  console.log(`RESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
  site.srv.close();
  process.exit(pass === results.length ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(2); });
