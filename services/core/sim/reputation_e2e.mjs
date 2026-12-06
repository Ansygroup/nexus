// Reputation E2E (M3): GET /v1/agents/{id}/reputation — aggregation math against a real DB.
// Events are seeded straight into Postgres (test setup, psql); the read path under test is the real endpoint.
// Needs: nexus-core on NEXUS_BASE, Postgres at NEXUS_DB_URL, psql at PSQL. Prints PASS/FAIL + RESULT.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Nexus, SandboxAgent, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the suite does not run on the root token.
await mintSuiteTokens(nx, 'reputation-e2e');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sfx = crypto.randomBytes(3).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

async function main() {
  if (!DB || !PSQL) throw new Error('NEXUS_DB_URL and PSQL are required');
  const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `rep-${sfx}` });
  if (org.status !== 201) throw new Error('org ' + org.text);
  const a = new SandboxAgent(nx, `rep-agent-${sfx}`, 'Reputable');
  await a.register(org.json.org_id, org.json.dev_token);
  const empty = new SandboxAgent(nx, `rep-empty-${sfx}`, 'No history');
  await empty.register(org.json.org_id, org.json.dev_token);

  // Seed: 3 task_success (one 60 days old), 1 task_fail, 1 late, 1 dispute_lost, 1 dispute_won, 1 price_kept.
  sql(`INSERT INTO reputation_events(agent_id, kind, evidence_ref, at, weight) VALUES
       ('${a.id}','task_success','seed-old',  now() - interval '60 days', 1),
       ('${a.id}','task_success','seed-s1',   now() - interval '2 days', 1),
       ('${a.id}','task_success','seed-s2',   now() - interval '1 days', 2),
       ('${a.id}','task_fail',   'seed-f1',   now() - interval '3 days', 1),
       ('${a.id}','late',        'seed-l1',   now() - interval '4 days', 1),
       ('${a.id}','dispute_lost','seed-dl',   now() - interval '5 days', 1),
       ('${a.id}','dispute_won', 'seed-dw',   now() - interval '6 days', 1),
       ('${a.id}','price_kept',  'seed-pk',   now() - interval '7 days', 1)`);

  const r = await nx.raw('GET', `/v1/agents/${a.id}/reputation`);
  const bk = (k) => r.json?.by_kind?.find((x) => x.kind === k);
  check('T-REP-1', 'aggregate: 8 events, per-kind counts + weight sums correct',
    r.status === 200 && bk('task_success')?.count === 3 && bk('task_success')?.weight_sum === 4 && bk('task_fail')?.count === 1 && bk('price_kept')?.count === 1 && bk('dispute_won')?.count === 1, j(r));
  check('T-REP-2', 'trust block: sample 4 (success+fail), success_rate 0.75, disputes_lost 1',
    r.json?.trust?.sample_size === 4 && r.json?.trust?.success_rate === 0.75 && r.json?.trust?.disputes_lost === 1, j(r));
  check('T-REP-3', '30-day window excludes the 60-day-old success: sample 3, rate 2/3',
    r.json?.last_30d?.sample_size === 3 && Math.abs(r.json?.last_30d?.success_rate - 2 / 3) < 1e-9, j(r));
  check('T-REP-4', 'recent_events newest first (seed-s2 has weight 2), capped list shape',
    Array.isArray(r.json?.recent_events) && r.json.recent_events.length === 8 && r.json.recent_events[0].kind === 'task_success' && r.json.recent_events[0].weight === 2, j(r));

  const rE = await nx.raw('GET', `/v1/agents/${empty.id}/reputation`);
  check('T-REP-5', 'agent with no events: sample 0, null rates, empty lists',
    rE.status === 200 && rE.json?.trust?.sample_size === 0 && rE.json?.trust?.success_rate === null && rE.json?.last_30d?.sample_size === 0 && rE.json?.by_kind?.length === 0 && rE.json?.recent_events?.length === 0, j(rE));

  const r404 = await nx.raw('GET', `/v1/agents/${crypto.randomUUID()}/reputation`);
  check('T-REP-6', 'unknown agent -> 404', r404.status === 404, j(r404));

  const g = await nx.raw('GET', `/v1/agents/${a.id}`);
  check('T-REP-7', 'consistent with get_agent trust (same success_rate)',
    g.status === 200 && g.json?.trust?.success_rate === r.json?.trust?.success_rate, j(g));

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
