// Reference HTTP service (our own code) for OpenAPI adapter tests: plain node http, no deps.
// Routes: GET /pets/{id}, GET /pets?limit=N, POST /pets (JSON), GET /boom (500), GET /slow (sleeps 2s).
import http from 'node:http';
export function startFixture() {
  const state = { requests: 0 };
  const server = http.createServer((req, res) => {
    state.requests++;
    const u = new URL(req.url, 'http://x');
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const mPet = u.pathname.match(/^\/pets\/(\d+)$/);
    if (req.method === 'GET' && mPet) return json(200, { id: Number(mPet[1]), name: `pet-${mPet[1]}` });
    if (req.method === 'GET' && u.pathname === '/pets') {
      const limit = Number(u.searchParams.get('limit') || 10);
      return json(200, { items: Array.from({ length: limit }, (_, i) => ({ id: i + 1, name: `pet-${i + 1}` })), limit });
    }
    if (req.method === 'POST' && u.pathname === '/pets') {
      let raw = ''; req.on('data', (c) => { raw += c; });
      return req.on('end', () => { try { const b = JSON.parse(raw); if (!b.name) return json(400, { error: 'name required' }); json(201, { created: true, name: b.name, tag: b.tag || null }); } catch { json(400, { error: 'bad json' }); } });
    }
    if (req.method === 'GET' && u.pathname === '/boom') return json(500, { error: 'deliberate boom' });
    if (req.method === 'GET' && u.pathname === '/slow') return setTimeout(() => json(200, { slow: true }), 2000);
    return json(404, { error: 'not found', path: u.pathname });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ port: server.address().port, state, close: () => new Promise((r) => server.close(r)) });
  }));
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  startFixture().then(({ port }) => console.log(`fixture on ${port}`));
}
