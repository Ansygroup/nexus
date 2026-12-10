// Dashboard smoke test: boots the dashboard against a running core and asserts the login gate, the page and
// the proxied views actually work.
// Needs: nexus-core on NEXUS_BASE with NEXUS_ROOT_TOKEN (used only to mint the ops `read` token that proves the
// person's view is narrower). ADR-054: the dashboard has no password of its own and no shared credential, so
// this test signs up real accounts and signs in with them.
import crypto from 'node:crypto';

// Bind port 0 and read what the OS gave us: a hardcoded port collides with whatever else the runner has open
// and kills the suite with EADDRINUSE before any check runs (the same defect that took down the trust suite).
let PORT;
const PASSWORD = 'smoke-pass-' + crypto.randomBytes(6).toString('hex');
process.env.DASH_SESSION_SECRET = 'smoke-session-secret-0123456789';

const CORE = (process.env.NEXUS_BASE || 'http://127.0.0.1:18080').replace(/\/$/, '');
const idem = () => crypto.randomBytes(16).toString('hex');
const rootAuth = { 'content-type': 'application/json', authorization: `Bearer ${process.env.NEXUS_ROOT_TOKEN}`, 'idempotency-key': idem() };

// The ops token, minted here and held only by this test: it is the negative control. If it did not see more
// than the person sees, "the person sees less" would prove nothing.
const mintRes = await fetch(`${CORE}/v1/admin/tokens`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.NEXUS_ROOT_TOKEN}` },
  body: JSON.stringify({ name: `smoke-read-${Date.now()}`, scopes: ['read'], expires_in_days: 1 }),
});
if (mintRes.status !== 201) { console.error(`FATAL: could not mint the ops read token: ${mintRes.status} ${await mintRes.text()}`); process.exit(2); }
const ADMIN = (await mintRes.json()).token;

// Two real people, two real orgs. A owns the project below; B is the one who must not see it.
const signup = async (tag) => {
  const email = `dash-${tag}-${crypto.randomBytes(4).toString('hex')}@smoke.test`;
  const r = await fetch(`${CORE}/v1/auth/signup`, { method: 'POST', headers: rootAuth, body: JSON.stringify({ email, password: PASSWORD, org_name: `dash-${tag}` }) });
  const body = await r.json().catch(() => null);
  if (r.status !== 201 || !body?.api_key) { console.error(`FATAL: could not sign up ${tag}: ${r.status} ${JSON.stringify(body)}`); process.exit(2); }
  return { email, api_key: body.api_key, org_id: body.org_id };
};
const A = await signup('a');
const B = await signup('b');

const projRes = await fetch(`${CORE}/v1/projects`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${A.api_key}`, 'idempotency-key': idem() },
  body: JSON.stringify({ name: 'dash-project', source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: crypto.randomBytes(20).toString('hex') } }),
});
if (projRes.status !== 201) { console.error(`FATAL: could not create the dashboard project: ${projRes.status} ${await projRes.text()}`); process.exit(2); }
const PROJECT = await projRes.json();
const org = { org_id: A.org_id };
delete process.env.NEXUS_ROOT_TOKEN;

const { createDashboard } = await import('./server.mjs');

const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const srv = createDashboard();
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
PORT = srv.address().port;
const base = `http://127.0.0.1:${PORT}`;
try {
  const anon = await fetch(`${base}/api/tasks`, { redirect: 'manual' });
  check('DASH-0a', 'an anonymous API caller is refused (401), not served the root-token proxy', anon.status === 401, `status=${anon.status}`);

  const anonPage = await fetch(`${base}/`, { redirect: 'manual' });
  check('DASH-0b', 'an anonymous browser is redirected to the sign-in page', anonPage.status === 302 && anonPage.headers.get('location') === '/login', `status=${anonPage.status} loc=${anonPage.headers.get('location')}`);

  const wrong = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ email: A.email, password: 'not-the-password' }) });
  check('DASH-0c', 'a wrong password is refused by the core (401) and sets no session cookie', wrong.status === 401 && !wrong.headers.get('set-cookie'), `status=${wrong.status}`);

  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ email: A.email, password: PASSWORD }) });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  check('DASH-0d', 'the right password signs in against the core and returns a session cookie with a redirect to /', login.status === 303 && cookie.startsWith('nexus_dash='), `status=${login.status}`);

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
  check('DASH-1', 'index page serves and renders the goal box', page.status === 200 && html.includes('what do you want done'), `status=${page.status}`);

  const hc = await fetch(`${base}/api/health`, { headers: h });
  check('DASH-2', 'proxied core health is 200', hc.status === 200, `status=${hc.status}`);

  const t = await fetch(`${base}/api/tasks`, { headers: h });
  const body = await t.json();
  // The control is the same core, the same moment, the ops token: it must see the work the earlier suites left.
  // Without it, an empty person's list would be indistinguishable from a broken query.
  const adminTasks = await fetch(`${CORE}/v1/tasks`, { headers: { authorization: `Bearer ${ADMIN}` } }).then((r) => r.json());
  check('DASH-3', 'the signed-in person sees only their own org (empty here) while the ops token sees the earlier suites work at the same moment',
    t.status === 200 && Array.isArray(body.tasks) && body.tasks.length === 0 && body.scope === 'org' && (adminTasks.tasks || []).length > 0,
    `status=${t.status} person=${body.tasks?.length} scope=${body.scope} admin=${adminTasks.tasks?.length}`);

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

  // Check 1 for the projects view: another person's session must not list this org's project.
  const loginB = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ email: B.email, password: PASSWORD }) });
  const cookieB = (loginB.headers.get('set-cookie') || '').split(';')[0];
  const pjB = await fetch(`${base}/api/projects`, { headers: { cookie: cookieB } });
  const pjBBody = await pjB.json().catch(() => ({}));
  check('DASH-P1', 'another person (org B) does not see org A project in the list, and their own list answers 200',
    pjB.status === 200 && !(pjBBody.items || []).some((x) => x.id === PROJECT.id), `status=${pjB.status} n=${pjBBody.items?.length} b_login=${loginB.status}`);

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
  // ADR-056 item 3: the front door is the goal box, and the ops view still answers at /ops.
  const ops = await fetch(`${base}/ops`, { headers: { cookie } });
  const opsBody = await ops.text();
  check('DASH-P10', 'the ops dashboard still answers, at /ops', ops.status === 200 && opsBody.includes('auto-refresh 3s'), `status=${ops.status}`);

  check('DASH-P5', 'a project that does not exist is reported as 404, not as an empty success',
    missing.status === 404, `status=${missing.status}`);

  // Main's check 1, at the id level: another org's task is not there at all (404), never "exists but forbidden" (403).
  // The ops token is an admin token, and the single-task route accepts an org key or an agent signature, not an
  // admin token: so the "this row exists" side of the control is the ops list above (it contains the id), and the
  // person's side is the 404. Both facts are needed: a 404 for an id that does not exist proves nothing.
  const otherId = (adminTasks.tasks || [])[0]?.id;
  const bRead = await fetch(`${CORE}/v1/tasks/${otherId}`, { headers: { authorization: `Bearer ${B.api_key}` } });
  check('DASH-4', "check 1: another org's task is in the ops list and 404 for a person key (404, not 403)",
    Boolean(otherId) && (adminTasks.tasks || []).some((x) => x.id === otherId) && bRead.status === 404,
    `id=${otherId} person=${bRead.status} ops_list=${(adminTasks.tasks || []).length}`);

  // ADR-056: "bring a repo" refuses a bad shape before calling anything, and says so when the job surface is
  // missing instead of pretending the analysis ran.
  const badRepo = await fetch(`${base}/api/repo`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ repo: 'not-a-repo' }) });
  check('DASH-P7', 'a repo that is not owner/name is refused (422) before anything is called', badRepo.status === 422, `status=${badRepo.status}`);
  const noSurface = await fetch(`${base}/api/repo`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ repo: 'ansygroup/nexus' }) });
  const nsBody = await noSurface.json().catch(() => ({}));
  check('DASH-P8', 'with no job surface the repo action reports 502, it does not pretend the analysis ran',
    noSurface.status === 502 && nsBody.code === 'JOBS_SURFACE_UNREACHABLE', `status=${noSurface.status} code=${nsBody.code}`);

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
