// ADR-025 container runtime E2E: the REAL local Docker path end to end against a live core.
// The workflow has already: run the ADR-021 negative test on this host (fresh log), resolved the
// digest-pinned image, appended it to images.allowlist, and done one direct sandboxed fixture run
// (the executed evidence). This script registers the fixture project at the run's own commit
// (live GitHub API), analyses with the fixture manifest, imports the signed evidence, then invokes:
// the capability must return a real container-computed result through the output-schema gate.
// Negatives: a schema-violating program fails OUTPUT_SCHEMA_MISMATCH; a command without a pinned
// image is refused RUNTIME_REJECTED_JOB. Env: NEXUS_BASE, NEXUS_ROOT_TOKEN, NEXUS_RUN_URL,
// NEXUS_RESULT_FILE, NEXUS_MANIFEST, NEXUS_RUNNER_PRIV_JWK, NEXUS_IMAGE, GITHUB_SHA.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the script does not run on the root token.
await mintSuiteTokens(nx, 'docker-evidence');
const SHA = process.env.GITHUB_SHA;
const RUN_URL = process.env.NEXUS_RUN_URL;
const privJwk = JSON.parse(process.env.NEXUS_RUNNER_PRIV_JWK);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const j = (r) => (JSON.stringify(r?.json ?? r?.text ?? r ?? null) ?? 'null').slice(0, 300);
// Canonical JSON matching the Rust canon::canonical (sorted keys, compact) - same wire form as runner_evidence.mjs.
const canon = (v) => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x);
const sign = (msg) => crypto.sign(null, Buffer.from(canon(msg)), crypto.createPrivateKey({ key: privJwk, format: 'jwk' })).toString('base64url');

async function main() {
  const adapter = await nx.adminCall('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'container' });
  check('P2-23', 'container approved as an isolated adapter (audited root act)', adapter.status === 201, j(adapter));

  const o = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `p2-docker-${Date.now()}` });
  if (o.status !== 201) throw new Error('org ' + o.text);
  const org = { id: o.json.org_id, token: o.json.dev_token };

  const p = await nx.orgCall(org.token, 'POST', '/v1/projects/github', { provider: 'github', visibility: 'public', owner: 'Ansygroup', repository: 'nexus', branch: SHA, name: 'nexus-container-fixtures' });
  check('P2-24', 'the fixture project registers at this run’s own commit (live GitHub API, exact 40-hex pin)', p.status === 201 && p.json.version?.commit_sha === SHA, j(p));
  if (p.status !== 201) throw new Error('register failed');

  const manifest = JSON.parse(fs.readFileSync(process.env.NEXUS_MANIFEST, 'utf8'));
  const an = await nx.orgCall(org.token, 'POST', `/v1/projects/${p.json.project.id}/analyze`, { manifest });
  const wc = an.json?.capabilities?.find((c) => c.key === 'text.container_wc');
  const bad = an.json?.capabilities?.find((c) => c.key === 'text.container_bad_output');
  const noimg = an.json?.capabilities?.find((c) => c.key === 'text.container_no_image');
  const slp = an.json?.capabilities?.find((c) => c.key === 'text.container_sleep');
  const blog = an.json?.capabilities?.find((c) => c.key === 'text.blog_analyze');
  check('P2-25', 'analysis yields the five capabilities (wc, bad_output, no_image, sleep + the real blog_analyze)', an.status === 201 && !!wc && !!bad && !!noimg && !!slp && !!blog, j(an));
  if (!wc || !bad || !noimg || !slp || !blog) throw new Error('missing capability');

  const before = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${wc.id}`);
  check('P2-26', 'before evidence: claimed/detected, NOT runnable, NOT dispatchable even with the adapter enabled', before.status === 200 && ['claimed', 'detected'].includes(before.json?.evidence_level) && before.json?.dispatchable === false, j(before));

  const resFile = fs.readFileSync(process.env.NEXUS_RESULT_FILE);
  const art = crypto.createHash('sha256').update(resFile).digest('hex');
  const mk = (capability_id) => ({ artifact_sha256: art, capability_id, details: { image: process.env.NEXUS_IMAGE, runtime: 'container', isolation: 'adr-021 sandbox' }, level: 'executed', pinned_commit_sha: SHA, run_url: RUN_URL });
  const imp = await nx.adminCall('POST', `/v1/sandbox/capabilities/${wc.id}/evidence/import`, { ...mk(wc.id), signature: sign(mk(wc.id)) });
  check('P2-27', 'signed executed-evidence from the direct sandboxed run is accepted (201, executed)', imp.status === 201 && imp.json?.level === 'executed', j(imp));
  for (const c of [bad, noimg, slp, blog]) {
    const e = mk(c.id);
    await nx.adminCall('POST', `/v1/sandbox/capabilities/${c.id}/evidence/import`, { ...e, signature: sign(e) });
  }

  const after = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${wc.id}`);
  check('P2-27b', 'executed evidence + enabled container adapter => runnable AND dispatchable', after.status === 200 && after.json?.evidence_level === 'executed' && after.json?.runnable === true && after.json?.dispatchable === true, j(after));

  // ADR-026: submit is async now; poll the execution until it is terminal (bounded).
  const untilDone = async (id, tries = 45) => {
    for (let i = 0; i < tries; i++) {
      const g = await nx.orgCall(org.token, 'GET', `/v1/executions/${id}`);
      if (['succeeded', 'failed', 'cancelled'].includes(g.json?.status)) return g;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return null;
  };

  const inv = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${wc.id}/executions`, { input: { text: 'hello nexus container' }, timeout_seconds: 30, max_cost_micro: 24000 });
  check('P2-28', 'invoke runs on the container adapter (201, provider id docker-*)', inv.status === 201 && inv.json?.runtime === 'container' && String(inv.json?.provider_execution_id ?? '').startsWith('docker-'), j(inv));
  const done = inv.status === 201 ? await untilDone(inv.json.execution_id) : null;
  check('P2-28b', 'the execution finished with the real container result (words 3, chars 21 for "hello nexus container")',
    done?.status === 200 && done.json?.status === 'succeeded' && done.json?.result?.words === 3 && done.json?.result?.chars === 21, j(done ?? { status: 'no execution' }));

  const invBad = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${bad.id}/executions`, { input: { text: 'hello nexus container' }, timeout_seconds: 30, max_cost_micro: 24000 });
  const doneBad = invBad.status === 201 ? await untilDone(invBad.json.execution_id) : null;
  check('P2-29', 'a container result violating the output schema fails OUTPUT_SCHEMA_MISMATCH (gate applies to real runs)',
    invBad.status === 201 && doneBad?.json?.status === 'failed' && doneBad.json?.error?.code === 'OUTPUT_SCHEMA_MISMATCH', `invoke=${j(invBad)} | ${j(doneBad)}`);

  const invNo = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${noimg.id}/executions`, { input: { text: 'hello nexus container' }, timeout_seconds: 30, max_cost_micro: 24000 });
  check('P2-30', 'a command entrypoint without a pinned image is refused RUNTIME_REJECTED_JOB (nothing runs)',
    invNo.status === 503 && invNo.json?.code === 'RUNTIME_REJECTED_JOB', j(invNo));

  // ADR-026: a real cancel lands mid-run and kills the container (the sleep fixture would otherwise run 60s).
  const invSleep = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${slp.id}/executions`, { input: {}, timeout_seconds: 60, max_cost_micro: 24000 });
  if (invSleep.status !== 201) throw new Error('sleep invoke ' + j(invSleep));
  await new Promise((r) => setTimeout(r, 3000));
  const t0 = Date.now();
  const cx = await nx.orgCall(org.token, 'POST', `/v1/executions/${invSleep.json.execution_id}/cancel`, {});
  const cxSecs = (Date.now() - t0) / 1000;
  check('P2-31', 'a running container execution is really cancelled, fast (the 60s container is killed)',
    cx.status === 200 && cx.json?.status === 'cancelled' && cxSecs < 30, `cancel ${cx.status} after ${cxSecs}s | ${j(cx)}`);
  const doneSleep = await untilDone(invSleep.json.execution_id, 5);
  check('P2-31b', 'the cancelled execution stays cancelled and a second cancel conflicts EXECUTION_FINISHED',
    doneSleep?.json?.status === 'cancelled' && (await nx.orgCall(org.token, 'POST', `/v1/executions/${invSleep.json.execution_id}/cancel`, {})).status === 409, j(doneSleep));

  // ADR-027: the first real owner capability — Arabic blog-draft analysis, computed for real in the container.
  const sample = 'مرحبا بالعالم هذه تجربة لمدونة أنسي الجديدة مرحبا بالعالم';
  const invBlog = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${blog.id}/executions`, { input: { text: sample }, timeout_seconds: 30, max_cost_micro: 24000 });
  const doneBlog = invBlog.status === 201 ? await untilDone(invBlog.json.execution_id) : null;
  const r = doneBlog?.json?.result ?? {};
  check('P2-32', 'the real blog_analyze capability returns a real Arabic analysis (words 9, unique 7, 3s read, top مرحبا x2)',
    doneBlog?.json?.status === 'succeeded' && r.words === 9 && r.unique_words === 7 && r.reading_time_sec === 3 && r.top?.[0]?.w === 'مرحبا' && r.top?.[0]?.n === 2, j(doneBlog ?? { status: 'no execution' }));

  const failed = results.filter((r) => !r.ok);
  console.log(`RESULT ${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); console.log(`RESULT 0/${results.length + 1} passed, crashed`); process.exit(1); });
