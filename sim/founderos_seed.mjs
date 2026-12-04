// Seeds the isolated FounderOS demo with PUBLIC project info only:
// names, public URLs and goals. No private data, no revenue numbers, no credentials.
// Used by founderos-demo.yml when inputs.seed=public. Loopback only; the runner's
// network is already cut by the workflow before this runs.
const BASE = process.env.FOUNDEROS_BASE || "http://127.0.0.1:4100";

const PROJECTS = [
  { name: "AI Pulse Daily", url: "https://aipulsedaily.cc.cd", goal: "English AI blog; rank on Google and grow AdSense revenue" },
  { name: "Blog Network", url: "https://mohamedshelebi.blogspot.com", goal: "17 Blogger blogs; ad revenue across the network" },
  { name: "Stash Camp", url: "https://ansygroup.github.io/previews/stashcamp-v3/", goal: "Sell website-building services to US/EU small businesses" },
  { name: "Chatora", url: "https://chatora.us.ci", goal: "Chatbot SaaS; comment-keyword-to-DM automation for creators and businesses" },
  { name: "NEXORA", url: "https://nexora.chatora.us.ci", goal: "Website-audit and growth reports SaaS for any business" },
  { name: "NEXUS", url: "https://github.com/Ansygroup/nexus", goal: "Neutral agent infrastructure: discovery, escrow, verification, settlement" },
  { name: "Write Intelligence", url: "", goal: "Multilingual AI writing assistant (in build)" },
  { name: "YouTube Network", url: "", goal: "8 channels, Islamic content; reach YouTube Partner Program thresholds" },
];

async function post(path, body) {
  const r = await fetch(BASE + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path} -> ${r.status}: ${text.slice(0, 160)}`);
  return text.slice(0, 120);
}

let ok = 0;
for (const p of PROJECTS) {
  const text = `${p.name}${p.url ? ` (${p.url})` : ""} — ${p.goal}.`;
  await post("/api/brain/dump", { text, title: p.name, folder: "projects", tags: ["public", "portfolio"] });
  await post("/api/interject", { text: `${p.name}: ${p.goal}` });
  ok++;
  console.log("SEEDED", p.name);
}
console.log(`SEED_OK ${ok}/${PROJECTS.length} projects loaded (public info only)`);
