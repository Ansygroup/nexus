// E2E (real, not mocked): register repo.analyze at a pinned commit -> contract test on GitHub Actions -> discovery and invocation
// through an MCP client over stdio -> structured result with execution evidence. Needs NEXUS_GH_TOKEN_FILE and network.
// Usage: PIN=<40-hex commit containing capability-run.yml> NEXUS_GH_TOKEN_FILE=... node tests/e2e_repo_analyze.mjs OUTDIR
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { Gateway } from '../gateway.mjs';
import { ActionsRuntime } from '../runtime_actions.mjs';

const OUT = process.argv[2] || '/tmp/e2e-out'; fs.mkdirSync(OUT, { recursive: true });
const PIN = process.env.PIN; if (!/^[0-9a-f]{40}$/.test(PIN || '')) throw new Error('PIN must be a 40-hex commit');
const data = path.join(OUT, 'data'); fs.rmSync(data, { recursive: true, force: true });
const token = fs.readFileSync(process.env.NEXUS_GH_TOKEN_FILE, 'utf8').trim();
const manifest = JSON.parse(fs.readFileSync(new URL('../../../capabilities/repo-analyze/nexus.manifest.json', import.meta.url), 'utf8'));
let n = 0, fail = 0; const check = (name, ok, d = '') => { n++; if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const gw = new Gateway({ dataDir: data, runtime: new ActionsRuntime({ owner: 'Ansygroup', repo: 'nexus', token }) });

// 1 register (claimed), refuse invocation before verification
gw.register({ manifest, repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'repo.analyze': [{ input: { repo: 'Ansygroup/nexus' } }] } });
check('registered at level claimed', gw.describe('repo.analyze').level === 'claimed');
const early = await gw.invoke('repo.analyze', { repo: 'BurntSushi/ripgrep' });
check('invoke refused before verification', !early.ok && early.error.code === 'not_verified');
// 2 invalid input never reaches the runtime
const bad = await gw.run(gw.describe('repo.analyze'), { repo: 5 }, { purpose: 'negative_test' });
check('invalid input rejected without execution', !bad.ok && bad.error.code === 'invalid_input' && !fs.existsSync(path.join(data, 'executions.jsonl')));
// 3 contract test on the real runtime
const v = await gw.verify('repo.analyze');
check('the contract test passed on Actions and recorded evidence, and the level stays the core\'s', v.ok && v.level === 'claimed' && gw.describe('repo.analyze').evidence.some((e) => e.type === 'contract_test'), JSON.stringify(v));
gw.applyCoreLevels([{ key: 'repo.analyze', evidence_level: 'tested' }]); // the core reporting tested is what makes it callable
check('the core reporting tested is what makes it callable', gw.describe('repo.analyze').level === 'tested');
// 4 external agent over MCP stdio
const child = spawn('node', [new URL('../mcp.mjs', import.meta.url).pathname], { env: { ...process.env, NEXUS_GATEWAY_DATA: data, NEXUS_GH_TOKEN_FILE: process.env.NEXUS_GH_TOKEN_FILE }, stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map(); let id = 0;
readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
const rpc = (method, params) => new Promise((res) => { const i = ++id; pending.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'external-agent', version: '0' } });
check('mcp initialize', init.result?.serverInfo?.name === 'nexus-gateway');
const tools = await rpc('tools/list', {});
const toolNames = tools.result.tools.map((t) => t.name).sort().join();
check('mcp lists 4 tools', toolNames === 'describe_capability,find_capability,invoke_capability,run_plan', toolNames);
const found = JSON.parse((await rpc('tools/call', { name: 'find_capability', arguments: { query: 'analyze repository', min_level: 'tested' } })).result.content[0].text);
check('capability discoverable by keyword at level >= tested', found.length === 1 && found[0].key === 'repo.analyze' && found[0].level === 'tested');
const none = JSON.parse((await rpc('tools/call', { name: 'find_capability', arguments: { query: 'analyze', min_level: 'executed' } })).result.content[0].text);
check('not listed at level executed before a real invocation', none.length === 0);
const inv = await rpc('tools/call', { name: 'invoke_capability', arguments: { key: 'repo.analyze', input: { repo: 'BurntSushi/ripgrep' } } });
const r = JSON.parse(inv.result.content[0].text);
check('invocation returned structured output', r.ok && r.output.repo === 'BurntSushi/ripgrep' && /^[0-9a-f]{40}$/.test(r.output.commit_sha) && r.output.code_executed === false, JSON.stringify(r).slice(0, 300));
check('execution evidence has run url + pinned sha', /actions\/runs\/\d+$/.test(r.execution?.run_url || '') && r.execution.pinned_commit_sha === PIN && r.execution.run_commit_sha !== PIN);
check('the level is still the core level (no local executed claim)', r.level === 'tested');
child.kill();
// 5 audit trail + cleanup
const log = fs.readFileSync(path.join(data, 'executions.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
check('audit log has contract_test + invocation records', log.length === 2 && log[0].purpose === 'contract_test' && log[1].purpose === 'invocation');
const tok = token; const br = await fetch(`https://api.github.com/repos/Ansygroup/nexus/branches?per_page=100`, { headers: { Authorization: `Bearer ${tok}` } }).then((x) => x.json());
check('runner branches cleaned up (no cap/* left)', !br.some((b) => b.name.startsWith('cap/')));
fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify({ pinned_commit_sha: PIN, capability: gw.describe('repo.analyze'), executions: log, sample_output: r.output }, null, 2));
console.log(`RESULT ${n - fail}/${n} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
