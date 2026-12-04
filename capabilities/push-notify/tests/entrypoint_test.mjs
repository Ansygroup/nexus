// push.notify entrypoint tests, offline: a loopback stub stands in for ntfy, so nothing is ever published to a
// real server. What is asserted is the request the program makes (method, path, headers, body), what it writes
// when the server accepts, and what it does when the input or the server refuses.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

let n = 0, f = 0;
const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + d}`); };

const seen = [];
let reply = { status: 200, body: { id: 'msg_abc123', time: 1764000000 } };
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'push-notify-'));

// spawn, not execFileSync: this process is also the stub server, and a synchronous child would block the event
// loop that has to answer it.
const exec = (args, env) => new Promise((resolve) => {
  const child = spawn('node', args, { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  child.on('close', (code) => resolve({ code, stderr: stderr.slice(0, 200) }));
});
const run = async (input) => {
  const inp = path.join(DIR, `in-${n}.json`);
  const outp = path.join(DIR, `out-${n}.json`);
  fs.writeFileSync(inp, JSON.stringify(input));
  const { code, stderr } = await exec(['capabilities/push-notify/entrypoint.mjs', inp, outp], { NEXUS_NTFY_BASE: BASE });
  const out = fs.existsSync(outp) ? JSON.parse(fs.readFileSync(outp, 'utf8')) : null;
  return { code, out, stderr };
};

// 1. an accepted publish
let r = await run({ topic: 'ansy-test', message: 'hello world', title: 'Build', priority: '4', tags: 'white_check_mark' });
const req = seen[0] || {};
t('accepted publish: exit 0 and ok=true with the server message id',
  r.code === 0 && r.out?.ok === true && r.out.message_id === 'msg_abc123' && r.out.http_status === 200, JSON.stringify(r));
t('the request is one POST to /<topic> with the message as the body',
  req.method === 'POST' && req.url === '/ansy-test' && req.body === 'hello world', JSON.stringify({ m: req.method, u: req.url, b: req.body }));
t('title, priority and tags travel as ntfy headers',
  req.headers?.['x-title'] === 'Build' && req.headers?.['x-priority'] === '4' && req.headers?.['x-tags'] === 'white_check_mark', JSON.stringify(req.headers));
t('the topic appears in the output and no message body is echoed back',
  r.out?.topic === 'ansy-test' && !JSON.stringify(r.out).includes('hello world'), JSON.stringify(r.out));

// 2. input refusals: nothing is sent
const before = seen.length;
for (const [name, input, code] of [
  ['a topic with a slash', { topic: 'a/b', message: 'x' }, 'BAD_TOPIC'],
  ['a topic over 64 chars', { topic: 'a'.repeat(65), message: 'x' }, 'BAD_TOPIC'],
  ['an empty message', { topic: 't', message: '' }, 'BAD_MESSAGE'],
  ['a message over 4096 chars', { topic: 't', message: 'x'.repeat(4097) }, 'MESSAGE_TOO_LONG'],
  ['a priority outside 1-5', { topic: 't', message: 'x', priority: '9' }, 'BAD_PRIORITY'],
]) {
  const rr = await run(input);
  t(`refused: ${name} -> exit 3, ${code}, and nothing was sent`, rr.code === 3 && rr.stderr.includes(code) && seen.length === before, `${rr.code} ${rr.stderr}`);
}

// 3. the server refuses: a 4xx is a failure, not a result
reply = { status: 429, body: { code: 42901, error: 'limit reached' } };
r = await run({ topic: 'ansy-test', message: 'hello again' });
t('a refused publish exits non-zero and reports the status and the reason',
  r.code === 1 && r.out?.ok === false && r.out.http_status === 429 && /limit reached/.test(r.out.error), JSON.stringify(r));

// 4. the server is unreachable: PUBLISH_FAILED, not a silent success
const dead = `http://127.0.0.1:1`;
const inp = path.join(DIR, 'dead.json'); const outp = path.join(DIR, 'dead-out.json');
fs.writeFileSync(inp, JSON.stringify({ topic: 'ansy-test', message: 'x' }));
const deadRun = await exec(['capabilities/push-notify/entrypoint.mjs', inp, outp], { NEXUS_NTFY_BASE: dead });
const deadCode = deadRun.code, deadErr = deadRun.stderr;
t('an unreachable server exits 3 with PUBLISH_FAILED and writes no result file',
  deadCode === 3 && deadErr.includes('PUBLISH_FAILED') && !fs.existsSync(outp), `${deadCode} ${deadErr.slice(0, 120)}`);

server.close();
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
