// `tested` evidence has to be provable by anyone, not by us (decision 2026-12-07). An unsigned record is
// accepted only when its run_url and artifact_url are both fetchable without a credential and the artifact
// hashes to the recorded artifact_sha256. A local HTTP server stands in for the public pages, so every branch
// is proven without the internet: a 404 run, a 403 artifact, a hash mismatch, a missing URL, a non-public
// scheme, and the one acceptance. Needs nexus-core on NEXUS_BASE, Postgres at NEXUS_DB_URL, psql at PSQL.
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
await mintSuiteTokens(nx, 'tested-evidence');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr || e) }; } };
const SHA = '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123';
const sfx = crypto.randomBytes(3).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);

const ART_BODY = Buffer.from('nexus tested-evidence artifact\n');
const ART = crypto.createHash('sha256').update(ART_BODY).digest('hex');
const WRONG = crypto.createHash('sha256').update('a different artifact\n').digest('hex');

const server = http.createServer((req, res) => {
  if (req.url === '/run/ok') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>run</html>'); return; }
  if (req.url === '/run/missing') { res.writeHead(404); res.end('not found'); return; }
  if (req.url === '/artifact/ok') { res.writeHead(200); res.end(ART_BODY); return; }
  if (req.url === '/artifact/private') { res.writeHead(403); res.end('login required'); return; }
  res.writeHead(500); res.end('unexpected');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const U = (p) => `http://127.0.0.1:${server.address().port}${p}`;

async function org(name) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  return { id: r.json.org_id, token: r.json.dev_token };
}
const add = (id, body) => nx.adminCall('POST', `/v1/sandbox/capabilities/${id}/evidence`, body);

async function main() {
  const A = await org(`tested-${sfx}`);
  const p = await nx.orgCall(A.token, 'POST', '/v1/projects', { name: `quillwort-tested-${sfx}`, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: SHA } });
  if (p.status !== 201) throw new Error('project ' + j(p));
  const an = await nx.orgCall(A.token, 'POST', `/v1/projects/${p.json.id}/analyze`, {});
  const cap = an.json?.capabilities?.find((c) => c.key === 'text.word_count');
  if (an.status !== 201 || !cap) throw new Error('analyze ' + j(an));
  const base = { level: 'tested', kind: 'test_run', artifact_sha256: ART };
  const rows = () => sql(`SELECT count(*) FROM capability_evidence WHERE capability_id='${cap.id}'`);

  const noUrl = await add(cap.id, base);
  check('T-TESTED-1', 'tested with no run_url is refused (EVIDENCE_URL_REQUIRED)', noUrl.status === 400 && noUrl.json?.code === 'EVIDENCE_URL_REQUIRED', j(noUrl));
  const noArtUrl = await add(cap.id, { ...base, run_url: U('/run/ok') });
  check('T-TESTED-2', 'tested with no artifact_url is refused', noArtUrl.status === 400 && noArtUrl.json?.code === 'EVIDENCE_URL_REQUIRED', j(noArtUrl));
  const run404 = await add(cap.id, { ...base, run_url: U('/run/missing'), artifact_url: U('/artifact/ok') });
  check('T-TESTED-3', 'run_url that answers 404 is refused (EVIDENCE_RUN_UNREACHABLE)', run404.status === 422 && run404.json?.code === 'EVIDENCE_RUN_UNREACHABLE', j(run404));
  const art403 = await add(cap.id, { ...base, run_url: U('/run/ok'), artifact_url: U('/artifact/private') });
  check('T-TESTED-4', 'artifact_url behind a login wall (403) is refused (EVIDENCE_ARTIFACT_UNREACHABLE)', art403.status === 422 && art403.json?.code === 'EVIDENCE_ARTIFACT_UNREACHABLE', j(art403));
  const mism = await add(cap.id, { ...base, artifact_sha256: WRONG, run_url: U('/run/ok'), artifact_url: U('/artifact/ok') });
  check('T-TESTED-5', 'artifact that hashes to a different value is refused (EVIDENCE_HASH_MISMATCH)', mism.status === 409 && mism.json?.code === 'EVIDENCE_HASH_MISMATCH', j(mism));
  const notPublic = await add(cap.id, { ...base, run_url: 'http://example.com/run', artifact_url: U('/artifact/ok') });
  check('T-TESTED-6', 'a non-loopback http URL is refused: public means https', notPublic.status === 400 && notPublic.json?.code === 'EVIDENCE_URL_NOT_PUBLIC', j(notPublic));
  check('T-TESTED-7', 'not one of the six refusals wrote an evidence row', rows() === '0', rows());

  const ok = await add(cap.id, { ...base, run_url: U('/run/ok'), artifact_url: U('/artifact/ok') });
  check('T-TESTED-8', 'both URLs reachable and the artifact matches -> 201, verification in the answer',
    ok.status === 201 && ok.json?.verification?.verified_public === true && ok.json?.verification?.artifact_sha256 === ART, j(ok));
  const row = sql(`SELECT verified_artifact_sha256 || '|' || (verified_at IS NOT NULL)::text || '|' || run_url || '|' || artifact_url FROM capability_evidence WHERE capability_id='${cap.id}'`);
  check('T-TESTED-9', 'the row carries the verification result, not only the claim', row.startsWith(ART + '|true|') && row.includes('/run/ok') && row.includes('/artifact/ok'), row);

  const lvl = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/level`, { level: 'tested' });
  check('T-TESTED-10', 'the level rises to tested on that record', lvl.status === 200 && lvl.json?.evidence_level === 'tested', j(lvl));
  const g = await nx.orgCall(A.token, 'GET', `/v1/capabilities/${cap.id}`);
  check('T-TESTED-11', 'the catalogue reads tested', g.status === 200 && g.json?.evidence_level === 'tested', j(g));

  const ex = await add(cap.id, { level: 'executed', kind: 'isolated_execution', artifact_sha256: ART, run_url: U('/run/ok'), artifact_url: U('/artifact/ok') });
  check('T-TESTED-12', 'executed on the plain endpoint is still refused: signature only', ex.status === 403 && ex.json?.code === 'EVIDENCE_IMPORT_REQUIRED', j(ex));

  const hand = sqlTry(`INSERT INTO capability_evidence(capability_id, org_id, level, kind, artifact_sha256, details, recorded_by) SELECT '${cap.id}', org_id, 'tested', 'test_run', '${ART}', '{}'::jsonb, 'sandbox-root' FROM capabilities WHERE id='${cap.id}'`);
  check('T-TESTED-13', 'second guard: the database refuses a sandbox-root tested row with no public verification', !hand.ok && /capability_evidence_public_verification/.test(hand.out), hand.out);

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  server.close();
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error('FATAL', e); server.close(); process.exit(1); });
