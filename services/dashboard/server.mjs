// NEXUS ops dashboard (minimal). Serves a static page and proxies the root-only
// task list so the root token never reaches the browser. Zero dependencies, Node >= 20.
// Env: NEXUS_BASE (core URL), PORT (default 3900), NEXUS_JOBS_BASE (job surface, default
//      http://127.0.0.1:18090), NEXUS_JOBS_TOKEN, DASH_SESSION_SECRET (required: 16+ random chars),
//      DASH_SECURE_COOKIE=1 behind TLS, DASH_SESSION_TTL_S (default 12h).
//
// ADR-054 (#245 stage 2): this process holds no shared credential at all. A person signs in with their own
// NEXUS account (POST /v1/auth/login) and the session carries THAT person's key, so every user route acts as
// them: what a person sees is decided by their own org, not by a login page in front of one admin token.
//
// ADR-040: this process used to answer every request with no login while holding the root
// token server-side, so anyone who could reach the port was an admin. Every route now needs a
// signed session cookie; only /login and /logout are open, and login attempts are rate limited.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { renderJobPage, renderNoJob, truthOf } from './trust.mjs';

const BASE = (process.env.NEXUS_BASE || 'http://127.0.0.1:18080').replace(/\/$/, '');
const PORT = Number(process.env.PORT || 3900);
const JOBS_BASE = (process.env.NEXUS_JOBS_BASE || 'http://127.0.0.1:18090').replace(/\/$/, '');
const JOBS_TOKEN = process.env.NEXUS_JOBS_TOKEN || '';
const BIND = process.env.DASH_BIND || '127.0.0.1'; // 0.0.0.0 inside a container; the host port stays loopback-published
const SESSION_SECRET = process.env.DASH_SESSION_SECRET || '';
const SECURE_COOKIE = process.env.DASH_SECURE_COOKIE === '1';
const SESSION_TTL_S = Number(process.env.DASH_SESSION_TTL_S || 12 * 3600);
const DIR = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(DIR, 'index.html');
const JOBS_PAGE = path.join(DIR, 'jobs.html');
const PROJECTS_PAGE = path.join(DIR, 'projects.html');
const INVITE_PAGE = path.join(DIR, 'invite.html');
const OPS_PAGE = path.join(DIR, 'ops.html');
// ADR-054: a person's key is org-scoped, which is exactly what the projects view needs: a project is only
// visible to its own org, and the org is derived from the key rather than passed as a parameter.
if (SESSION_SECRET.length < 16) { console.error('DASH_SESSION_SECRET is required: 16+ random characters'); process.exit(1); }

const same = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const mac = (payload) => crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');

// ADR-053: a session is a row this process holds, not a self-describing cookie. The cookie carries an opaque
// id and a MAC over it (so rotating DASH_SESSION_SECRET still signs everyone out), and the authority is the
// store: /logout deletes the row, so a cookie that was already handed out stops working. Until this change the
// cookie *was* the session - a bearer token with an expiry and no way to revoke it, which meant a stolen cookie
// worked until the secret was rotated.
const sessions = new Map(); // sid -> { user, exp }
const SESSION_MAX = 10_000; // a bounded store: past this the oldest session is dropped, never the process.
const now_s = () => Math.floor(Date.now() / 1000);
const purge = () => { const t = now_s(); for (const [sid, v] of sessions) if (v.exp <= t) sessions.delete(sid); };

const issue = (user, key) => {
  purge();
  if (sessions.size >= SESSION_MAX) sessions.delete(sessions.keys().next().value); // Map keeps insertion order
  const sid = crypto.randomBytes(32).toString('base64url');
  sessions.set(sid, { user, key, exp: now_s() + SESSION_TTL_S });
  return `${sid}.${mac(sid)}`;
};

/// The session behind a cookie header, or null. A MAC that verifies is not enough: the id has to be in the store.
function sessionOf(cookieHeader) {
  const raw = String(cookieHeader || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('nexus_dash='));
  if (!raw) return null;
  const v = decodeURIComponent(raw.slice('nexus_dash='.length));
  const i = v.lastIndexOf('.');
  if (i <= 0) return null;
  const sid = v.slice(0, i), sig = v.slice(i + 1);
  if (!same(sig, mac(sid))) return null;
  const row = sessions.get(sid);
  if (!row) return null;
  if (row.exp <= now_s()) { sessions.delete(sid); return null; }
  return { sid, ...row };
}
/// ADR-054: a key can die under a live session (a password change revokes every key of the org), and a session
/// that outlives its key would keep showing a signed-in page that answers 401 on every call. So a 401 from the
/// core ends the session here, and the person lands on the sign-in page.
const endOn401 = (req, r) => { if (r.status === 401) revokeSession(req.headers.cookie); return r; };

/// ADR-054: the core is the only place a password is checked. The dashboard never stores one.
async function coreLogin(email, password) {
  const r = await fetch(`${BASE}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = await r.json().catch(() => null);
  return { status: r.status, body };
}
/// Drop the session the request carries. Returns true when there was one to drop.
const revokeSession = (cookieHeader) => {
  const row = sessionOf(cookieHeader);
  if (!row) return false;
  sessions.delete(row.sid);
  return true;
};

const cookieHeader = (user, key) => `nexus_dash=${issue(user, key)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_S}${SECURE_COOKIE ? '; Secure' : ''}`;

const loginPage = (err) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>NEXUS dashboard sign-in</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#0f1115;color:#e8eaed}
form{background:#171a21;padding:28px;border-radius:10px;min-width:280px}label{display:block;margin:12px 0 4px;font-size:14px;color:#a8adb8}
input{width:100%;padding:9px;border-radius:6px;border:1px solid #2c313c;background:#0f1115;color:#e8eaed}
button{margin-top:18px;width:100%;padding:10px;border:0;border-radius:6px;background:#3b82f6;color:#fff;font-weight:600}
p.err{color:#f87171;margin:0 0 8px;font-size:14px}</style></head><body>
<form method="post" action="/login">${err ? `<p class="err">${err}</p>` : ''}
<h2>NEXUS ops</h2><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button></form></body></html>`;

async function readBody(req) { let b = ''; for await (const c of req) { b += c; if (b.length > 8192) break; } return b; }

export function createDashboard() {
  const attempts = new Map(); // ip -> { n, reset }
  const limited = (ip) => { const a = attempts.get(ip); return Boolean(a) && a.reset > Date.now() && a.n >= 10; };
  const noteFail = (ip) => { const now = Date.now(); const a = attempts.get(ip); if (!a || a.reset <= now) attempts.set(ip, { n: 1, reset: now + 5 * 60_000 }); else a.n += 1; };

  return http.createServer(async (req, res) => {
    const url = req.url || '/';
    const pathname = url.split('?')[0]; // a page route with ?id=... is the same page
    const ip = req.socket.remoteAddress || 'unknown';

    if (url === '/login') {
      if (req.method === 'POST') {
        if (limited(ip)) { res.writeHead(429, { 'content-type': 'text/html; charset=utf-8' }); return res.end(loginPage('too many attempts, try again in five minutes')); }
        const f = new URLSearchParams(await readBody(req));
        const email = (f.get('email') || '').trim();
        const password = f.get('password') || '';
        let out;
        try { out = await coreLogin(email, password); } catch (e) {
          res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(loginPage('sign-in is unavailable right now'));
        }
        if (out.status === 201 && out.body && out.body.api_key) {
          attempts.delete(ip);
          res.writeHead(303, { 'set-cookie': cookieHeader(out.body.email || email, out.body.api_key), location: '/' });
          return res.end();
        }
        if (out.status === 429) {
          res.writeHead(429, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(loginPage('too many attempts, try again in a little while'));
        }
        if (out.status >= 500) {
          res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(loginPage('sign-in is unavailable right now'));
        }
        noteFail(ip);
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(loginPage('wrong email or password'));
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(loginPage(''));
    }
    if (url === '/logout') {
      // Clearing the cookie is not signing out: the row has to go, or the same cookie keeps working.
      revokeSession(req.headers.cookie);
      res.writeHead(303, { 'set-cookie': 'nexus_dash=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax', location: '/login' });
      return res.end();
    }
    // ADR-055: the invite page holds no credential of its own, so it is served without a session. The admin
    // token is typed into it by the owner and used for one signup call; it is never stored here.
    if (pathname === '/invite' || pathname === '/invite.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(INVITE_PAGE));
    }
    if (url === '/api/invite') {
      if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
      let body = '';
      for await (const chunk of req) body += chunk;
      let f = {};
      try { f = JSON.parse(body || '{}'); } catch { f = {}; }
      const token = String(f.token || '').trim();
      if (!token) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 'ADMIN_TOKEN_REQUIRED', message: 'an admin token is required to create an account' })); }
      // The token is not checked here: the core is the only thing that can say whether it is real, and a
      // second check in this process would be a second answer to the same question.
      // The password is generated here and shown once, together with the key: the person inviting should not be
      // inventing passwords for other people, and the core's rule (10+ characters) is met by construction.
      const password = crypto.randomBytes(18).toString('base64url');
      const r = await fetch(BASE + '/v1/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ email: String(f.email || ''), password, ...(f.org_name ? { org_name: String(f.org_name) } : {}) }) });
      const out = await r.json().catch(() => null);
      res.writeHead(r.status, { 'content-type': 'application/json' });
      if (r.status === 201 && out) return res.end(JSON.stringify({ ...out, password }));
      return res.end(JSON.stringify(out ?? { code: 'CORE_EMPTY', message: `the core answered ${r.status}` }));
    }
    const sess = sessionOf(req.headers.cookie);
    if (!sess) {
      if (url.startsWith('/api/')) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 'UNAUTHORIZED', message: 'sign in at /login' })); }
      res.writeHead(302, { location: '/login' });
      return res.end();
    }

    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(INDEX));
    }
    // ADR-056 (#245 item 3): the front door is the goal box. The machine view (health, task ledger) is still
    // here, one link away, so nothing was taken away to make the front page simple.
    if (url === '/ops' || url === '/ops.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(OPS_PAGE));
    }
    // A page that polls these must never receive HTML where it expects JSON: with the core down, fetch() throws
    // here, and without this the request would hang instead of answering. The ops page then shows one clear line
    // instead of a JSON parse error.
    if (url === '/api/health') {
      try {
        const r = await fetch(BASE + '/v1/health');
        res.writeHead(r.status, { 'content-type': 'application/json' });
        return res.end(await r.text());
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ status: 'unreachable', code: 'CORE_UNREACHABLE', message: `no core at ${BASE}` }));
      }
    }
    if (url === '/jobs' || url === '/jobs.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(JOBS_PAGE));
    }
    // The job surface is a separate process; the browser never holds its token.
    if (url === '/api/jobs' || url === '/api/jobs?') {
      const init = { headers: JOBS_TOKEN ? { authorization: `Bearer ${JOBS_TOKEN}` } : {} };
      if (req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        init.method = 'POST';
        init.headers = { ...init.headers, 'content-type': 'application/json' };
        init.body = body;
      }
      try {
        const r = await fetch(`${JOBS_BASE}/v1/jobs`, init);
        res.writeHead(r.status, { 'content-type': 'application/json' });
        return res.end(await r.text());
      } catch (e) {
        // A missing job surface is reported as such, never as a fake empty list.
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'JOBS_SURFACE_UNREACHABLE', message: `no job surface at ${JOBS_BASE}` }));
      }
    }
    if (pathname === '/projects' || pathname === '/projects.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(PROJECTS_PAGE));
    }
    // Projects are org-scoped (GET /v1/projects derives the org from the credential and refuses tenant query
    // parameters). The person's own key is org-scoped, so this view is their org's list and nothing else.
    if (url === '/api/projects') {
      const r = endOn401(req, await fetch(BASE + '/v1/projects', { headers: { authorization: `Bearer ${sess.key}` } }));
      res.writeHead(r.status, { 'content-type': 'application/json' });
      return res.end(await r.text());
    }
    // ADR-056 (#245 item 2): "bring a repo". Three steps in the order the person should not have to know:
    // analyze (that is what resolves the pinned commit), register the project with that commit, hand back the job
    // id so the page opens the evidence. The analysis runs with the job surface's own token; the project is
    // registered with the person's key, so it lands in their org and nowhere else.
    if (url === '/api/repo') {
      if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
      let body = '';
      for await (const chunk of req) body += chunk;
      let f = {};
      try { f = JSON.parse(body || '{}'); } catch { f = {}; }
      const repo = String(f.repo || '').trim();
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
        res.writeHead(422, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'BAD_REPO', message: 'a repo looks like owner/name' }));
      }
      let job = null;
      try {
        const r = await fetch(`${JOBS_BASE}/v1/jobs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(JOBS_TOKEN ? { authorization: `Bearer ${JOBS_TOKEN}` } : {}) },
          body: JSON.stringify({ capability: 'repo.analyze', input: { repo } }),
        });
        job = await r.json().catch(() => null);
        if (!r.ok && !job) {
          res.writeHead(r.status, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 'JOB_REFUSED', message: `the job surface answered ${r.status}` }));
        }
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'JOBS_SURFACE_UNREACHABLE', message: `no job surface at ${JOBS_BASE}` }));
      }
      // A job that failed still has a job id: the person gets the evidence page and reads why, never a silent nothing.
      const sha = String(job?.result?.commit_sha || '');
      let project = null, projectError = null;
      if (/^[0-9a-f]{40}$/.test(sha)) {
        const name = (repo.split('/')[1] || 'repo').toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'repo';
        const pr = await fetch(BASE + '/v1/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${sess.key}`, 'idempotency-key': `repo-${job.job_id}` },
          body: JSON.stringify({ name, source: { kind: 'github', repo, commit_sha: sha } }),
        });
        project = await pr.json().catch(() => null);
        if (pr.status !== 201) projectError = project?.message || `HTTP ${pr.status}`;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        job_id: job?.job_id || null, status: job?.status || null, summary: job?.summary || null,
        error: job?.error || null, commit_sha: sha || null, project, project_error: projectError,
      }));
    }
    const pm = url.match(/^\/api\/projects\/([0-9a-fA-F-]{36})$/);
    if (pm) {
      const [pr, wr] = await Promise.all([
        fetch(`${BASE}/v1/projects/${pm[1]}`, { headers: { authorization: `Bearer ${sess.key}` } }),
        fetch(`${BASE}/v1/projects/${pm[1]}/workspace`, { headers: { authorization: `Bearer ${sess.key}` } }),
      ]);
      const project = await pr.json().catch(() => null);
      const workspace = { status: wr.status, body: await wr.json().catch(() => null) };
      res.writeHead(pr.status, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ project, workspace }));
    }
    // ADR-051: the trust page. One job, what ran, the evidence, and a state computed here from the stored
    // record. The job surface token stays server-side; the browser gets finished HTML with no script in it.
    if (pathname === '/job') {
      const id = url.split('?')[1] ? new URLSearchParams(url.split('?')[1]).get('id') || '' : '';
      if (!/^[0-9a-fA-F-]{36}$/.test(id)) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(renderNoJob('الرابط ناقص', 'الصفحة دي بتفتح بمعرّف الشغل في الرابط: /job?id=...'));
      }
      try {
        const r = await fetch(`${JOBS_BASE}/v1/jobs/${id}`, { headers: JOBS_TOKEN ? { authorization: `Bearer ${JOBS_TOKEN}` } : {} });
        if (r.status === 404) {
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(renderNoJob('مفيش شغل بالمعرّف ده', 'سطح الشغل ردّ 404: مفيش سجل متخزن بالمعرّف اللي في الرابط.'));
        }
        const body = await r.json().catch(() => null);
        if (!r.ok || !body) {
          res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(renderNoJob('مقدرتش أقرأ الشغل', `سطح الشغل ردّ HTTP ${r.status}.`));
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(renderJobPage(body, truthOf(body)));
      } catch (e) {
        // A missing job surface is reported as such, never as a page that looks like a finished job.
        res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(renderNoJob('سطح الشغل مش متاح', `مفيش سطح شغل بيرد على ${JOBS_BASE}.`));
      }
    }
    if (url === '/api/tasks') {
      try {
        const r = endOn401(req, await fetch(BASE + '/v1/tasks', { headers: { authorization: `Bearer ${sess.key}` } }));
        res.writeHead(r.status, { 'content-type': 'application/json' });
        return res.end(await r.text());
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'CORE_UNREACHABLE', message: `no core at ${BASE}` }));
      }
    }
    res.writeHead(404); res.end('not found');
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  createDashboard().listen(PORT, BIND, () => console.log(`dashboard on http://${BIND}:${PORT} (core: ${BASE})`));
}
