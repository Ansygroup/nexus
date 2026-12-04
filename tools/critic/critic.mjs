// One request per role to a free model on GitHub Models using the run's own GITHUB_TOKEN (permission models: read). No personal keys.
// The roles are LLM opinions about screenshots, not real visitors. The report says so.
import fs from 'node:fs';
const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
const MODEL = process.env.MODEL || 'openai/gpt-4o-mini';
const shots = fs.readdirSync('out/shots').sort();
const pick = (re, k) => shots.filter((f) => re.test(f)).slice(0, k).map((f) => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + fs.readFileSync('out/shots/' + f).toString('base64'), detail: 'low' } }));
const imgs = [...pick(/^m390/, 3), ...pick(/^d1440/, 3)];
const roles = {
  visitor: 'an ordinary visitor who just landed here from a link and wants to know what this place is and whether to go',
  designer: 'a visual and motion designer who judges hierarchy, typography, spacing, motion and polish',
  buyer: 'a person who wants to order or book and is looking for menu, prices, hours, a way to order',
  stranger: 'a stranger with no connection to the business and no context, who sees it for 10 seconds',
  owner: 'the restaurant owner (the client) who is paying for this site and cares about customers, brand and orders',
  engineer: 'a web engineer judging performance, mobile layout, accessibility, 3D/animation cost and broken things',
};
const out = {}; const facts = meta.map(({ text, ...r }) => r);
for (const [k, who] of Object.entries(roles)) {
  const body = { model: MODEL, temperature: 0.4, max_tokens: 700, messages: [
    { role: 'system', content: 'You review a restaurant website from screenshots. Be blunt and specific. Say only what you can see in the screenshots or the page text. If you cannot tell, say you cannot tell. Reply in English with: 1) what you understood the site is, 2) what confused or annoyed you, 3) what worked, 4) a score 1-10, 5) the top 3 fixes.' },
    { role: 'user', content: [{ type: 'text', text: `You are ${who}. Screenshots: first three at 390px wide (phone) scrolling down, last three at 1440px wide (desktop) scrolling down. Measured facts: ${JSON.stringify(facts)}. Visible page text (desktop): ${meta[1].text.slice(0, 1800)}` }, ...imgs] } ] };
  let txt = null, err = null;
  for (let a = 0; a < 3 && !txt; a++) {
    const r = await fetch('https://models.github.ai/inference/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' }, body: JSON.stringify(body) });
    const t = await r.text();
    if (r.ok) { try { txt = JSON.parse(t).choices[0].message.content; } catch (e) { err = 'parse ' + t.slice(0, 200); } }
    else { err = `HTTP ${r.status} ${t.slice(0, 300)}`; if (r.status === 429) await new Promise((s) => setTimeout(s, 25000)); else break; }
  }
  out[k] = txt ? { ok: true, text: txt } : { ok: false, error: err };
  console.log(k, txt ? 'ok' : 'FAILED ' + err);
}
fs.writeFileSync('out/critic.json', JSON.stringify({ model: MODEL, url: process.env.URL, facts, roles: out }, null, 1));
