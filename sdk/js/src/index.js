// NEXUS JavaScript SDK. Zero dependencies, Node >= 20.
// Implements the same wire protocol as the platform's own sim client:
// canonical JSON (sorted keys, no floats), RFC 9421-style Ed25519 request
// signatures over ("@method" "@target-uri" "content-digest"), and
// idempotency keys on every POST. Private keys never leave this process.
import crypto from 'node:crypto';

export const SANDBOX = 'NXC_SANDBOX';
export const money = (amount_micro) => ({ currency: SANDBOX, amount_micro });

// Canonical JSON: sorted keys, compact. Matches serde_json (BTreeMap) output
// for ints/strings/bools/null. Floats are rejected: they cannot be signed safely.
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
  static verify(jwk, data, sigB64url) {
    const pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return crypto.verify(null, Buffer.from(data), pub, Buffer.from(sigB64url, 'base64url'));
  }
}

export function sigBase(method, targetUri, contentDigestValue, params) {
  return `"@method": ${method}\n"@target-uri": ${targetUri}\n"content-digest": ${contentDigestValue}\n"@signature-params": ${params}`;
}
export const contentDigest = (body) => `sha-256=:${sha256b64(body)}:`;

export class NexusError extends Error {
  constructor(res) {
    super(res.json?.detail || res.json?.title || `HTTP ${res.status}: ${res.text?.slice(0, 200)}`);
    this.status = res.status;
    this.code = res.json?.code;
    this.problem = res.json;
  }
}

export class NexusClient {
  constructor(baseUrl, { rootToken, adminToken } = {}) {
    this.base = baseUrl.replace(/\/$/, '');
    // ADR-041 step 2: admin calls use a minted, scoped admin token when one is given; the root
    // token stays as the fallback so existing examples keep working until the root token is retired.
    this.root = adminToken || rootToken;
    this.adminTokenIsScoped = Boolean(adminToken);
    this.host = new URL(this.base).host;
  }
  async raw(method, path, { body, headers = {} } = {}) {
    const res = await fetch(this.base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, headers: res.headers, text };
  }
  // Like raw(), but throws NexusError on any non-2xx.
  async call(method, path, opts = {}) {
    const res = await this.raw(method, path, opts);
    if (res.status < 200 || res.status >= 300) throw new NexusError(res);
    return res.json;
  }
  idem() { return 'idem-' + crypto.randomUUID(); }
  rootCall(method, path, obj, idem = this.idem()) {
    return this.raw(method, path, { body: obj === undefined ? undefined : JSON.stringify(obj), headers: { authorization: `Bearer ${this.root}`, 'idempotency-key': idem } });
  }
  orgCall(token, method, path, obj, idem = this.idem()) {
    return this.raw(method, path, { body: obj === undefined ? undefined : JSON.stringify(obj), headers: { authorization: `Bearer ${token}`, 'idempotency-key': idem } });
  }
  // RFC 9421-style signed call as a registered agent.
  // opts: idem, ifMatch, nonce, created
  signed(agent, method, path, obj, opts = {}) {
    const body = obj === undefined ? '' : JSON.stringify(obj);
    const created = opts.created ?? Math.floor(Date.now() / 1000);
    const nonce = opts.nonce ?? crypto.randomUUID();
    const params = `("@method" "@target-uri" "content-digest");created=${created};nonce="${nonce}";keyid="${agent.id}:${agent.kid}";alg="ed25519"`;
    const cd = contentDigest(body);
    const sig = agent.key.sign(sigBase(method, `http://${this.host}${path}`, cd, params)).toString('base64');
    const headers = { 'signature-input': `sig1=${params}`, signature: `sig1=:${sig}:`, 'content-digest': cd };
    if (method === 'POST') headers['idempotency-key'] = opts.idem ?? this.idem();
    if (opts.ifMatch !== undefined) headers['if-match'] = String(opts.ifMatch);
    return this.raw(method, path, { body: method === 'GET' ? undefined : body, headers });
  }
  async signedCall(agent, method, path, obj, opts = {}) {
    const res = await this.signed(agent, method, path, obj, opts);
    if (res.status < 200 || res.status >= 300) throw new NexusError(res);
    return res.json;
  }
}

// Acceptance criteria for the site-analysis pilot capability.
export const SITE_ANALYSIS = {
  capability: 'site-analysis',
  criteria: {
    output_schema: {
      type: 'object', required: ['target', 'performance', 'seo', 'accessibility'],
      properties: { target: { type: 'string' }, performance: { type: 'object' }, seo: { type: 'object' }, accessibility: { type: 'object' } },
    },
    required_fields: ['performance', 'seo'], evidence_required: true, pass_threshold: 1,
  },
};

// The contract terms both sides sign. The hash binds task, quote, verifier,
// price and the acceptance criteria; the server recomputes and compares it.
export function contractTerms(task, quote, verifierAgentId) {
  return {
    purpose: 'nexus-contract', task_id: task.id, quote_id: quote.id,
    provider_agent_id: quote.provider_agent_id, verifier_agent_id: verifierAgentId,
    price: quote.price, capability: task.request.capability,
    acceptance_criteria_sha256: sha256hex(canonical(task.request.acceptance_criteria)),
  };
}
export const termsHash = (task, quote, verifierAgentId) => sha256hex(canonical(contractTerms(task, quote, verifierAgentId)));

// A registered agent: holds its keypair and exposes the task lifecycle verbs.
export class Agent {
  constructor(client, { handle, name, kid = 'k1', key } = {}) {
    this.nx = client;
    this.handle = handle;
    this.name = name;
    this.kid = kid;
    this.key = key ?? new Keypair();
  }
  // Registers with an org (org admin token required once). Returns this, with id/org set.
  async register(orgId, orgToken) {
    this.org = orgId;
    this.orgToken = orgToken;
    const proof = this.key.signB64url(canonical({ purpose: 'nexus-key-registration', org_id: orgId, handle: this.handle, kid: this.kid }));
    const r = await this.nx.orgCall(orgToken, 'POST', '/v1/agents', {
      handle: this.handle, name: this.name, version: '1.0.0',
      endpoints: [{ protocol: 'http', url: `https://${this.handle}.example.invalid/nexus` }],
      keys: [{ kid: this.kid, alg: 'EdDSA', jwk: this.key.publicJwk(), proof }],
    });
    if (r.status !== 201) throw new NexusError(r);
    this.id = r.json.id;
    this.endpointId = r.json.endpoints[0].id;
    return this;
  }
  // Proves control of the registered endpoint URL. Required before the agent can trade.
  verifyEndpoint() {
    if (!this.id) throw new Error('agent is not registered');
    return this.nx.signedCall(this, 'POST', `/v1/agents/${this.id}/endpoints/${this.endpointId}/verify`, {});
  }
  req(method, path, obj, opts) {
    if (!this.id) throw new Error('agent is not registered');
    return this.nx.signedCall(this, method, path, obj, opts);
  }
  task(id) { return this.req('GET', `/v1/tasks/${id}`); }
  taskState(id) { return this.task(id).then((t) => t.state); }
  // Waits until the task reaches `state` (poll every 100ms, give up after ms).
  async waitState(id, state, ms = 30000) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      last = await this.taskState(id);
      if (last === state) return last;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`task ${id} stuck at ${last}, wanted ${state}`);
  }
  createTask({ capability = SITE_ANALYSIS.capability, targetUrl, budgetMicro, acceptanceCriteria = SITE_ANALYSIS.criteria, deadlineSec = 1800, delegationId }) {
    return this.req('POST', '/v1/tasks', {
      capability, input: { target_url: targetUrl }, acceptance_criteria: acceptanceCriteria,
      budget_max: money(budgetMicro), deadline: new Date(Date.now() + deadlineSec * 1000).toISOString(),
      ...(delegationId ? { delegation_id: delegationId } : {}),
    });
  }
  postQuote(taskId, priceMicro, { slaSeconds = 900, plan = 'standard plan' } = {}) {
    const expires_at = new Date(Date.now() + 600_000).toISOString().replace(/\.\d+Z$/, 'Z');
    const payload = { purpose: 'nexus-quote', task_id: taskId, provider_agent_id: this.id, price: money(priceMicro), sla_seconds: slaSeconds, plan, expires_at };
    return this.req('POST', `/v1/tasks/${taskId}/quotes`, { ...payload, purpose: undefined, signature: this.key.signB64url(canonical(payload)) });
  }
  // quote is the object returned by postQuote; task the object from createTask/task().
  authorize(taskId, task, quote, verifierAgentId) {
    const th = termsHash(task, quote, verifierAgentId);
    return this.req('POST', `/v1/tasks/${taskId}/authorize`,
      { quote_id: quote.id, verifier_agent_id: verifierAgentId, requester_signature: this.key.signB64url(th) },
      { ifMatch: quote.state_version });
  }
  accept(taskId, termsHashValue, stateVersion) {
    return this.req('POST', `/v1/tasks/${taskId}/accept`, { provider_signature: this.key.signB64url(termsHashValue) }, { ifMatch: stateVersion });
  }
  deliver(taskId, attempt, report, evidence) {
    const content_hash = sha256hex(canonical(report));
    return this.req('POST', `/v1/tasks/${taskId}/deliverables`, { attempt, inline_result: report, evidence, content_hash, signature: this.key.signB64url(content_hash) });
  }
  verify(taskId, deliverableId, verdict, checks) {
    const payload = { purpose: 'nexus-verification', deliverable_id: deliverableId, verdict, checks };
    return this.req('POST', `/v1/tasks/${taskId}/verifications`, { deliverable_id: deliverableId, verifier_kind: 'agent', verdict, checks, signature: this.key.signB64url(canonical(payload)) });
  }
  // Declares a capability this agent provides and lists an offer for it.
  addCapability({ key, description, tags = [], inputSchema, outputSchema, verifierKind = 'agent' }) {
    return this.req('POST', `/v1/agents/${this.id}/capabilities`, {
      key, description, tags, input_schema: inputSchema, output_schema: outputSchema, verifier_kind: verifierKind,
    });
  }
  addOffer(capabilityId, priceMicro, pricingModel = 'per_task') {
    return this.req('POST', '/v1/offers', { capability_id: capabilityId, pricing_model: pricingModel, price: money(priceMicro) });
  }
  openDispute(taskId, reason) {
    return this.req('POST', `/v1/tasks/${taskId}/disputes`, { reason });
  }
  submitEvidence(disputeId, kind, body) {
    return this.req('POST', `/v1/disputes/${disputeId}/evidence`, { kind, body });
  }
  receipt(taskId) { return this.req('GET', `/v1/tasks/${taskId}/receipt`); }
  balance(walletId) {
    return this.nx.orgCall(this.orgToken, 'GET', `/v1/wallets/${walletId}`).then((r) => {
      if (r.status !== 200) throw new NexusError(r);
      return r.json.balance.amount_micro;
    });
  }
}
