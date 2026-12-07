// REAL MCP adapter tests: our reference MCP server over real stdio pipes, real JSON-RPC handshake/list/call.
// No mocks anywhere: the client spawns the actual server process. Offline (no network).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { McpAdapter, sanitizeSchema } from '../mcp_adapter.mjs';
let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const SERVER = new URL('./mcp_ref_server.mjs', import.meta.url).pathname;
const ad = new McpAdapter({ name: 'ref', command: 'node', args: [SERVER] });
const tools = await ad.connect();
t('real initialize + tools/list: 3 tools, serverInfo pinned', tools.length === 3 && ad.serverInfo?.name === 'nexus-ref-mcp' && /^[0-9a-f]{40}$/.test(ad.pin));
const schemaCheck = sanitizeSchema({ type: 'object', properties: { x: { type: 'string', pattern: '^a$', minLength: 1 } }, patternProperties: { '^_': {} } });
t('sanitizeSchema drops unsupported keywords (pattern, patternProperties), keeps the subset',
  !('pattern' in (schemaCheck.out.properties.x)) && schemaCheck.out.properties.x.minLength === 1 && !('patternProperties' in schemaCheck.out) && schemaCheck.dropped.includes('pattern') && schemaCheck.dropped.includes('patternProperties'));
const m = ad.manifest();
t('manifest: 3 capabilities mcp.ref.* with sanitized schemas (echo has no pattern, keeps minLength)',
  m.capabilities.length === 3 && m.capabilities.every((c) => c.key.startsWith('mcp.ref.')) && !JSON.stringify(m.capabilities.find((c) => c.key === 'mcp.ref.echo').input_schema).includes('pattern') && m.capabilities.find((c) => c.key === 'mcp.ref.echo').input_schema.properties.text.minLength === 1);
t('schema weakening is honestly recorded in the description', m.capabilities.find((c) => c.key === 'mcp.ref.echo').description.includes('dropped pattern'));
const gw = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'mcpad-')), runtime: ad.runtime() });
const keys = ad.register(gw, { 'mcp.ref.echo': [{ input: { text: 'hello' } }], 'mcp.ref.add': [{ input: { a: 2, b: 3 } }], 'mcp.ref.fail': [{ input: {} }] });
t('registered as claimed', keys.length === 3 && keys.every((k) => gw.describe(k).level === 'claimed'));
t('invoke refused while claimed', (await gw.invoke('mcp.ref.echo', { text: 'hi' })).error?.code === 'not_verified');
const v1 = await gw.verify('mcp.ref.echo'); const v2 = await gw.verify('mcp.ref.add');
t('contract tests ran REAL tools/call over stdio, and the level stays the core\'s', v1.ok && v2.ok && v1.level === 'claimed' && v2.level === 'claimed' && gw.describe('mcp.ref.echo').evidence.some((e) => e.type === 'contract_test'), JSON.stringify([v1, v2]).slice(0, 300));
gw.applyCoreLevels([{ key: 'mcp.ref.echo', evidence_level: 'tested' }, { key: 'mcp.ref.add', evidence_level: 'tested' }]);
t('the core reporting tested is what makes them callable', gw.describe('mcp.ref.echo').level === 'tested' && gw.describe('mcp.ref.add').level === 'tested');
const callsBefore = ad.client.calls;
const r = await gw.invoke('mcp.ref.echo', { text: 'hello world' });
t('real invoke: echo output, level still the core\'s, stdio run ref', r.ok && r.output.echo === 'hello world' && r.output.length === 11 && gw.describe('mcp.ref.echo').level === 'tested' && (r.execution.run_url || '').startsWith('mcp+stdio://ref/echo'), JSON.stringify(r).slice(0, 300));
const r2 = await gw.invoke('mcp.ref.add', { a: 40, b: 2 });
t('structuredContent output works (sum=42)', r2.ok && r2.output.sum === 42, JSON.stringify(r2).slice(0, 200));
const bad = await gw.invoke('mcp.ref.echo', { text: 5 });
t('wrong-type input refused BEFORE any call reaches the server', bad.error?.code === 'invalid_input' && ad.client.calls === callsBefore + 2, JSON.stringify(bad).slice(0, 200));
await gw.verify('mcp.ref.fail').catch(() => {});
const rf = await gw.invoke('mcp.ref.fail', {});
t('tool isError -> clean failure, never a fake pass', !rf.ok, JSON.stringify(rf).slice(0, 200));
ad.close();
const rc = await gw.invoke('mcp.ref.echo', { text: 'x' });
t('after close, invoke fails cleanly (no hang, no crash)', !rc.ok, JSON.stringify(rc).slice(0, 200));
const badAd = new McpAdapter({ name: 'gone', command: 'definitely-not-a-real-binary-xyz', args: [] });
let refused = false; try { await badAd.connect(); } catch { refused = true; }
t('dead server command -> connect fails, nothing registered', refused && badAd.tools.length === 0);
badAd.close();
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
