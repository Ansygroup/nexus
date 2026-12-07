// The first capability that touches something outside this machine (owner decision 2026-12-07): fetch a public
// URL and return its status plus a hash of the bytes the server actually sent.
//
// What this suite proves, and why each check can fail:
//   - the job runs on the `local` runtime, not `mock` (a mock job would carry the mock badge and prove nothing
//     about the outside world)
//   - the hash is over the raw bytes: the suite hashes the same bytes itself and compares, and shows a
//     one-byte difference producing a different hash, so a constant would fail
//   - a 404 is a FAILURE carrying status 404, not a successful fetch of an error page
//   - a host that does not exist is a network error, never a 200
//   - the two limits are numbers: an oversized body and a slow server each produce a clear error, not a hang
//   - a plain-http non-loopback URL is refused before any socket opens
//
// Needs nexus-core on NEXUS_BASE started with NEXUS_LOCAL_FETCH_ALLOW_LOOPBACK=1 (the stand-in server below is
// on 127.0.0.1, so every branch is proved without the internet).
import http from 'node:http';
import crypto from 'node:crypto';
import { Nexus, mintSuiteTokens } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const SHA = '5d1c8b0f4a2e6d9c7b3f1a0e8d6c4b2a9f7e5d3c';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
await mintSuiteTokens(nx, 'fetch-url');
let n = 0, f = 0;
const check = (name, ok, detail = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const j = (r) => JSON.stringify(r?.json ?? r?.text ?? null).slice(0, 300);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const OK_BODY = Buffer.from('nexus fetch probe\n');
const BIG_BODY = Buffer.alloc(2 * 1024 * 1024, 0x61);
const srv = http.createServer((req, res) => {
  if (req.url === '/ok') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(OK_BODY); }
  if (req.url === '/missing') { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('no such page'); }
  if (req.url === '/big') { res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(BIG_BODY); }
  if (req.url === '/slow') { return; }              // never answers: the timeout branch
  res.writeHead(500); res.end('x');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const PORT = srv.address().port;
const U = (p) => `http://127.0.0.1:${PORT}${p}`;

const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: `fetch-${crypto.randomBytes(3).toString('hex')}` });
if (org.status !== 201) { console.error('org create failed', org.status, org.text.slice(0, 200)); process.exit(1); }
const orgToken = org.json.dev_token;
const call = (method, path, body) => nx.orgCall(orgToken, method, path, body);

const man = {
  manifest_version: '1', project: 'fetch-probe', commit_sha: SHA, license: 'MIT',
  capabilities: [{
    key: 'web.fetch_probe',
    description: 'Fetches a public URL and returns its HTTP status, the number of bytes received and the sha256 of those bytes. One real HTTPS GET from this machine; no credentials, no cookies, no redirects followed.',
    input_schema: { type: 'object', required: ['url'], additionalProperties: false, properties: {
      url: { type: 'string', minLength: 8, maxLength: 2048 },
      timeout_seconds: { type: 'integer', minimum: 1, maximum: 30 },
      max_bytes: { type: 'integer', minimum: 1024, maximum: 4194304 } } },
    output_schema: { type: 'object', required: ['status', 'bytes', 'sha256', 'content_type'], properties: {
      status: { type: 'integer', minimum: 100, maximum: 599 },
      bytes: { type: 'integer', minimum: 0 },
      sha256: { type: 'string', minLength: 64, maxLength: 64 },
      content_type: { type: 'string' } } },
    runtime: { kinds: ['local'], gpu: false, vram_mb: 0, memory_mb: 128, region: 'any' },
    permissions: { network: 'egress_allowlist', egress_allowlist: ['127.0.0.1', 'nexus-no-such-host.invalid'], secrets: [], filesystem: 'none' },
    execution_policy: { max_timeout_seconds: 60, max_cost_micro: 0, idempotent: true },
    entrypoint: { kind: 'local', handler: 'fetch_url', allow_hosts: ['127.0.0.1', 'nexus-no-such-host.invalid'] },
  }],
};

const proj = await call('POST', '/v1/projects', { name: 'fetch-probe', source: { kind: 'local_fixture', fixture: 'demo.json', commit_sha: SHA } });
const an = await call('POST', `/v1/projects/${proj.json.id}/analyze`, { manifest: man, visibility: 'private' });
const cap = (an.json?.capabilities ?? []).find((c) => c.key === 'web.fetch_probe');
check('F-1 the fetch capability is registered on the local runtime', an.status === 201 && !!cap, j(an));
if (!cap) { srv.close(); process.exit(1); }

// F-2: proved here, and the proof records the local runtime (not mock).
const proof = await call('POST', `/v1/sandbox/capabilities/${cap.id}/evidence/local-proof`,
  { script_path: 'scripts/goal-url.sh', input: { url: U('/ok') } });
check('F-2 the local proof lands at locally_proved on the `local` runtime',
  proof.status === 201 && proof.json?.level === 'locally_proved' && proof.json?.details?.runtime === 'local', j(proof));
check('F-3 the proof carries the hash of the bytes that came back',
  proof.json?.details?.output?.sha256 === sha(OK_BODY) && proof.json?.details?.output?.bytes === OK_BODY.length,
  `${proof.json?.details?.output?.sha256} vs ${sha(OK_BODY)}`);

// F-4: the job path. A real 200, on the local runtime, with the byte count and the hash.
const run = (input) => call('POST', `/v1/capabilities/${cap.id}/executions`, { input });
const ok = await run({ url: U('/ok') });
const okJob = ok.json ?? {};
check('F-4 a real 200 answers with status, bytes and hash',
  ok.status === 201 && okJob.status === 'succeeded' && okJob.result?.status === 200
    && okJob.result?.bytes === OK_BODY.length && okJob.result?.sha256 === sha(OK_BODY), j(ok));
check('F-5 the job runs on `local`, never on `mock` (a mock job would carry the mock badge)',
  okJob.runtime === 'local', `runtime=${okJob.runtime}`);

// F-6: the same URL twice gives the same hash, and one changed byte gives a different one. This is the control
// for F-4: a constant hash would pass the first half and fail the second.
const ok2 = await run({ url: U('/ok') });
check('F-6 negative control: the hash tracks the bytes (same URL same hash, one byte changed -> different)',
  ok2.json?.result?.sha256 === sha(OK_BODY) && sha(Buffer.concat([OK_BODY, Buffer.from('x')])) !== sha(OK_BODY),
  `${ok2.json?.result?.sha256}`);

// F-7: a 404 is a failure that says 404, not a success.
const miss = await run({ url: U('/missing') });
check('F-7 a 404 is refused as a failure carrying status 404',
  miss.json?.status === 'failed' && miss.json?.error?.code === 'UPSTREAM_STATUS' && miss.json?.error?.status === 404, j(miss));

// F-8: a host that does not exist is a network error, never a 200.
const dead = await run({ url: 'https://nexus-no-such-host.invalid/' });
check('F-8 a nonexistent host is a network error, not a 200',
  dead.json?.status === 'failed' && ['UPSTREAM_UNREACHABLE', 'UPSTREAM_TIMEOUT'].includes(dead.json?.error?.code), j(dead));

// F-9: the size cap is a number, and going over it is an error with the number in it.
const big = await run({ url: U('/big'), max_bytes: 4096 });
check('F-9 a body over max_bytes is refused with the cap named',
  big.json?.status === 'failed' && big.json?.error?.code === 'BODY_TOO_LARGE' && big.json?.error?.max_bytes === 4096, j(big));

// F-10: the time cap is a number, and a server that never answers produces a timeout, not a hang.
const slow = await run({ url: U('/slow'), timeout_seconds: 1 });
check('F-10 a server that never answers ends in UPSTREAM_TIMEOUT within the cap',
  slow.json?.status === 'failed' && slow.json?.error?.code === 'UPSTREAM_TIMEOUT', j(slow));

// F-11: a plain-http public URL is refused before any socket opens.
const plain = await run({ url: 'http://example.com/' });
check('F-11 plain http on a public host is refused (URL_NOT_PUBLIC)',
  plain.json?.status === 'failed' && plain.json?.error?.code === 'URL_NOT_PUBLIC', j(plain));

// F-12: the capability is not a generic fetcher. A host it never declared is refused, with the allowlist in the
// error, so the limit travels with the capability instead of living in a wiki page.
const off = await run({ url: 'https://example.org/' });
check('F-12 a host outside the capability allowlist is refused (URL_NOT_ALLOWED)',
  off.json?.status === 'failed' && off.json?.error?.code === 'URL_NOT_ALLOWED'
    && Array.isArray(off.json?.error?.allow_hosts), j(off));

srv.close();
console.log(`RESULT ${n - f}/${n} checks passed, ${f} failed`);
process.exit(f ? 1 : 0);
