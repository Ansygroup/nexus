// NEXUS container lifecycle (ADR-046) E2E: the routes exist only behind NEXUS_CONTAINER_LIFECYCLE, and behind the
// flag they create, reuse, stop, restart and reap a real row. The Docker daemon is replaced by sim/fake_docker.sh so
// this runs on a runner with no Docker, and so the test can prove what the core asked for: a second `create` would
// show up as a second container id, and a `stop` that never reached the client would leave the state file alone.
//
// CL_MODE=off runs the same suite against a core started WITHOUT the flag and asserts every route is absent (404).
// CL_MODE=on (default) needs the core started with NEXUS_CONTAINER_LIFECYCLE=1, NEXUS_CONTAINER_IMAGE set, and the
// fake docker on PATH.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const MODE = process.env.CL_MODE || 'on';
const FD_LOG = process.env.FAKE_DOCKER_LOG || '';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
await mintSuiteTokens(nx, 'container-lifecycle-e2e');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sfx = crypto.randomBytes(3).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);
// Without the fake daemon's log this suite cannot prove what the core asked for, and a -1 that flows into a
// comparison would read as "0 creates, looks fine". So a missing log is a configuration failure, said once, before
// any check runs.
const creates = () => (fs.existsSync(FD_LOG) ? fs.readFileSync(FD_LOG, 'utf8').split('\n').filter((l) => l.startsWith('create ')).length : 0);

async function org(name) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  return { id: r.json.org_id, token: r.json.dev_token };
}
const call = (o, method, path, body) => nx.orgCall(o.token, method, path, body);
async function project(o, name) {
  return call(o, 'POST', '/v1/projects', { name, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123' } });
}

if (MODE === 'off') {
  // The flag is off: the router was never built, so these are 404 like any unknown path - a caller cannot tell a
  // closed route from one that does not exist, which is the point of mounting behind the flag.
  const A = await org(`cl-off-${sfx}`);
  const p = await project(A, `cl-off-${sfx}`);
  const pid = p.json.id;
  const r1 = await call(A, 'GET', `/v1/projects/${pid}/container`);
  check('T-CL-OFF-1', 'flag off: GET /v1/projects/{id}/container is 404, the route does not exist', r1.status === 404, `${r1.status} ${j(r1)}`);
  const r2 = await call(A, 'POST', `/v1/projects/${pid}/container`, {});
  check('T-CL-OFF-2', 'flag off: POST /v1/projects/{id}/container is 404', r2.status === 404, `${r2.status} ${j(r2)}`);
  const r3 = await call(A, 'POST', '/v1/sandbox/containers/reap', {});
  check('T-CL-OFF-3', 'flag off: the reaper is 404', r3.status === 404, `${r3.status} ${j(r3)}`);
  // the claim is about THIS project: other rows may exist from an earlier run against the same database
  const mine = sql(`SELECT count(*) FROM project_containers WHERE project_id='${pid}'`);
  check('T-CL-OFF-4', 'flag off: no row was written for this project', mine === '0', mine);
} else {
  if (!FD_LOG) {
    console.log('FAIL [T-CL-CFG-1] FAKE_DOCKER_LOG must point at the fake daemon\'s log: without it the suite cannot prove how many containers were created');
    console.log('\nRESULT 0/1 passed, 1 failed');
    process.exit(2);
  }
  const A = await org(`cl-alpha-${sfx}`);
  const B = await org(`cl-beta-${sfx}`);
  const p = await project(A, `cl-alpha-${sfx}`);
  const pid = p.json.id;

  const anon = await nx.raw('GET', `/v1/projects/${pid}/container`);
  check('T-CL-AUTH-1', 'no token -> 401', anon.status === 401, anon.status);

  const before = creates();
  const open1 = await call(A, 'POST', `/v1/projects/${pid}/container`, {});
  const cid = open1.json?.container?.container_id;
  check('T-CL-OPEN-1', 'open creates and starts a container, 201, row state running', open1.status === 201 && open1.json.container.state === 'running' && !!cid, `${open1.status} ${j(open1)}`);
  check('T-CL-OPEN-2', 'the core called docker create exactly once', creates() === before + 1, `creates ${before} -> ${creates()}`);

  const open2 = await call(A, 'POST', `/v1/projects/${pid}/container`, {});
  check('T-CL-OPEN-3', 'opening again reuses the same container id and does not create a second one',
    open2.status === 200 && open2.json.reused === true && open2.json.container.container_id === cid && creates() === before + 1,
    `${open2.status} ${j(open2)} creates=${creates()}`);

  const got = await call(A, 'GET', `/v1/projects/${pid}/container`);
  check('T-CL-GET-1', 'GET reports the running container', got.status === 200 && got.json.container.container_id === cid && got.json.container.state === 'running', `${got.status} ${j(got)}`);

  const other = await call(B, 'GET', `/v1/projects/${pid}/container`);
  check('T-CL-ISO-1', 'another org cannot see it: 404, not 403', other.status === 404, `${other.status} ${j(other)}`);

  const stop = await call(A, 'POST', `/v1/projects/${pid}/container/stop`, {});
  check('T-CL-STOP-1', 'stop -> 200 and state stopped', stop.status === 200 && stop.json.container.state === 'stopped', `${stop.status} ${j(stop)}`);
  const stop2 = await call(A, 'POST', `/v1/projects/${pid}/container/stop`, {});
  check('T-CL-STOP-2', 'stopping a stopped container is refused by name (409 NOT_RUNNING), not reported as success', stop2.status === 409 && stop2.json?.code === 'NOT_RUNNING', `${stop2.status} ${j(stop2)}`);

  const start = await call(A, 'POST', `/v1/projects/${pid}/container/start`, {});
  check('T-CL-START-1', 'start brings the SAME container id back to running', start.status === 200 && start.json.container.state === 'running' && start.json.container.container_id === cid && creates() === before + 1, `${start.status} ${j(start)}`);

  // Idle: push last_used_at past the TTL, then reap. The reaper must stop it and keep the row.
  sql(`UPDATE project_containers SET last_used_at = now() - interval '1000 seconds' WHERE project_id = '${pid}'`);
  const reap = await call(A, 'POST', '/v1/sandbox/containers/reap', {});
  const stoppedIds = (reap.json?.stopped || []).map(String);
  check('T-CL-REAP-1', 'the reaper stops the idle container and names it', reap.status === 200 && stoppedIds.includes(pid), `${reap.status} ${j(reap)}`);
  check('T-CL-REAP-2', 'the row survives as stopped: the workspace is not thrown away', sql(`SELECT state FROM project_containers WHERE project_id='${pid}'`) === 'stopped', sql(`SELECT state FROM project_containers WHERE project_id='${pid}'`));
  const reap2 = await call(A, 'POST', '/v1/sandbox/containers/reap', {});
  check('T-CL-REAP-3', 'a second reap stops nothing (a stopped container is never due)', reap2.status === 200 && (reap2.json.stopped || []).length === 0, `${reap2.status} ${j(reap2)}`);

  // A fresh project with no container: GET says null rather than inventing a row.
  const p2 = await project(A, `cl-alpha2-${sfx}`);
  const none = await call(A, 'GET', `/v1/projects/${p2.json.id}/container`);
  check('T-CL-GET-2', 'a project with no container reports null', none.status === 200 && none.json.container === null, `${none.status} ${j(none)}`);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nRESULT ${passed}/${results.length} passed, ${results.length - passed} failed`);
process.exit(passed === results.length ? 0 : 1);
