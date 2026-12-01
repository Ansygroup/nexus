// Live tier of the NEXUS MVP lifecycle e2e. Needs a running nexus-core (NEXUS_BASE, NEXUS_ROOT_TOKEN) started with
// NEXUS_GITHUB_MODE=fake NEXUS_GITHUB_FIXTURES=<dir written by e2e_lifecycle.py --prepare-live>. No network, no project code runs.
// Input: path to plan JSON from e2e_lifecycle.py. Output: one JSON line per step {fixture, step, status, detail}.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Nexus } from '../../../services/core/sim/nexus_client.mjs';

const BASE = process.env.NEXUS_BASE, TOKEN = process.env.NEXUS_ROOT_TOKEN;
const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const nx = new Nexus(BASE, TOKEN);
const sfx = crypto.randomBytes(3).toString('hex');
const out = (fixture, step, ok, detail = '') => console.log(JSON.stringify({ fixture, step, status: ok ? 'PASS' : 'FAIL', detail: String(detail).slice(0, 300) }));
const J = (r) => JSON.stringify(r.json ?? r.text).slice(0, 250);
const org = async (n) => { const r = await nx.rootCall('POST', '/v1/sandbox/orgs', { name: n }); if (r.status !== 201) throw new Error('org ' + r.text); return { id: r.json.org_id, token: r.json.dev_token }; };
const call = (o, m, p, b) => nx.orgCall(o.token, m, p, b);

const A = await org(`e2e-owner-${sfx}`), B = await org(`e2e-consumer-${sfx}`);
for (const f of plan.fixtures) {
  const name = f.name;
  // 1 register + 2 pin: GitHub project at the fake-GitHub branch head; server must resolve to the pinned SHA
  const reg = await call(A, 'POST', '/v1/projects/github', { provider: 'github', owner: plan.owner, repository: name, visibility: 'public', name: `${name}-${sfx}` });
  out(name, 'register', reg.status === 201, `${reg.status} ${reg.status === 201 ? '' : J(reg)}`);
  if (reg.status !== 201) continue;
  out(name, 'pin', reg.json.version.commit_sha === f.commit_sha, `server=${reg.json.version.commit_sha} lock=${f.commit_sha}`);
  const pid = reg.json.project.id;
  // 3-4 analyze with the adapter manifest, public (licence must be permissive)
  const an = await call(A, 'POST', `/v1/projects/${pid}/analyze`, { manifest: f.manifest, visibility: 'public' });
  out(name, 'analyze+manifest', an.status === 201, `${an.status} ${an.status === 201 ? '' : J(an)}`);
  if (an.status !== 201) continue;
  const cap = an.json.capabilities.find((c) => c.key === f.capability_key);
  // 7 publish/8 discover: consumer org sees the public capability with the pinned SHA, claimed level, not runnable
  const lst = await call(B, 'GET', `/v1/capabilities?key=${encodeURIComponent(f.capability_key)}`);
  const found = (lst.json?.items || []).find((c) => c.id === cap?.id);
  out(name, 'publish+discover', lst.status === 200 && !!found, `${lst.status} found=${!!found}`);
  const g = await call(B, 'GET', `/v1/capabilities/${cap.id}`);
  out(name, 'discover.detail', g.status === 200 && g.json.commit_sha === f.commit_sha && g.json.evidence_level === 'claimed', `${g.status} sha=${g.json?.commit_sha} level=${g.json?.evidence_level}`);
  // 9 invoke on the mock runtime (real container runtime is gated off); result must equal the local contract-test output
  const ex = await call(B, 'POST', `/v1/capabilities/${cap.id}/executions`, { input: f.input });
  const same = JSON.stringify(Object.fromEntries(Object.entries(ex.json?.result || {}).sort())) === JSON.stringify(Object.fromEntries(Object.entries(f.expected_output).sort()));
  out(name, 'invoke', ex.status === 201 && ex.json.status === 'succeeded' && same, `${ex.status} runtime=${ex.json?.runtime} result=${JSON.stringify(ex.json?.result)} expected=${JSON.stringify(f.expected_output)}`);
  // 10 evidence: a mock run must NOT raise the evidence level; the execution record is retrievable
  const gx = await call(B, 'GET', `/v1/executions/${ex.json?.execution_id}`);
  const g2 = await call(B, 'GET', `/v1/capabilities/${cap.id}`);
  out(name, 'evidence', gx.status === 200 && g2.json?.evidence_level === 'claimed' && g2.json?.runnable === false, `exec=${gx.status} level=${g2.json?.evidence_level} runnable=${g2.json?.runnable}`);
}
