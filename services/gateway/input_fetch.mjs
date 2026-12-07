// NEXUS input fetch (ADR-034): turn a link in a task into safe input for a capability.
// A person writes "summarise https://example.com/post" — they do not write JSON. This module is the only
// place in the platform that reaches out to a URL a user supplied, so it is written as a gate, not a helper:
//
//   1. Only http and https, only ports 80/443.
//   2. The hostname is resolved here, and every address it resolves to must be public. Loopback, private,
//      link-local, CGNAT, multicast, reserved, IPv6 unique-local and the cloud metadata address are refused.
//      An IP literal in the URL is refused if it is in any of those ranges, before any request is made.
//   3. Redirects are followed by hand, at most three hops, and every hop is checked by the same rules.
//   4. The body is read with a byte cap and a total timeout; over the cap the request is aborted, not truncated
//      into a half-truth.
//   5. Only text-like content types are accepted, and HTML is reduced to text before it can reach a pipeline.
//
//   6. The connection is made to the address that was validated, not to the name: the socket is pinned with a
//      custom lookup, while the Host header and TLS SNI keep the real name. A DNS answer that changes between
//      validation and connection therefore cannot move the request, because there is no second resolution.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const MAX_BYTES = Number(process.env.NEXUS_FETCH_MAX_BYTES || 2 * 1024 * 1024);
export const TIMEOUT_MS = Number(process.env.NEXUS_FETCH_TIMEOUT_MS || 8000);
export const MAX_REDIRECTS = 3;
// How many validated addresses one hop may try before the fetch gives up. Bounded so a host with many records
// cannot turn one task into a long sequence of connection attempts.
export const MAX_ADDRESS_ATTEMPTS = 4;
export const MAX_TEXT_CHARS = 20_000;

// ADR-034 limit 4, closed 2026-12-07: one host cannot be hammered through this gate, and a URL asked for twice
// inside a short window is answered from memory instead of fetched again. Both are per process, the same
// constraint ADR-038 records for the core's limiter: two instances keep two maps and two caches.
export const PER_HOST_PER_MIN = Number(process.env.NEXUS_FETCH_PER_HOST_PER_MIN || 10);
export const CACHE_TTL_MS = Number(process.env.NEXUS_FETCH_CACHE_TTL_MS || 60_000);
export const CACHE_MAX_ENTRIES = Number(process.env.NEXUS_FETCH_CACHE_MAX || 200);
export const LIMITER_MAX_KEYS = Number(process.env.NEXUS_FETCH_LIMITER_MAX_KEYS || 5_000);

/** A sliding one-minute window per host. `limit <= 0` turns the bucket off, the convention the core's limiter uses. */
export function createHostLimiter({ limit = PER_HOST_PER_MIN, windowMs = 60_000, maxKeys = LIMITER_MAX_KEYS } = {}) {
  const seen = new Map();                            // host -> timestamps, oldest first
  return {
    limit,
    windowMs,
    take(host, now = Date.now()) {
      if (limit <= 0) return { ok: true };
      const cutoff = now - windowMs;
      let q = seen.get(host);
      if (q) { while (q.length && q[0] <= cutoff) q.shift(); } else { q = []; seen.set(host, q); }
      if (q.length >= limit) {
        return {
          ok: false,
          code: 'HOST_RATE_LIMITED',
          reason: `${host} is over ${limit} fetches per ${Math.round(windowMs / 1000)}s`,
          retry_after_s: Math.max(1, Math.ceil((q[0] + windowMs - now) / 1000)),
        };
      }
      q.push(now);
      // Bounded, like the core's limiter: the oldest-touched host is dropped rather than the map growing forever.
      if (seen.size > maxKeys) { const oldest = seen.keys().next().value; if (oldest !== host) seen.delete(oldest); }
      return { ok: true };
    },
    size: () => seen.size,
    clear: () => seen.clear(),
  };
}

/** Successful fetches only, keyed by the URL the caller asked for, evicted oldest-first past `max`. */
export function createCache({ ttlMs = CACHE_TTL_MS, max = CACHE_MAX_ENTRIES } = {}) {
  const entries = new Map();
  return {
    ttlMs,
    max,
    get(url, now = Date.now()) {
      const e = entries.get(url);
      if (!e) return null;
      if (now - e.at >= ttlMs) { entries.delete(url); return null; }
      entries.delete(url); entries.set(url, e);      // a hit moves the entry to the back
      return e.value;
    },
    set(url, value, now = Date.now()) {
      if (ttlMs <= 0 || max <= 0) return;
      entries.delete(url);
      entries.set(url, { value, at: now });
      while (entries.size > max) entries.delete(entries.keys().next().value);
    },
    size: () => entries.size,
    clear: () => entries.clear(),
  };
}

export const fetchHostLimiter = createHostLimiter();
export const fetchTextCache = createCache();
const ALLOWED_PORTS = new Set(['', '80', '443']);
const ALLOWED_TYPES = [/^text\/html\b/i, /^text\/plain\b/i, /^text\/markdown\b/i, /^application\/json\b/i, /^application\/xhtml\+xml\b/i];

/** IPv4 in a blocked range? Ranges are the ones a user request must never reach. */
export function isBlockedIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true;                                  // 0.0.0.0/8
  if (a === 10) return true;                                 // 10/8 private
  if (a === 127) return true;                                // loopback
  if (a === 169 && b === 254) return true;                   // link-local, includes 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true;          // 172.16/12 private
  if (a === 192 && b === 168) return true;                   // 192.168/16 private
  if (a === 192 && b === 0) return true;                     // 192.0.0/24, 192.0.2/24 documentation
  if (a === 198 && (b === 18 || b === 19)) return true;      // 198.18/15 benchmarking
  if (a === 100 && b >= 64 && b <= 127) return true;         // 100.64/10 CGNAT
  if (a >= 224) return true;                                 // multicast, reserved, broadcast
  return false;
}

/** IPv6 in a blocked range? Covers loopback, unspecified, link-local, unique-local and v4-mapped private. */
export function isBlockedIPv6(ip) {
  const addr = ip.toLowerCase().split('%')[0];
  if (addr === '::' || addr === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(addr)) return true;          // fc00::/7 unique local
  if (/^fe[89ab][0-9a-f]:/.test(addr)) return true;          // fe80::/10 link local
  const mapped = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIPv4(mapped[1]);
  return false;
}

export const isBlockedAddress = (ip) => (net.isIPv4(ip) ? isBlockedIPv4(ip) : net.isIPv6(ip) ? isBlockedIPv6(ip) : true);

/** Static checks on a URL, before any network call. */
export function checkUrl(raw) {
  let url;
  try { url = new URL(String(raw).trim()); } catch { return { ok: false, code: 'URL_INVALID', reason: 'not a URL' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'URL_SCHEME_BLOCKED', reason: `only http and https are fetched, not ${url.protocol.replace(':', '')}` };
  }
  if (!ALLOWED_PORTS.has(url.port)) {
    return { ok: false, code: 'URL_PORT_BLOCKED', reason: `only ports 80 and 443 are fetched, not ${url.port}` };
  }
  if (url.username || url.password) {
    return { ok: false, code: 'URL_CREDENTIALS_BLOCKED', reason: 'URLs carrying credentials are not fetched' };
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return { ok: false, code: 'URL_INVALID', reason: 'no host' };
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, code: 'HOST_BLOCKED', reason: `${host} is a local name` };
  }
  if (net.isIP(host) && isBlockedAddress(host)) {
    return { ok: false, code: 'ADDRESS_BLOCKED', reason: `${host} is a private, loopback or reserved address` };
  }
  return { ok: true, url, host };
}

/** Resolve a hostname and refuse it if any answer is non-public. */
export async function checkHost(host, lookup = dns.lookup) {
  if (net.isIP(host)) return isBlockedAddress(host) ? { ok: false, code: 'ADDRESS_BLOCKED', reason: `${host} is not a public address` } : { ok: true, addresses: [host] };
  let answers;
  try { answers = await lookup(host, { all: true, verbatim: true }); } catch (e) {
    return { ok: false, code: 'HOST_UNRESOLVED', reason: `could not resolve ${host}: ${String(e.code || e.message).slice(0, 120)}` };
  }
  const addresses = (Array.isArray(answers) ? answers : [answers]).map((a) => (typeof a === 'string' ? a : a.address)).filter(Boolean);
  if (!addresses.length) return { ok: false, code: 'HOST_UNRESOLVED', reason: `${host} has no address` };
  const bad = addresses.find((ip) => isBlockedAddress(ip));
  if (bad) return { ok: false, code: 'ADDRESS_BLOCKED', reason: `${host} resolves to ${bad}, which is not a public address` };
  return { ok: true, addresses };
}

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };

/** Reduce a fetched document to plain text. Deterministic: no parser, no library, no execution. */
export function sanitizeText(raw, contentType = '') {
  let text = String(raw ?? '');
  if (/html|xml/i.test(contentType) || /<\s*(html|body|div|p|script)/i.test(text.slice(0, 2000))) {
    text = text
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\s*(script|style|noscript|iframe|object|embed)[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
      .replace(/<[^>]*>/g, ' ');
  }
  for (const [entity, char] of Object.entries(ENTITIES)) text = text.split(entity).join(char);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;
}

/**
 * Fetch a user-supplied URL under the rules above.
 * @returns {{ok:true, text:string, final_url:string, content_type:string, bytes:number, hops:number}
 *          | {ok:false, code:string, reason:string}}
 */
/**
 * One request, pinned. The name is resolved once, the address is validated, and the socket is opened to that
 * address while the Host header and TLS SNI still carry the original name — so a DNS answer that changes
 * between validation and connection cannot redirect the request anywhere: there is no second resolution.
 */
export function nodeRequest(url, { pinnedIp, family = 4, timeoutMs = TIMEOUT_MS, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const req = mod.request({
      protocol: url.protocol,
      host: hostname,
      servername: isHttps ? hostname : undefined,   // SNI stays the real name
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: { ...headers, host: url.host },       // Host stays the real name
      // The only resolution this request will do: the address that was already checked.
      // Node asks with { all: true } when it is doing happy-eyeballs; answer in the shape it asked for.
      lookup: (_host, opts, cb) => (opts && opts.all ? cb(null, [{ address: pinnedIp, family }]) : cb(null, pinnedIp, family)),
      agent: false,
    }, (res) => {
      resolve({ status: res.statusCode, headers: res.headers, body: res });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(`no answer within ${timeoutMs}ms`), { name: 'TimeoutError' })));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Fetch a user-supplied URL under the gate rules, with the connection pinned to the validated address.
 * @returns {{ok:true, text:string, final_url:string, content_type:string, bytes:number, hops:number, pinned_ip:string}
 *          | {ok:false, code:string, reason:string}}
 */
export async function fetchUrlText(raw, { requestImpl = nodeRequest, lookup = dns.lookup, maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS, limiter = fetchHostLimiter, cache = fetchTextCache, now = Date.now } = {}) {
  const first = checkUrl(raw);
  if (!first.ok) return first;
  const cacheKey = first.url.toString();
  const hit = cache.get(cacheKey, now());
  if (hit) return { ...hit, cached: true };
  const deadline = Date.now() + timeoutMs;
  let current = first.url;
  let hops = 0;

  while (hops <= MAX_REDIRECTS) {
    const host = current.hostname.replace(/^\[|\]$/g, '');
    const hostCheck = await checkHost(host, lookup);
    if (!hostCheck.ok) return hostCheck;
    // One token per hop, before any socket is opened. A cache hit never reaches here, because it makes no request.
    const gate = limiter.take(host, now());
    if (!gate.ok) return gate;
    // Every answer was validated, so every one of them is safe to try. Pinning stops a new resolution; it does
    // not stop trying another address that was checked in the same breath. A refused or unreachable address is
    // a dead endpoint, not a reason to fail a task whose site is up on its other address.
    const addresses = hostCheck.addresses.slice(0, MAX_ADDRESS_ATTEMPTS);
    let res = null;
    let lastError = null;
    const tried = [];
    for (const pinnedIp of addresses) {
      const family = net.isIPv6(pinnedIp) ? 6 : 4;
      const left = deadline - Date.now();
      if (left <= 0) return { ok: false, code: 'FETCH_TIMEOUT', reason: `no answer within ${timeoutMs}ms` };
      tried.push(pinnedIp);
      try {
        res = await requestImpl(current, { pinnedIp, family, timeoutMs: left, headers: { 'user-agent': 'NexusInputFetch/1.0 (+https://nexus.local)', accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.1' } });
        break;
      } catch (e) {
        lastError = e;
        // Only a failure to reach that address moves on to the next one; anything else is the answer.
        const retryable = ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECONNRESET', 'EPIPE'].includes(e?.code)
          || e?.name === 'TimeoutError';
        if (!retryable) break;
      }
    }
    if (!res) {
      const code = lastError?.name === 'TimeoutError' ? 'FETCH_TIMEOUT' : 'FETCH_FAILED';
      return { ok: false, code, reason: `${String(lastError?.message || lastError).slice(0, 160)} (tried ${tried.join(', ') || 'no address'})`, attempts: tried.length };
    }

    const status = res.status;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = res.headers?.location;
      if (!location) return { ok: false, code: 'FETCH_FAILED', reason: `redirect ${status} without a location` };
      let next;
      try { next = new URL(location, current); } catch { return { ok: false, code: 'URL_INVALID', reason: 'redirect to an unparseable URL' }; }
      const checked = checkUrl(next.toString());
      if (!checked.ok) return { ...checked, reason: `redirect refused: ${checked.reason}` };
      current = checked.url;
      hops += 1;
      continue;                                     // the next hop is resolved, validated and pinned again
    }

    if (status < 200 || status >= 300) return { ok: false, code: 'FETCH_HTTP_ERROR', reason: `the page answered ${status}` };
    const contentType = res.headers?.['content-type'] || '';
    if (contentType && !ALLOWED_TYPES.some((re) => re.test(contentType))) {
      return { ok: false, code: 'CONTENT_TYPE_BLOCKED', reason: `only text documents are read, not ${contentType.split(';')[0]}` };
    }
    const declared = Number(res.headers?.['content-length'] || 0);
    if (declared && declared > maxBytes) return { ok: false, code: 'BODY_TOO_LARGE', reason: `${declared} bytes is over the ${maxBytes} byte limit` };

    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of res.body ?? []) {
        size += chunk.length;
        if (size > maxBytes) {
          try { res.body?.destroy?.(); } catch { /* the request is already going away */ }
          return { ok: false, code: 'BODY_TOO_LARGE', reason: `the document is over the ${maxBytes} byte limit` };
        }
        chunks.push(chunk);
      }
    } catch (e) {
      return { ok: false, code: e?.name === 'TimeoutError' ? 'FETCH_TIMEOUT' : 'FETCH_FAILED', reason: String(e?.message || e).slice(0, 200) };
    }

    const rawBody = Buffer.concat(chunks).toString('utf8');
    const out = { ok: true, text: sanitizeText(rawBody, contentType), final_url: current.toString(), content_type: contentType.split(';')[0], bytes: size, hops, pinned_ip: tried[tried.length - 1], attempts: tried.length };
    // Only a success is stored. A refusal is never cached: the site may be up in a minute, and a cached refusal
    // would hide that.
    cache.set(cacheKey, out, now());
    return out;
  }
  return { ok: false, code: 'TOO_MANY_REDIRECTS', reason: `more than ${MAX_REDIRECTS} redirects` };
}

/** The first http(s) URL in a piece of text, or null. Trailing punctuation is not part of the URL. */
export function findUrl(text) {
  const match = String(text || '').match(/https?:\/\/[^\s<>"']+/i);
  return match ? match[0].replace(/[.,;:!?)\]]+$/, '') : null;
}
