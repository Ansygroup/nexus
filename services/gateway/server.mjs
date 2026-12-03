#!/usr/bin/env node
// NEXUS task surface over HTTP (ADR-032). Task in, finished result out.
//   POST /v1/tasks            {goal?, capability, input?, timeout_seconds?}  -> one task record
//   GET  /v1/tasks/{id}       the stored task record (status, result, execution id, trust)
//   GET  /v1/tasks?limit=N    recent tasks, newest first
//   GET  /v1/health           liveness + which core it talks to
// Auth: Authorization: Bearer $NEXUS_TASKS_TOKEN (falls back to the root token in local use).
// The service never runs project code itself: it drives the core's own execution path, so policy, trust
// checks and evidence are the same as any other execution. No mock: a refusal from the core is returned
// as the task's failure with the core's code.
import http from 'node:http';
import { TaskService } from './tasks.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const ROOT = process.env.NEXUS_ROOT_TOKEN;
const TOKEN = process.env.NEXUS_TASKS_TOKEN || ROOT;
const PORT = Number(process.env.NEXUS_TASKS_PORT || 18090);
const HOST = process.env.NEXUS_TASKS_HOST || '127.0.0.1';
const ORG_NAME = process.env.NEXUS_TASKS_ORG || `tasks-${Date.now()}`;
const DATA_DIR = process.env.NEXUS_TASKS_DATA_DIR || null;
if (!ROOT) { console.error('NEXUS_ROOT_TOKEN required'); process.exit(2); }

const call = async (method, p, body) => {
  const r = await fetch(`${BASE}${p}`, {
    method,
    headers: { authorization: `Bearer ${ROOT}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { status: r.status, json, text };
};

// An existing org token may be supplied (one tenant per process in local runs and tests); otherwise the
// surface creates its own sandbox org with the root token, which is what the first version runs on.
let orgToken = process.env.NEXUS_TASKS_ORG_TOKEN || null;
let orgLabel = process.env.NEXUS_TASKS_ORG_TOKEN ? 'provided' : ORG_NAME;
if (!orgToken) {
  const org = await call('POST', '/v1/sandbox/orgs', { name: ORG_NAME });
  if (org.status !== 201 || !org.json?.dev_token) {
    console.error('could not create the task org:', org.status, org.text.slice(0, 300));
    process.exit(1);
  }
  orgToken = org.json.dev_token;
}
const tasks = new TaskService({ base: BASE, orgToken, dataDir: DATA_DIR });

const json = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
};

const readBody = (req) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > 1_000_000) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return resolve({});
    try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('body must be JSON'), { status: 400 })); }
  });
  req.on('error', reject);
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname === '/v1/health') {
      return json(res, 200, { ok: true, core: BASE, org: orgLabel, tasks: tasks.tasks.size });
    }
    const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!TOKEN || auth !== TOKEN) return json(res, 401, { code: 'UNAUTHORIZED', message: 'Authorization: Bearer <token> required' });

    if (url.pathname === '/v1/tasks' && req.method === 'POST') {
      const body = await readBody(req);
      const out = await tasks.run({
        goal: typeof body.goal === 'string' ? body.goal : null,
        capability: body.capability,
        input: body.input ?? {},
        timeout_seconds: body.timeout_seconds,
        task_id: typeof body.task_id === 'string' ? body.task_id : null,
      });
      if (out.error) return json(res, out.status, out.error);
      return json(res, out.status, out.task);
    }
    if (url.pathname === '/v1/tasks' && req.method === 'GET') {
      return json(res, 200, { tasks: tasks.list(Number(url.searchParams.get('limit') || 20)) });
    }
    const m = url.pathname.match(/^\/v1\/tasks\/([0-9a-fA-F-]{36})$/);
    if (m && req.method === 'GET') {
      const t = tasks.get(m[1]);
      return t ? json(res, 200, t) : json(res, 404, { code: 'TASK_NOT_FOUND', message: 'no task with that id' });
    }
    return json(res, 404, { code: 'NOT_FOUND', message: `${req.method} ${url.pathname} is not a route` });
  } catch (e) {
    const status = e.status || 500;
    return json(res, status, { code: status === 500 ? 'INTERNAL' : 'BAD_REQUEST', message: String(e.message || e).slice(0, 400) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`TASKS_SURFACE_UP http://${HOST}:${PORT} core=${BASE} org=${orgLabel}`);
});
