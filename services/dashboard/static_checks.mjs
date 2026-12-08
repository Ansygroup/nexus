#!/usr/bin/env node
// Static checks for the dashboard's user routes (ADR-054, #245 stage 2, main's check 4).
//
// The rule: a route that serves a signed-in person must act with THAT person's credential. The shared
// NEXUS_DASHBOARD_TOKEN (a cross-org admin token with the `read` scope) and the shared org token must not
// appear on a user route, because a shared credential behind a login form is the same open door with a
// nicer handle: the login only decides who may walk through it, never what they can see.
//
// This is a static check on purpose. A runtime check proves one request; this proves the whole file.
// It scans the request handlers in server.mjs, tracks which route each line belongs to, and fails on the
// first shared-credential use inside one. /api/health is the only route that may touch nothing at all.
//
// Usage: node services/dashboard/static_checks.mjs [path-to-server.mjs]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = process.argv[2] || path.join(here, 'server.mjs');
const src = fs.readFileSync(target, 'utf8').split('\n');

// Route guards in this file look like: if (url === '/api/tasks') { ... }  |  if (pathname === '/job') { ... }
// and one regex route: const pm = url.match(/^\/api\/projects\/(...)$/);
const ROUTE = /^\s*(?:if\s*\(\s*(?:url|pathname)\s*===\s*'([^']+)'|const pm = url\.match)/;
// `\bTOKEN\b` does not match JOBS_TOKEN (underscore is a word character), which is the job surface's own
// credential and not what this check is about.
const SHARED = [/\bTOKEN\b/, /\borgToken\(\)/];

let route = '(startup)';
let routes = 0;
const failures = [];
src.forEach((line, i) => {
  const m = line.match(ROUTE);
  if (m) { route = m[1] || 'POST/GET /api/projects/:id'; routes += 1; }
  if (route === '(startup)') return; // module-level env reads and the required-env guards are not routes
  for (const re of SHARED) {
    if (re.test(line)) failures.push({ line: i + 1, route, text: line.trim() });
  }
});

// A scan that found no routes is green for the wrong reason, so it is a failure, not a pass.
if (routes < 8) {
  console.log(`FAIL [DASH-S0] the scan found ${routes} routes in ${path.basename(target)}: too few to trust a pass`);
  process.exit(1);
}
if (failures.length) {
  for (const f of failures) console.log(`FAIL [DASH-S1] ${target}:${f.line} route ${f.route} uses a shared credential: ${f.text}`);
  console.log(`RESULT 0/1 static checks passed, ${failures.length} shared-credential use(s) on ${routes} routes`);
  process.exit(1);
}
console.log(`PASS [DASH-S1] no shared credential on any of the ${routes} user routes`);
console.log('RESULT 1/1 static checks passed');
