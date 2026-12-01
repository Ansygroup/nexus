// Dashboard smoke test: boots the dashboard against a running core and asserts the page
// and the proxied task list actually work. Needs: nexus-core on NEXUS_BASE with NEXUS_ROOT_TOKEN.
import { createDashboard } from './server.mjs';

const PORT = 39713;
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };

const srv = createDashboard();
await new Promise((ok) => srv.listen(PORT, '127.0.0.1', ok));
try {
  const page = await fetch(`http://127.0.0.1:${PORT}/`);
  const html = await page.text();
  check('DASH-1', 'index page serves and renders the dashboard shell', page.status === 200 && html.includes('NEXUS ops dashboard') && html.includes('/api/tasks'), `status=${page.status}`);

  const h = await fetch(`http://127.0.0.1:${PORT}/api/health`);
  check('DASH-2', 'proxied core health is 200', h.status === 200, `status=${h.status}`);

  const t = await fetch(`http://127.0.0.1:${PORT}/api/tasks`);
  const body = await t.json();
  check('DASH-3', 'proxied task list: root auth works server-side, tasks array present with entries created by the earlier suites',
    t.status === 200 && Array.isArray(body.tasks) && body.tasks.length > 0 && Boolean(body.tasks[0].state) && Boolean(body.tasks[0].budget_max?.amount_micro), `status=${t.status} n=${body.tasks?.length}`);

  const states = new Set(body.tasks.map((x) => x.state));
  check('DASH-4', 'earlier suites left settled work visible (SETTLED present)', states.has('SETTLED'), [...states].join(','));
} catch (e) {
  check('DASH-FATAL', `smoke threw: ${e.message}`, false, e.stack?.slice(0, 300));
} finally {
  srv.close();
}

const pass = results.filter((r) => r.ok).length;
console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
process.exit(pass === results.length ? 0 : 1);
