// ADR-030 Scout: scheduled GitHub discovery that feeds the link-to-agent path. ANALYSIS ONLY.
// Searches public repos for a topic, keeps only commercially safe licenses (no GPL/AGPL/SSPL/unknown),
// registers the top candidates (metadata + pinned SHA), dispatches the static analyzer for each,
// and prints a short list of draft agent cards. The target's code is never installed, built or run.
// Env: NEXUS_BASE, NEXUS_SCOUT_TOKEN (a minted admin token; NEXUS_ROOT_TOKEN is only a local fallback),
// GITHUB_TOKEN. Args: <topic> [limit]
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const ALLOWED = new Set(['mit', 'apache-2.0', 'bsd-2-clause', 'bsd-3-clause', 'isc', 'mpl-2.0', 'unlicense', '0bsd']);
const [topic, limitArg] = process.argv.slice(2);
if (!topic) { console.error('usage: node scout.mjs <topic> [limit]'); process.exit(2); }
const LIMIT = Math.min(Math.max(parseInt(limitArg || '3', 10) || 3, 1), 5);
const GH = process.env.GITHUB_TOKEN;
if (!GH) { console.error('GITHUB_TOKEN required (search + analysis dispatch)'); process.exit(2); }
const nx = new Nexus(process.env.NEXUS_BASE || 'http://127.0.0.1:18080', process.env.NEXUS_SCOUT_TOKEN || process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the script does not run on the root token.
await mintSuiteTokens(nx, 'scout');

const gh = async (path) => {
  const r = await fetch(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${GH}`, accept: 'application/vnd.github+json', 'user-agent': 'nexus-scout' } });
  if (!r.ok) throw new Error(`github ${path}: ${r.status}`);
  return r.json();
};
const score = (r) => Math.log10((r.stargazers_count || 0) + 1) * 2 + ((Date.now() - new Date(r.pushed_at)) < 30 * 864e5 ? 2 : (Date.now() - new Date(r.pushed_at)) < 180 * 864e5 ? 1 : 0);

const res = await gh(`/search/repositories?q=${encodeURIComponent(topic)}&sort=stars&order=desc&per_page=20`);
const candidates = (res.items || [])
  .filter((r) => !r.archived && !r.fork && r.license && ALLOWED.has(String(r.license.spdx_id).toLowerCase()))
  .map((r) => ({ full_name: r.full_name, owner: r.owner.login, name: r.name, stars: r.stargazers_count, license: r.license.spdx_id, pushed_at: r.pushed_at, score: score(r) }))
  .sort((a, b) => b.score - a.score)
  .slice(0, LIMIT);
console.log(`SCOUT_FILTER ${res.total_count ?? 0} hits -> ${candidates.length} license-clean candidates for "${topic}"`);

const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `scout-${Date.now()}` });
if (org.status !== 201) { console.error('org create failed ' + org.text); process.exit(1); }
const tok = org.json.dev_token;

const cards = [];
for (const c of candidates) {
  const reg = await nx.orgCall(tok, 'POST', '/v1/projects/github', { provider: 'github', owner: c.owner, repository: c.name, visibility: 'public' });
  if (reg.status !== 201) { cards.push({ ...c, error: `register: ${String(reg.text).slice(0, 160)}` }); continue; }
  const pid = reg.json.project.id;
  const sha = reg.json.version.commit_sha;
  let out = null;
  for (let attempt = 1; attempt <= 4 && !out; attempt++) {
    const r = await nx.orgCall(tok, 'POST', `/v1/projects/${pid}/analyze-dispatch`, {});
    if (r.status === 200) { out = r.json; break; }
    if (r.json?.code === 'ANALYSIS_TIMEOUT') { console.log(`${c.full_name}: analysis still going (attempt ${attempt}/4); re-attaching`); continue; }
    cards.push({ ...c, error: `analysis: ${String(r.text).slice(0, 160)}` });
    break;
  }
  if (out) {
    // ADR-023 addendum: a marked "nothing callable" verdict is reported as a verdict, never as an error.
    const verdict = out.verdict?.kind === 'no_manifest' ? String(out.verdict.reason || 'no wrappable entry point detected') : null;
    cards.push(verdict
      ? { ...c, pinned_sha: sha, run_url: out.run_url, verdict }
      : { ...c, pinned_sha: sha, capabilities: (out.draft_manifest?.capabilities || []).map((x) => x.key), run_url: out.run_url });
  }
}

console.log('SCOUT_RESULT ' + JSON.stringify({ topic, candidates: cards }));
console.log('=== SCOUT DAILY LIST (AR) ===');
console.log(`موضوع اليوم: ${topic}`);
cards.forEach((c, i) => {
  console.log(`${i + 1}) ${c.full_name} — نجوم: ${c.stars} — ترخيص: ${c.license}`);
  if (c.error) console.log(`   تعذّر: ${c.error}`);
  else if (c.verdict) console.log(`   حكم المحلل: لا شيء قابل للتغليف — ${c.verdict} — نسخة مثبتة ${String(c.pinned_sha).slice(0, 8)} — لم تُنشأ بطاقة، ولا تحليل ثانٍ مطلوب.`);
  else console.log(`   مسودة وكيل: [${(c.capabilities || []).join(', ') || 'لا قدرات'}] — نسخة مثبتة ${String(c.pinned_sha).slice(0, 8)} — تحليل ساكن فقط، التشغيل بموافقة المالك.`);
});
