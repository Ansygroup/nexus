// NEXUS sandbox client used by the scripted agents A, B and C (Node >= 20, no dependencies).
// Signs requests RFC 9421-style with Ed25519. Private keys live only in this process; NEXUS gets public JWKs.
import crypto from 'node:crypto';

export const SANDBOX = 'NXC_SANDBOX';
export const money = (amount_micro) => ({ currency: SANDBOX, amount_micro });

// Canonical JSON: sorted keys, compact. Matches serde_json (BTreeMap) output for ints/strings/bools/null.
export function canonical(v) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isInteger(v)) throw new Error('floats are not allowed in signed payloads');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
export const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
export const sha256b64 = (b) => crypto.createHash('sha256').update(b).digest('base64');
export const b64url = (b) => Buffer.from(b).toString('base64url');

export class Keypair {
  constructor(seed) {
    if (seed) {
      // PKCS#8 wrapper for a raw 32-byte Ed25519 seed (test vectors only).
      const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]);
      this.priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
      this.pub = crypto.createPublicKey(this.priv);
    } else {
      ({ privateKey: this.priv, publicKey: this.pub } = crypto.generateKeyPairSync('ed25519'));
    }
  }
  publicJwk() { const j = this.pub.export({ format: 'jwk' }); return { kty: j.kty, crv: j.crv, x: j.x }; }
  sign(data) { return crypto.sign(null, Buffer.from(data), this.priv); }
  signB64url(data) { return b64url(this.sign(data)); }
}

export function sigBase(method, targetUri, contentDigest, params) {
  return `"@method": ${method}\n"@target-uri": ${targetUri}\n"content-digest": ${contentDigest}\n"@signature-params": ${params}`;
}
export const contentDigest = (body) => `sha-256=:${sha256b64(body)}:`;

// ADR-041 step 2: give a suite minted scoped tokens instead of the root token. The root token is used once,
// here, to mint: an ops token with every scope except tokens:admin (the admin routes) and a mint token that
// holds only tokens:admin (minting, listing, revoking). Returns the two values.
export async function mintSuiteTokens(nx, name = 'suite') {
  const mk = async (suffix, scopes) => {
    const r = await nx.rootCall('POST', '/v1/admin/tokens', { name: `${name}-${suffix}`, scopes, expires_in_days: 1 });
    if (r.status !== 201 || !r.json || !r.json.token) throw new Error(`mint ${name}-${suffix}: ${r.status} ${r.text}`);
    return r.json.token;
  };
  nx.admin = await mk('ops', ['registry:write', 'settlement:write', 'settlement:read', 'approvals:decide', 'capabilities:write', 'read']);
  nx.mint = await mk('mint', ['tokens:admin']);
  return { admin: nx.admin, mint: nx.mint };
}

export class Nexus {
  // rootToken is the operator secret. admin/mint are optional minted scoped tokens (ADR-041) that the
  // suites prefer: adminCall/mintCall fall back to the root token only while those are unset.
  constructor(base, rootToken, { adminToken = null, mintToken = null } = {}) {
    this.base = base; this.root = rootToken; this.admin = adminToken; this.mint = mintToken; this.host = new URL(base).host;
  }
  // A 429 (and a transient 502/503/504) is not an answer: the server says how long to wait in Retry-After and the
  // same request goes through after that. Reading it as a result is how a dispute POST came back with no
  // dispute_id and killed a whole run: the client saw a body with no id and the next line sent 'undefined' to
  // Postgres. Retry up to 3 attempts, re-signing each one (a fresh nonce, so a retry is not a replay); after the
  // third, return the response and print the method, path and status, so the failure names the real cause.
  // noRetry: true is for the one test that asserts the rate limit itself and has to see every 429.
  async raw(method, path, { body, headers = {}, noRetry = false } = {}, rebuildHeaders = null) {
    const retriable = new Set([429, 502, 503, 504]);
    for (let attempt = 1; ; attempt++) {
      const h = rebuildHeaders ? rebuildHeaders() : headers;
      const res = await fetch(this.base + path, { method, headers: { 'content-type': 'application/json', ...h }, body });
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
      const out = { status: res.status, json, headers: res.headers, text, attempts: attempt };
      if (noRetry || !retriable.has(res.status)) return out;
      if (attempt >= 3) {
        console.error(`# retry gave up: ${method} ${path} -> ${res.status} after ${attempt} attempts: ${text.slice(0, 200)}`);
        return out;
      }
      const ra = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 65000) : 1000 * attempt;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  idem() { return 'idem-' + crypto.randomUUID(); }
  rootCall(method, path, obj, idem = this.idem()) {
    return this.raw(method, path, { body: obj === undefined ? undefined : JSON.stringify(obj), headers: { authorization: `Bearer ${this.root}`, 'idempotency-key': idem } });
  }
  // Admin routes on a minted token that holds every scope except tokens:admin.
  adminCall(method, path, obj, idem = this.idem()) {
    return this.raw(method, path, { body: obj === undefined ? undefined : JSON.stringify(obj), headers: { authorization: `Bearer ${this.admin || this.root}`, 'idempotency-key': idem } });
  }
  // Token minting/listing/revoking on a minted token that holds only tokens:admin.
  mintCall(method, path, obj, idem = this.idem()) {
    return this.raw(method, path, { body: obj === undefined ? undefined : JSON.stringify(obj), headers: { authorization: `Bearer ${this.mint || this.root}`, 'idempotency-key': idem } });
  }
  orgCall(token, method, path, obj, idem = this.idem()) {
    return this.raw(method, path, { body: obj === undefined ? undefined : JSON.stringify(obj), headers: { authorization: `Bearer ${token}`, 'idempotency-key': idem } });
  }
  // opts: idem, ifMatch, nonce, created, keyOverride (sign with another key), tamperBody (send a different body)
  // Signed headers for one request; shared by `signed` (buffered) and `stream` (unread body).
  signHeaders(agent, method, path, obj, opts = {}) {
    const body = obj === undefined ? '' : JSON.stringify(obj);
    const created = opts.created ?? Math.floor(Date.now() / 1000);
    const nonce = opts.nonce ?? crypto.randomUUID();
    const params = `("@method" "@target-uri" "content-digest");created=${created};nonce="${nonce}";keyid="${agent.id}:${agent.kid}";alg="ed25519"`;
    const cd = contentDigest(body);
    const key = opts.keyOverride ?? agent.key;
    const sig = key.sign(sigBase(method, `http://${this.host}${path}`, cd, params)).toString('base64');
    const headers = { 'signature-input': `sig1=${params}`, signature: `sig1=:${sig}:`, 'content-digest': cd };
    if (method === 'POST') headers['idempotency-key'] = opts.idem ?? this.idem();
    if (opts.ifMatch !== undefined) headers['if-match'] = String(opts.ifMatch);
    return headers;
  }
  signed(agent, method, path, obj, opts = {}) {
    const body = obj === undefined ? '' : JSON.stringify(obj);
    const headers = this.signHeaders(agent, method, path, obj, opts);
    // Rebuild the signed headers on every attempt: a retry must carry a fresh nonce or the server reads it as a replay.
    return this.raw(method, path, { body: method === 'GET' ? undefined : (opts.tamperBody ?? body), headers, noRetry: opts.noRetry === true },
      () => this.signHeaders(agent, method, path, obj, opts));
  }
  // Raw signed request whose body is left unread, for streaming responses (SSE). extra headers are merged last.
  stream(agent, method, path, opts = {}, extra = {}) {
    const headers = { ...this.signHeaders(agent, method, path, undefined, opts), ...extra };
    return fetch(this.base + path, { method, headers });
  }
}

export class SandboxAgent {
  constructor(nexus, handle, name) { this.nx = nexus; this.handle = handle; this.name = name; this.key = new Keypair(); this.kid = 'k1'; }
  async register(orgId, orgToken) {
    this.org = orgId; this.orgToken = orgToken;
    const proof = this.key.signB64url(canonical({ purpose: 'nexus-key-registration', org_id: orgId, handle: this.handle, kid: this.kid }));
    const r = await this.nx.orgCall(orgToken, 'POST', '/v1/agents', {
      handle: this.handle, name: this.name, version: '1.0.0',
      endpoints: [{ protocol: 'http', url: `https://${this.handle}.example.invalid/nexus` }],
      keys: [{ kid: this.kid, alg: 'EdDSA', jwk: this.key.publicJwk(), proof }],
    });
    if (r.status !== 201) throw new Error(`register ${this.handle}: ${r.status} ${r.text}`);
    this.id = r.json.id; this.endpointId = r.json.endpoints[0].id;
    return r;
  }
  verifyEndpoint() { return this.nx.signed(this, 'POST', `/v1/agents/${this.id}/endpoints/${this.endpointId}/verify`, {}); }
  call(method, path, obj, opts) { return this.nx.signed(this, method, path, obj, opts); }
  stream(method, path, opts, extra) { return this.nx.stream(this, method, path, opts, extra); }
}
