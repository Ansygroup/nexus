// ADR-029 demo: GitHub link -> draft agent card. ANALYSIS ONLY: registers the repo (metadata +
// pinned SHA; nothing is cloned, installed, built or run), dispatches the static analyzer through
// the ADR-022 adapter (the analyzer reads the target through the GitHub API only), and prints a
// WhatsApp-readable Arabic card. A timeout re-attaches to the SAME dispatched run (ADR-028).
// Env: NEXUS_BASE, NEXUS_ROOT_TOKEN. Args: <owner> <repo>
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const [owner, repo] = process.argv.slice(2);
if (!owner || !repo) { console.error('usage: node link_to_agent.mjs <owner> <repo>'); process.exit(2); }
const nx = new Nexus(process.env.NEXUS_BASE || 'http://127.0.0.1:18080', process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the script does not run on the root token.
await mintSuiteTokens(nx, 'link-to-agent');
const die = (m, d = '') => { console.error(`LINK_TO_AGENT_FAIL ${m} :: ${String(d).slice(0, 300)}`); process.exit(1); };

const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `link-demo-${Date.now()}` });
if (org.status !== 201) die('org create failed', org.text);
const tok = org.json.dev_token;

const reg = await nx.orgCall(tok, 'POST', '/v1/projects/github', { provider: 'github', owner, repository: repo, visibility: 'public' });
if (reg.status !== 201) die('register failed', reg.text);
const pid = reg.json.project.id;
const sha = reg.json.version.commit_sha;
console.log(`registered ${owner}/${repo} pinned at ${sha} (metadata only)`);

let out = null;
for (let attempt = 1; attempt <= 4 && !out; attempt++) {
  const r = await nx.orgCall(tok, 'POST', `/v1/projects/${pid}/analyze-dispatch`, {});
  if (r.status === 200) { out = r.json; break; }
  if (r.json?.code === 'ANALYSIS_TIMEOUT') { console.log(`analysis run still going (attempt ${attempt}/4); re-attaching to the same dispatched run`); continue; }
  die('analyze-dispatch failed', r.text);
}
if (!out) die('analysis did not finish within the retry window');

const caps = (out.draft_manifest?.capabilities || []).map((c) => ({ key: c.key, description: c.description || '' }));
const license = out.draft_manifest?.license || reg.json.project.license || 'unknown';
const card = {
  project: `${owner}/${repo}`, pinned_sha: sha, license, capabilities: caps,
  trust: 'draft (static analysis only: nothing installed, built or run); execution unlocks only after owner approval and isolated-run evidence',
  run_url: out.run_url,
};
console.log('LINK_TO_AGENT_RESULT ' + JSON.stringify(card));
console.log('=== AGENT CARD (AR) ===');
console.log(`المشروع: ${card.project}`);
console.log(`النسخة المثبتة: ${sha}`);
console.log(`الترخيص: ${license}`);
console.log('القدرات المكتشفة (مسودة):');
if (caps.length === 0) console.log('  (لا قدرات مكتشفة)');
for (const c of caps) console.log(`  - ${c.key}${c.description ? ': ' + c.description : ''}`);
console.log('الحالة: مسودة وكيل — تحليل ساكن فقط؛ لم يُثبَّت أو يُبنَ أو يُشغَّل أي كود من المشروع.');
console.log('التشغيل يتفتح بعد موافقة المالك ودليل تنفيذ معزول.');
console.log(`الدليل: ${out.run_url}`);
