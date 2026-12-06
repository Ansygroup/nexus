// Dashboard smoke test: boots the dashboard against a running core and asserts the login
// gate, the page and the proxied task list actually work.
// Needs: nexus-core on NEXUS_BASE with NEXUS_ROOT_TOKEN (used only to mint the dashboard's token).
// Sets the dashboard's own auth env itself.
import crypto from 'node:crypto';

const PORT = 39713;
const PASSWORD = 'smoke-pass-' + crypto.randomBytes(6).toString('hex');
process.env.DASH_USER = process.env.DASH_USER || 'ops';
process.env.DASH_PASSWORD_SHA256 = crypto.createHash('sha256').update(PASSWORD).digest('hex');
process.env.DASH_SESSION_SECRET = 'smoke-session-secret-0123456789';

// ADR-041 step 4: the dashboard runs on a minted `read` token, so this test mints one and then removes
// NEXUS_ROOT_TOKEN from the environment before the dashboard is imported. If the dashboard still had a
// root-token fallback, that would be invisible here - which is why the token is minted, not borrowed.
const CORE = (process.env.NEXUS_BASE || 'http://127.0.0.1:18080').replace(/\/$/, '');
const mintRes = await fetch(`${CORE}/v1/admin/tokens`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.NEXUS_ROOT_TOKEN}` },
  body: JSON.stringify({ name: `smoke-read-${Date.now()}`, scopes: ['read'], expires_in_days: 1 }),
});
if (mintRes.status !== 201) { console.error(`FATAL: could not mint a read token for the dashboard: ${mintRes.status} ${await mintRes.text()}`); process.exit(2); }
process.env.NEXUS_DASHBOARD_TOKEN = (await mintRes.json()).token;
delete process.env.NEXUS_ROOT_TOKEN;

const { createDashboard } = await import('./server.mjs');

const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const base = `http://127.0.0.1:${PORT}`;

const srv = createDashboard();
await new Promise((ok) => srv.listen(PORT, '127.0.0.1', ok));
try {
  const anon = await fetch(`${base}/api/tasks`, { redirect: 'manual' });
  check('DASH-0a', 'an anonymous API caller is refused (401), not served the root-token proxy', anon.status === 401, `status=${anon.status}`);

  const anonPage = await fetch(`${base}/`, { redirect: 'manual' });
  check('DASH-0b', 'an anonymous browser is redirected to the sign-in page', anonPage.status === 302 && anonPage.headers.get('location') === '/login', `status=${anonPage.status} loc=${anonPage.headers.get('location')}`);

  const wrong = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ user: 'ops', password: 'not-the-password' }) });
  check('DASH-0c', 'a wrong password is refused (401) and sets no session cookie', wrong.status === 401 && !wrong.headers.get('set-cookie'), `status=${wrong.status}`);

  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ user: 'ops', password: PASSWORD }) });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  check('DASH-0d', 'the right password returns a signed session cookie and a redirect to /', login.status === 303 && cookie.startsWith('nexus_dash='), `status=${login.status}`);

  const forged = await fetch(`${base}/api/tasks`, { redirect: 'manual', headers: { cookie: 'nexus_dash=ops.9999999999.deadbeef' } });
  check('DASH-0e', 'a forged cookie is refused (401)', forged.status === 401, `status=${forged.status}`);

  const h = { cookie };
  const page = await fetch(`${base}/`, { headers: h });
  const html = await page.text();
  check('DASH-1', 'index page serves and renders the dashboard shell', page.status === 200 && html.includes('NEXUS ops dashboard') && html.includes('/api/tasks'), `status=${page.status}`);

  const hc = await fetch(`${base}/api/health`, { headers: h });
  check('DASH-2', 'proxied core health is 200', hc.status === 200, `status=${hc.status}`);

  const t = await fetch(`${base}/api/tasks`, { headers: h });
  const body = await t.json();
  check('DASH-3', 'proxied task list: root auth works server-side, tasks array present with entries created by the earlier suites',
    t.status === 200 && Array.isArray(body.tasks) && body.tasks.length > 0 && Boolean(body.tasks[0].state) && Boolean(body.tasks[0].budget_max?.amount_micro), `status=${t.status} n=${body.tasks?.length}`);

  const jp = await fetch(`${base}/jobs`, { headers: h });
  const jhtml = await jp.text();
  check('DASH-5', 'jobs page serves and carries the run form and the recent list', jp.status === 200 && jhtml.includes('NEXUS jobs') && jhtml.includes('/api/jobs') && jhtml.includes('Recent jobs'), `status=${jp.status}`);

  const jl = await fetch(`${base}/api/jobs`, { headers: h });
  const jbody = await jl.json().catch(() => ({}));
  // No job surface runs in this suite: the proxy must say so (502 + code), never pretend an empty list.
  check('DASH-6', 'job proxy reports a missing job surface instead of faking an empty list',
    jl.status === 502 && jbody.code === 'JOBS_SURFACE_UNREACHABLE', `status=${jl.status} ${JSON.stringify(jbody).slice(0, 120)}`);

  const states = new Set(body.tasks.map((x) => x.state));
  check('DASH-4', 'earlier suites left settled work visible (SETTLED present)', states.has('SETTLED'), [...states].join(','));

  // The session cookie is stateless (signed, not stored), so logout clears it in the browser;
  // a copy taken before logout stays valid until it expires. That is the documented limit.
  const out = await fetch(`${base}/logout`, { redirect: 'manual', headers: h });
  const cleared = (out.headers.get('set-cookie') || '').split(';')[0];
  const afterLogout = await fetch(`${base}/api/tasks`, { redirect: 'manual', headers: { cookie: cleared } });
  check('DASH-7', 'logout returns a clearing cookie and the cleared value is refused', out.status === 303 && cleared === 'nexus_dash=' && afterLogout.status === 401, `logout=${out.status} cleared=${cleared} after=${afterLogout.status}`);
} catch (e) {
  check('DASH-FATAL', `smoke threw: ${e.message}`, false, e.stack?.slice(0, 300));
} finally {
  srv.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`RESULT ${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
