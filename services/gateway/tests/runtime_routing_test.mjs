// A capability declares the runtime it needs. The gateway must serve that runtime or refuse: dispatching an http
// capability to GitHub Actions is how it runs somewhere it was never tested, and the execution record then says
// `github_actions` for something that was never an Actions run.
// Offline: the Actions runtime here is a labelled fake that counts calls, so "refused" is measurable as zero calls.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { Gateway } from '../gateway.mjs';

let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(d).slice(0, 300)}`); };
const SHA = 'a'.repeat(40);
const cap = (key, kinds) => ({ key, description: key, input_schema: { type: 'object', required: [], properties: {} }, output_schema: { type: 'object', required: [], properties: {} }, runtime: { kinds }, permissions: {}, execution_policy: {}, entrypoint: {} });
const man = { capabilities: [cap('http.only', ['http']), cap('act.run', ['github_actions'])] };

const actions = { calls: 0, async execute({ commitSha }) { actions.calls++; return { status: 'succeeded', output: {}, meta: { pinned_commit_sha: commitSha }, run_id: 1, run_url: 'https://example.invalid/1', events: [] }; } };
const mk = (opts) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-'));
  const gw = new Gateway({ dataDir: dir, ...opts });
  gw.register({ manifest: man, repo: 'o/r', commitSha: SHA, examples: { 'http.only': [{ input: {} }], 'act.run': [{ input: {} }] } });
  gw.applyCoreLevels([{ key: 'http.only', evidence_level: 'tested' }, { key: 'act.run', evidence_level: 'tested' }]);
  return { gw, dir };
};

// 1. a gateway that serves only github_actions
const { gw, dir } = mk({ runtime: actions, runtimes: { github_actions: actions } });
const refused = await gw.invoke('http.only', {});
t('an http capability is refused, not dispatched to Actions', refused.ok === false && refused.error?.code === 'runtime_unavailable', JSON.stringify(refused).slice(0, 200));
t('...and nothing reached the Actions runtime (zero calls)', actions.calls === 0, `calls=${actions.calls}`);
t('...and no execution record was written for it', !fs.existsSync(path.join(dir, 'executions.jsonl')), 'executions.jsonl exists');

// 2. the runtime the capability does declare is the one that runs it, and the record says so
const ran = await gw.invoke('act.run', {});
const rec = fs.readFileSync(path.join(dir, 'executions.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))[0];
t('a github_actions capability still runs, on the Actions runtime', ran.ok === true && actions.calls === 1, JSON.stringify(ran).slice(0, 200));
t('the execution record names the runtime that ran it', rec.runtime === 'github_actions', rec.runtime);

// 3. Negative control: the old single-runtime gateway (no `runtimes` map) sends the same http capability to Actions.
// That is what the check above would go back to if the routing were dropped.
const old = mk({ runtime: actions });
const before = actions.calls;
const misrouted = await old.gw.invoke('http.only', {});
t('negative control: without the runtimes map the same capability goes to Actions, so the check above can fail',
  misrouted.ok === true && actions.calls === before + 1, `ok=${misrouted.ok} calls=${actions.calls - before}`);

console.log(`RESULT ${n - f}/${n} passed, ${f} failed`); process.exit(f ? 1 : 0);
