// ADR-045 report channel, end to end: core -> local stand-in receiver -> exactly one message.
// The suite starts its own core with the report channel pointed at 127.0.0.1:18099 (a stand-in that speaks the
// Telegram sendMessage shape), does real work through the API, and reads what actually arrived over the socket.
// Nothing leaves the runner: the stand-in is loopback, the bot token is a fake, no provider is called.
// Prints PASS/FAIL per check and a RESULT line.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { Nexus } from './nexus_client.mjs';

const BASE = 'http://127.0.0.1:18080';
// Assigned by the OS on the first listen and reused after a restart, so a fixed port can never collide with
// whatever else the runner has open (the dashboard suites died on exactly that) and the core's env keeps
// pointing at the port this receiver actually holds.
let PORT = 0;
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const CHAT_ID = '-100123';
const BOT = 'ci-stand-in-token';
const SHA = '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123';
const sfx = crypto.randomBytes(3).toString('hex');
const failedSubject = `e2e-not-ok-${sfx}`;

const results = [];
const check = (id, name, ok, detail = '') => {
  results.push({ id, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`);
};
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

// ---- the stand-in receiver: it records every request body and answers like the real channel does.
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

// ---- the core, started here so the report channel env is the one the process was born with.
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
const stopCore = () => { if (core && !core.killed) core.kill('SIGKILL'); };

const nx = new Nexus(BASE, ROOT);

async function run() {
  // Nothing else may hold the port: a core left running by the suites before this one would answer /v1/health
  // without the report channel configured, and the first digest would then be refused for the wrong reason.
  try { execFileSync('pkill', ['-x', 'nexus-core']); } catch { /* nothing was running */ }
  await new Promise((r) => setTimeout(r, 700));
  await listen();
  await startCore();

  // ---- setup: a clean report table and no pending approval left over from the suites before this one.
  sql('DELETE FROM report_events');
  sql("UPDATE approvals SET status='expired' WHERE status='pending'");

  // ---- one real execution through the API, on the mock runtime only (no third-party code runs).
  const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `digest-${sfx}` });
  if (org.status !== 201) throw new Error('org ' + org.status + ' ' + org.text);
  const call = (method, path, body) => nx.orgCall(org.json.dev_token, method, path, body);
  const p = await call('POST', '/v1/projects', { name: `digest-proj-${sfx}`, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: SHA } });
  if (p.status !== 201) throw new Error('project ' + p.status + ' ' + p.text);
  const an = await call('POST', `/v1/projects/${p.json.id}/analyze`, {});
  if (an.status !== 200 && an.status !== 201) throw new Error('analyze ' + an.status + ' ' + an.text);
  const cap = an.json.capabilities.find((c) => c.key === 'text.word_count');
  if (!cap) throw new Error('fixture has no text.word_count capability');
  const ex = await call('POST', `/v1/capabilities/${cap.id}/executions`, { input: { text: 'one two three' } });
  if (ex.status !== 201) throw new Error('execution ' + ex.status + ' ' + ex.text);

  check('T-DIG-1', 'a real execution records one event and sends no message of its own',
    Number(sql("SELECT count(*) FROM report_events WHERE kind='execution' AND notified_at IS NULL")) === 1 && received.length === 0,
    `events=${sql('SELECT count(*) FROM report_events')} messages=${received.length}`);

  // ---- status: what the channel is, without the secret.
  const st = await nx.adminCall('GET', '/v1/sandbox/notifications/status');
  check('T-DIG-2', 'the channel reports itself enabled against the stand-in and never echoes the token',
    st.status === 200 && st.json?.telegram?.enabled === true && st.json?.telegram?.api_base === `http://127.0.0.1:${PORT}` && !st.text.includes(BOT),
    `${st.status} ${st.text.slice(0, 300)}`);

  // ---- one failed event, written the way record_event writes it (this is what the digest's not-ok line covers).
  sql(`INSERT INTO report_events(kind, subject_id, status) VALUES ('execution','${failedSubject}','failed')`);

  // ---- the digest: one message for both events.
  const d1 = await nx.adminCall('POST', '/v1/sandbox/notifications/digest', {});
  const text = d1.json?.text || '';
  const wire = received[0] ? JSON.parse(received[0].body) : {};
  check('T-DIG-3', 'one digest message carries both counts and names the run that did not succeed',
    d1.status === 200 && d1.json?.sent === true && d1.json?.events === 2 &&
      text.includes('nexus digest - 2 event(s)') && text.includes('executions: 2 (1 ok, 1 not ok)') && text.includes(`not ok: ${failedSubject}`),
    `${d1.status} ${text.slice(0, 300)}`);
  check('T-DIG-4', 'exactly one message left the core, to the configured chat, and it is the digest text',
    received.length === 1 && wire.chat_id === CHAT_ID && wire.text === text && /\/sendMessage$/.test(received[0].path),
    `messages=${received.length} wire=${JSON.stringify(wire).slice(0, 300)}`);

  // ---- the second digest has nothing to say, and says nothing.
  const d2 = await nx.adminCall('POST', '/v1/sandbox/notifications/digest', {});
  check('T-DIG-5', 'a second digest finds nothing and sends nothing',
    d2.status === 200 && d2.json?.events === 0 && d2.json?.sent === false && d2.json?.reason === 'nothing to report' && received.length === 1,
    `${d2.status} ${d2.text.slice(0, 200)} messages=${received.length}`);

  // ---- an undelivered digest must not mark its events as reported.
  await stopReceiver();
  sql(`INSERT INTO report_events(kind, subject_id, status) VALUES ('execution','undelivered-${sfx}','succeeded')`);
  const d3 = await nx.adminCall('POST', '/v1/sandbox/notifications/digest', {});
  const stillPending = Number(sql(`SELECT count(*) FROM report_events WHERE notified_at IS NULL AND subject_id='undelivered-${sfx}'`));
  check('T-DIG-6', 'a digest the channel refused is a failure, and its event stays unreported',
    d3.status === 502 && d3.json?.code === 'TELEGRAM_SEND_FAILED' && stillPending === 1,
    `${d3.status} ${d3.text.slice(0, 300)} pending=${stillPending}`);

  // ---- and it goes out on the next digest once the channel is back.
  await listen();
  const d4 = await nx.adminCall('POST', '/v1/sandbox/notifications/digest', {});
  const nowReported = Number(sql(`SELECT count(*) FROM report_events WHERE notified_at IS NOT NULL AND subject_id='undelivered-${sfx}'`));
  check('T-DIG-7', 'the event that waited goes out on the next digest and is marked reported only then',
    d4.status === 200 && d4.json?.sent === true && d4.json?.events === 1 && nowReported === 1,
    `${d4.status} ${d4.text.slice(0, 200)} reported=${nowReported}`);
}

try {
  await run();
} catch (e) {
  check('T-DIG-0', 'suite ran to the end', false, String(e.message || e));
}
stopCore();
if (receiver && receiver.listening) await stopReceiver();
const pass = results.filter((r) => r.ok).length;
console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
process.exit(results.length - pass);
