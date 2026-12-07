// Unit tests for the input fetch gate (ADR-034). No network: the resolver and the fetch are injected, so every
// refusal path is exercised for real instead of being asserted about.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { checkUrl, checkHost, fetchUrlText, findUrl, isBlockedAddress, nodeRequest, sanitizeText, MAX_TEXT_CHARS, createHostLimiter, createCache, fetchHostLimiter, fetchTextCache } from '../input_fetch.mjs';

// Each test starts with an empty per-host window and an empty text cache, so one test's fetches cannot rate-limit
// or answer for the next. Tests that exercise the limiter or the cache inject their own instance anyway.
test.beforeEach(() => { fetchHostLimiter.clear(); fetchTextCache.clear(); });

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const privateLookup = async () => [{ address: '10.0.0.7', family: 4 }];

const page = (body, { status = 200, headers = {} } = {}) => ({
  status,
  headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  body: (async function* () { yield Buffer.from(body); })(),
});

test('only http and https, only ports 80 and 443', () => {
  assert.equal(checkUrl('https://example.com/post').ok, true);
  assert.equal(checkUrl('http://example.com:443/x').ok, true);
  assert.equal(checkUrl('file:///etc/passwd').code, 'URL_SCHEME_BLOCKED');
  assert.equal(checkUrl('ftp://example.com/x').code, 'URL_SCHEME_BLOCKED');
  assert.equal(checkUrl('gopher://example.com/').code, 'URL_SCHEME_BLOCKED');
  assert.equal(checkUrl('http://example.com:8080/x').code, 'URL_PORT_BLOCKED');
  assert.equal(checkUrl('https://user:pw@example.com/').code, 'URL_CREDENTIALS_BLOCKED');
  assert.equal(checkUrl('not a url').code, 'URL_INVALID');
});

test('loopback, private, metadata and reserved addresses are refused as literals', () => {
  for (const url of [
    'http://127.0.0.1/', 'http://127.1.2.3/', 'http://10.0.0.1/', 'http://172.16.4.2/', 'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/', 'http://0.0.0.0/', 'http://[::1]/',
    'http://[fd00::1]/', 'http://[fe80::1]/', 'http://localhost/', 'http://app.localhost/', 'http://printer.local/',
    'http://service.internal/',
  ]) {
    const r = checkUrl(url);
    assert.equal(r.ok, false, `${url} must be refused`);
    assert.ok(['ADDRESS_BLOCKED', 'HOST_BLOCKED'].includes(r.code), `${url} -> ${r.code}`);
  }
  assert.equal(checkUrl('https://93.184.216.34/').ok, true);
});

test('the address classifier covers the ranges that matter', () => {
  for (const ip of ['0.0.0.0', '10.1.2.3', '127.0.0.1', '169.254.169.254', '172.20.0.1', '192.168.0.1', '100.100.1.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fe80::2', '::ffff:192.168.0.1']) {
    assert.equal(isBlockedAddress(ip), true, `${ip} must be blocked`);
  }
  for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isBlockedAddress(ip), false, `${ip} must be allowed`);
  }
});

test('a hostname resolving to a private address is refused before any request', async () => {
  const r = await checkHost('internal.example.com', privateLookup);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ADDRESS_BLOCKED');
  const ok = await checkHost('example.com', publicLookup);
  assert.equal(ok.ok, true);
  const dead = await checkHost('nope.example', async () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); });
  assert.equal(dead.code, 'HOST_UNRESOLVED');
});

test('a fetched page is reduced to text, with scripts and markup gone', async () => {
  const body = '<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Hello</h1><p>World &amp; friends</p></body></html>';
  const r = await fetchUrlText('https://example.com/post', { lookup: publicLookup, requestImpl: async () => page(body) });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'Hello World & friends');
  assert.equal(r.content_type, 'text/html');
  assert.equal(r.hops, 0);
});

test('a redirect to a private address is refused, not followed', async () => {
  let calls = 0;
  const r = await fetchUrlText('https://example.com/go', {
    lookup: publicLookup,
    requestImpl: async () => {
      calls += 1;
      return { status: 302, ok: false, headers: { location: 'http://169.254.169.254/latest/meta-data/' }, body: null };
    },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ADDRESS_BLOCKED');
  assert.equal(calls, 1);
});

test('a redirect chain is followed by hand and counted', async () => {
  const pages = ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'];
  const r = await fetchUrlText(pages[0], {
    lookup: publicLookup,
    requestImpl: async (url) => (String(url).endsWith('/a')
      ? { status: 301, ok: false, headers: { location: '/b' }, body: null }
      : page('<p>done</p>')),
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'done');
  assert.equal(r.hops, 1);
  assert.equal(r.final_url, 'https://example.com/b');
});

test('a body over the cap is refused, not silently truncated', async () => {
  const big = 'x'.repeat(5000);
  const r = await fetchUrlText('https://example.com/big', { lookup: publicLookup, maxBytes: 1000, requestImpl: async () => page(big) });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BODY_TOO_LARGE');
});

test('a declared oversized body is refused before reading it', async () => {
  const r = await fetchUrlText('https://example.com/big', {
    lookup: publicLookup,
    requestImpl: async () => page('small', { headers: { 'content-length': '999999999' } }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BODY_TOO_LARGE');
});

test('a binary content type is refused', async () => {
  const r = await fetchUrlText('https://example.com/file.zip', {
    lookup: publicLookup,
    requestImpl: async () => ({ status: 200, headers: { 'content-type': 'application/zip' }, body: (async function* () { yield Buffer.from('PK'); })() }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CONTENT_TYPE_BLOCKED');
});

test('a timeout is reported as a timeout', async () => {
  const r = await fetchUrlText('https://example.com/slow', {
    lookup: publicLookup,
    requestImpl: async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'FETCH_TIMEOUT');
});

test('an HTTP error status is reported with the status', async () => {
  const r = await fetchUrlText('https://example.com/gone', { lookup: publicLookup, requestImpl: async () => page('nope', { status: 404 }) });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'FETCH_HTTP_ERROR');
  assert.match(r.reason, /404/);
});

test('too many redirects is a refusal', async () => {
  const r = await fetchUrlText('https://example.com/loop', {
    lookup: publicLookup,
    requestImpl: async () => ({ status: 302, ok: false, headers: { location: 'https://example.com/loop' }, body: null }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TOO_MANY_REDIRECTS');
});

test('sanitized text is capped and control characters are gone', () => {
  const out = sanitizeText(`a\u0000b\u0007c ${'word '.repeat(9000)}`, 'text/plain');
  assert.ok(out.length <= MAX_TEXT_CHARS + 1);
  assert.ok(!/[\u0000-\u0008]/.test(out));
});

test('the connection is pinned to the validated address, and the name is resolved exactly once', async () => {
  const seen = [];
  const r = await fetchUrlText('https://rebind.example/post', {
    // The trap: a public answer for the check, loopback if anyone asks again.
    lookup: async (host) => {
      seen.push(host);
      return seen.length === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
    },
    requestImpl: async (url, opts) => {
      assert.equal(opts.pinnedIp, '93.184.216.34', 'the request must go to the validated address');
      assert.equal(opts.family, 4);
      return page('<p>safe</p>');
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.pinned_ip, '93.184.216.34');
  assert.deepEqual(seen, ['rebind.example'], 'the name must be resolved once, so no second answer can be used');
});

test('a rebinding answer on the first lookup is refused outright', async () => {
  const r = await fetchUrlText('https://rebind2.example/', {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    requestImpl: async () => { throw new Error('must not be called'); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ADDRESS_BLOCKED');
});

test('each redirect hop is resolved and pinned on its own', async () => {
  const pins = [];
  const r = await fetchUrlText('https://example.com/start', {
    lookup: async (host) => [{ address: host === 'other.example' ? '93.184.216.35' : '93.184.216.34', family: 4 }],
    requestImpl: async (url, opts) => {
      pins.push([url.hostname, opts.pinnedIp]);
      return url.hostname === 'example.com'
        ? { status: 302, headers: { location: 'https://other.example/end' }, body: null }
        : page('<p>landed</p>');
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'landed');
  assert.deepEqual(pins, [['example.com', '93.184.216.34'], ['other.example', '93.184.216.35']]);
});

test('over a real socket, the request reaches the pinned address while Host carries the real name', async () => {
  let seenHost = null;
  const server = http.createServer((req, res) => { seenHost = req.headers.host; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pinned body'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    // The name here does not resolve at all: the transport must use the pinned address, not the DNS name.
    const res = await nodeRequest(new URL(`http://pinned.example:${port}/doc`), { pinnedIp: '127.0.0.1', family: 4, timeoutMs: 3000 });
    const chunks = [];
    for await (const c of res.body) chunks.push(c);
    assert.equal(res.status, 200);
    assert.equal(Buffer.concat(chunks).toString(), 'pinned body');
    assert.equal(seenHost, `pinned.example:${port}`, 'Host must stay the real name');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('a refused address moves on to the next validated one, in order', async () => {
  const pins = [];
  const r = await fetchUrlText('https://multi.example/post', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '93.184.216.35', family: 4 }],
    requestImpl: async (url, opts) => {
      pins.push(opts.pinnedIp);
      if (opts.pinnedIp === '93.184.216.34') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return page('<p>second address</p>');
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'second address');
  assert.equal(r.pinned_ip, '93.184.216.35');
  assert.equal(r.attempts, 2);
  assert.deepEqual(pins, ['93.184.216.34', '93.184.216.35'], 'addresses are tried in the order the resolver gave them');
});

test('every validated address failing is one failure that names what was tried', async () => {
  const r = await fetchUrlText('https://dead.example/', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '93.184.216.35', family: 4 }],
    requestImpl: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'FETCH_FAILED');
  assert.equal(r.attempts, 2);
  assert.match(r.reason, /93\.184\.216\.34/);
});

test('an error that is not a connection failure is not retried on another address', async () => {
  let calls = 0;
  const r = await fetchUrlText('https://weird.example/', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '93.184.216.35', family: 4 }],
    requestImpl: async () => { calls += 1; throw Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }); },
  });
  assert.equal(r.ok, false);
  assert.equal(calls, 1);
});

test('a URL is found in a task sentence, without trailing punctuation', () => {
  assert.equal(findUrl('summarise https://example.com/post?id=7, please'), 'https://example.com/post?id=7');
  assert.equal(findUrl('see (http://example.com/a).'), 'http://example.com/a');
  assert.equal(findUrl('no link here'), null);
});

// ADR-034 limit 4, closed 2026-12-07: a per-host window and a short-lived text cache, both injected here so the
// tests never touch the network and each one gets its own limiter and cache instead of the process-wide pair.
const countingRequest = (body = '<p>hello</p>') => {
  const state = { calls: 0 };
  state.impl = async () => { state.calls += 1; return page(body); };
  return state;
};

test('per-host limit: one host stops at its limit, and a different host is not punished for it', async () => {
  const limiter = createHostLimiter({ limit: 2, windowMs: 60_000 });
  const cache = createCache({ ttlMs: 0, max: 0 });
  const req = countingRequest();
  const opts = { requestImpl: req.impl, lookup: publicLookup, limiter, cache };

  const a1 = await fetchUrlText('https://example.com/1', opts);
  const a2 = await fetchUrlText('https://example.com/2', opts);
  const a3 = await fetchUrlText('https://example.com/3', opts);

  assert.equal(a1.ok, true);
  assert.equal(a2.ok, true);
  assert.equal(a3.code, 'HOST_RATE_LIMITED', 'the third call from the same host must be refused');
  assert.equal(req.calls, 2, 'the refused call must not open a socket');
  assert.ok(a3.retry_after_s >= 1, `retry_after_s was ${a3.retry_after_s}`);

  const other = await fetchUrlText('https://other.example.org/x', opts);
  assert.equal(other.ok, true, 'another host in the same window is unaffected');
  assert.equal(req.calls, 3);
});

test('per-host window: the host is allowed again once the window has passed', async () => {
  const limiter = createHostLimiter({ limit: 1, windowMs: 40 });
  const cache = createCache({ ttlMs: 0, max: 0 });
  const req = countingRequest();
  const opts = { requestImpl: req.impl, lookup: publicLookup, limiter, cache };

  assert.equal((await fetchUrlText('https://example.com/a', opts)).ok, true);
  assert.equal((await fetchUrlText('https://example.com/b', opts)).code, 'HOST_RATE_LIMITED');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await fetchUrlText('https://example.com/c', opts)).ok, true, 'the window must drain, not lock out');
  assert.equal(req.calls, 2);
});

test('cache: the same URL twice is one fetch, and the second answer says it came from memory', async () => {
  const limiter = createHostLimiter({ limit: 5, windowMs: 60_000 });
  const cache = createCache({ ttlMs: 60_000, max: 10 });
  const req = countingRequest('<p>cached body</p>');
  const opts = { requestImpl: req.impl, lookup: publicLookup, limiter, cache };

  const first = await fetchUrlText('https://example.com/post', opts);
  const second = await fetchUrlText('https://example.com/post', opts);

  assert.equal(req.calls, 1, 'the second call must not reach the network');
  assert.equal(first.cached, undefined);
  assert.equal(second.cached, true);
  assert.equal(second.text, first.text);
  assert.equal(second.final_url, first.final_url);
});

test('cache: an entry older than the TTL is fetched again', async () => {
  const limiter = createHostLimiter({ limit: 5, windowMs: 60_000 });
  const cache = createCache({ ttlMs: 30, max: 10 });
  const req = countingRequest();
  const opts = { requestImpl: req.impl, lookup: publicLookup, limiter, cache };

  await fetchUrlText('https://example.com/post', opts);
  await new Promise((r) => setTimeout(r, 50));
  const again = await fetchUrlText('https://example.com/post', opts);

  assert.equal(req.calls, 2, 'an expired entry must not answer');
  assert.equal(again.cached, undefined);
});

test('a refusal is never cached: the same failing URL is tried again next time', async () => {
  const limiter = createHostLimiter({ limit: 5, windowMs: 60_000 });
  const cache = createCache({ ttlMs: 60_000, max: 10 });
  let calls = 0;
  const requestImpl = async () => { calls += 1; throw Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }); };
  const opts = { requestImpl, lookup: publicLookup, limiter, cache };

  const a = await fetchUrlText('https://example.com/down', opts);
  const b = await fetchUrlText('https://example.com/down', opts);

  assert.equal(a.code, 'FETCH_FAILED');
  assert.equal(b.code, 'FETCH_FAILED');
  assert.equal(calls, 2, 'a cached refusal would have hidden the site coming back up');
});

test('the cache is bounded: past its size the oldest entry is dropped', async () => {
  const limiter = createHostLimiter({ limit: 10, windowMs: 60_000 });
  const cache = createCache({ ttlMs: 60_000, max: 2 });
  const req = countingRequest();
  const opts = { requestImpl: req.impl, lookup: publicLookup, limiter, cache };

  await fetchUrlText('https://example.com/1', opts);
  await fetchUrlText('https://example.com/2', opts);
  await fetchUrlText('https://example.com/3', opts);
  assert.equal(cache.size(), 2, 'the map must not grow past its cap');

  const firstAgain = await fetchUrlText('https://example.com/1', opts);
  assert.equal(firstAgain.cached, undefined, 'the evicted entry must be fetched again');
  assert.equal(req.calls, 4);
});

test('a limit of 0 turns the per-host bucket off, the same convention as the core limiter', async () => {
  const limiter = createHostLimiter({ limit: 0 });
  const cache = createCache({ ttlMs: 0, max: 0 });
  const req = countingRequest();
  const opts = { requestImpl: req.impl, lookup: publicLookup, limiter, cache };
  for (let i = 0; i < 5; i += 1) assert.equal((await fetchUrlText(`https://example.com/${i}`, opts)).ok, true);
  assert.equal(req.calls, 5);
});
