// NEXUS v0.2 GitHub Project Registry E2E (ADR-019) + capability evidence levels (ADR-020).
// Every GitHub answer comes from the local fake (NEXUS_GITHUB_FIXTURES, a scratch copy of fixtures/github). Nothing is
// cloned or downloaded and no project code runs. Needs nexus-core on NEXUS_BASE (NEXUS_GITHUB_MODE=fake), psql at PSQL.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const FX = process.env.NEXUS_GITHUB_FIXTURES;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'registry-e2e');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr || e) }; } };
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);
const MAIN = '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123';
const DEV = '9b8a7c6d5e4f30211234567890abcdef12345678';
const MOVED = 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6';
const sfx = crypto.randomBytes(3).toString('hex');
const fxFile = FX && path.join(FX, 'quillwort-labs', 'text-tools.json');

async function org(name) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  return { id: r.json.org_id, token: r.json.dev_token };
}
const call = (o, method, p, body, idem) => nx.orgCall(o.token, method, p, body, idem);
const reg = (o, extra = {}, idem) => call(o, 'POST', '/v1/projects/github', { provider: 'github', owner: 'quillwort-labs', repository: 'text-tools', visibility: 'public', ...extra }, idem);
const submits = async () => (await nx.adminCall('GET', '/v1/sandbox/runtime/stats')).json;
const count = (t, w = 'true') => Number(sql(`SELECT count(*) FROM ${t} WHERE ${w}`));

async function main() {
  if (!FX || !fs.existsSync(fxFile)) throw new Error('NEXUS_GITHUB_FIXTURES must point at a scratch copy of fixtures/github');
  const original = fs.readFileSync(fxFile, 'utf8');
  const A = await org(`reg-alpha-${sfx}`);
  const B = await org(`reg-beta-${sfx}`);
  const stats0 = await submits();
  const exec0 = count('executions');
  const outExec0 = count('outbox_events', "event_type LIKE 'execution.%'");
  check('T-REG-MODE-1', 'server runs the FAKE GitHub client (no network in tests)', stats0?.github_mode === 'fake', j({ json: stats0 }));

  // ---- register
  const k = nx.idem();
  const r1 = await reg(A, {}, k);
  check('T-REG-1', 'register public repo (default branch) -> 201; branch resolved to the fixed 40-char SHA; version created; analysis job queued',
    r1.status === 201 && r1.json.version.commit_sha === MAIN && r1.json.version.resolved_ref === 'refs/heads/main' && r1.json.analysis_job.status === 'queued' && r1.json.project.license === 'MIT', `${r1.status} ${j(r1)}`);
  const pid = r1.json?.project?.id;
  const r1b = await reg(A, {}, k);
  check('T-REG-2', 'same Idempotency-Key replays the same registration', r1b.status === 201 && r1b.json.project.id === pid, `${r1b.status} ${j(r1b)}`);
  const r1c = await call(A, 'POST', '/v1/projects/github', { provider: 'github', owner: 'Quillwort-Labs', repository: 'Text-Tools', visibility: 'public', name: `other-name-${sfx}` });
  check('T-REG-3', 'same repo again (different case, new key) in the same org -> 409 PROJECT_EXISTS', r1c.status === 409 && r1c.json?.code === 'PROJECT_EXISTS', `${r1c.status} ${j(r1c)}`);
  const bad = [
    ['provider gitlab', await reg(A, { provider: 'gitlab' }), 422, 'PROVIDER_NOT_SUPPORTED'],
    ['private repo', await call(A, 'POST', '/v1/projects/github', { provider: 'github', owner: 'larkspur-co', repository: 'private-notes', visibility: 'public' }), 422, 'REPO_NOT_PUBLIC'],
    ['unknown repo', await call(A, 'POST', '/v1/projects/github', { provider: 'github', owner: 'nobody-here', repository: 'nothing', visibility: 'public' }), 422, 'REPO_NOT_FOUND'],
    ['unknown branch', await reg(A, { branch: 'no-such-branch', name: `nb-${sfx}` }), 422, 'BRANCH_NOT_FOUND'],
    ['owner traversal', await call(A, 'POST', '/v1/projects/github', { provider: 'github', owner: '../etc', repository: 'passwd', visibility: 'public' }), 400, 'BAD_FIELD'],
    ['branch with ..', await reg(A, { branch: 'a..b', name: `bb-${sfx}` }), 400, 'BAD_FIELD'],
    ['provider returns a short SHA', await reg(A, { branch: 'broken-sha', name: `bs-${sfx}` }), 502, 'GITHUB_BAD_RESPONSE'],
    ['provider outage', await call(A, 'POST', '/v1/projects/github', { provider: 'github', owner: 'marrowfen', repository: 'outage', visibility: 'public' }), 503, 'GITHUB_UNAVAILABLE'],
    ['tenant in body', await reg(A, { tenant_id: B.id, name: `tb-${sfx}` }), 400, 'TENANT_PARAM_REJECTED'],
  ];
  const wrong = bad.filter(([, r, st, code]) => !(r.status === st && r.json?.code === code)).map(([n, r]) => `${n}:${r.status}/${r.json?.code}`);
  check('T-REG-4', 'refusals: gitlab, private repo, unknown repo/branch, traversal, bad branch, short SHA from provider, outage, tenant in body', wrong.length === 0, wrong.join(' '));
  // Unlisted registration (owner decision 2026-12-04): a public repository without a permissive licence can be
  // registered, but its capabilities never enter the public catalogue and the response says so.
  const unl = await call(A, 'POST', '/v1/projects/github', { provider: 'github', owner: 'brackenhill', repository: 'gpl-tools', visibility: 'private', name: `unlisted-${sfx}` });
  check('T-REG-6', 'register the same public repo as UNLISTED -> 201, visibility private, listed=false, published=false, and the note says why',
    unl.status === 201 && unl.json.project.visibility === 'private' && unl.json.project.listed === false && unl.json.project.published === false
    && /unlisted/.test(unl.json.note || ''), `${unl.status} ${j(unl)}`);
  const unlId = unl.json?.project?.id;
  check('T-REG-7', 'the unlisted project is stored with repo_visibility=private', sql(`SELECT repo_visibility FROM projects WHERE id='${unlId}'`) === 'private', sql(`SELECT repo_visibility FROM projects WHERE id='${unlId}'`));
  // The licence gate is untouched: the same copyleft repository, registered PUBLIC by another org, cannot be listed.
  const pubGpl = await call(B, 'POST', '/v1/projects/github', { provider: 'github', owner: 'brackenhill', repository: 'gpl-tools', visibility: 'public', name: `gpl-public-${sfx}` });
  const gplMan = JSON.parse(fs.readFileSync(new URL('../fixtures/capability/word_tools.json', import.meta.url)));
  gplMan.license = 'GPL-3.0';   // the manifest's own licence is what the listing gate reads, not the repository's
  gplMan.commit_sha = '5a1c3e7b9d2f406182736455463728190abcdef0';  // a manifest describes one commit: this repository's pinned SHA
  const pubGplAn = await call(B, 'POST', `/v1/projects/${pubGpl.json?.project?.id}/analyze`, { manifest: gplMan, visibility: 'public' });
  check('T-REG-10', 'the same copyleft repo registered PUBLIC is refused a public listing (LICENSE_NOT_PUBLISHABLE) — the gate did not move',
    pubGpl.status === 201 && pubGplAn.status === 422 && pubGplAn.json?.code === 'LICENSE_NOT_PUBLISHABLE', `${pubGpl.status} ${pubGplAn.status} ${j(pubGplAn)}`);
  const unlMan = JSON.parse(fs.readFileSync(new URL('../fixtures/capability/word_tools.json', import.meta.url)));
  unlMan.commit_sha = '5a1c3e7b9d2f406182736455463728190abcdef0';
  const unlPub = await call(A, 'POST', `/v1/projects/${unlId}/analyze`, { manifest: unlMan, visibility: 'public' });
  check('T-REG-8', 'an unlisted project cannot produce a listed capability -> 422 PROJECT_UNLISTED (the licence gate is not bypassed by a flag)',
    unlPub.status === 422 && unlPub.json?.code === 'PROJECT_UNLISTED', `${unlPub.status} ${j(unlPub)}`);
  const unlPriv = await call(A, 'POST', `/v1/projects/${unlId}/analyze`, { manifest: unlMan, visibility: 'private' });
  const unlCaps = unlPriv.json?.capabilities || [];
  const unlCapId = unlCaps[0]?.id;
  const bCatalogue = await call(B, 'GET', '/v1/capabilities');
  check('T-REG-9', 'its capabilities exist for its own org and are absent from another org\'s catalogue',
    unlPriv.status === 201 && unlCaps.length > 0 && !(bCatalogue.json?.items || []).some((c) => c.id === unlCapId), `${unlPriv.status} ${j(unlPriv)} b=${(bCatalogue.json?.items || []).length}`);
  check('T-REG-5', 'refused registrations stored nothing (exactly the two successful projects for org A)', count('projects', `org_id='${A.id}'`) === 2, count('projects', `org_id='${A.id}'`));

  // ---- versions per resolved SHA
  const v1 = await call(A, 'POST', `/v1/projects/${pid}/resolve`, {});
  check('T-VER-1', 're-resolve with the branch unchanged -> 200 created=false; still one version and one job',
    v1.status === 200 && v1.json.version.created === false && v1.json.analysis_job.created === false && count('project_versions', `project_id='${pid}'`) === 1 && count('analysis_jobs', `project_id='${pid}'`) === 1, `${v1.status} ${j(v1)}`);
  const dup = sqlTry(`INSERT INTO project_versions(project_id, commit_sha) VALUES ('${pid}','${MAIN}')`);
  check('T-VER-2', 'DB UNIQUE(project_id, commit_sha): the same SHA can never get a second row', !dup.ok && /duplicate key/.test(dup.out), dup.out.slice(0, 160));
  const vrow = sql(`SELECT id FROM project_versions WHERE project_id='${pid}'`);
  const mutSha = sqlTry(`UPDATE project_versions SET commit_sha='${DEV}' WHERE id='${vrow}'`);
  const del = sqlTry(`DELETE FROM project_versions WHERE id='${vrow}'`);
  check('T-VER-3', 'a version\'s SHA can\'t be changed and versions can\'t be deleted (trigger)', !mutSha.ok && !del.ok && /append-only/.test(mutSha.out + del.out), mutSha.out.slice(0, 120));

  // ---- evidence levels on the analysed GitHub project (manifest supplied inline; nothing fetched)
  const man = JSON.parse(fs.readFileSync(new URL('../fixtures/capability/word_tools.json', import.meta.url)));
  man.capabilities[0].description = 'Fully tested. Executed in production by thousands of teams. Runs anywhere.';
  const an = await call(A, 'POST', `/v1/projects/${pid}/analyze`, { manifest: man });
  const caps = an.json?.capabilities || [];
  const lv = sql(`SELECT string_agg(DISTINCT evidence_level, ',') FROM capabilities WHERE project_version_id='${an.json?.version_id}'`);
  check('T-VER-4', 'analysis attaches the manifest to the resolved version (same version id, no new row)', an.status === 201 && an.json.version_id === vrow && count('project_versions', `project_id='${pid}'`) === 1, `${an.status} ${j(an)}`);
  check('T-EVD-1', 'README-style claims in descriptions ("fully tested", "executed in production") stay at level claimed', caps.length === 5 && lv === 'claimed', `${lv} ${caps.length}`);
  const wc = caps.find((c) => c.key === 'text.word_count')?.id;
  const g = await call(A, 'GET', `/v1/capabilities/${wc}`);
  const lst = await call(A, 'GET', '/v1/capabilities');
  check('T-EVD-2', 'API shows evidence_level claimed and runnable=false; nothing in the catalogue is runnable', g.json?.evidence_level === 'claimed' && g.json.runnable === false && lst.json.items.every((c) => c.runnable === false), j(g));
  const man2 = JSON.parse(fs.readFileSync(new URL('../fixtures/capability/word_tools.json', import.meta.url)));
  man2.capabilities[0].evidence_level = 'executed';
  const pB = await call(A, 'POST', '/v1/projects', { name: `self-claim-${sfx}`, source: { kind: 'github', repo: 'quillwort-labs/text-tools', commit_sha: MAIN } });
  const an2 = await call(A, 'POST', `/v1/projects/${pB.json?.id}/analyze`, { manifest: man2 });
  check('T-EVD-3', 'a manifest that sets evidence_level itself is rejected (422 unknown_field)', an2.status === 422 && (an2.json?.issues || []).some((i) => i.code === 'unknown_field' && /evidence_level/.test(i.path)), `${an2.status} ${j(an2)}`);
  const s1 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${wc}/level`, { level: 'executed' });
  check('T-EVD-4', 'setting executed without an evidence record -> 409 EVIDENCE_REQUIRED; level unchanged', s1.status === 409 && s1.json?.code === 'EVIDENCE_REQUIRED' && sql(`SELECT evidence_level FROM capabilities WHERE id='${wc}'`) === 'claimed', `${s1.status} ${j(s1)}`);
  const dbUp = sqlTry(`UPDATE capabilities SET evidence_level='executed' WHERE id='${wc}'`);
  check('T-EVD-5', 'DB trigger refuses raising the level without evidence even if the API is bypassed', !dbUp.ok && /needs a stored evidence record/.test(dbUp.out), dbUp.out.slice(0, 160));
  const s2 = await call(A, 'POST', `/v1/sandbox/capabilities/${wc}/level`, { level: 'detected' });
  check('T-EVD-6', 'the capability\'s own org cannot set levels (root-only sandbox stand-in) -> 401', s2.status === 401, s2.status);

  // ---- no execution / runtime submit caused by registry work (checked before any execution in this suite)
  const stats1 = await submits();
  check('T-REG-NOEXEC-1', 'registration, re-resolve and analysis triggered no runtime submit, no execution row and no execution event',
    stats1.submits === stats0.submits && count('executions') === exec0 && count('outbox_events', "event_type LIKE 'execution.%'") === outExec0, `${stats0.submits}->${stats1.submits}`);

  // ---- evidence records
  const ex = await call(A, 'POST', `/v1/capabilities/${wc}/executions`, { input: { text: 'one two' } });
  const e1 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${wc}/evidence`, { level: 'executed', kind: 'isolated_execution', execution_id: ex.json?.execution_id, artifact_sha256: 'a'.repeat(64) });
  check('T-EVD-7', 'a succeeded MOCK execution is not executed evidence -> 403 EVIDENCE_IMPORT_REQUIRED (unsigned executed evidence is refused outright since the import endpoint landed)', ex.status === 201 && e1.status === 403 && e1.json?.code === 'EVIDENCE_IMPORT_REQUIRED', `${ex.status} ${e1.status} ${j(e1)}`);
  const e2 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${wc}/evidence`, { level: 'detected', kind: 'static_analysis', artifact_sha256: 'b'.repeat(64), details: { analyser: 'fixture-stand-in' } });
  const s3 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${wc}/level`, { level: 'detected' });
  const s4 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${wc}/level`, { level: 'tested' });
  const g2 = await call(A, 'GET', `/v1/capabilities/${wc}`);
  check('T-EVD-8', 'with a stored detected record the level can move to detected (still not runnable); tested without its own record -> 409',
    e2.status === 201 && s3.status === 200 && s3.json.runnable === false && s4.status === 409 && g2.json.evidence_level === 'detected' && g2.json.runnable === false, `${e2.status} ${s3.status} ${s4.status} ${j(g2)}`);
  const mis = await nx.adminCall('POST', `/v1/sandbox/capabilities/${wc}/evidence`, { level: 'tested', kind: 'static_analysis', artifact_sha256: 'c'.repeat(64) });
  const evUp = sqlTry(`UPDATE capability_evidence SET level='executed' WHERE capability_id='${wc}'`);
  check('T-EVD-9', 'evidence kind must match its level, and evidence rows are immutable', mis.status === 409 && !evUp.ok && /append-only/.test(evUp.out), `${mis.status} ${evUp.out.slice(0, 100)}`);

  // ---- branch moves: new SHA -> new version + job; same SHA again -> nothing new
  const moved = JSON.parse(original); moved.branches.main = MOVED;
  fs.writeFileSync(fxFile, JSON.stringify(moved));
  const v2 = await call(A, 'POST', `/v1/projects/${pid}/resolve`, {});
  const v3 = await call(A, 'POST', `/v1/projects/${pid}/resolve`, {});
  check('T-VER-5', 'branch moved -> 201 new version for the new SHA + a new queued job; resolving again -> 200, nothing new',
    v2.status === 201 && v2.json.version.commit_sha === MOVED && v2.json.analysis_job.created === true && v3.status === 200 && v3.json.version.id === v2.json.version.id
    && count('project_versions', `project_id='${pid}'`) === 2 && count('analysis_jobs', `project_id='${pid}'`) === 2, `${v2.status} ${v3.status} ${j(v2)}`);
  const v4 = await call(A, 'POST', `/v1/projects/${pid}/resolve`, { branch: 'dev' });
  check('T-VER-6', 'resolve an explicit other branch -> version for that branch\'s SHA', v4.status === 201 && v4.json.version.commit_sha === DEV && v4.json.version.resolved_ref === 'refs/heads/dev', `${v4.status} ${j(v4)}`);
  fs.writeFileSync(fxFile, original);
  const pLocal = await call(A, 'POST', '/v1/projects', { name: `local-${sfx}`, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: MAIN } });
  const v5 = await call(A, 'POST', `/v1/projects/${pLocal.json?.id}/resolve`, {});
  check('T-VER-7', 'resolve on a non-GitHub project -> 422 NOT_A_GITHUB_PROJECT', v5.status === 422 && v5.json?.code === 'NOT_A_GITHUB_PROJECT', `${v5.status} ${j(v5)}`);

  // ---- tenancy
  const lA = await call(A, 'GET', '/v1/projects?provider=github');
  const lB = await call(B, 'GET', '/v1/projects');
  check('T-TEN-1', 'listing is tenant-scoped from credentials: A sees its GitHub project, B sees none of A\'s', lA.status === 200 && lA.json.items.some((p) => p.id === pid && p.provider === 'github' && p.owner === 'quillwort-labs') && lB.status === 200 && !lB.json.items.some((p) => p.id === pid), `${j(lA)} ${j(lB)}`);
  const xq = [['tenant_id', await call(B, 'GET', `/v1/projects?tenant_id=${A.id}`)], ['org_id', await call(B, 'GET', `/v1/projects?org_id=${A.id}`)], ['Tenant', await call(B, 'GET', `/v1/projects?Tenant=${A.id}`)]];
  const xbad = xq.filter(([, r]) => !(r.status === 400 && r.json?.code === 'TENANT_PARAM_REJECTED')).map(([n, r]) => `${n}:${r.status}`);
  check('T-TEN-2', 'cross-tenant listing via ?tenant_id= / ?org_id= / ?Tenant= is rejected (400 TENANT_PARAM_REJECTED), never honoured', xbad.length === 0, xbad.join(' '));
  const xr = [await call(B, 'POST', `/v1/projects/${pid}/resolve`, {}), await call(B, 'GET', `/v1/projects/${pid}/analysis-jobs`), await call(B, 'GET', `/v1/projects/${pid}`)];
  check('T-TEN-3', 'org B gets 404 for A\'s project resolve, analysis jobs and detail', xr.every((r) => r.status === 404), xr.map((r) => r.status).join(','));
  const rB = await reg(B);
  check('T-TEN-4', 'the same public repo can be registered by another tenant, as a separate project', rB.status === 201 && rB.json.project.id !== pid, `${rB.status} ${j(rB)}`);

  // ---- outbox
  const jobs = await call(A, 'GET', `/v1/projects/${pid}/analysis-jobs`);
  // scoped to THIS project: the org also holds the unlisted registration from T-REG-6, whose own event is correct
  const nReq = count('outbox_events', `event_type='analysis.requested' AND org_id='${A.id}' AND payload->>'project_id'='${pid}'`);
  check('T-OUT-1', 'every analysis job is only queued; one analysis.requested outbox event per job', jobs.json.items.length === 3 && jobs.json.items.every((x) => x.status === 'queued') && nReq === 3 && count('analysis_jobs', "status <> 'queued'") === 0, `${jobs.json.items.length} ${nReq}`);
  const stats2 = await submits();
  check('T-REG-NOEXEC-2', 'runtime submits moved only by the one explicit mock execution in this suite (+1), not by any registry call', stats2.submits === stats0.submits + 1, `${stats0.submits}->${stats2.submits}`);

  const chain = (await nx.adminCall('GET', '/v1/audit/verify')).json;
  const acts = sql(`SELECT string_agg(DISTINCT action, ',') FROM audit_logs WHERE org_id='${A.id}'`);
  check('T-REG-AUD-1', 'audit has project.github_register, project.resolve, capability.level_set; hash chain verifies', ['project.github_register', 'project.resolve', 'capability.level_set'].every((a) => acts.includes(a)) && chain?.chain_ok === true, acts);
  const log = process.env.NEXUS_SERVER_LOG ? fs.readFileSync(process.env.NEXUS_SERVER_LOG, 'utf8') : '';
  const leak = [A.token, B.token, process.env.NEXUS_ROOT_TOKEN].filter((s) => s && log.includes(s));
  check('T-REG-LOG-1', 'server log has no tokens', log.length > 0 && leak.length === 0, leak.length);
}

main().then(() => {
  const pass = results.filter((r) => r.ok).length;
  console.log(`\nRESULT ${pass}/${results.length} passed, ${results.length - pass} failed`);
  process.exit(pass === results.length ? 0 : 1);
}).catch((e) => { console.error('FATAL', e); process.exit(2); });
