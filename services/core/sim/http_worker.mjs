// Generic HTTP worker adapter for NEXUS (Phase 1, sandbox). One adapter, thin per-service profiles:
// hermes (Nous Research Hermes Agent, OpenAI-compatible), agno (AgentOS runs API), crawl4ai (docker server),
// docling (docling-serve). The adapter takes an ACCEPTED task, calls the configured service, builds a deliverable and
// submits it through the normal flow: submit -> independent verifier -> Muse review -> settlement worker.
//
// Rules (docs/integrations/HTTP_WORKERS.md):
// - Base URL + key from env per profile; the key is sent only in the auth header and is never logged or returned.
// - Per-call timeout, bounded retry with backoff (timeouts, network errors, 429, 5xx only), Idempotency-Key per
//   task attempt (the same key on every retry), response size cap.
// - ONLY the task text is sent: capability, target URL(s) and the requested sections. No org, agent, wallet,
//   ledger, budget or user data.
// - Malformed / empty / oversized response, auth failure or timeout -> clean failure: nothing is submitted, nothing
//   pays (the requester cancels or the deadline sweep refunds the escrow).
// - The worker never verifies its own work (there is no verify function here; the API refuses it anyway).
// - Real services were NOT run: tests use local mocks (sim/mocks/http_worker_mocks.mjs).
// Fields marked "UNCONFIRMED — from docs snippet" come from documentation snippets relayed by main and were not
// checked against a running service.
import { canonical, sha256hex } from './nexus_client.mjs';
import { B } from './agents.mjs';

const isLocal = (u) => { try { const x = new URL(u); return ['127.0.0.1', 'localhost'].includes(x.hostname) && /^https?:$/.test(x.protocol); } catch { return false; } };
export const SECTIONS = ['performance', 'seo', 'accessibility'];

/** The ONLY text that leaves NEXUS: built from the task's capability, target and acceptance criteria. */
export function taskText(task) {
  const target = task.request.input.target_url;
  const pages = pageUrls(target);
  return [
    `Task: ${task.request.capability} (website analysis of a local test site).`,
    `Target: ${target}`,
    'Pages (cite evidence by index):',
    ...pages.map((u, i) => `[${i}] ${u}`),
    `Return ONLY a JSON object with keys ${SECTIONS.join(', ')}; each has "findings": [{"id","summary","evidence_refs":[index,...]}].`,
    `Required sections: ${(task.request.acceptance_criteria.required_fields || []).join(', ')}. Every finding must cite at least one page index.`,
  ].join('\n');
}
export function pageUrls(target) { return ['/', '/about.html', '/robots.txt'].map((p) => new URL(p, target).href); }

function parseJsonReport(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let r;
  try { r = JSON.parse(t); } catch { throw new WorkerError('malformed_response', 'content is not a JSON report'); }
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new WorkerError('malformed_response', 'report is not an object');
  const out = {};
  for (const s of SECTIONS) {
    if (r[s] === undefined) continue;
    const f = r[s]?.findings;
    if (!Array.isArray(f)) throw new WorkerError('malformed_response', `section ${s} has no findings array`);
    out[s] = { findings: f.map((x, i) => {
      if (!x || typeof x.summary !== 'string' || !Array.isArray(x.evidence_refs)) throw new WorkerError('malformed_response', `finding ${s}/${i} malformed`);
      return { id: String(x.id || `${s[0]}${i + 1}`).slice(0, 40), summary: x.summary.slice(0, 500), evidence_refs: x.evidence_refs.filter(Number.isInteger) };
    }) };
  }
  return out;
}

// Report from page Markdown (crawl4ai / docling): simple, measured, every finding cites the page it came from.
function reportFromMarkdown(mds) {
  const perf = [], seo = [], acc = [];
  mds.forEach(({ md }, i) => {
    perf.push({ id: `p${i + 1}`, summary: `Page ${i} converts to ${md.length} characters of Markdown`, measured: { markdown_chars: md.length }, evidence_refs: [i] });
    if (!/^#\s+\S/m.test(md)) seo.push({ id: `s${i + 1}`, summary: `Page ${i} has no top-level heading in its Markdown`, evidence_refs: [i] });
    const noAlt = (md.match(/!\[\]\(/g) || []).length;
    if (noAlt) acc.push({ id: `a${i + 1}`, summary: `${noAlt} images without alt text on page ${i}`, measured: { img_missing_alt: noAlt }, evidence_refs: [i] });
  });
  return { performance: { findings: perf }, seo: { findings: seo }, accessibility: { findings: acc } };
}

export class WorkerError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

/**
 * Profiles: env names, defaults, request builder, response parser. A profile never sees org/agent/ledger data;
 * it gets the task text and (for page converters) the local page URLs.
 */
export const PROFILES = {
  hermes: {
    license: 'MIT, Copyright 2025 Nous Research', env: { base: 'HERMES_BASE_URL', key: 'HERMES_API_KEY' }, defaultBase: 'http://127.0.0.1:8642',
    kind: 'llm',
    // POST {base}/v1/chat/completions, Authorization: Bearer <API_SERVER_KEY>, model "hermes-agent" (OpenAI-compatible contract).
    requests(text) {
      return [{ path: '/v1/chat/completions', json: { model: 'hermes-agent', messages: [{ role: 'user', content: text }] } }];
    },
    parse([r]) {
      const c = r?.choices?.[0]?.message?.content;
      if (!Array.isArray(r?.choices)) throw new WorkerError('malformed_response', 'no choices array');
      if (typeof c !== 'string' || !c.trim()) throw new WorkerError('empty_response', 'empty completion');
      return parseJsonReport(c);
    },
  },
  agno: {
    license: 'Apache-2.0 (agno-agi/agno)', env: { base: 'AGNO_BASE_URL', key: 'AGNO_OS_SECURITY_KEY', agent: 'AGNO_AGENT_ID' },
    defaultBase: 'http://127.0.0.1:7777', // UNCONFIRMED — default port not in the relayed docs snippet
    kind: 'llm',
    // POST /agents/{agent_id}/runs, multipart form: message, user_id, session_id; Bearer <OS_SECURITY_KEY>.
    // user_id is a fixed non-personal constant; session_id is the task-attempt idempotency key (no user data).
    requests(text, ctx) {
      const agent = encodeURIComponent(ctx.agentId || 'site-analyst');
      return [{ path: `/agents/${agent}/runs`, form: { message: text, user_id: 'nexus-worker', session_id: ctx.idemKey } }];
    },
    parse([r]) {
      // Response {run_id, session_id, user_id, agent_id, status "COMPLETED", content} — content type (string vs object): UNCONFIRMED — from docs snippet
      if (!r || typeof r !== 'object' || !('status' in r)) throw new WorkerError('malformed_response', 'no run status');
      if (r.status !== 'COMPLETED') throw new WorkerError('malformed_response', `run status ${String(r.status).slice(0, 20)}`);
      const c = typeof r.content === 'string' ? r.content : r.content ? JSON.stringify(r.content) : '';
      if (!c.trim()) throw new WorkerError('empty_response', 'empty run content');
      return parseJsonReport(c);
    },
  },
  crawl4ai: {
    license: 'Apache-2.0 (unclecode/crawl4ai)', env: { base: 'CRAWL4AI_BASE_URL', key: 'CRAWL4AI_API_TOKEN' }, defaultBase: 'http://127.0.0.1:11235',
    kind: 'pages',
    // POST /md per page. Body field name `url`: UNCONFIRMED — from docs snippet (server.py/schemas.py not read here).
    // POST /crawl {urls, browser_config, crawler_config} exists but is not used yet.
    requests(_text, ctx) { return ctx.pages.map((u) => ({ path: '/md', json: { url: u } })); },
    parse(rs) {
      // Response field `markdown` (string) and `success`: UNCONFIRMED — from docs snippet
      return reportFromMarkdown(rs.map((r, i) => {
        if (!r || typeof r !== 'object') throw new WorkerError('malformed_response', `page ${i}: not an object`);
        if (r.success === false) throw new WorkerError('malformed_response', `page ${i}: success=false`);
        if (typeof r.markdown !== 'string' || !r.markdown.trim()) throw new WorkerError('empty_response', `page ${i}: empty markdown`);
        return { md: r.markdown };
      }));
    },
  },
  docling: {
    license: 'MIT, Copyright 2024 IBM (docling-project/docling-serve)', env: { base: 'DOCLING_BASE_URL', key: 'DOCLING_API_KEY' }, defaultBase: 'http://127.0.0.1:5001',
    kind: 'pages',
    // Auth header `X-Api-Key`: UNCONFIRMED — not in the relayed snippet (docling-serve may run without auth).
    authHeader: 'x-api-key',
    // POST /v1/convert/source {"sources":[{"kind":"http","url":..}],"options":{"to_formats":["md"],"do_ocr":false}}
    requests(_text, ctx) { return ctx.pages.filter((u) => !u.endsWith('.txt')).map((u) => ({ path: '/v1/convert/source', json: { sources: [{ kind: 'http', url: u }], options: { to_formats: ['md'], do_ocr: false } } })); },
    parse(rs) {
      // Response `document.md_content` and `status`: UNCONFIRMED — from docs snippet
      return reportFromMarkdown(rs.map((r, i) => {
        if (!r || typeof r !== 'object' || typeof r.document !== 'object' || r.document === null) throw new WorkerError('malformed_response', `doc ${i}: no document`);
        if (r.status && r.status !== 'success') throw new WorkerError('malformed_response', `doc ${i}: status ${String(r.status).slice(0, 20)}`);
        const md = r.document.md_content;
        if (typeof md !== 'string' || !md.trim()) throw new WorkerError('empty_response', `doc ${i}: empty md_content`);
        return { md };
      }));
    },
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Read a response body with a hard byte cap (never buffers more than cap+1 chunk). */
async function readCapped(res, cap) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > cap) { try { await reader.cancel(); } catch {} throw new WorkerError('oversized_response', `response over ${cap} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class HttpWorker {
  /**
   * @param {string} profile  hermes | agno | crawl4ai | docling
   * @param {object} opts     { env, timeoutMs, retries, backoffMs, maxBytes, log }
   */
  constructor(profile, { env = process.env, timeoutMs = 20_000, retries = 2, backoffMs = 200, maxBytes = 256 * 1024, log = () => {} } = {}) {
    const p = PROFILES[profile];
    if (!p) throw new Error(`unknown profile ${profile}`);
    this.name = profile; this.p = p;
    this.base = (env[p.env.base] || p.defaultBase).replace(/\/+$/, '');
    if (!isLocal(this.base)) throw new Error(`${p.env.base} must be a local URL in the sandbox`);
    this.agentId = p.env.agent ? env[p.env.agent] : undefined;
    Object.defineProperty(this, 'key', { value: env[p.env.key] || '', enumerable: false }); // never serialised
    this.timeoutMs = timeoutMs; this.retries = Math.min(Math.max(retries, 0), 4); this.backoffMs = backoffMs; this.maxBytes = maxBytes;
    this.done = new Map(); // idemKey -> exact deliverable body already submitted (a retry re-sends it; NEXUS replays)
    this.log = (msg, extra = {}) => log(JSON.stringify({ worker: profile, msg, ...extra })); // no key, no body
  }

  async call(req, idemKey) {
    const headers = { 'idempotency-key': idemKey, accept: 'application/json' };
    if (this.key) { if (this.p.authHeader) headers[this.p.authHeader] = this.key; else headers.authorization = `Bearer ${this.key}`; }
    let body;
    if (req.form) { body = new FormData(); for (const [k, v] of Object.entries(req.form)) body.append(k, v); }
    else { body = JSON.stringify(req.json); headers['content-type'] = 'application/json'; }
    let last;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt) await sleep(this.backoffMs * 2 ** (attempt - 1));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), this.timeoutMs);
      try {
        const res = await fetch(this.base + req.path, { method: 'POST', headers, body, signal: ac.signal });
        if (res.status === 401 || res.status === 403) { await res.body?.cancel(); throw new WorkerError('auth_rejected', `service answered ${res.status}`); }
        if (res.status === 429 || res.status >= 500) { await res.body?.cancel(); last = new WorkerError('service_unavailable', `service answered ${res.status}`); this.log('retryable status', { status: res.status, attempt }); continue; }
        if (res.status >= 400) { await res.body?.cancel(); throw new WorkerError('request_rejected', `service answered ${res.status}`); }
        const text = await readCapped(res, this.maxBytes);
        if (!text.trim()) throw new WorkerError('empty_response', 'empty body');
        try { return JSON.parse(text); } catch { throw new WorkerError('malformed_response', 'body is not JSON'); }
      } catch (e) {
        if (e instanceof WorkerError) throw e;
        last = new WorkerError(e.name === 'AbortError' ? 'timeout' : 'network_error', e.name === 'AbortError' ? `no answer within ${this.timeoutMs} ms` : 'network error');
        this.log('retryable failure', { code: last.code, attempt });
      } finally { clearTimeout(timer); }
    }
    throw last;
  }

  /** Run one attempt of an accepted task. Returns {ok, code?, deliverable?, submitted?}. Never verifies. */
  async run(nexusAgent, task, attempt = 1) {
    const target = task.request.input.target_url;
    const idemKey = `nexus-${task.id}-a${attempt}`;
    if (!isLocal(target)) { this.log('refused', { code: 'target_not_local' }); return { ok: false, code: 'target_not_local' }; }
    if (this.done.has(idemKey)) {
      const sub = await nexusAgent.call('POST', `/v1/tasks/${task.id}/deliverables`, this.done.get(idemKey), { idem: `deliver-${idemKey}` });
      this.log('re-sent the same deliverable (idempotent replay)', { task: task.id, attempt, status: sub.status });
      return { ok: sub.status === 201, submitted: sub, replay: true };
    }
    const pages = pageUrls(target);
    let report;
    try {
      const reqs = this.p.requests(taskText(task), { idemKey, pages, agentId: this.agentId });
      const rs = [];
      for (let i = 0; i < reqs.length; i++) rs.push(await this.call(reqs[i], reqs.length > 1 ? `${idemKey}-p${i}` : idemKey));
      report = this.p.parse(rs);
    } catch (e) {
      const code = e instanceof WorkerError ? e.code : 'adapter_error';
      this.log('attempt failed; nothing submitted', { code, task: task.id, attempt });
      return { ok: false, code };
    }
    // Evidence: the worker fetches the local pages it reports on (hash only), like scripted worker B.
    const evidence = [];
    for (const u of pages) { const t = await (await fetch(u)).text(); evidence.push({ url: u, fetched_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), sha256: sha256hex(t) }); }
    const full = { target, ...report };
    for (const s of SECTIONS) if (!full[s]) full[s] = { findings: [] };
    const body = B.deliverableBody(nexusAgent, attempt, full, evidence);
    this.done.set(idemKey, body);
    const sub = await nexusAgent.call('POST', `/v1/tasks/${task.id}/deliverables`, body, { idem: `deliver-${idemKey}` });
    this.log('submitted', { task: task.id, attempt, status: sub.status });
    return { ok: sub.status === 201, code: sub.status === 201 ? undefined : sub.json?.code, submitted: sub, content_hash: sha256hex(canonical(full)) };
  }
}
