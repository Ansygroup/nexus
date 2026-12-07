// ADR-030: the timer GitHub will not give us. A Cron Trigger on the free Workers plan calls the
// guard, not scout.yml, so the "did scout already run today" decision stays in one place
// (.github/workflows/scout-guard.yml) and this worker never causes a second run.
const OWNER = 'Ansygroup';
const REPO = 'nexus';
const WORKFLOW = 'scout-guard.yml';
const REF = 'main';

export function dispatchRequest(token, { owner = OWNER, repo = REPO, workflow = WORKFLOW, ref = REF } = {}) {
  if (!token) throw new Error('no token: set the GH_TOKEN secret (a fine-grained token with Actions: write on this repo)');
  return new Request(`https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'nexus-scout-timer',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref }),
  });
}

export async function scheduledHandler(env, fetchImpl = fetch) {
  const req = dispatchRequest(env?.GH_TOKEN);
  const res = await fetchImpl(req);
  // 204 is the documented answer to a dispatch; anything else is a failure worth logging loudly.
  const body = res.status === 204 ? '' : await res.text();
  console.log(JSON.stringify({ event: 'scout-guard dispatch', workflow: WORKFLOW, status: res.status, body: body.slice(0, 300) }));
  if (res.status !== 204) throw new Error(`dispatch failed: ${res.status} ${body.slice(0, 300)}`);
  return res.status;
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(scheduledHandler(env));
  },
};
