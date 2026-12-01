// NEXUS ops dashboard (minimal). Serves a static page and proxies the root-only
// task list so the root token never reaches the browser. Zero dependencies, Node >= 20.
// Env: NEXUS_BASE (core URL), NEXUS_ROOT_TOKEN, PORT (default 3900).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = (process.env.NEXUS_BASE || 'http://127.0.0.1:18080').replace(/\/$/, '');
const TOKEN = process.env.NEXUS_ROOT_TOKEN;
const PORT = Number(process.env.PORT || 3900);
const BIND = process.env.DASH_BIND || '127.0.0.1'; // 0.0.0.0 inside a container; the host port stays loopback-published
const INDEX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.html');

if (!TOKEN) { console.error('NEXUS_ROOT_TOKEN is required'); process.exit(1); }

export function createDashboard() {
  return http.createServer(async (req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(INDEX));
    }
    if (req.url === '/api/health') {
      const r = await fetch(BASE + '/v1/health');
      res.writeHead(r.status, { 'content-type': 'application/json' });
      return res.end(await r.text());
    }
    if (req.url === '/api/tasks') {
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
