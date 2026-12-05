// Dispatches the scout workflow on a schedule, because GitHub's own `schedule` trigger has not
// fired reliably for this repo: on 2026-12-05 there was no scheduled run for six hours after the
// hourly guard merged, and an earlier */30 cron landed roughly every seven hours.
//
// Cloudflare Worker, cron trigger only. It answers no HTTP request at all (there is no fetch
// handler), so it has no public URL and nothing on workers.dev. Free plan.
//
// Secret: GH_TOKEN — a fine-grained PAT on Ansygroup/nexus with "Actions: Read and write".
// Set it with `wrangler secret put GH_TOKEN`; never in wrangler.toml and never in a file.
export default {
  async scheduled(_event, env, _ctx) {
    const url = `https://api.github.com/repos/${env.GH_REPO}/actions/workflows/${env.GH_WORKFLOW}/dispatches`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.GH_TOKEN}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'nexus-scout-cron',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({ ref: env.GH_REF || 'main' }),
    });
    // 204 is the only success. Anything else throws so the run shows as failed in the Worker
    // dashboard instead of looking like a quiet success.
    if (res.status !== 204) {
      const body = await res.text();
      throw new Error(`scout dispatch failed: ${res.status} ${body.slice(0, 200)}`);
    }
  },
};
