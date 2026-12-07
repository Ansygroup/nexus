#!/usr/bin/env node
// Minimal MCP server (stdio, JSON-RPC 2.0, newline-delimited) so any MCP client can discover and call NEXUS capabilities.
// Tools: find_capability, describe_capability, invoke_capability. No SDK dependency.
import readline from 'node:readline';
import fs from 'node:fs';
import { Gateway } from './gateway.mjs';
import { Planner } from './planner.mjs';
import { ActionsRuntime } from './runtime_actions.mjs';
import { RustRegistry } from './rust_registry.mjs';

const token = process.env.NEXUS_GH_TOKEN_FILE ? fs.readFileSync(process.env.NEXUS_GH_TOKEN_FILE, 'utf8').trim() : process.env.NEXUS_GH_TOKEN;
// The level is the core's, not this process's memory: with NEXUS_CORE_URL set, every level this server answers with
// is read from the core's registry (cached for a few seconds, so one search does not make one request per capability).
// An unreachable core reports nothing, and nothing means `claimed` - the ladder fails closed, never open.
function coreLevelResolver(url) {
  const reg = new RustRegistry({ base: url, orgToken: process.env.NEXUS_CORE_TOKEN || '', rootToken: process.env.NEXUS_CORE_ROOT_TOKEN || '' });
  let snap = { at: 0, byKey: new Map() };
  return async (c) => {
    if (Date.now() - snap.at > 5000) {
      try { snap = { at: Date.now(), byKey: new Map((await reg.list()).map((i) => [i.key, i.evidence_level])) }; }
      catch { snap = { at: Date.now(), byKey: new Map() }; }
    }
    return snap.byKey.get(c.key) ?? 'claimed';
  };
}
const coreUrl = process.env.NEXUS_CORE_URL;
// This server can serve GitHub Actions and nothing else. A capability that declares http or mcp_stdio is refused with
// runtime_unavailable instead of being dispatched to Actions, where it would run somewhere it was never tested.
const gw = new Gateway({ dataDir: process.env.NEXUS_GATEWAY_DATA || new URL('./data', import.meta.url).pathname, levelOf: coreUrl ? coreLevelResolver(coreUrl) : null, runtimes: { github_actions: new ActionsRuntime({ owner: process.env.NEXUS_RUNNER_OWNER || 'Ansygroup', repo: process.env.NEXUS_RUNNER_REPO || 'nexus', token }) } });
const planner = new Planner(gw);
const TOOLS = [
  { name: 'run_plan', description: 'Run a multi-capability plan: steps [{id, capability, input}], input values may be {"$ref":"stepId.field"}. Validated before any execution; only tested/executed capabilities.', inputSchema: { type: 'object', required: ['steps'], properties: { steps: { type: 'array', items: { type: 'object' } } } } },
  { name: 'find_capability', description: 'Search NEXUS capabilities by keyword and minimum trust level (claimed|detected|tested|executed).', inputSchema: { type: 'object', properties: { query: { type: 'string' }, min_level: { type: 'string', enum: ['claimed', 'detected', 'tested', 'executed'] } } } },
  { name: 'describe_capability', description: 'Full contract, trust level and evidence of one capability.', inputSchema: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } } },
  { name: 'invoke_capability', description: 'Invoke a verified (tested or executed) capability. Returns structured output plus execution evidence.', inputSchema: { type: 'object', required: ['key', 'input'], properties: { key: { type: 'string' }, input: { type: 'object' } } } },
];
const text = (o, err) => ({ content: [{ type: 'text', text: JSON.stringify(o, null, 2) }], isError: !!err });
async function call(name, a) {
  if (name === 'find_capability') return text(await gw.search(a));
  if (name === 'describe_capability') return text(await gw.describeLive(a.key));
  if (name === 'invoke_capability') { const r = await gw.invoke(a.key, a.input); return text(r, !r.ok); }
  if (name === 'run_plan') { const r = await planner.run(a.steps); return text(r, !r.ok); }
  throw new Error('unknown tool');
}
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', async (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  try {
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'nexus-gateway', version: '0.4.0' } } });
    else if (m.method === 'tools/list') send({ id: m.id, result: { tools: TOOLS } });
    else if (m.method === 'tools/call') send({ id: m.id, result: await call(m.params.name, m.params.arguments || {}) });
    else if (m.method === 'ping') send({ id: m.id, result: {} });
    else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'method not found' } });
  } catch (e) { if (m.id !== undefined) send({ id: m.id, error: { code: -32000, message: String(e.message || e) } }); }
});
