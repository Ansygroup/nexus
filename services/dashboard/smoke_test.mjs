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

// The projects view is org-scoped, so it needs an org token: create an org and one project with the root
// token while it is still here, then drop the root token as before.
const idem = () => crypto.randomBytes(16).toString('hex');
const rootAuth = { 'content-type': 'application/json', authorization: `Bearer ${process.env.NEXUS_ROOT_TOKEN}`, 'idempotency-key': idem() };
const orgRes = await fetch(`${CORE}/v1/sandbox/orgs`, { method: 'POST', headers: rootAuth, body: JSON.stringify({ name: 'dash-projects' }) });
if (orgRes.status !== 201) { console.error(`FATAL: could not create the dashboard org: ${orgRes.status} ${await orgRes.text()}`); process.exit(2); }
const org = await orgRes.json();
const projRes = await fetch(`${CORE}/v1/projects`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${org.dev_token}`, 'idempotency-key': idem() },
  body: JSON.stringify({ name: 'dash-project', source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: crypto.randomBytes(20).toString('hex') } }),
});
if (projRes.status !== 201) { console.error(`FATAL: could not create the dashboard project: ${projRes.status} ${await projRes.text()}`); process.exit(2); }
const PROJECT = await projRes.json();
const ORG_TOKEN = org.dev_token;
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

  // ADR-053: the cookie is not the session. A cookie this process never issued is refused even when its MAC
  // verifies against DASH_SESSION_SECRET, because the authority is the store and not the signature. This is red
  // on the previous design, where any well-signed payload was a valid session.
  const selfSigned = (() => {
    const payload = `ops.${Math.floor(Date.now() / 1000) + 3600}`;
    const sig = crypto.createHmac('sha256', process.env.DASH_SESSION_SECRET).update(payload).digest('hex');
    return `nexus_dash=${encodeURIComponent(`${payload}.${sig}`)}`;
  })();
  const unknown = await fetch(`${base}/api/tasks`, { redirect: 'manual', headers: { cookie: selfSigned } });
  check('DASH-0f', 'a session cookie this process never issued is refused (401) even with a valid MAC', unknown.status === 401, `status=${unknown.status}`);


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

  // A job whose evidence is a mock run proves the path, not a capability. The badge has to be its own chip with
  // its own colour, not the dim runtime text it used to be (owner decision 2026-12-07).
  check('DASH-7', 'the mock-runtime badge is a visible chip that says what it proves, not dim text',
    jhtml.includes('.rt.mock {') && jhtml.includes('mock runtime · proves the path, not a capability')
      && !jhtml.includes('<span class="meta" style="margin:0">${esc(j.runtime'),
    `badge-css=${jhtml.includes('.rt.mock {')} label=${jhtml.includes('proves the path, not a capability')}`);

  const jl = await fetch(`${base}/api/jobs`, { headers: h });
  const jbody = await jl.json().catch(() => ({}));
  // No job surface runs in this suite: the proxy must say so (502 + code), never pretend an empty list.
  check('DASH-6', 'job proxy reports a missing job surface instead of faking an empty list',
    jl.status === 502 && jbody.code === 'JOBS_SURFACE_UNREACHABLE', `status=${jl.status} ${JSON.stringify(jbody).slice(0, 120)}`);

  // The projects view: no org token must refuse, never show an empty list that looks like data.
  delete process.env.NEXUS_DASHBOARD_ORG_TOKEN;
  const pjNoToken = await fetch(`${base}/api/projects`, { headers: h });
  const pjNoTokenBody = await pjNoToken.json().catch(() => ({}));
  check('DASH-P1', 'without an org token the projects view refuses (503 ORG_TOKEN_REQUIRED), it does not return an empty list',
    pjNoToken.status === 503 && pjNoTokenBody.code === 'ORG_TOKEN_REQUIRED', `status=${pjNoToken.status} ${JSON.stringify(pjNoTokenBody).slice(0, 160)}`);

  process.env.NEXUS_DASHBOARD_ORG_TOKEN = ORG_TOKEN;
  const pj = await fetch(`${base}/api/projects`, { headers: h });
  const pjBody = await pj.json().catch(() => ({}));
  check('DASH-P2', 'with an org token the list carries the org project with its last commit',
    pj.status === 200 && (pjBody.items || []).some((x) => x.id === PROJECT.id && x.name === 'dash-project' && /^[0-9a-f]{40}$/.test(x.source?.commit_sha || '') && x.source?.kind === 'local_fixture'),
    `status=${pj.status} n=${pjBody.items?.length}`);

  const pd = await fetch(`${base}/api/projects/${PROJECT.id}`, { headers: h });
  const pdBody = await pd.json().catch(() => ({}));
  const wsPath = pdBody.workspace?.body?.path || '';
  check('DASH-P3', 'opening a project returns the project and its workspace metadata together (path ends with org/project)',
    pd.status === 200 && pdBody.project?.name === 'dash-project' && pdBody.workspace?.status === 200 && wsPath.endsWith(`${org.org_id}/${PROJECT.id}`),
    `status=${pd.status} ws=${pdBody.workspace?.status} path=${wsPath}`);

  const pp = await fetch(`${base}/projects`, { headers: h });
  const ppHtml = await pp.text();
  check('DASH-P4', 'the projects page serves and carries the list and the open control',
    pp.status === 200 && ppHtml.includes('NEXUS projects') && ppHtml.includes('/api/projects') && ppHtml.includes('data-open'), `status=${pp.status}`);

  // A page route with ?id=... is the same page. Missing this is invisible without a browser, and it made the
  // open button land on "not found" (found by screenshotting the page, not by the earlier check).
  const ppq = await fetch(`${base}/projects?id=${PROJECT.id}`, { headers: h });
  const ppqHtml = await ppq.text();
  check('DASH-P6', 'the projects page with ?id=... serves the page (the open button must not land on not found)',
    ppq.status === 200 && ppqHtml.includes('NEXUS projects'), `status=${ppq.status}`);

  const missing = await fetch(`${base}/api/projects/00000000-0000-4000-8000-000000000000`, { headers: h });
  check('DASH-P5', 'a project that does not exist is reported as 404, not as an empty success',
    missing.status === 404, `status=${missing.status}`);

  const states = new Set(body.tasks.map((x) => x.state));
  check('DASH-4', 'earlier suites left settled work visible (SETTLED present)', states.has('SETTLED'), [...states].join(','));

  // ADR-053: a copy of the cookie taken before logout must stop working. This check is the reason the session
  // moved to a store: on the previous design the cookie was the session, so this copy kept working until it
  // expired, and the old version of this check asserted only that the *cleared* value was refused - which is
  // true of any cookie the browser no longer sends.
  const copyBeforeLogout = cookie;
  const worksBefore = await fetch(`${base}/api/tasks`, { redirect: 'manual', headers: { cookie: copyBeforeLogout } });
  const out = await fetch(`${base}/logout`, { redirect: 'manual', headers: h });
  const cleared = (out.headers.get('set-cookie') || '').split(';')[0];
  const copyAfterLogout = await fetch(`${base}/api/tasks`, { redirect: 'manual', headers: { cookie: copyBeforeLogout } });
  check('DASH-8', 'logout ends the session on the server: a copy of the cookie taken before it is refused (401)',
    worksBefore.status === 200 && out.status === 303 && cleared === 'nexus_dash=' && copyAfterLogout.status === 401,
    `before=${worksBefore.status} logout=${out.status} copy_after=${copyAfterLogout.status}`);
} catch (e) {
  check('DASH-FATAL', `smoke threw: ${e.message}`, false, e.stack?.slice(0, 300));
} finally {
  srv.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`RESULT ${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
