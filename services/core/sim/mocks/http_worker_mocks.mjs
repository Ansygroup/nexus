// Local MOCKS of the four worker services (127.0.0.1 only). They mimic the request/response shapes relayed from the
// official docs (see sim/http_worker.mjs for the UNCONFIRMED fields) plus the auth check. No real service is run.
// Each mock records what it received (path, idempotency key, whether auth matched, body) so tests can assert that
// ONLY the task text was sent. The auth header value itself is never stored.
import http from 'node:http';

function htmlToMarkdown(html) {
  return html
    .replace(/<title>.*?<\/title>/gs, '')
    .replace(/<h1[^>]*>(.*?)<\/h1>/gs, '\n# $1\n')
    .replace(/<img\b([^>]*)>/g, (_, a) => { const alt = (a.match(/alt="([^"]*)"/) || [])[1] || ''; const src = (a.match(/src="([^"]*)"/) || [])[1] || ''; return `![${alt}](${src})`; })
    .replace(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gs, '[$2]($1)')
    .replace(/<[^>]+>/g, '').replace(/\n{3,}/g, '\n\n').trim();
}
const REPORT = {
  performance: { findings: [{ id: 'p1', summary: 'Home page HTML is small and loads no scripts', evidence_refs: [0] }] },
  seo: { findings: [{ id: 's1', summary: 'About page has no meta description', evidence_refs: [1] }] },
  accessibility: { findings: [{ id: 'a1', summary: 'Two images on the home page have no alt text', evidence_refs: [0] }] },
};

const SHAPES = {
  hermes: {
    route: (m, p) => m === 'POST' && p === '/v1/chat/completions',
    ok: async () => ({ id: 'chatcmpl-mock', object: 'chat.completion', model: 'hermes-agent', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(REPORT) }, finish_reason: 'stop' }] }),
    empty: () => ({ id: 'chatcmpl-mock', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '' } }] }),
  },
  agno: {
    route: (m, p) => m === 'POST' && /^\/agents\/[^/]+\/runs$/.test(p),
    ok: async (b, p) => ({ run_id: 'run-mock', session_id: b.session_id, user_id: b.user_id, agent_id: decodeURIComponent(p.split('/')[2]), status: 'COMPLETED', content: JSON.stringify(REPORT) }),
    empty: (b) => ({ run_id: 'run-mock', session_id: b.session_id, status: 'COMPLETED', content: '' }),
  },
  crawl4ai: {
    route: (m, p) => m === 'POST' && p === '/md',
    ok: async (b) => ({ url: b.url, filter: 'fit', query: null, cache: '0', markdown: htmlToMarkdown(await (await fetch(b.url)).text()), success: true }),
    empty: (b) => ({ url: b.url, markdown: '', success: true }),
  },
  docling: {
    route: (m, p) => m === 'POST' && p === '/v1/convert/source',
    ok: async (b) => ({ document: { filename: 'page.html', md_content: htmlToMarkdown(await (await fetch(b.sources[0].url)).text()), json_content: null }, status: 'success', errors: [], processing_time: 0.01 }),
    empty: () => ({ document: { md_content: '' }, status: 'success', errors: [] }),
  },
};

/**
 * Start one mock. state.mode: ok | hang | hang-once | malformed | empty | oversized | error-once.
 * Returns { srv, state, base }. state.received: [{path, idem, auth_ok, content_type, body}], state.replays.
 */
export function startMock(profile, port, key) {
  const shape = SHAPES[profile];
  const state = { mode: 'ok', received: [], replays: 0, cache: new Map(), hungOnce: new Set() };
  const authOk = (h) => profile === 'docling' ? h['x-api-key'] === key : h.authorization === `Bearer ${key}`;
  const srv = http.createServer(async (req, res) => {
    const buf = []; for await (const c of req) buf.push(c);
    const raw = Buffer.concat(buf);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!shape.route(req.method, url.pathname)) { res.writeHead(404); return res.end('{"detail":"Not Found"}'); }
    const ct = req.headers['content-type'] || '';
    let body;
    try {
      body = ct.startsWith('multipart/form-data') ? Object.fromEntries(await new Response(raw, { headers: { 'content-type': ct } }).formData()) : JSON.parse(raw.toString() || '{}');
    } catch { res.writeHead(422); return res.end('{"detail":"bad body"}'); }
    const idem = req.headers['idempotency-key'] || null;
    const ok = authOk(req.headers);
    state.received.push({ path: url.pathname, idem, auth_ok: ok, content_type: ct.split(';')[0], body, header_names: Object.keys(req.headers).sort() });
    if (!ok) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"detail":"Invalid or missing API key"}'); }
    if (idem && state.cache.has(idem)) { state.replays++; res.writeHead(200, { 'content-type': 'application/json' }); return res.end(state.cache.get(idem)); }
    const mode = state.mode;
    if (mode === 'hang' || (mode === 'hang-once' && !state.hungOnce.has(idem))) { state.hungOnce.add(idem); return; /* never answers; client times out */ }
    if (mode === 'error-once' && !state.hungOnce.has(idem)) { state.hungOnce.add(idem); res.writeHead(503); return res.end('{"detail":"busy"}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'malformed') return res.end('{"choices": [ not json');
    if (mode === 'oversized') return res.end(JSON.stringify({ padding: 'x'.repeat(400 * 1024) }));
    const out = JSON.stringify(mode === 'empty' ? shape.empty(body, url.pathname) : await shape.ok(body, url.pathname));
    if (idem) state.cache.set(idem, out);
    res.end(out);
  });
  srv.keepAliveTimeout = 100;
  return new Promise((ok) => srv.listen(port, '127.0.0.1', () => ok({ srv, state, base: `http://127.0.0.1:${port}` })));
}
