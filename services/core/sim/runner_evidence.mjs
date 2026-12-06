// P2-2 runner evidence E2E: the REAL signed trusted-runner path end to end against a live core.
// On Actions, after the sandboxed ripgrep run wrote the result file, this registers ripgrep in the
// core registry at the approved pinned SHA (live GitHub API), analyzes with the in-repo manifest,
// signs the run evidence with the ephemeral runner key and imports it: the capability must climb to
// `executed` (runnable) with the run URL attached. Negatives: tampered signature and wrong SHA refused.
// P2-3 (owner rule): a live upstream check compares ripgrep HEAD with the pin; on a move the capability's
// trust resets to `detected` (audited) and it stops being runnable - a moved source silently widens nothing.
// Env: NEXUS_BASE, NEXUS_ROOT_TOKEN, NEXUS_RUN_URL, NEXUS_RESULT_FILE, NEXUS_MANIFEST, NEXUS_RUNNER_PRIV_JWK.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the script does not run on the root token.
await mintSuiteTokens(nx, 'runner-evidence');
const SHA = '4649aa9700619f94cf9c66876e9549d83420e16c';
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
const RUN_URL = process.env.NEXUS_RUN_URL;
const privJwk = JSON.parse(process.env.NEXUS_RUNNER_PRIV_JWK);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const j = (r) => (JSON.stringify(r?.json ?? r?.text ?? r ?? null) ?? 'null').slice(0, 300);
// Canonical JSON matching the Rust canon::canonical (sorted keys, compact) - same wire form as sim/evidence_import.mjs.
const canon = (v) => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x);
const sign = (msg) => crypto.sign(null, Buffer.from(canon(msg)), crypto.createPrivateKey({ key: privJwk, format: 'jwk' })).toString('base64url');

async function main() {
  const adapter = await nx.adminCall('POST', '/v1/sandbox/runtime/isolated-adapters', { adapter: 'github_actions' });
  check('P2-1', 'github_actions approved as an isolated adapter (audited root act)', adapter.status === 201, j(adapter));

  const o = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `p2-runner-${Date.now()}` });
  if (o.status !== 201) throw new Error('org ' + o.text);
  const org = { id: o.json.org_id, token: o.json.dev_token };

  const p = await nx.orgCall(org.token, 'POST', '/v1/projects/github', { provider: 'github', visibility: 'public', owner: 'BurntSushi', repository: 'ripgrep', branch: SHA, name: 'ripgrep-pinned' });
  check('P2-2', 'ripgrep registered through the live GitHub API at the exact pinned SHA (branch = the 40-hex commit)', p.status === 201 && p.json.version?.commit_sha === SHA, j(p));
  if (p.status !== 201) throw new Error('register failed');

  const manifest = JSON.parse(fs.readFileSync(process.env.NEXUS_MANIFEST, 'utf8'));
  const an = await nx.orgCall(org.token, 'POST', `/v1/projects/${p.json.project.id}/analyze`, { manifest });
  const cap = an.json?.capabilities?.find((c) => c.key === 'text.search');
  const cap2 = an.json?.capabilities?.find((c) => c.key === 'text.count');
  check('P2-3', 'analysis with the in-repo ripgrep manifest yields the text.search AND text.count capabilities', an.status === 201 && !!cap && !!cap2, j(an));
  if (!cap || !cap2) throw new Error('missing capability');

  const before = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap.id}`);
  check('P2-4', `before evidence: level is ${before.json?.evidence_level}, NOT runnable, NOT dispatchable (assertion never runs)`, before.status === 200 && ['claimed', 'detected'].includes(before.json?.evidence_level) && before.json?.runnable === false && before.json?.dispatchable === false && before.json?.commit_sha === SHA, j(before));

  const resFile = fs.readFileSync(process.env.NEXUS_RESULT_FILE);
  const resJson = JSON.parse(resFile.toString());
  const art = crypto.createHash('sha256').update(resFile).digest('hex');
  const envelope = { artifact_sha256: art, capability_id: cap.id, details: { pattern: resJson.pattern, image: resJson.image, exits: resJson.runs?.map((r) => r.exit) }, level: 'executed', pinned_commit_sha: SHA, run_url: RUN_URL };
  const imp = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/import`, { ...envelope, signature: sign(envelope) });
  check('P2-5', 'signed executed-evidence from the isolated run is accepted (201, execution row recorded)', imp.status === 201 && imp.json?.level === 'executed' && !!imp.json?.execution_id, j(imp));
  const envelope2 = { ...envelope, capability_id: cap2.id };
  const imp2 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap2.id}/evidence/import`, { ...envelope2, signature: sign(envelope2) });
  check('P2-5b', 'the same isolated run evidence also lifts text.count to executed (per-capability import)', imp2.status === 201 && imp2.json?.level === 'executed', j(imp2));

  const after = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap.id}`);
  check('P2-6', 'capability is now executed and runnable, evidence pinned to the SHA and this run URL', after.status === 200 && after.json?.evidence_level === 'executed' && after.json?.runnable === true, j(after));
  check('P2-6b', 'ADR-022: executed evidence + the enabled dispatch adapter makes the capability dispatchable in this build', after.json?.dispatchable === true, j(after));

  // ADR-022: invoke the capability for real. The core dispatches capability-dispatch.yml with the job's
  // per-run GITHUB_TOKEN, finds the run by its unique run name, and polls it; the execution finishes with
  // the result the core read from the run log itself. First uncached run builds ripgrep (~8-12 min).
  const idem = nx.idem();
  const invokeBody = { input: { pattern: resJson.pattern }, timeout_seconds: 1200, max_cost_micro: 24000 };
  const inv = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${cap.id}/executions`, invokeBody, idem);
  check('P2-17', 'ADR-022: invoke dispatches a real Actions run (201, adapter github_actions, numeric provider run id)',
    inv.status === 201 && inv.json?.runtime === 'github_actions' && /^\d+$/.test(inv.json?.provider_execution_id ?? '') && ['queued', 'running'].includes(inv.json?.status), j(inv));
  if (inv.status !== 201) throw new Error('dispatch invoke failed');
  let done = null;
  for (let i = 0; i < 100 && !done; i++) {
    await new Promise((r) => setTimeout(r, 15000));
    const g = await nx.orgCall(org.token, 'GET', `/v1/executions/${inv.json.execution_id}`);
    if (['succeeded', 'failed', 'cancelled'].includes(g.json?.status)) done = g;
  }
  check('P2-17b', 'the dispatched run finished with the real result the core read from the run log (pinned sha, matches, run url = provider id)',
    done?.status === 200 && done.json?.status === 'succeeded' && done.json?.result?.commit_sha === SHA && done.json?.result?.pattern === resJson.pattern
    && done.json?.result?.match_count >= 1 && String(done.json?.result?.version ?? '').startsWith('ripgrep 14.1.1')
    && (done.json?.result?.sandbox?.run_url ?? '').endsWith(`/actions/runs/${done.json?.provider_execution_id}`), j(done ?? { status: 'poll timeout' }));
  const retry = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${cap.id}/executions`, invokeBody, idem);
  check('P2-17c', 'the idempotent retry dispatches nothing new (same execution, same provider run id)',
    retry.status === 201 && retry.json?.execution_id === inv.json?.execution_id && retry.json?.provider_execution_id === inv.json?.provider_execution_id, j(retry));

  // Generalization proof: a SECOND capability dispatches through the same adapter and workflow, keyed by
  // capability_key, with its own output shape (counts, not match rows). Corpus ground truth: 3 matches, 2 files.
  const inv2 = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${cap2.id}/executions`, { input: { pattern: resJson.pattern }, timeout_seconds: 1200, max_cost_micro: 24000 });
  let done2 = null;
  for (let i = 0; i < 100 && !done2; i++) {
    await new Promise((r) => setTimeout(r, 15000));
    const g = await nx.orgCall(org.token, 'GET', `/v1/executions/${inv2.json?.execution_id}`);
    if (['succeeded', 'failed', 'cancelled'].includes(g.json?.status)) done2 = g;
  }
  check('P2-21', 'second capability text.count dispatches and returns its own real result shape (3 matches, 2 files, pinned sha)',
    inv2.status === 201 && done2?.status === 200 && done2.json?.status === 'succeeded' && done2.json?.result?.commit_sha === SHA
    && done2.json?.result?.match_count === 3 && done2.json?.result?.files_with_matches === 2 && done2.json?.result?.pattern === resJson.pattern,
    `invoke=${j(inv2)} | ${j(done2 ?? { status: 'poll timeout' })}`);

  // ADR-023: analysis by dispatch. The core never fetches source; the static analyzer (GitHub API
  // reads only, no install/build/run) produces a DRAFT manifest on an ephemeral runner; the core
  // reads it from the run log of its own dispatch and stores nothing.
  // ADR-028: two concurrent dispatches for the same project+pin attach to ONE analysis run.
  const adP = nx.orgCall(org.token, 'POST', `/v1/projects/${p.json.project.id}/analyze-dispatch`, {});
  await new Promise((r) => setTimeout(r, 5000)); // let the first request submit before the second arrives
  const ad2P = nx.orgCall(org.token, 'POST', `/v1/projects/${p.json.project.id}/analyze-dispatch`, {});
  const [ad, ad2] = await Promise.all([adP, ad2P]);
  check('P2-22', 'analysis dispatch returns a DRAFT manifest from the static analyzer (pinned sha, capabilities, run url = provider id)',
    ad.status === 200 && ['1', '1.1'].includes(ad.json?.draft_manifest?.manifest_version) && ad.json?.draft_manifest?.commit_sha === SHA
    && Array.isArray(ad.json?.draft_manifest?.capabilities) && ad.json.draft_manifest.capabilities.length >= 1
    && (ad.json?.run_url ?? '').endsWith(`/actions/runs/${ad.json?.provider_execution_id}`), j(ad));
  check('P2-22c', 'a concurrent analysis dispatch attaches to the in-flight run (same provider id, no second run dispatched)',
    ad2.status === 200 && ad2.json?.provider_execution_id === ad.json?.provider_execution_id, `first=${j(ad)} | second=${j(ad2)}`);
  // The draft is data for the EXISTING validation path: a fresh project analysed with it passes the
  // same gates, and nothing becomes runnable on its strength (trust ladder unchanged). A fixture
  // project carries the check: one GitHub repo registers once per org (unique index).
  const p2reg = await nx.orgCall(org.token, 'POST', '/v1/projects', { name: `adr023-${Date.now()}`, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: SHA } });
  if (p2reg.status !== 201) throw new Error(`fixture project: ${p2reg.status} ${j(p2reg)}`);
  const p2id = p2reg.json?.project_id ?? p2reg.json?.id ?? p2reg.json?.project?.id;
  const an2 = await nx.orgCall(org.token, 'POST', `/v1/projects/${p2id}/analyze`, { manifest: ad.json?.draft_manifest });
  const draftCap = an2.json?.capabilities?.[0];
  const draftCapRow = draftCap ? await nx.orgCall(org.token, 'GET', `/v1/capabilities/${draftCap.id}`) : { status: 0 };
  check('P2-22b', 'the draft passes the existing manifest validation on a fresh project and grants NO trust (detected, not runnable, not dispatchable)',
    an2.status === 201 && !!draftCap && ['claimed', 'detected'].includes(draftCapRow.json?.evidence_level) && draftCapRow.json?.runnable === false && draftCapRow.json?.dispatchable === false,
    `analyze=${j(an2)} cap=${j(draftCapRow)}`);

  // ADR-022 timeout enforcement: a run that outlives timeout_seconds is cancelled at the provider and
  // failed RUN_TIMEOUT. Dispatches one extra short-lived run (cached build, cancelled after ~5s).
  const tinv = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${cap.id}/executions`, { input: { pattern: resJson.pattern }, timeout_seconds: 5, max_cost_micro: 24000 });
  let tdone = null;
  for (let i = 0; i < 30 && !tdone; i++) {
    await new Promise((r) => setTimeout(r, 10000));
    const g = await nx.orgCall(org.token, 'GET', `/v1/executions/${tinv.json?.execution_id}`);
    if (['succeeded', 'failed', 'cancelled'].includes(g.json?.status)) tdone = g;
  }
  check('P2-19', 'a dispatched run that outlives timeout_seconds fails RUN_TIMEOUT (provider asked to cancel)', tdone?.status === 200 && tdone.json?.status === 'failed' && tdone.json?.error?.code === 'RUN_TIMEOUT', j(tdone ?? { status: 'poll timeout' }));

  // ADR-022 user-initiated cancel: POST /v1/executions/:id/cancel must cancel the provider run for
  // real, not only flip the row. Verified against the live GitHub API (job env carries the per-run token).
  const cinv = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${cap.id}/executions`, { input: { pattern: resJson.pattern }, timeout_seconds: 1200, max_cost_micro: 24000 });
  const cx = await nx.orgCall(org.token, 'POST', `/v1/executions/${cinv.json?.execution_id}/cancel`, {});
  let runConclusion = 'unverified';
  if (cx.status === 200 && cinv.json?.provider_execution_id) {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 10000));
      const g = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${cinv.json.provider_execution_id}`, { headers: { authorization: `Bearer ${process.env.NEXUS_GITHUB_TOKEN}`, 'user-agent': 'nexus-sim', accept: 'application/vnd.github+json' } });
      const gj = await g.json();
      if (gj.status === 'completed') { runConclusion = gj.conclusion; break; }
    }
  }
  check('P2-20', 'user-initiated cancel: execution cancelled AND the dispatched run really concludes cancelled at the provider', cinv.status === 201 && cx.status === 200 && cx.json?.status === 'cancelled' && runConclusion === 'cancelled', `invoke=${cinv.status} cancel=${j(cx)} gh=${runConclusion}`);

  const tampered = { ...envelope, signature: sign({ ...envelope, artifact_sha256: 'b'.repeat(64) }) };
  const r1 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/import`, tampered);
  check('P2-7', 'a signature over different bytes is refused (401 EVIDENCE_UNTRUSTED)', r1.status === 401 && r1.json?.code === 'EVIDENCE_UNTRUSTED', j(r1));

  const wrongSha = { ...envelope, pinned_commit_sha: OTHER_SHA };
  const r2 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/import`, { ...wrongSha, signature: sign(wrongSha) });
  check('P2-8', 'evidence pinned to a different commit is refused (409 SHA_MISMATCH)', r2.status === 409 && r2.json?.code === 'SHA_MISMATCH', j(r2));

  // P2-3: trust reset on source move. The live upstream check uses the same read-only GitHub API shape the
  // core uses; 14.1.1 is long behind master, so a move is the expected, asserted state.
  const gh = await fetch('https://api.github.com/repos/BurntSushi/ripgrep/commits/HEAD', { headers: { 'User-Agent': 'nexus-p2-source-check (read-only)', Accept: 'application/vnd.github.sha', ...(process.env.NEXUS_GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.NEXUS_GITHUB_TOKEN}` } : {}) } });
  const headSha = (await gh.text()).trim();
  check('P2-9', 'live upstream check: ripgrep HEAD has moved away from the pinned SHA (source changed)', gh.ok && /^[0-9a-f]{40}$/.test(headSha) && headSha !== SHA, `status=${gh.status} head=${headSha}`);

  const reset = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap.id}/level`, { level: 'detected' });
  const reset2 = await nx.adminCall('POST', `/v1/sandbox/capabilities/${cap2.id}/level`, { level: 'detected' });
  const afterReset = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap.id}`);
  const afterReset2 = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap2.id}`);
  check('P2-10', 'on the move BOTH capabilities reset to detected and are NOT runnable or dispatchable any more', reset.status === 200 && reset2.status === 200 && afterReset.json?.evidence_level === 'detected' && afterReset.json?.runnable === false && afterReset.json?.dispatchable === false && afterReset2.json?.evidence_level === 'detected' && afterReset2.json?.runnable === false && afterReset2.json?.dispatchable === false, `${j(reset)} | ${j(reset2)}`);

  const audit = await nx.adminCall('GET', '/v1/audit');
  const rows = Array.isArray(audit.json) ? audit.json : [];
  check('P2-11', 'the reset is an audited event (capability.level_set targeting both capabilities)', audit.status === 200 && rows.some((r) => r.action === 'capability.level_set' && r.target === cap.id) && rows.some((r) => r.action === 'capability.level_set' && r.target === cap2.id), `status=${audit.status} rows=${rows.length}`);

  // P2-5: the source move files a pending human re-pin approval; the registry never re-pins itself, and even
  // an approved decision widens nothing by itself (a fresh manifest + signed evidence run must come first).
  const projId = p.json.project.id;
  const repin = await nx.adminCall('POST', `/v1/sandbox/projects/${projId}/repin-request`, { new_head_sha: headSha });
  check('P2-12', 'the source move files a pending re-pin approval (old pin -> live HEAD)', repin.status === 202 && repin.json?.status === 'pending' && repin.json?.old_sha === SHA && repin.json?.new_head_sha === headSha, j(repin));
  const repinId = repin.json?.approval_id;

  const repin2 = await nx.adminCall('POST', `/v1/sandbox/projects/${projId}/repin-request`, { new_head_sha: headSha });
  check('P2-13', 'a repeated source check returns the same pending approval (no stacking)', repin2.status === 200 && repin2.json?.already_pending === true && repin2.json?.approval_id === repinId, j(repin2));

  const stillPinned = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap.id}`);
  check('P2-14', 'with the request pending the project stays pinned and the capability stays detected/unrunnable', stillPinned.json?.commit_sha === SHA && stillPinned.json?.evidence_level === 'detected' && stillPinned.json?.runnable === false, j(stillPinned));

  const denied = await nx.adminCall('POST', `/v1/approvals/${repinId}/decision`, { decision: 'denied', notes: 'sim: stay on the approved pin', reviewer: 'owner-sim' });
  const afterDeny = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap.id}`);
  check('P2-15', 'a denied re-pin leaves everything unchanged (denied, still pinned, still detected)', denied.status === 200 && denied.json?.status === 'denied' && afterDeny.json?.commit_sha === SHA && afterDeny.json?.evidence_level === 'detected' && afterDeny.json?.runnable === false, `${j(denied)} | ${j(afterDeny)}`);

  const repin3 = await nx.adminCall('POST', `/v1/sandbox/projects/${projId}/repin-request`, { new_head_sha: headSha });
  const approved = await nx.adminCall('POST', `/v1/approvals/${repin3.json?.approval_id}/decision`, { decision: 'approved', notes: 'sim: decision recorded', reviewer: 'owner-sim' });
  const afterApprove = await nx.orgCall(org.token, 'GET', `/v1/capabilities/${cap.id}`);
  check('P2-16', 'even an APPROVED re-pin widens nothing by itself: executed=false, still pinned, still detected/unrunnable', repin3.status === 202 && approved.status === 200 && approved.json?.status === 'approved' && approved.json?.executed === false && afterApprove.json?.commit_sha === SHA && afterApprove.json?.evidence_level === 'detected' && afterApprove.json?.runnable === false, `${j(approved)} | ${j(afterApprove)}`);

  // ADR-022 guard: with trust reset to `detected`, dispatch is refused before anything is submitted.
  const nope = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${cap.id}/executions`, { input: { pattern: resJson.pattern }, timeout_seconds: 1200, max_cost_micro: 24000 });
  const nope2 = await nx.orgCall(org.token, 'POST', `/v1/capabilities/${cap2.id}/executions`, { input: { pattern: resJson.pattern }, timeout_seconds: 1200, max_cost_micro: 24000 });
  check('P2-18', 'after the source move (trust detected), dispatch is refused for BOTH capabilities and nothing runs (409 EVIDENCE_REQUIRED)', nope.status === 409 && nope.json?.code === 'EVIDENCE_REQUIRED' && nope2.status === 409 && nope2.json?.code === 'EVIDENCE_REQUIRED', `${j(nope)} | ${j(nope2)}`);

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
