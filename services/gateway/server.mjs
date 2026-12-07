#!/usr/bin/env node
// NEXUS job surface over HTTP (ADR-032). One job in, one finished result out.
// Named "job" to stay clear of /v1/tasks in the core (the A2A task lifecycle: quote, authorize, deliver, settle).
//   POST /v1/jobs            {goal | capability | plan, input?, timeout_seconds?}  -> one job record
//                            `plan` is a DAG of steps run in dependency order, or "auto" to compose one from
//                            the goal (ADR-035).
//                            `capability` names the work; without it the `goal` is routed to a capability.
//   GET  /v1/jobs/{id}       the stored job record (status, result, execution id, trust)
//   GET  /v1/jobs?limit=N    recent jobs, newest first
//   GET  /v1/health           liveness + which core it talks to
// Auth: Authorization: Bearer $NEXUS_JOBS_TOKEN (required; no fallback).
// Core credential: $NEXUS_CORE_TOKEN, a minted admin token (ADR-041 step 3).
// The service never runs project code itself: it drives the core's own execution path, so policy, trust
// checks and evidence are the same as any other execution. No mock: a refusal from the core is returned
// as the task's failure with the core's code.
import http from 'node:http';
import { JobService } from './jobs.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const CORE = process.env.NEXUS_CORE_TOKEN;
const TOKEN = process.env.NEXUS_JOBS_TOKEN;
const PORT = Number(process.env.NEXUS_JOBS_PORT || 18090);
const HOST = process.env.NEXUS_JOBS_HOST || '127.0.0.1';
const ORG_NAME = process.env.NEXUS_JOBS_ORG || `jobs-${Date.now()}`;
const DATA_DIR = process.env.NEXUS_JOBS_DATA_DIR || null;
if (!CORE) { console.error('NEXUS_CORE_TOKEN required: mint one with registry:write,read,capabilities:write (nexus-core mint-admin-token)'); process.exit(2); }
if (!TOKEN) { console.error('NEXUS_JOBS_TOKEN required: the bearer this surface accepts'); process.exit(2); }

const call = async (method, p, body, idem) => {
  const r = await fetch(`${BASE}${p}`, {
    method,
    // The core requires an Idempotency-Key on writes (16-128 chars); a boot-time org create must carry one.
    headers: { authorization: `Bearer ${CORE}`, 'content-type': 'application/json', ...(idem ? { 'idempotency-key': idem } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { status: r.status, json, text };
};

// An existing org token may be supplied (one tenant per process in local runs and tests); otherwise the
// surface creates its own sandbox org with the root token, which is what the first version runs on.
let orgToken = process.env.NEXUS_JOBS_ORG_TOKEN || null;
let orgLabel = process.env.NEXUS_JOBS_ORG_TOKEN ? 'provided' : ORG_NAME;
if (!orgToken) {
  const org = await call('POST', '/v1/sandbox/orgs', { name: ORG_NAME }, `boot-${ORG_NAME}-${Date.now()}`.slice(0, 120));
  if (org.status !== 201 || !org.json?.dev_token) {
    console.error('could not create the task org:', org.status, org.text.slice(0, 300));
    process.exit(1);
  }
  orgToken = org.json.dev_token;
}
const jobs = new JobService({ base: BASE, orgToken, dataDir: DATA_DIR });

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
      return json(res, 200, { ok: true, core: BASE, org: orgLabel, jobs: jobs.jobs.size });
    }
    const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!TOKEN || auth !== TOKEN) return json(res, 401, { code: 'UNAUTHORIZED', message: 'Authorization: Bearer <token> required' });

    if (url.pathname === '/v1/jobs' && req.method === 'POST') {
      const body = await readBody(req);
      const out = await jobs.run({
        goal: typeof body.goal === 'string' ? body.goal : null,
        capability: body.capability,
        plan: body.plan === 'auto' ? 'auto' : Array.isArray(body.plan) ? body.plan : null,
        input: body.input ?? {},
        timeout_seconds: body.timeout_seconds,
        job_id: typeof body.job_id === 'string' ? body.job_id : null,
      });
      if (out.error) return json(res, out.status, { ...out.error, job_id: out.job?.job_id ?? null });
      // A refusal from the core is answered as a refusal with the core's code; the job row keeps the record.
      // A refusal still answers the question "what did you do with my task?": the job id and, when the goal
      // was routed, how it was routed, come back with the core's own code.
      if (out.refusal) return json(res, out.status, { ...out.refusal, job_id: out.job?.job_id ?? null, routing: out.job?.routing ?? null });
      return json(res, out.status, out.job);
    }
    if (url.pathname === '/v1/jobs' && req.method === 'GET') {
      return json(res, 200, { jobs: jobs.list(Number(url.searchParams.get('limit') || 20)) });
    }
    const m = url.pathname.match(/^\/v1\/jobs\/([0-9a-fA-F-]{36})$/);
    if (m && req.method === 'GET') {
      const j = await jobs.fetchJob(m[1]);
      return j ? json(res, 200, j) : json(res, 404, { code: 'JOB_NOT_FOUND', message: 'no task with that id' });
    }
    return json(res, 404, { code: 'NOT_FOUND', message: `${req.method} ${url.pathname} is not a route` });
  } catch (e) {
    const status = e.status || 500;
    return json(res, status, { code: status === 500 ? 'INTERNAL' : 'BAD_REQUEST', message: String(e.message || e).slice(0, 400) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`JOBS_SURFACE_UP http://${HOST}:${PORT} core=${BASE} org=${orgLabel}`);
});
