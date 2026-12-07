// REAL MCP server tests: services/gateway/mcp.mjs is started as a child process and spoken to over real stdio
// pipes with real JSON-RPC lines. No mocks: the server process is real, and the capability it discovers is a
// real HTTP fixture reached over a real socket when the gateway contract-tested it.
//
// This is the other direction from mcp_adapter_test.mjs (which consumes an external MCP server's tools). Here
// NEXUS is the server: any MCP client can list its tools, search capabilities by trust level, read a contract,
// and invoke one - and nothing runs before the gateway has verified the capability.
//
// Formerly a known limit, closed 2026-12-07: mcp.mjs built its gateway with the GitHub-Actions runtime and used it
// for every capability, so an http/mcp_stdio capability would have been dispatched to Actions. The gateway now picks
// the runtime named in the capability's runtime.kinds and refuses with runtime_unavailable when it cannot serve it
// (services/gateway/tests/runtime_routing_test.mjs). This test still does not invoke an http capability here, because
// what it proves is the gates, not the routing.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { Gateway } from '../gateway.mjs'; import { OpenApiAdapter } from '../openapi_adapter.mjs';
import { startFixture } from './openapi_fixture_server.mjs';

let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };

// 1. a registry the server can load: two capabilities verified through a real contract test, one left claimed
const spec = JSON.parse(fs.readFileSync(new URL('./openapi_fixture_spec.json', import.meta.url), 'utf8'));
const fx = await startFixture();
const ad = new OpenApiAdapter({ name: 'ref', spec, baseUrl: `http://127.0.0.1:${fx.port}`, timeoutMs: 800 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpsrv-'));
const gw = new Gateway({ dataDir: dir, runtime: ad.runtime() });
ad.register(gw, { 'api.ref.getpet': [{ input: { 'path:id': 1 } }], 'api.ref.listpets': [{ input: { 'query:limit': 2 } }], 'api.ref.boom': [{ input: {} }] });
const v1 = await gw.verify('api.ref.getpet'); const v2 = await gw.verify('api.ref.listpets');
gw.applyCoreLevels([{ key: 'api.ref.getpet', evidence_level: 'tested' }, { key: 'api.ref.listpets', evidence_level: 'tested' }]);
t('seed: two capabilities contract-tested and reported `tested` by the core, one left `claimed`',
  v1.ok && v2.ok && gw.describe('api.ref.getpet').level === 'tested' && gw.describe('api.ref.boom').level === 'claimed');

// 2. the real server process
const child = spawn(process.execPath, [new URL('../mcp.mjs', import.meta.url).pathname], {
  env: { ...process.env, NEXUS_GATEWAY_DATA: dir }, stdio: ['pipe', 'pipe', 'pipe'],
});
let stderr = ''; child.stderr.on('data', (d) => { stderr += d; });
const pending = new Map(); let id = 0;
readline.createInterface({ input: child.stdout }).on('line', (l) => { let m; try { m = JSON.parse(l); } catch { return; } pending.get(m.id)?.(m); pending.delete(m.id); });
const rpc = (method, params) => new Promise((res, rej) => {
  const i = ++id; pending.set(i, res);
  setTimeout(() => rej(new Error('no answer to ' + method + ' within 5s')), 5000);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
});
const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return { isError: r.result?.isError === true, body: r.result?.content?.[0]?.text ? JSON.parse(r.result.content[0].text) : null, raw: r }; };

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'external-agent', version: '0' } });
t('real initialize over stdio: serverInfo nexus-gateway, protocol version echoed',
  init.result?.serverInfo?.name === 'nexus-gateway' && init.result?.protocolVersion === '2025-06-18', JSON.stringify(init).slice(0, 200));

const tools = await rpc('tools/list', {});
const names = (tools.result?.tools || []).map((x) => x.name).sort().join();
t('tools/list: the four documented tools, each with an inputSchema',
  names === 'describe_capability,find_capability,invoke_capability,run_plan' && tools.result.tools.every((x) => x.inputSchema?.type === 'object'), names);

const found = await call('find_capability', { query: 'pet', min_level: 'tested' });
t('find_capability: keyword search filtered by trust level returns the two tested capabilities and not the claimed one',
  !found.isError && found.body.length === 2 && found.body.every((c) => c.level === 'tested') && !found.body.some((c) => c.key === 'api.ref.boom'), JSON.stringify(found.body).slice(0, 300));

const none = await call('find_capability', { query: 'pet', min_level: 'executed' });
t('find_capability at level `executed` is empty: nothing has been invoked yet',
  !none.isError && Array.isArray(none.body) && none.body.length === 0, JSON.stringify(none.body).slice(0, 200));

const desc = await call('describe_capability', { key: 'api.ref.getpet' });
t('describe_capability: full contract (required path:id, level, runtime kinds)',
  !desc.isError && desc.body.key === 'api.ref.getpet' && desc.body.input_schema?.required?.includes('path:id') && desc.body.level === 'tested' && Array.isArray(desc.body.runtime?.kinds), JSON.stringify(desc.body).slice(0, 300));

const before = fx.state.requests;
const refused = await call('invoke_capability', { key: 'api.ref.boom', input: {} });
t('invoke_capability on a claimed capability is refused with not_verified and reaches no server',
  refused.isError && refused.body?.error?.code === 'not_verified' && fx.state.requests === before, JSON.stringify(refused.body).slice(0, 200));

const plan = await call('run_plan', { steps: [{ id: 's1', capability: 'api.ref.boom', input: {} }] });
t('run_plan refuses a step whose capability is unverified, before any execution',
  plan.isError && fx.state.requests === before, JSON.stringify(plan.body).slice(0, 300));

const badTool = await rpc('tools/call', { name: 'delete_everything', arguments: {} });
t('unknown tool name -> JSON-RPC error, never a silent success',
  badTool.error?.code === -32000 && /unknown tool/.test(badTool.error?.message || ''), JSON.stringify(badTool).slice(0, 200));

const badMethod = await rpc('tools/nonexistent', {});
t('unknown method -> JSON-RPC -32601 method not found', badMethod.error?.code === -32601, JSON.stringify(badMethod).slice(0, 200));

child.stdin.write('this is not json\n');
const ping = await rpc('ping', {});
t('a malformed line does not kill the server: the next request still answers',
  ping.result !== undefined && stderr === '', `stderr=${stderr.slice(0, 200)}`);

child.kill(); await fx.close();
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
