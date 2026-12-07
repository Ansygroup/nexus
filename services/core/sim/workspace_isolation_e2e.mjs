// Workspace isolation: one project's workspace is not readable from another project's caller.
//
// ADR-046 measured AgentVerse's pieces and left one line open: "cross-project file access was not tested". This
// file closes the part that can be tested without a Docker host, against the real core and a real filesystem:
//
//   WS-1  the owner reads its own workspace: path <root>/<org>/<project>, real bytes on disk.
//   WS-2  another org's caller asking for that project's workspace is refused, and the refusal leaks nothing -
//         not the other org's id, not the other project's id, not the path, not the byte count.
//   WS-3  the destructive route is refused the same way, and the other project's file is still on disk with the
//         same bytes afterwards. A refusal that deleted the file would be worse than no refusal.
//   WS-4  the two trees are disjoint siblings: neither path is a prefix of the other, so no workspace can
//         contain another run's tree.
//   WS-5  no operator shortcut: the minted admin token and the raw root token are both refused here.
//
// Two independent guards keep one project out of another's tree, and both were proven load-bearing on 2026-12-07
// by removing them one at a time:
//   - the ownership check in owned_project: removed alone, WS-2 and WS-3 fail (status 200, the other project's id
//     in the body), but the path returned is <root>/<caller's org>/<other project>, which does not exist, so the
//     other tree is still not read;
//   - the path being built from the caller's org and never from the request: with the ownership check also
//     removed, the path follows the project's own org and WS-2 fails with the real tree and its byte count
//     (bytes=34) - that is the guard that protects the tree itself.
//
// What this does NOT prove, and says so in the output: that a process in one project cannot read another
// project's files at the kernel level. That needs a Docker host, which this sandbox is not (ADR-046).
//
// Needs: a running core at NEXUS_BASE with NEXUS_ROOT_TOKEN, and NEXUS_SANDBOX_WORKSPACES pointing at the same
// directory the core uses, so the test can plant a file and check it survives.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18082';
const ROOT = process.env.NEXUS_ROOT_TOKEN;
const ROOT_DIR = process.env.NEXUS_SANDBOX_WORKSPACES;
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const nx = new Nexus(BASE, ROOT);
const sha = () => crypto.randomBytes(20).toString('hex');

async function org(name, mint = 0) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  const o = { id: r.json.org_id, token: r.json.dev_token };
  if (mint) await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: mint });
  return o;
}
async function project(o, name) {
  const r = await nx.orgCall(o.token, 'POST', '/v1/projects', { name, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: sha() } });
  if (r.status !== 201) throw new Error('project ' + r.text);
  return r.json.id;
}
const ws = (o, id) => nx.orgCall(o.token, 'GET', `/v1/projects/${id}/workspace`);
const reset = (o, id) => nx.orgCall(o.token, 'POST', `/v1/projects/${id}/workspace/reset`, {});

async function main() {
  if (!ROOT_DIR) throw new Error('NEXUS_SANDBOX_WORKSPACES must be set to the directory the core uses');
  await mintSuiteTokens(nx, 'ws');
  console.log(`# workspace isolation ${new Date().toISOString()} | core ${BASE} | workspaces ${ROOT_DIR}`);

  const oA = await org('Iso A');
  const oB = await org('Iso B');
  const pA = await project(oA, 'iso-a');
  const pB = await project(oB, 'iso-b');

  // plant one file in each tree, exactly where the core looks
  const treeA = path.join(ROOT_DIR, oA.id, pA);
  const treeB = path.join(ROOT_DIR, oB.id, pB);
  fs.mkdirSync(treeA, { recursive: true }); fs.mkdirSync(treeB, { recursive: true });
  const ownBody = 'project A own file\n';
  const secretBody = 'PROJECT-B-SECRET-' + crypto.randomBytes(8).toString('hex') + '\n';
  fs.writeFileSync(path.join(treeA, 'own.txt'), ownBody);
  fs.writeFileSync(path.join(treeB, 'secret.txt'), secretBody);

  // WS-1
  const wA = await ws(oA, pA);
  check('WS-1', 'the owner reads its own workspace: the path is <root>/<org>/<project> and the byte count is the file on disk',
    wA.status === 200 && wA.json?.path === treeA && wA.json?.exists === true && wA.json?.bytes === Buffer.byteLength(ownBody),
    `status=${wA.status} ${JSON.stringify(wA.json)}`);

  // WS-2
  const crossRead = await ws(oA, pB);
  const leak = JSON.stringify(crossRead.json || '') + crossRead.text;
  check('WS-2', 'another org asking for that project\'s workspace is refused, and the refusal leaks no id, path or byte count',
    [403, 404].includes(crossRead.status) && !leak.includes(oB.id) && !leak.includes(pB) && !leak.includes(secretBody.trim()) && !leak.includes(treeB),
    `status=${crossRead.status} ${leak.slice(0, 300)}`);

  // WS-3
  const crossReset = await reset(oA, pB);
  const stillThere = fs.existsSync(path.join(treeB, 'secret.txt')) && fs.readFileSync(path.join(treeB, 'secret.txt'), 'utf8') === secretBody;
  check('WS-3', 'the destructive route is refused the same way, and the other project\'s file is still there with the same bytes',
    [403, 404].includes(crossReset.status) && stillThere, `status=${crossReset.status} stillThere=${stillThere}`);

  // WS-4
  const wB = await ws(oB, pB);
  const disjoint = !treeA.startsWith(treeB + path.sep) && !treeB.startsWith(treeA + path.sep) && treeA !== treeB;
  check('WS-4', 'the two trees are disjoint siblings: neither path is a prefix of the other, and B still reads its own workspace',
    wB.status === 200 && wB.json?.path === treeB && wB.json?.bytes === Buffer.byteLength(secretBody) && disjoint,
    `status=${wB.status} ${JSON.stringify(wB.json)} disjoint=${disjoint}`);

  // WS-5: no operator shortcut on an org-scoped route. Both the minted admin token and the raw root token are
  // probed, and neither may return the other org's workspace.
  const asAdmin = await nx.adminCall('GET', `/v1/projects/${pB}/workspace`);
  const asRootRaw = await fetch(`${BASE}/v1/projects/${pB}/workspace`, { headers: { Authorization: `Bearer ${ROOT}` } });
  const rootBody = await asRootRaw.text();
  const noBypass = (s, b) => [401, 403, 404].includes(s) || !(b || '').includes(treeB);
  check('WS-5', 'no operator shortcut: neither the minted admin token nor the raw root token returns a workspace belonging to another org',
    noBypass(asAdmin.status, JSON.stringify(asAdmin.json)) && noBypass(asRootRaw.status, rootBody),
    `admin=${asAdmin.status} root=${asRootRaw.status} rootBody=${rootBody.slice(0, 200)}`);
  console.log(`# note: admin token -> ${asAdmin.status}, raw root token -> ${asRootRaw.status} on GET /v1/projects/{id}/workspace`);

  console.log('# NOTE: this proves the API refuses and the trees are disjoint. It does not prove a process in one');
  console.log('#       project cannot read another project\'s files at the kernel level: that needs a Docker host.');
  fs.rmSync(treeA, { recursive: true, force: true }); fs.rmSync(treeB, { recursive: true, force: true });
  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e?.stack || e); process.exit(2); });
