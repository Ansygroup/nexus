// REAL: services/gateway/mcp.mjs is started as a child process over stdio, and the trust level it answers with is read
// from a real HTTP core over a real socket. The gateway's own data file says `tested`; the core says `claimed`.
// The server must answer with the core's answer. Without NEXUS_CORE_URL the same file answers `tested`, which is what
// makes this a test of the wiring and not of the file.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { Gateway } from '../gateway.mjs';

let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : '  -> ' + String(d).slice(0, 300)}`); };
const SHA = 'a'.repeat(40);
const man = { capabilities: [{ key: 'x.y', description: 'a test capability', input_schema: { type: 'object', required: [], properties: {} }, output_schema: { type: 'object', required: [], properties: {} }, runtime: { kinds: ['github_actions'] }, permissions: {}, execution_policy: {}, entrypoint: {} }] };

// The gateway's own record: this capability is at `tested` in its file.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcplvl-'));
const gw = new Gateway({ dataDir: dir, runtime: { async execute() { throw new Error('never executed in this test'); } } });
gw.register({ manifest: man, repo: 'o/r', commitSha: SHA, examples: { 'x.y': [{ input: {} }] } });
gw.applyCoreLevels([{ key: 'x.y', evidence_level: 'tested' }]);
t('seed: the gateway file says tested', gw.describe('x.y').level === 'tested', gw.describe('x.y').level);

// A real core over a real socket: it reports the same capability as `claimed`.
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/v1/capabilities')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ items: [{ key: 'x.y', evidence_level: 'claimed' }] })); return; }
  res.writeHead(404); res.end('{}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const coreUrl = `http://127.0.0.1:${server.address().port}`;

const start = (env) => {
  const child = spawn(process.execPath, [new URL('../mcp.mjs', import.meta.url).pathname], { env: { ...process.env, NEXUS_GATEWAY_DATA: dir, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map(); let id = 0;
  readline.createInterface({ input: child.stdout }).on('line', (l) => { let m; try { m = JSON.parse(l); } catch { return; } pending.get(m.id)?.(m); pending.delete(m.id); });
  const rpc = (method, params) => new Promise((res, rej) => { const i = ++id; pending.set(i, res); setTimeout(() => rej(new Error('no answer to ' + method)), 5000); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
  const find = async (min) => JSON.parse((await rpc('tools/call', { name: 'find_capability', arguments: { query: 'x', min_level: min } })).result.content[0].text);
  return { child, find, rpc };
};

const wired = start({ NEXUS_CORE_URL: coreUrl, NEXUS_CORE_TOKEN: 'test-token' });
const fromCore = await wired.find('tested');
t('with the core wired in, a capability the core calls claimed is not listed as tested', Array.isArray(fromCore) && fromCore.length === 0, JSON.stringify(fromCore));
const desc = JSON.parse((await wired.rpc('tools/call', { name: 'describe_capability', arguments: { key: 'x.y' } })).result.content[0].text);
t('describe_capability reports the level the core reports, not the copy in the file', desc.level === 'claimed' && desc.level_source === 'core', JSON.stringify({ level: desc.level, source: desc.level_source }));
const atClaimed = await wired.find('claimed');
t('...and it is still listed at the level the core does report', Array.isArray(atClaimed) && atClaimed.length === 1 && atClaimed[0].level === 'claimed', JSON.stringify(atClaimed));
wired.child.kill();

// Negative control: same data file, no core configured -> the file's own `tested` comes back, so the check above
// is testing the wiring and would fail if the resolver were dropped.
const unwired = start({ NEXUS_CORE_URL: '' });
const fromFile = await unwired.find('tested');
t('negative control: without the core wired in, the same file answers tested (so the check above can fail)', Array.isArray(fromFile) && fromFile.length === 1 && fromFile[0].level === 'tested', JSON.stringify(fromFile));
unwired.child.kill();
server.close();

// Fail closed: a core that cannot be reached must not answer with the cached level.
const dead = start({ NEXUS_CORE_URL: 'http://127.0.0.1:1', NEXUS_CORE_TOKEN: 'x' });
const unreachable = await dead.find('tested');
t('an unreachable core reports nothing, so nothing is listed as tested (fail closed)', Array.isArray(unreachable) && unreachable.length === 0, JSON.stringify(unreachable));
dead.child.kill();

console.log(`RESULT ${n - f}/${n} passed, ${f} failed`); process.exit(f ? 1 : 0);
