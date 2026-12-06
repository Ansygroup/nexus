// repo.analyze to `executed` (path A, capability milestone): the REAL signed trusted-runner path end to end,
// against a live core, on the owner's own repository.
//
// The analyzer ran before this sim started (the workflow step): GitHub API reads only, no clone, no install, no
// project code executed. This sim registers the NEXUS repository at the pinned SHA, analyses it with the in-repo
// manifest, signs the run's evidence with the ephemeral per-run key and imports it: the capability must climb to
// `executed` and become runnable, with this run's URL attached. Negatives: a tampered signature and a wrong pin
// are both refused, so the climb cannot be forged.
//
// Env: NEXUS_BASE, NEXUS_ROOT_TOKEN, NEXUS_RUN_URL, NEXUS_RESULT_FILE, NEXUS_MANIFEST, NEXUS_RUNNER_PRIV_JWK,
//      PINNED_SHA (the commit this run checked out).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the script does not run on the root token.
await mintSuiteTokens(nx, 'repo-analyze-evidence');
const SHA = process.env.PINNED_SHA;
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
const RUN_URL = process.env.NEXUS_RUN_URL;
const privJwk = JSON.parse(process.env.NEXUS_RUNNER_PRIV_JWK);
let n = 0, f = 0;
const check = (name, ok, detail = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const j = (r) => (JSON.stringify(r?.json ?? r?.text ?? r ?? null) ?? 'null').slice(0, 300);
const canon = (v) => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x);
const sign = (msg) => crypto.sign(null, Buffer.from(canon(msg)), crypto.createPrivateKey({ key: privJwk, format: 'jwk' })).toString('base64url');

if (!SHA || SHA === OTHER_SHA) { console.error('PINNED_SHA is missing or is the negative-test value'); process.exit(1); }

const adapter = await nx.adminCall('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'github_actions' });
check('github_actions approved as an isolated adapter (audited root act)', adapter.status === 201, j(adapter));

const o = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `repo-analyze-${Date.now()}` });
if (o.status !== 201) { console.error('org create failed', o.status, o.text?.slice(0, 200)); process.exit(1); }
const org = { id: o.json.org_id, token: o.json.dev_token };

// The owner's own repository, at the exact commit this run checked out. Private registration: the repo's manifest
// says UNLICENSED, and only permissive licences may be listed publicly.
const p = await nx.orgCall(org.token, 'POST', '/v1/projects/github', { provider: 'github', visibility: 'private', owner: 'Ansygroup', repository: 'nexus', branch: SHA, name: 'nexus-pinned' });
check('the NEXUS repository is registered through the live GitHub API at this run\'s exact commit',
  p.status === 201 && p.json.version?.commit_sha === SHA, j(p));
check('it is registered UNLISTED (ADR-036): private, listed=false, published=false, and the note says so',
  p.json?.project?.visibility === 'private' && p.json.project.listed === false && p.json.project.published === false
  && /unlisted/.test(p.json.note || ''), j(p));
if (p.status !== 201) process.exit(1);

// The manifest in the repository is the capability's declaration; its commit_sha is set to the pin so it
// describes exactly the source this evidence is about.
const manifest = { ...JSON.parse(fs.readFileSync(process.env.NEXUS_MANIFEST, 'utf8')), commit_sha: SHA };
const an = await nx.orgCall(org.token, 'POST', `/v1/projects/${p.json.project_id ?? p.json.project?.id}/analyze`, { manifest });
const cap = an.json?.capabilities?.find((c) => c.key === 'repo.analyze');
check('analysis with the in-repo manifest yields repo.analyze', an.status === 201 && !!cap, j(an));
if (!cap) process.exit(1);

const before = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap.id}`);
check(`before evidence: level is ${before.json?.evidence_level}, NOT runnable (the ladder is never assumed)`,
  before.status === 200 && ['claimed', 'detected'].includes(before.json?.evidence_level) && before.json?.runnable === false, j(before));

// The report this run produced is the artifact the evidence is about.
const resFile = fs.readFileSync(process.env.NEXUS_RESULT_FILE);
const res = JSON.parse(resFile.toString());
const art = crypto.createHash('sha256').update(resFile).digest('hex');
check('the run\'s report is about the pinned commit and executed no project code',
  res.commit_sha === SHA && res.code_executed === false && Array.isArray(res.capability_kinds), JSON.stringify(res).slice(0, 300));

const envelope = {
  artifact_sha256: art, capability_id: cap.id, level: 'executed', pinned_commit_sha: SHA, run_url: RUN_URL,
  details: { repo: res.repo, commit_sha: res.commit_sha, capability_kinds: res.capability_kinds, wrapper_kind: res.wrapper_kind, code_executed: res.code_executed },
};

// Negative 1: a tampered signature is refused.
const bad = { ...envelope, signature: sign({ ...envelope, level: 'detected' }) };
const impBad = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/import`, bad);
check('a signature over different content is refused', impBad.status === 401, j(impBad));

// Negative 2: evidence pinned to a commit that is not this project's version is refused.
const wrongPin = { ...envelope, pinned_commit_sha: OTHER_SHA };
const impPin = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/import`, { ...wrongPin, signature: sign(wrongPin) });
check('evidence for a different pinned commit is refused', impPin.status === 409, j(impPin));

const imp = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/import`, { ...envelope, signature: sign(envelope) });
check('signed executed-evidence from the isolated run is accepted (201, execution row recorded)',
  imp.status === 201 && imp.json?.level === 'executed' && !!imp.json?.execution_id, j(imp));

const after = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap.id}`);
check('repo.analyze is now executed and runnable, evidence pinned to this commit and this run',
  after.status === 200 && after.json?.evidence_level === 'executed' && after.json?.runnable === true
  && after.json?.commit_sha === SHA, j(after));

console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
