// Evidence import E2E (ADR-020): the signed trusted-runner import endpoint and its refusals.
// Runs against a server started with NEXUS_EVIDENCE_IMPORT_KEYS='[<pub jwk>]'; the sim signs with the matching
// private JWK at $NEXUS_EVIDENCE_IMPORT_PRIV_JWK. MODE=disabled instead expects every import to be refused
// (server started without keys). Prints PASS/FAIL per check and a RESULT line.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'evidence-import');
const MODE = process.env.CAP_MODE || 'full';
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const SHA = '4f2c9a1e0b7d3c5a8e6f1029384756abcdef0123';
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
const sfx = crypto.randomBytes(3).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);
const ART = crypto.createHash('sha256').update('nexus-evidence-import-e2e').digest('hex');
const RUN_URL = 'https://github.com/Ansygroup/nexus/actions/runs/46647180750';

// Canonical JSON matching the Rust canon::canonical (serde_json: sorted keys, compact).
const canon = (v) => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x);
// JWS wire form by key type: Ed25519 signs directly; EC P-256 signs SHA-256 with IEEE-P1363 r||s output (ES256).
const sign = (privJwk, msg) => {
  const key = crypto.createPrivateKey({ key: privJwk, format: 'jwk' });
  const b = Buffer.from(canon(msg));
  return (privJwk.kty === 'EC' ? crypto.sign('sha256', b, { key, dsaEncoding: 'ieee-p1363' }) : crypto.sign(null, b, key)).toString('base64url');
};
const envelope = (id, over = {}) => ({ artifact_sha256: ART, capability_id: id, details: {}, level: 'executed', pinned_commit_sha: SHA, run_url: RUN_URL, ...over });

async function org(name) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  return { id: r.json.org_id, token: r.json.dev_token };
}
const imp = (id, body) => nx.adminCall('POST', `/v1/sandbox/capabilities/${id}/evidence/import`, body);

async function main() {
  const A = await org(`evimp-${sfx}`);
  const p = await nx.orgCall(A.token, 'POST', '/v1/projects', { name: `quillwort-evimp-${sfx}`, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: SHA } });
  if (p.status !== 201) throw new Error('project ' + j(p));
  const an = await nx.orgCall(A.token, 'POST', `/v1/projects/${p.json.id}/analyze`, {});
  const cap = an.json?.capabilities?.find((c) => c.key === 'text.word_count');
  if (an.status !== 201 || !cap) throw new Error('analyze ' + j(an));

  if (MODE === 'disabled') {
    const r = await imp(cap.id, envelope(cap.id));
    check('T-EVIMP-DISABLED', 'server without trusted-runner keys refuses every import', r.status === 403 && r.json?.code === 'EVIDENCE_IMPORT_DISABLED', j(r));
    const n = results.filter((x) => !x.ok).length;
    console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
    process.exit(n ? 1 : 0);
  }

  const privJwk = JSON.parse(process.env.NEXUS_RUNNER_PRIV_JWK || 'null');
  if (!privJwk) { console.error('NEXUS_RUNNER_PRIV_JWK (private JWK JSON, env only) is required'); process.exit(2); }
  const otherJwk = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });

  const noSig = await imp(cap.id, envelope(cap.id));
  check('T-EVIMP-1', 'import without a signature is refused', noSig.status === 400, j(noSig));
  const badSig = await imp(cap.id, { ...envelope(cap.id), signature: crypto.randomBytes(64).toString('base64url') });
  check('T-EVIMP-2', 'random signature is refused as untrusted', badSig.status === 401 && badSig.json?.code === 'EVIDENCE_UNTRUSTED', j(badSig));
  const wrongKey = await imp(cap.id, { ...envelope(cap.id), signature: sign(otherJwk, envelope(cap.id)) });
  check('T-EVIMP-3', 'signature from a non-configured key is refused', wrongKey.status === 401 && wrongKey.json?.code === 'EVIDENCE_UNTRUSTED', j(wrongKey));
  const shaEnv = envelope(cap.id, { pinned_commit_sha: OTHER_SHA });
  const shaMis = await imp(cap.id, { ...shaEnv, signature: sign(privJwk, shaEnv) });
  check('T-EVIMP-4', 'valid signature but pinned sha != registered commit is refused (SHA_MISMATCH)', shaMis.status === 409 && shaMis.json?.code === 'SHA_MISMATCH', j(shaMis));
  const urlEnv = envelope(cap.id, { run_url: 'https://example.com/not/a/run' });
  const badUrl = await imp(cap.id, { ...urlEnv, signature: sign(privJwk, urlEnv) });
  check('T-EVIMP-5', 'run_url that is not a GitHub Actions run is refused', badUrl.status === 400, j(badUrl));
  const plain = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence`, { level: 'executed', kind: 'executed_run', artifact_sha256: ART });
  check('T-EVIMP-6', 'plain evidence endpoint no longer accepts executed (import required)', plain.status === 403 && plain.json?.code === 'EVIDENCE_IMPORT_REQUIRED', j(plain));
  const plainTested = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence`, { level: 'tested', kind: 'test_run', artifact_sha256: ART });
  check('T-EVIMP-7', 'plain evidence endpoint refuses tested with no public proof: run_url and artifact_url are required now', plainTested.status === 400 && plainTested.json?.code === 'EVIDENCE_URL_REQUIRED', j(plainTested));

  const env0 = envelope(cap.id);
  const noAdapter = await imp(cap.id, { ...env0, signature: sign(privJwk, env0) });
  check('T-EVIMP-8a', 'signed executed evidence is still refused while github_actions is not an approved isolated adapter', noAdapter.status === 409 && noAdapter.json?.code === 'ADAPTER_NOT_APPROVED', j(noAdapter));
  const ap = await nx.adminCall('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'github_actions' });
  check('T-EVIMP-8b', 'root approves github_actions as an isolated adapter (audited, deliberate step)', ap.status === 201, j(ap));
  const env = envelope(cap.id);
  const okImp = await imp(cap.id, { ...env, signature: sign(privJwk, env) });
  check('T-EVIMP-8', 'correctly signed executed evidence at the registered sha is accepted (execution row recorded)', okImp.status === 201 && okImp.json?.level === 'executed' && !!okImp.json?.execution_id, j(okImp));
  const lvl = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/level`, { level: 'executed' });
  check('T-EVIMP-9', 'level rises to executed on imported evidence (runnable=true)', lvl.status === 200 && lvl.json?.evidence_level === 'executed' && lvl.json?.runnable === true, j(lvl));
  const g = await nx.orgCall(A.token, 'GET', `/v1/capabilities/${cap.id}`);
  check('T-EVIMP-10', 'capability now reads executed', g.status === 200 && g.json?.evidence_level === 'executed', j(g));

  // ---- the gateway's own wiring: RustRegistry.pushExecuted signs and imports a gateway invocation record
  const { RustRegistry } = await import('../../gateway/rust_registry.mjs');
  const rr = new RustRegistry({ base: BASE, orgToken: A.token, rootToken: process.env.NEXUS_ROOT_TOKEN });
  const cap2 = an.json.capabilities.find((c) => c.key === 'text.sha256');
  const invEv = { type: 'invocation', execution_id: 'bridge-inv-1', run_url: RUN_URL, pinned_commit_sha: SHA, at: new Date().toISOString() };
  const gwStub = { describe: (k) => { if (k !== 'text.sha256') throw new Error('unknown'); return { key: k, commit_sha: SHA, level: 'executed', evidence: [invEv] }; } };
  const pe = await rr.pushExecuted(gwStub);
  const peSha = pe.find((x) => x.key === 'text.sha256');
  check('T-EVIMP-11', 'RustRegistry.pushExecuted imports signed executed evidence for an invoked capability', peSha?.pushed === true, JSON.stringify(pe));
  const g2 = await nx.orgCall(A.token, 'GET', `/v1/capabilities/${cap2.id}`);
  check('T-EVIMP-12', 'core catalogue reads executed (runnable) via the gateway-signed push', g2.status === 200 && g2.json?.evidence_level === 'executed' && g2.json?.runnable === true, j(g2));
  const pe2 = await rr.pushExecuted(gwStub);
  check('T-EVIMP-13', 'second pushExecuted is a no-op (already executed in core)', pe2.find((x) => x.key === 'text.sha256')?.pushed === false, JSON.stringify(pe2));

  // ---- ES256 (ECDSA P-256) runner key: the live rotation window. The server was started with BOTH the
  // Ed25519 key above and this ES256 key configured; acceptance here proves the multi-algorithm window end to end.
  const esJwk = JSON.parse(process.env.NEXUS_RUNNER_PRIV_JWK_ES256 || 'null');
  if (!esJwk) { console.error('NEXUS_RUNNER_PRIV_JWK_ES256 (private JWK JSON, env only) is required'); process.exit(2); }
  const esEnv = envelope(cap2.id, { level: 'tested' });
  const okEs = await imp(cap2.id, { ...esEnv, signature: sign(esJwk, esEnv) });
  check('T-EVIMP-14', 'import signed with the configured ES256 key is accepted (rotation window live)', okEs.status === 201 && okEs.json?.level === 'tested', j(okEs));
  const okEdStill = await imp(cap2.id, { ...esEnv, signature: sign(privJwk, esEnv) });
  check('T-EVIMP-15', 'the Ed25519 key still verifies alongside ES256 (both configured)', okEdStill.status === 201, j(okEdStill));
  const otherEs = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const badEs = await imp(cap2.id, { ...esEnv, signature: sign(otherEs, esEnv) });
  check('T-EVIMP-16', 'ES256 signature from a non-configured P-256 key is refused', badEs.status === 401 && badEs.json?.code === 'EVIDENCE_UNTRUSTED', j(badEs));

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
