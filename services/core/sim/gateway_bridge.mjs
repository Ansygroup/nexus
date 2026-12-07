// Gateway -> Rust/Postgres registry bridge test. Needs nexus-core on NEXUS_BASE with NEXUS_ROOT_TOKEN. No runtime is used (no execution).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto'; import http from 'node:http';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';
import { Gateway } from '../../gateway/gateway.mjs'; import { RustRegistry } from '../../gateway/rust_registry.mjs';
const nx = new Nexus(process.env.NEXUS_BASE || 'http://127.0.0.1:18080', process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'gateway-bridge');
let n = 0, f = 0; const check = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(d).slice(0, 500)}`); };
const man = (d) => JSON.parse(fs.readFileSync(new URL(`../../../capabilities/${d}/nexus.manifest.json`, import.meta.url), 'utf8'));
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const SHA1 = '1'.repeat(39) + 'a', SHA2 = '2'.repeat(39) + 'b';
const o = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: 'gw-bridge-' + crypto.randomBytes(3).toString('hex') });
const rr = new RustRegistry({ base: process.env.NEXUS_BASE || 'http://127.0.0.1:18080', orgToken: o.json.dev_token, rootToken: process.env.NEXUS_ROOT_TOKEN });
const gw = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gwb-')), runtime: null });
gw.register({ manifest: man('repo-analyze'), repo: 'Ansygroup/nexus', commitSha: SHA1 }); gw.register({ manifest: man('manifest-draft'), repo: 'Ansygroup/nexus', commitSha: SHA1 });
let r = await rr.sync(gw);
check('gateway manifests accepted by the Rust validator (1 project version, 2 capabilities)', r.length === 1 && r[0].ok && r[0].capabilities?.length === 2, JSON.stringify(r));
const items = await rr.list();
const a = items.find((c) => c.key === 'repo.analyze'), d = items.find((c) => c.key === 'manifest.draft');
check('both capabilities visible in the Rust catalogue at the pinned commit', a?.commit_sha === SHA1 && d?.commit_sha === SHA1);
check('schemas round-trip unchanged', canon(a?.input_schema) === canon(gw.describe('repo.analyze').input_schema) && canon(d?.output_schema) === canon(gw.describe('manifest.draft').output_schema), canon(a?.input_schema));
check('Rust does not call mirrored capabilities runnable (evidence level is its own)', a?.runnable === false && a?.evidence_level !== 'executed', JSON.stringify([a?.evidence_level, a?.runnable]));
r = await rr.sync(gw); check('re-sync of the same commit is idempotent (version immutable, no duplicate)', r[0].ok && r[0].already_synced && (await rr.list()).length === items.length, JSON.stringify(r));
gw.register({ manifest: man('repo-analyze'), repo: 'Ansygroup/nexus', commitSha: SHA2 });
r = await rr.sync(gw); const items2 = await rr.list();
check('new commit becomes a new version; old version keeps its commit', r.every((x) => x.ok) && items2.some((c) => c.key === 'repo.analyze' && c.commit_sha === SHA2) && items2.some((c) => c.key === 'repo.analyze' && c.commit_sha === SHA1), JSON.stringify(r));
const bad = man('repo-analyze'); bad.capabilities[0].permissions = { network: 'open', secrets: ['X'] };
const gw2 = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gwb2-')), runtime: null }); gw2.register({ manifest: bad, repo: 'Ansygroup/evil', commitSha: SHA1 });
r = await rr.sync(gw2); check('Rust refuses a manifest asking for open network + secrets (defence in depth beyond the gateway)', !r[0].ok && /POLICY|INVALID/.test(r[0].error || ''), JSON.stringify(r));
// ---- evidence push (gateway evidence here is a labeled FAKE runtime result; the real runs are in docs/evidence)
const A = items2.find((c) => c.key === 'repo.analyze' && c.commit_sha === SHA1);
const none = await rr.call('POST', `/v1/sandbox/capabilities/${A.id}/level`, { level: 'tested' }, true);
check('core refuses raising to tested without a stored evidence record', none.status === 409, none.text);
let pe = await rr.pushEvidence(gw); check('no passing contract test in gateway -> nothing pushed', pe.every((x) => !x.pushed), JSON.stringify(pe));
const cA = gw.describe('repo.analyze'); cA.commit_sha = SHA1;
// ADR-048: a passing contract test only becomes `tested` if its artifact is published where the core (and
// anyone else) can fetch and hash it. Refusal first: no public artifact, no proof.
cA.evidence.push({ type: 'contract_test', ok: true, execution_id: 'fake-exec-0', run_url: 'https://example.invalid/fake-run', pinned_commit_sha: SHA1, at: new Date().toISOString() });
pe = await rr.pushEvidence(gw);
const noArt = pe.find((x) => x.key === 'repo.analyze');
check('contract test with no public artifact -> refused, level stays claimed', noArt?.pushed === false && noArt?.evidence_status === 400 && /EVIDENCE_URL_REQUIRED/.test(noArt?.error || ''), JSON.stringify(pe));
cA.evidence.pop();
// Then the acceptance: a run page and the evidence record served publicly, both reachable without a credential.
const pub = http.createServer((req, res) => {
  if (req.url === '/run') { res.writeHead(200); res.end('contract test run'); return; }
  if (req.url === '/artifact') { const e = gw.describe('repo.analyze').evidence.slice(-1)[0]; res.writeHead(200); res.end(JSON.stringify(e)); return; }
  res.writeHead(404); res.end('no');
});
await new Promise((r) => pub.listen(0, '127.0.0.1', r));
const PUB = (p) => `http://127.0.0.1:${pub.address().port}${p}`;
cA.evidence.push({ type: 'contract_test', ok: true, execution_id: 'fake-exec-1', pinned_commit_sha: SHA1, at: new Date().toISOString(), run_url: PUB('/run'), artifact_url: PUB('/artifact') });
gw.describe('manifest.draft').commit_sha = SHA1;
pe = await rr.pushEvidence(gw); const pa = pe.find((x) => x.key === 'repo.analyze');
check('passing contract test pushed as tested evidence, core raised the level', pa?.pushed === true, JSON.stringify(pe));
const after = (await rr.list()).find((c) => c.id === A.id); check('core catalogue shows tested, still not runnable', after.evidence_level === 'tested' && after.runnable === false, JSON.stringify([after.evidence_level, after.runnable]));
pe = await rr.pushEvidence(gw); check('second push is a no-op (already at tested)', pe.find((x) => x.key === 'repo.analyze')?.pushed === false);
const ex = await rr.call('POST', `/v1/sandbox/capabilities/${A.id}/evidence`, { level: 'executed', kind: 'isolated_execution', execution_id: crypto.randomUUID(), artifact_sha256: 'a'.repeat(64) }, true);
check('core refuses executed evidence without its own isolated execution (no way to fake it from the gateway)', ex.status >= 400, ex.text);
pub.close();
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`); process.exit(f ? 1 : 0);
