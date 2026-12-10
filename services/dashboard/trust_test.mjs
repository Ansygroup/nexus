// Trust page test (ADR-051). No core, no database: a fake job surface serves four stored records and the
// dashboard renders them. The point is the verdict, so the records are the only input.
//
// What this proves, in order of how easy it would be to get wrong:
//   - a mock-runtime run comes out "غير مثبت" and the page names the mock runtime as the reason
//     (owner condition: the mock test is mandatory, and "unproven" has to say what is missing)
//   - a real run comes out "حقيقي", a failed one "فشل"
//   - the verdict actually reads the fields: the same record with one field removed flips to unproven, so a
//     guard that answered "real" for everything fails here (negative control)
//   - no internal ids on the page, and no script: the state is the server's, not the browser's
import http from 'node:http';
import crypto from 'node:crypto';

// Every server here binds port 0 and reads the port the OS gave it. Hardcoded ports collided with whatever
// else the runner had open and killed the suite with EADDRINUSE before a single check ran (CI run on df0d5c5).
let PORT;
let JOBS_PORT;
const TOKEN = 'trust-test-jobs-token';
const PASSWORD = 'trust-pass-' + crypto.randomBytes(6).toString('hex');
const uuid = () => crypto.randomUUID();

const at = '2026-12-08T09:30:00.000Z';
const done = '2026-12-08T09:30:02.400Z';
const PIN = '4f2c9a1e0b7d3c5a1b2c3d4e5f60718293a4b5c6';
const CAP_ID = uuid();
const EXEC_ID = 'exe-' + crypto.randomBytes(8).toString('hex');
const PROVIDER_ID = 'prov-' + crypto.randomBytes(8).toString('hex');

const base = (over = {}) => ({
  job_id: uuid(),
  goal: 'count the words in this text',
  capability: { id: CAP_ID, key: 'text.word_count', version: '1.2.0', commit_sha: PIN, trust: 'executed' },
  status: 'succeeded',
  routing: { source: 'goal', chosen: 'text.word_count', score: 1, matched_terms: ['count', 'word', 'text'], warning: null },
  warnings: [],
  input_source: null,
  created_at: at,
  finished_at: done,
  execution_id: EXEC_ID,
  provider_execution_id: PROVIDER_ID,
  runtime: 'docker',
  result: { words: 3, chars: 13 },
  error: null,
  summary: 'text.word_count finished: words=3, chars=13',
  ...over,
});

const JOBS = {
  real: base(),
  mock: base({ runtime: 'mock' }),
  failed: base({
    status: 'failed', result: null, summary: null,
    error: { code: 'INPUT_SCHEMA_MISMATCH', message: 'text: required' },
  }),
  // Same record as `real` minus the execution id: nothing points at a run that happened.
  no_exec: base({ execution_id: null, provider_execution_id: null }),
};

const jobsSrv = http.createServer((req, res) => {
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) return send(401, { code: 'UNAUTHORIZED' });
  const m = (req.url || '').match(/^\/v1\/jobs\/([0-9a-fA-F-]{36})$/);
  if (!m) return send(404, { code: 'NOT_FOUND' });
  const hit = Object.values(JOBS).find((j) => j.job_id === m[1]);
  return hit ? send(200, hit) : send(404, { code: 'JOB_NOT_FOUND', message: 'no task with that id' });
});
await new Promise((ok) => jobsSrv.listen(0, '127.0.0.1', ok));
JOBS_PORT = jobsSrv.address().port;

// ADR-054: sign-in is a real account checked by the core, so this test brings a two-line core: it answers
// /v1/auth/login for the account below and nothing else. The dashboard holds no password of its own any more.
const EMAIL = 'trust@test.local';
let CORE_PORT;
const coreSrv = http.createServer((req, res) => {
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if ((req.url || '') === '/v1/auth/login' && req.method === 'POST') {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      let f = {};
      try { f = JSON.parse(b || '{}'); } catch { f = {}; }
      if (f.email === EMAIL && f.password === PASSWORD) return send(201, { api_key: 'trust-test-key', email: EMAIL });
      return send(401, { code: 'UNAUTHORIZED', message: 'email or password is incorrect' });
    });
    return;
  }
  send(404, { code: 'NOT_FOUND' });
});
await new Promise((ok) => coreSrv.listen(0, '127.0.0.1', ok));
CORE_PORT = coreSrv.address().port;
process.env.NEXUS_BASE = `http://127.0.0.1:${CORE_PORT}`;
process.env.DASH_SESSION_SECRET = 'trust-session-secret-0123456789';
process.env.NEXUS_DASHBOARD_TOKEN = 'read-token-for-the-trust-test';
process.env.NEXUS_JOBS_BASE = `http://127.0.0.1:${JOBS_PORT}`;
process.env.NEXUS_JOBS_TOKEN = TOKEN;

const { createDashboard } = await import('./server.mjs');
const { truthOf } = await import('./trust.mjs');

const results = [];
const check = (id, name, ok, detail = '') => {
  results.push({ id, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`);
};

const srv = createDashboard();
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
PORT = srv.address().port;
const base_url = `http://127.0.0.1:${PORT}`;

try {
  const login = await fetch(`${base_url}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ email: EMAIL, password: PASSWORD }) });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const h = { cookie };
  check('T-0', 'the trust test can sign in to the dashboard it is testing', login.status === 303 && cookie.startsWith('nexus_dash='), `status=${login.status}`);

  const page = async (id) => {
    const r = await fetch(`${base_url}/job?id=${id}`, { headers: h });
    return { status: r.status, html: await r.text() };
  };
  const chipOf = (html) => (html.match(/class="chip (real|unproven|failed)"/) || [])[1] || 'none';

  // The image is what CI boots, and it copies files by name. A module the server imports but the image does
  // not carry makes the container die on start, and the only place that shows up is a red deploy job twenty
  // minutes later. This check is the cheap version: every file server.mjs imports or reads has to be in the
  // Dockerfile's COPY line. It caught the trust page's own module missing from the image.
  {
    const fs = await import('node:fs');
    const here = new URL('.', import.meta.url).pathname;
    const server = fs.readFileSync(here + 'server.mjs', 'utf8');
    const dockerfile = fs.readFileSync(here + 'Dockerfile', 'utf8');
    const copied = new Set(dockerfile.split('\n').filter((l) => l.startsWith('COPY ')).flatMap((l) => l.trim().split(/\s+/).slice(1, -1)));
    const needed = new Set([
      ...[...server.matchAll(/from '\.\/([^']+)'/g)].map((m) => m[1]),
      ...[...server.matchAll(/path\.join\(DIR, '([^']+)'\)/g)].map((m) => m[1]),
    ]);
    const missing = [...needed].filter((f) => !copied.has(f));
    check('T-12', 'every file server.mjs imports or reads is in the dashboard image', missing.length === 0,
      `missing from COPY: ${missing.join(', ')} (copied: ${[...copied].join(', ')})`);
  }

  const real = await page(JOBS.real.job_id);
  check('T-1', 'a stored real run renders 200 with the "حقيقي" chip', real.status === 200 && chipOf(real.html) === 'real' && real.html.includes('حقيقي'), `status=${real.status} chip=${chipOf(real.html)}`);

  const mock = await page(JOBS.mock.job_id);
  check('T-2', 'a mock-runtime run renders "غير مثبت" and names the mock runtime as the reason',
    mock.status === 200 && chipOf(mock.html) === 'unproven' && mock.html.includes('غير مثبت') && mock.html.includes('mock runtime'),
    `chip=${chipOf(mock.html)} mockNamed=${mock.html.includes('mock runtime')}`);
  check('T-2b', 'the mock page carries the "proves the path, not a capability" wording, not a bare label',
    mock.html.includes('يثبت المسار') && mock.html.includes('ومش يثبت إن القدرة عملت شغل حقيقي'),
    mock.html.slice(0, 0));

  const failed = await page(JOBS.failed.job_id);
  check('T-3', 'a failed run renders "فشل" with the stored error code, not a blank result',
    failed.status === 200 && chipOf(failed.html) === 'failed' && failed.html.includes('فشل') && failed.html.includes('INPUT_SCHEMA_MISMATCH'),
    `chip=${chipOf(failed.html)}`);

  // Negative control at the unit level: the same record, one field at a time, must leave "real".
  const strip = (patch) => truthOf({ ...JOBS.real, ...patch }).state;
  const flips = {
    mock_runtime: strip({ runtime: 'mock' }),
    no_execution: strip({ execution_id: null }),
    claimed_trust: strip({ capability: { ...JOBS.real.capability, trust: 'claimed' } }),
    no_pin: strip({ capability: { ...JOBS.real.capability, commit_sha: null } }),
    locally_proved: strip({ routing: { ...JOBS.real.routing, locally_proved: true } }),
    no_result: strip({ result: null }),
  };
  check('T-4', 'the verdict reads the fields: dropping any one of them flips a real record to unproven (negative control)',
    Object.values(flips).every((s) => s === 'unproven') && truthOf(JOBS.real).state === 'real',
    JSON.stringify(flips));

  // And through the page: the record with no execution id must not read as real.
  const noExec = await page(JOBS.no_exec.job_id);
  check('T-5', 'a run with no recorded execution renders "غير مثبت" and says the execution is missing',
    noExec.status === 200 && chipOf(noExec.html) === 'unproven' && noExec.html.includes('مفيش تنفيذ متسجل'),
    `chip=${chipOf(noExec.html)}`);

  // Internal ids: none of them may appear on the page. The job id is in the URL the reader holds, nowhere in
  // the body; the capability, execution and provider ids are wiring.
  const leaks = [];
  for (const [name, j] of Object.entries(JOBS)) {
    const { html } = await page(j.job_id);
    for (const [label, value] of [['job_id', j.job_id], ['capability_id', CAP_ID], ['execution_id', EXEC_ID], ['provider_id', PROVIDER_ID], ['routing_terms', 'matched_terms'], ['routing_score', '"score"']]) {
      if (value && html.includes(value)) leaks.push(`${name}:${label}`);
    }
  }
  check('T-6', 'no internal id and no routing profile on any of the pages', leaks.length === 0, leaks.join(', '));

  const scripts = [real.html, mock.html, failed.html].filter((x) => x.includes('<script'));
  check('T-7', 'the pages carry no script: the state is the server\'s, not the browser\'s', scripts.length === 0, `${scripts.length} page(s) with a script`);

  const pinShown = real.html.includes(PIN.slice(0, 7));
  check('T-8', 'the pinned commit is on the page: the one reference that lets someone else find the code that ran',
    pinShown, `pin=${PIN.slice(0, 7)} shown=${pinShown}`);

  const bad = await page('not-a-uuid');
  check('T-9', 'a link with no usable id is refused (400) with a page that says so', bad.status === 400 && bad.html.includes('الرابط ناقص'), `status=${bad.status}`);

  const missing = await page(uuid());
  check('T-10', 'an unknown id is 404 with "مفيش شغل بالمعرّف ده", not an empty success', missing.status === 404 && missing.html.includes('مفيش شغل'), `status=${missing.status}`);

  // The surface goes away: the page must say that, never show a job that looks finished.
  await new Promise((ok) => jobsSrv.close(ok));
  const down = await page(JOBS.real.job_id);
  check('T-11', 'with no job surface the page reports it (502) instead of rendering a job', down.status === 502 && down.html.includes('سطح الشغل مش متاح'), `status=${down.status}`);
} catch (e) {
  check('T-FATAL', `trust test threw: ${e.message}`, false, e.stack?.slice(0, 300));
} finally {
  srv.close();
  try { jobsSrv.close(); } catch {}
}

const failedCount = results.filter((r) => !r.ok).length;
console.log(`RESULT ${results.length - failedCount}/${results.length} passed, ${failedCount} failed`);
process.exit(failedCount ? 1 : 0);
