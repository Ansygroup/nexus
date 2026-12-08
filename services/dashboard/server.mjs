// NEXUS ops dashboard (minimal). Serves a static page and proxies the root-only
// task list so the root token never reaches the browser. Zero dependencies, Node >= 20.
// Env: NEXUS_BASE (core URL), NEXUS_DASHBOARD_TOKEN (required: a minted read-scoped admin token, ADR-041),
//      NEXUS_ROOT_TOKEN (fallback only, until ADR-041 step 4), PORT (default 3900),
//      NEXUS_JOBS_BASE (job surface, default http://127.0.0.1:18090), NEXUS_JOBS_TOKEN,
//      DASH_USER (default "ops"), DASH_PASSWORD_SHA256 (required: sha256 hex of the password),
//      DASH_SESSION_SECRET (required: 16+ random chars), DASH_SECURE_COOKIE=1 behind TLS,
//      DASH_SESSION_TTL_S (default 12h), NEXUS_DASHBOARD_ORG_TOKEN (an org-scoped token; without it the
//      projects view refuses to pretend it has data).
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
// ADR-041 step 1: the dashboard talks to the core with its own scoped token, not the root token.
// ADR-041 step 4: there is no fallback. The dashboard holds a minted token with the `read` scope and
// nothing else; without it the process refuses to start rather than reaching for the root token.
const TOKEN = process.env.NEXUS_DASHBOARD_TOKEN;
const PORT = Number(process.env.PORT || 3900);
const JOBS_BASE = (process.env.NEXUS_JOBS_BASE || 'http://127.0.0.1:18090').replace(/\/$/, '');
const JOBS_TOKEN = process.env.NEXUS_JOBS_TOKEN || '';
const BIND = process.env.DASH_BIND || '127.0.0.1'; // 0.0.0.0 inside a container; the host port stays loopback-published
const USER = process.env.DASH_USER || 'ops';
const PASS_SHA = (process.env.DASH_PASSWORD_SHA256 || '').trim().toLowerCase();
const SESSION_SECRET = process.env.DASH_SESSION_SECRET || '';
const SECURE_COOKIE = process.env.DASH_SECURE_COOKIE === '1';
const SESSION_TTL_S = Number(process.env.DASH_SESSION_TTL_S || 12 * 3600);
const DIR = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(DIR, 'index.html');
const JOBS_PAGE = path.join(DIR, 'jobs.html');
const PROJECTS_PAGE = path.join(DIR, 'projects.html');
// The projects view is org-scoped on purpose: a project is only visible to its own org. The read-scoped
// token above is cross-org and org-less, so it cannot list projects; an org token is what answers. Read per
// request so the page can say plainly when it is missing instead of showing an empty list that looks like data.
const orgToken = () => (process.env.NEXUS_DASHBOARD_ORG_TOKEN || '').trim();

if (!TOKEN) {
  console.error('NEXUS_DASHBOARD_TOKEN is required: mint a token with the read scope (POST /v1/admin/tokens) and set it. There is no root-token fallback (ADR-041 step 4).');
  process.exit(1);
}
if (!/^[0-9a-f]{64}$/.test(PASS_SHA)) {
  console.error('DASH_PASSWORD_SHA256 is required: the sha256 hex of the dashboard password (printf %s "$DASH_PASSWORD" | sha256sum)');
  process.exit(1);
}
if (SESSION_SECRET.length < 16) { console.error('DASH_SESSION_SECRET is required: 16+ random characters'); process.exit(1); }

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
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

const issue = () => {
  purge();
  if (sessions.size >= SESSION_MAX) sessions.delete(sessions.keys().next().value); // Map keeps insertion order
  const sid = crypto.randomBytes(32).toString('base64url');
  sessions.set(sid, { user: USER, exp: now_s() + SESSION_TTL_S });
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
const sessionValid = (cookieHeader) => sessionOf(cookieHeader) !== null;
/// Drop the session the request carries. Returns true when there was one to drop.
const revokeSession = (cookieHeader) => {
  const row = sessionOf(cookieHeader);
  if (!row) return false;
  sessions.delete(row.sid);
  return true;
};

const cookieHeader = () => `nexus_dash=${issue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_S}${SECURE_COOKIE ? '; Secure' : ''}`;

const loginPage = (err) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>NEXUS dashboard sign-in</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#0f1115;color:#e8eaed}
form{background:#171a21;padding:28px;border-radius:10px;min-width:280px}label{display:block;margin:12px 0 4px;font-size:14px;color:#a8adb8}
input{width:100%;padding:9px;border-radius:6px;border:1px solid #2c313c;background:#0f1115;color:#e8eaed}
button{margin-top:18px;width:100%;padding:10px;border:0;border-radius:6px;background:#3b82f6;color:#fff;font-weight:600}
p.err{color:#f87171;margin:0 0 8px;font-size:14px}</style></head><body>
<form method="post" action="/login">${err ? `<p class="err">${err}</p>` : ''}
<h2>NEXUS ops</h2><label for="user">User</label><input id="user" name="user" autocomplete="username" required>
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
        if (same(f.get('user') || '', USER) && same(sha256(f.get('password') || ''), PASS_SHA)) {
          attempts.delete(ip);
          res.writeHead(303, { 'set-cookie': cookieHeader(), location: '/' });
          return res.end();
        }
        noteFail(ip);
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(loginPage('wrong user or password'));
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
    if (!sessionValid(req.headers.cookie)) {
      if (url.startsWith('/api/')) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 'UNAUTHORIZED', message: 'sign in at /login' })); }
      res.writeHead(302, { location: '/login' });
      return res.end();
    }

    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(INDEX));
    }
    if (url === '/api/health') {
      const r = await fetch(BASE + '/v1/health');
      res.writeHead(r.status, { 'content-type': 'application/json' });
      return res.end(await r.text());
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
    // parameters), so this view needs an org token. Without one it says so: an empty list would be a lie.
    if (url === '/api/projects') {
      const t = orgToken();
      if (!t) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'ORG_TOKEN_REQUIRED', message: 'set NEXUS_DASHBOARD_ORG_TOKEN to an org-scoped token: projects are only visible to their own org' }));
      }
      const r = await fetch(BASE + '/v1/projects', { headers: { authorization: `Bearer ${t}` } });
      res.writeHead(r.status, { 'content-type': 'application/json' });
      return res.end(await r.text());
    }
    const pm = url.match(/^\/api\/projects\/([0-9a-fA-F-]{36})$/);
    if (pm) {
      const t = orgToken();
      if (!t) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'ORG_TOKEN_REQUIRED', message: 'set NEXUS_DASHBOARD_ORG_TOKEN to an org-scoped token' }));
      }
      const [pr, wr] = await Promise.all([
        fetch(`${BASE}/v1/projects/${pm[1]}`, { headers: { authorization: `Bearer ${t}` } }),
        fetch(`${BASE}/v1/projects/${pm[1]}/workspace`, { headers: { authorization: `Bearer ${t}` } }),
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
      const r = await fetch(BASE + '/v1/tasks', { headers: { authorization: `Bearer ${TOKEN}` } });
      res.writeHead(r.status, { 'content-type': 'application/json' });
      return res.end(await r.text());
    }
    res.writeHead(404); res.end('not found');
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  createDashboard().listen(PORT, BIND, () => console.log(`dashboard on http://${BIND}:${PORT} (core: ${BASE})`));
}
