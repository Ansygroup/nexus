// NEXUS capability-layer E2E (ADR-016..018): projects pinned to commit SHAs, static manifest analysis of LOCAL
// fixtures, capability catalogue, executions on the MOCK runtime only, routing fallback / safe failure, idempotency,
// cross-tenant isolation, push webhook signatures. No third-party code runs; no repository is fetched; no provider
// is called. Needs nexus-core on NEXUS_BASE, Postgres at NEXUS_DB_URL, psql at PSQL, NEXUS_GITHUB_WEBHOOK_SECRET.
// CAP_MODE=mock_disabled runs only the "runtime unavailable -> safe failure" checks against a server started with
// NEXUS_DISABLE_MOCK_RUNTIME=1. Prints PASS/FAIL per check and a RESULT line.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, money, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const SECRET = process.env.NEXUS_GITHUB_WEBHOOK_SECRET || '';
const MODE = process.env.CAP_MODE || 'full';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'capability-e2e');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr || e) }; } };
const SHA = '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123';
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
const sfx = crypto.randomBytes(3).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);

async function org(name) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  return { id: r.json.org_id, token: r.json.dev_token };
}
const call = (o, method, path, body, idem) => nx.orgCall(o.token, method, path, body, idem);
async function project(o, name, fixture, sha = SHA) {
  return call(o, 'POST', '/v1/projects', { name, source: { kind: 'local_fixture', fixture, commit_sha: sha } });
}
const capByKey = (analysis, key) => analysis.json.capabilities.find((c) => c.key === key)?.id;

async function mockDisabled() {
  const A = await org(`cap-nomock-${sfx}`);
  const p = await project(A, `quillwort-${sfx}`, 'word_tools.json');
  const an = await call(A, 'POST', `/v1/projects/${p.json.id}/analyze`, {});
  const cap = capByKey(an, 'text.word_count');
  const before = Number(sql('SELECT count(*) FROM executions'));
  const r = await call(A, 'POST', `/v1/capabilities/${cap}/executions`, { input: { text: 'one two' } });
  check('T-CAP-UNAV-3', 'mock runtime switched off: compatible profile list is empty -> 503 RUNTIME_UNAVAILABLE, nothing run, no row',
    r.status === 503 && r.json?.code === 'RUNTIME_UNAVAILABLE' && Number(sql('SELECT count(*) FROM executions')) === before, `${r.status} ${j(r)}`);
  check('T-CAP-UNAV-4', 'the refusal names every candidate and the reason it was dropped', /mock-local/.test(r.json?.detail || '') && /availability/.test(r.json?.detail || ''), r.json?.detail);
}

async function full() {
  const A = await org(`cap-alpha-${sfx}`);
  const B = await org(`cap-beta-${sfx}`);

  // ---- auth
  const anon = await nx.raw('GET', '/v1/projects');
  check('T-CAP-AUTH-1', 'no token -> 401', anon.status === 401, anon.status);

  // ---- SHA pinning
  const bad = [['abc1234', 'short id'], ['main', 'branch name'], [SHA.toUpperCase(), 'uppercase hex'], [SHA + '0', '41 chars'], [SHA.slice(0, 39) + 'g', 'non-hex']];
  let allBad = true; let detail = '';
  for (const [s, why] of bad) {
    const r = await project(A, `bad-sha-${sfx}-${why.replace(/\W/g, '')}`, 'word_tools.json', s);
    if (!(r.status === 422 && r.json?.code === 'INVALID_COMMIT_SHA')) { allBad = false; detail += `${why}:${r.status} `; }
  }
  check('T-CAP-SHA-1', 'register with short id / branch / uppercase / 41 chars / non-hex SHA -> 422 INVALID_COMMIT_SHA', allBad, detail);
  check('T-CAP-SHA-2', 'no project rows were created for the rejected SHAs', sql(`SELECT count(*) FROM projects WHERE name LIKE 'bad-sha-${sfx}%'`) === '0');
  const dbSha = sqlTry(`INSERT INTO projects(org_id,name,source_kind,fixture,commit_sha) VALUES ('${A.id}','db-bad-${sfx}','local_fixture','x.json','abc123')`);
  check('T-CAP-SHA-3', 'database CHECK rejects a non-40-hex commit_sha even if the API is bypassed', !dbSha.ok && /check/i.test(dbSha.out), dbSha.out.slice(0, 160));

  // ---- register + analyse a valid local fixture
  const idemP = nx.idem();
  const pA = await call(A, 'POST', '/v1/projects', { name: `quillwort-${sfx}`, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: SHA } }, idemP);
  const pA2 = await call(A, 'POST', '/v1/projects', { name: `quillwort-${sfx}`, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: SHA } }, idemP);
  check('T-CAP-PROJ-1', 'POST /projects -> 201 untrusted/registered; same Idempotency-Key replays the same project', pA.status === 201 && pA.json.trust_level === 'untrusted' && pA.json.status === 'registered' && pA2.json?.id === pA.json.id, `${pA.status} ${j(pA)} ${j(pA2)}`);
  const trav = await call(A, 'POST', '/v1/projects', { name: `trav-${sfx}`, source: { kind: 'local_fixture', fixture: '../../Cargo.toml', commit_sha: SHA } });
  check('T-CAP-PROJ-2', 'fixture path traversal refused (400 BAD_FIELD)', trav.status === 400 && trav.json?.code === 'BAD_FIELD', `${trav.status} ${j(trav)}`);
  const an = await call(A, 'POST', `/v1/projects/${pA.json.id}/analyze`, {});
  check('T-CAP-ANA-1', 'analyze (static manifest validation of a local fixture) -> 201, 5 capabilities, version pinned to the SHA',
    an.status === 201 && an.json.capabilities.length === 5 && an.json.commit_sha === SHA && /static manifest validation only/.test(an.json.analysis.method), `${an.status} ${j(an)}`);
  const pv = sql(`SELECT commit_sha||'|'||length(manifest_sha256) FROM project_versions WHERE id='${an.json.version_id}'`);
  check('T-CAP-ANA-2', 'project_versions row stores the 40-char SHA and a sha256 of the canonical manifest', pv === `${SHA}|64`, pv);
  const again = await call(A, 'POST', `/v1/projects/${pA.json.id}/analyze`, {});
  check('T-CAP-ANA-3', 're-analysing the same commit -> 409 VERSION_EXISTS (versions are immutable)', again.status === 409 && again.json?.code === 'VERSION_EXISTS', `${again.status} ${j(again)}`);
  const upd = sqlTry(`UPDATE project_versions SET manifest='{}' WHERE id='${an.json.version_id}'`);
  check('T-CAP-ANA-4', 'project_versions is append-only (UPDATE rejected by trigger)', !upd.ok && /append-only/.test(upd.out), upd.out.slice(0, 160));
  const capWC = capByKey(an, 'text.word_count');
  const updCap = sqlTry(`UPDATE capabilities SET input_schema='{}' WHERE id='${capWC}'`);
  check('T-CAP-ANA-5', 'a capability contract (schemas/permissions/policy/entrypoint) cannot be edited in place', !updCap.ok && /append-only/.test(updCap.out), updCap.out.slice(0, 160));
  const listP = await call(A, 'GET', '/v1/projects');
  check('T-CAP-PROJ-3', 'GET /projects lists the org\'s own projects with status analyzed', listP.status === 200 && listP.json.items.some((p) => p.id === pA.json.id && p.status === 'analyzed'), j(listP));
  const getP = await call(A, 'GET', `/v1/projects/${pA.json.id}`);
  check('T-CAP-PROJ-4', 'GET /projects/{id} shows the pinned version', getP.status === 200 && getP.json.versions.length === 1 && getP.json.versions[0].commit_sha === SHA, j(getP));

  // ---- invalid manifest / commit mismatch
  const pBad = await project(A, `mossgate-${sfx}`, 'invalid_manifest.json');
  const anBad = await call(A, 'POST', `/v1/projects/${pBad.json.id}/analyze`, {});
  const codes = (anBad.json?.issues || []).map((i) => i.code);
  check('T-CAP-MAN-1', 'invalid manifest -> 422 INVALID_MANIFEST listing each problem (version, key, runtime kind, handler, schema keyword, extra field)',
    anBad.status === 422 && anBad.json?.code === 'INVALID_MANIFEST' && ['bad_version', 'bad_key', 'bad_runtime_kind', 'unknown_handler', 'unsupported_schema_keyword', 'unknown_field'].every((c) => codes.includes(c)), `${anBad.status} ${codes}`);
  check('T-CAP-MAN-2', 'rejected manifest leaves no version or capability rows; project marked rejected',
    sql(`SELECT count(*) FROM project_versions WHERE project_id='${pBad.json.id}'`) === '0' && sql(`SELECT status FROM projects WHERE id='${pBad.json.id}'`) === 'rejected');
  const pMis = await project(A, `quillwort-mismatch-${sfx}`, 'word_tools.json');
  const anMis = await call(A, 'POST', `/v1/projects/${pMis.json.id}/analyze`, { commit_sha: OTHER_SHA });
  check('T-CAP-MAN-3', 'manifest commit_sha different from the analysed commit -> 422 commit_mismatch', anMis.status === 422 && (anMis.json?.issues || []).some((i) => i.code === 'commit_mismatch'), `${anMis.status} ${j(anMis)}`);

  // ---- trust policy
  const pSec = await project(A, `fernhollow-${sfx}`, 'wants_secrets.json');
  const anSec = await call(A, 'POST', `/v1/projects/${pSec.json.id}/analyze`, {});
  check('T-CAP-SEC-1', 'untrusted project asking for secrets -> 422 POLICY_SECRETS_DENIED, no capability created',
    anSec.status === 422 && anSec.json?.code === 'POLICY_SECRETS_DENIED' && sql(`SELECT count(*) FROM project_versions WHERE project_id='${pSec.json.id}'`) === '0', `${anSec.status} ${j(anSec)}`);
  const tr = await nx.adminCall('POST', `/v1/sandbox/projects/${pSec.json.id}/trust`);
  const anSec2 = await call(A, 'POST', `/v1/projects/${pSec.json.id}/analyze`, {});
  check('T-CAP-SEC-2', 'even after review, secrets are refused in this round (no secret store) -> 422 secrets_not_available',
    tr.status === 200 && anSec2.status === 422 && (anSec2.json?.issues || []).some((i) => i.code === 'secrets_not_available'), `${tr.status} ${anSec2.status} ${j(anSec2)}`);
  const pNet = await project(A, `brindle-${sfx}`, 'wants_open_network.json');
  const anNet = await call(A, 'POST', `/v1/projects/${pNet.json.id}/analyze`, {});
  check('T-CAP-NET-1', 'untrusted project asking for open network -> 422 POLICY_NETWORK_DENIED', anNet.status === 422 && anNet.json?.code === 'POLICY_NETWORK_DENIED', `${anNet.status} ${j(anNet)}`);
  const trustA = await call(A, 'POST', `/v1/sandbox/projects/${pNet.json.id}/trust`);
  check('T-CAP-NET-2', 'an org token cannot mark its own project reviewed (root only) -> 401', trustA.status === 401, trustA.status);

  // ---- licence + source fetch
  const pGpl = await project(A, `tansy-${sfx}`, 'copyleft_tools.json');
  const anGplPub = await call(A, 'POST', `/v1/projects/${pGpl.json.id}/analyze`, { visibility: 'public' });
  check('T-CAP-LIC-1', 'copyleft (GPL-3.0-only) project cannot be listed publicly -> 422 LICENSE_NOT_PUBLISHABLE', anGplPub.status === 422 && anGplPub.json?.code === 'LICENSE_NOT_PUBLISHABLE', `${anGplPub.status} ${j(anGplPub)}`);
  const anGplPriv = await call(A, 'POST', `/v1/projects/${pGpl.json.id}/analyze`, { visibility: 'private' });
  check('T-CAP-LIC-2', 'same project analysed private -> 201 with a license_not_permissive warning', anGplPriv.status === 201 && anGplPriv.json.analysis.warnings.some((w) => w.code === 'license_not_permissive'), `${anGplPriv.status} ${j(anGplPriv)}`);
  const pGh = await call(A, 'POST', '/v1/projects', { name: `quillwort-gh-${sfx}`, source: { kind: 'github', repo: 'quillwort-labs/text-tools', commit_sha: SHA } });
  const anGh = await call(A, 'POST', `/v1/projects/${pGh.json.id}/analyze`, {});
  check('T-CAP-SRC-1', 'github source without an inline manifest -> 422 SOURCE_FETCH_DISABLED (nothing is cloned or fetched)', pGh.status === 201 && anGh.status === 422 && anGh.json?.code === 'SOURCE_FETCH_DISABLED', `${pGh.status} ${anGh.status} ${j(anGh)}`);
  const man = JSON.parse(fs.readFileSync(new URL('../fixtures/capability/word_tools.json', import.meta.url)));
  const anGh2 = await call(A, 'POST', `/v1/projects/${pGh.json.id}/analyze`, { manifest: man, visibility: 'public' });
  check('T-CAP-SRC-2', 'github source with a caller-supplied manifest -> 201, recorded as "supplied by the caller (not fetched)"', anGh2.status === 201 && /not fetched/.test(anGh2.json.analysis.source), `${anGh2.status} ${j(anGh2)}`);

  // ---- catalogue
  const lc = await call(A, 'GET', '/v1/capabilities?key=text.word_count');
  check('T-CAP-CAT-1', 'GET /capabilities?key= returns own + public active capabilities', lc.status === 200 && lc.json.items.length >= 2 && lc.json.items.every((c) => c.key === 'text.word_count'), j(lc));
  const gc = await call(A, 'GET', `/v1/capabilities/${capWC}`);
  check('T-CAP-CAT-2', 'GET /capabilities/{id} returns schemas, requirements, permissions, policy and the pinned SHA', gc.status === 200 && gc.json.commit_sha === SHA && gc.json.input_schema.required[0] === 'text' && gc.json.permissions.network === 'none', j(gc));

  // ---- executions on the mock runtime + fallback
  const ex = await call(A, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: 'one two three' } });
  const routing = ex.json?.routing;
  check('T-CAP-EXE-1', 'execution on the mock runtime -> 201 succeeded, output validated (words=3)', ex.status === 201 && ex.json.status === 'succeeded' && ex.json.result?.words === 3 && ex.json.runtime === 'mock', `${ex.status} ${j(ex)}`);
  check('T-CAP-UNAV-1', 'preferred runtime (container) not enabled -> compatible fallback to mock, fallback_used=true, container reason recorded',
    routing?.fallback_used === true && routing.candidates.some((c) => c.adapter === 'container' && c.stage === 'availability'), j({ json: routing }));
  const gx = await call(A, 'GET', `/v1/executions/${ex.json.execution_id}`);
  check('T-CAP-EXE-2', 'GET /executions/{id} returns the stored result', gx.status === 200 && gx.json.status === 'succeeded' && gx.json.result.words === 3, j(gx));
  const badIn = await call(A, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: '', extra: 1 } });
  check('T-CAP-EXE-3', 'input that violates input_schema -> 422 INPUT_SCHEMA_MISMATCH', badIn.status === 422 && badIn.json?.code === 'INPUT_SCHEMA_MISMATCH', `${badIn.status} ${j(badIn)}`);
  const capSha = capByKey(an, 'text.sha256');
  const exSha = await call(A, 'POST', `/v1/capabilities/${capSha}/executions`, { input: { text: 'abc' } });
  check('T-CAP-EXE-4', 'mock sha256 handler output is correct (sha256("abc"))', exSha.json?.result?.sha256 === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', j(exSha));
  const tooLong = await call(A, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: 'x' }, timeout_seconds: 61 });
  check('T-CAP-EXE-5', 'timeout above the capability policy -> 400 TIMEOUT_ABOVE_POLICY', tooLong.status === 400 && tooLong.json?.code === 'TIMEOUT_ABOVE_POLICY', `${tooLong.status} ${j(tooLong)}`);

  // ---- idempotency
  const k = nx.idem();
  const d1 = await call(A, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: 'same body' } }, k);
  const d2 = await call(A, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: 'same body' } }, k);
  check('T-CAP-DUP-1', 'same Idempotency-Key + same body -> same execution returned, exactly one row', d1.status === 201 && d2.status === 201 && d1.json.execution_id === d2.json.execution_id && sql(`SELECT count(*) FROM executions WHERE idempotency_key='${k}'`) === '1', `${d1.status}/${d2.status} ${d1.json?.execution_id} ${d2.json?.execution_id}`);
  const d3 = await call(A, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: 'different body' } }, k);
  check('T-CAP-DUP-2', 'same key + different body -> 409 IDEMPOTENCY_MISMATCH', d3.status === 409 && d3.json?.code === 'IDEMPOTENCY_MISMATCH', `${d3.status} ${j(d3)}`);
  const dupDb = sqlTry(`INSERT INTO executions(org_id,capability_id,idempotency_key,request_hash,input,timeout_seconds,status,estimated_cost_micro,routing) VALUES ('${A.id}','${capWC}','${k}','x','{}',10,'queued',0,'{}')`);
  check('T-CAP-DUP-3', 'database UNIQUE(org_id, idempotency_key) holds even if the API is bypassed', !dupDb.ok && /duplicate key/.test(dupDb.out), dupDb.out.slice(0, 160));
  const noKey = await nx.raw('POST', `/v1/capabilities/${capWC}/executions`, { body: JSON.stringify({ input: { text: 'x' } }), headers: { authorization: `Bearer ${A.token}` } });
  check('T-CAP-DUP-4', 'execution without Idempotency-Key -> 400', noKey.status === 400, `${noKey.status} ${noKey.text.slice(0, 120)}`);

  // ---- budget
  const nBefore = Number(sql('SELECT count(*) FROM executions'));
  const ob = await call(A, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: 'x' }, max_cost_micro: 100 });
  check('T-CAP-BUD-1', 'request budget below the cheapest compatible estimate (10/s x 60 s = 600) -> 403 BUDGET_EXCEEDED, nothing run', ob.status === 403 && ob.json?.code === 'BUDGET_EXCEEDED' && Number(sql('SELECT count(*) FROM executions')) === nBefore, `${ob.status} ${j(ob)}`);
  const C = await org(`cap-gamma-${sfx}`);
  const pol = await call(C, 'POST', '/v1/policies', { per_task_max: money(300), daily_max: money(1000), monthly_max: money(10000) });
  const pC = await project(C, `quillwort-${sfx}`, 'word_tools.json');
  const anC = await call(C, 'POST', `/v1/projects/${pC.json.id}/analyze`, {});
  const obC = await call(C, 'POST', `/v1/capabilities/${capByKey(anC, 'text.word_count')}/executions`, { input: { text: 'x' } });
  check('T-CAP-BUD-2', 'org-wide budget policy (per_task_max 300 micro) also caps executions -> 403 BUDGET_EXCEEDED', pol.status === 201 && obC.status === 403 && obC.json?.code === 'BUDGET_EXCEEDED', `${pol.status} ${obC.status} ${j(obC)}`);
  const okSmall = await call(A, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: 'x' }, timeout_seconds: 5, max_cost_micro: 100 });
  check('T-CAP-BUD-3', 'same budget with a 5 s timeout fits (estimate 50) -> 201', okSmall.status === 201 && okSmall.json.estimated_cost_micro === 50, `${okSmall.status} ${j(okSmall)}`);

  // ---- runtime unavailable -> safe failure
  const n2 = Number(sql('SELECT count(*) FROM executions'));
  const eu = await call(A, 'POST', `/v1/capabilities/${capByKey(an, 'text.uppercase_eu')}/executions`, { input: { text: 'hi' } });
  check('T-CAP-UNAV-2', 'region eu: mock is in the wrong region and container-eu is not enabled -> 503 RUNTIME_UNAVAILABLE, nothing run',
    eu.status === 503 && eu.json?.code === 'RUNTIME_UNAVAILABLE' && /region/.test(eu.json.detail) && Number(sql('SELECT count(*) FROM executions')) === n2, `${eu.status} ${j(eu)}`);
  const gpu = await call(A, 'POST', `/v1/capabilities/${capByKey(an, 'video.thumbnail')}/executions`, { input: { video_ref: 'clip-001' } });
  check('T-CAP-UNAV-5', 'GPU capability with a command entrypoint -> 503 (gpu runtime not enabled); the command is never run', gpu.status === 503 && gpu.json?.code === 'RUNTIME_UNAVAILABLE', `${gpu.status} ${j(gpu)}`);

  // ---- cancel
  const hold = await call(A, 'POST', `/v1/capabilities/${capByKey(an, 'text.hold')}/executions`, { input: {}, timeout_seconds: 60 });
  const gh = await call(A, 'GET', `/v1/executions/${hold.json?.execution_id}`);
  const cx = await call(A, 'POST', `/v1/executions/${hold.json?.execution_id}/cancel`, {});
  const cx2 = await call(A, 'POST', `/v1/executions/${hold.json?.execution_id}/cancel`, {});
  check('T-CAP-CAN-1', 'running execution -> cancel -> cancelled; second cancel -> 409 EXECUTION_FINISHED',
    hold.json?.status === 'running' && gh.json?.status === 'running' && cx.status === 200 && cx.json.status === 'cancelled' && cx2.status === 409 && cx2.json?.code === 'EXECUTION_FINISHED', `${hold.status}/${gh.json?.status}/${cx.status}/${cx2.status}`);
  const cxDone = await call(A, 'POST', `/v1/executions/${ex.json.execution_id}/cancel`, {});
  check('T-CAP-CAN-2', 'cancelling a succeeded execution -> 409 EXECUTION_FINISHED', cxDone.status === 409, `${cxDone.status} ${j(cxDone)}`);
  const back = sqlTry(`UPDATE executions SET status='running' WHERE id='${hold.json?.execution_id}'`);
  check('T-CAP-CAN-3', 'terminal execution states cannot move back (trigger)', !back.ok && /transition/.test(back.out), back.out.slice(0, 160));

  // ---- cross-tenant
  const xs = [
    ['GET project', await call(B, 'GET', `/v1/projects/${pA.json.id}`)],
    ['analyze project', await call(B, 'POST', `/v1/projects/${pA.json.id}/analyze`, {})],
    ['GET private capability', await call(B, 'GET', `/v1/capabilities/${capWC}`)],
    ['execute private capability', await call(B, 'POST', `/v1/capabilities/${capWC}/executions`, { input: { text: 'x' } })],
    ['GET execution', await call(B, 'GET', `/v1/executions/${ex.json.execution_id}`)],
    ['cancel execution', await call(B, 'POST', `/v1/executions/${hold.json?.execution_id}/cancel`, {})],
  ];
  const leaks = xs.filter(([, r]) => r.status !== 404).map(([n, r]) => `${n}:${r.status}`);
  check('T-CAP-XT-1', 'org B gets 404 for org A\'s project, analyze, private capability, execution, execute and cancel', leaks.length === 0, leaks.join(' '));
  const lB = await call(B, 'GET', '/v1/capabilities');
  const lpB = await call(B, 'GET', '/v1/projects');
  check('T-CAP-XT-2', 'org B\'s catalogue and project list contain nothing private from org A', lB.json.items.every((c) => c.visibility === 'public' || c.project.id !== pA.json.id) && !lB.json.items.some((c) => c.id === capWC) && lpB.json.items.length === 0, `${lB.json.items.length} ${lpB.json.items.length}`);
  const pubCap = capByKey(anGh2, 'text.word_count');
  const exB = await call(B, 'POST', `/v1/capabilities/${pubCap}/executions`, { input: { text: 'from beta' } });
  const exBbyA = await call(A, 'GET', `/v1/executions/${exB.json?.execution_id}`);
  check('T-CAP-XT-3', 'a PUBLIC capability is usable by org B; the execution belongs to B and A cannot read it', exB.status === 201 && exB.json.result.words === 2 && exBbyA.status === 404 && sql(`SELECT org_id FROM executions WHERE id='${exB.json.execution_id}'`) === B.id, `${exB.status} ${exBbyA.status}`);
  const kShared = nx.idem();
  const ka = await call(A, 'POST', `/v1/capabilities/${pubCap}/executions`, { input: { text: 'k' } }, kShared);
  const kb = await call(B, 'POST', `/v1/capabilities/${pubCap}/executions`, { input: { text: 'k' } }, kShared);
  check('T-CAP-XT-4', 'idempotency keys are per tenant: the same key in two orgs gives two separate executions', ka.status === 201 && kb.status === 201 && ka.json.execution_id !== kb.json.execution_id, `${ka.status} ${kb.status}`);

  // ---- webhook
  const body = JSON.stringify({ ref: 'refs/heads/main', after: OTHER_SHA, repository: { full_name: 'quillwort-labs/text-tools' } });
  const sign = (b, s = SECRET) => 'sha256=' + crypto.createHmac('sha256', s).update(b).digest('hex');
  const wNo = await nx.raw('POST', '/v1/webhooks/github', { body });
  const wBad = await nx.raw('POST', '/v1/webhooks/github', { body, headers: { 'x-hub-signature-256': sign(body, 'wrong-secret-wrong-secret') } });
  const wTamper = await nx.raw('POST', '/v1/webhooks/github', { body: body.replace('main', 'mainx'), headers: { 'x-hub-signature-256': sign(body) } });
  const ob0 = Number(sql(`SELECT count(*) FROM outbox_events WHERE event_type='project.push_received'`));
  check('T-CAP-WH-1', 'webhook with no / wrong-secret / tampered-body signature -> 401 WEBHOOK_SIGNATURE_INVALID, no outbox event',
    [wNo, wBad, wTamper].every((r) => r.status === 401 && r.json?.code === 'WEBHOOK_SIGNATURE_INVALID') && ob0 === 0, `${wNo.status}/${wBad.status}/${wTamper.status} outbox=${ob0}`);
  const wOk = await nx.raw('POST', '/v1/webhooks/github', { body, headers: { 'x-hub-signature-256': sign(body) } });
  const ob1 = Number(sql(`SELECT count(*) FROM outbox_events WHERE event_type='project.push_received'`));
  check('T-CAP-WH-2', 'correctly signed push -> 202, one outbox event per matching project, nothing analysed automatically',
    wOk.status === 202 && wOk.json.matched_projects === 1 && ob1 === 1 && sql(`SELECT count(*) FROM project_versions WHERE commit_sha='${OTHER_SHA}'`) === '0', `${wOk.status} ${j(wOk)} outbox=${ob1}`);

  // ---- outbox, audit, logs
  const kinds = sql(`SELECT string_agg(DISTINCT event_type, ',' ORDER BY event_type) FROM outbox_events WHERE org_id='${A.id}'`);
  check('T-CAP-OUT-1', 'outbox records project.registered, project.version_analyzed, execution.created, execution.cancelled', ['project.registered', 'project.version_analyzed', 'execution.created', 'execution.cancelled'].every((e) => kinds.includes(e)), kinds);
  const acts = sql(`SELECT string_agg(DISTINCT action, ',' ORDER BY action) FROM audit_logs WHERE org_id='${A.id}'`);
  const chain = (await nx.adminCall('GET', '/v1/audit/verify')).json;
  check('T-CAP-AUD-1', 'audit_logs (existing table, reused) has project/execution actions and the hash chain still verifies', ['project.register', 'project.analyzed', 'project.analyze_rejected', 'execution.create', 'execution.cancel'].every((a) => acts.includes(a)) && chain?.chain_ok === true, `${acts} ${JSON.stringify(chain)}`);
  const log = process.env.NEXUS_SERVER_LOG ? fs.readFileSync(process.env.NEXUS_SERVER_LOG, 'utf8') : '';
  const leak = [SECRET, A.token, B.token, process.env.NEXUS_ROOT_TOKEN, 'one two three'].filter((s) => s && log.includes(s));
  check('T-CAP-LOG-1', 'server log has no tokens, webhook secret or execution input', log.length > 0 && leak.length === 0, `leaks=${leak.length} bytes=${log.length}`);
}

(async () => {
  if (MODE === 'mock_disabled') await mockDisabled(); else await full();
  const pass = results.filter((r) => r.ok).length;
  console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
