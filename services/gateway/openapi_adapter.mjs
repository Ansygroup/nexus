// OpenAPI adapter: consume an OpenAPI 3.x spec's operations as NEXUS capabilities over real HTTP.
// paths/operations -> capability manifests (input schemas sanitized into the enforced subset); verify/invoke
// issue real HTTP requests against the spec's server. The spec+server is pinned by a sha1 digest, not a git sha.
import crypto from 'node:crypto';
import { sanitizeSchema } from './mcp_adapter.mjs';

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];
export class OpenApiAdapter {
  constructor({ name, spec, baseUrl, timeoutMs = 10000, fetchImpl }) {
    if (!/^[a-z0-9-]{2,40}$/.test(name || '')) throw new Error('adapter name must be [a-z0-9-]{2,40}');
    if (!spec || typeof spec !== 'object' || !spec.paths || typeof spec.paths !== 'object') throw new Error('spec must be an OpenAPI 3.x object with paths');
    this.name = name; this.spec = spec; this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.timeoutMs = timeoutMs; this.fetch = fetchImpl || globalThis.fetch;
    if (typeof this.fetch !== 'function') throw new Error('no fetch implementation available');
    this.calls = 0;
    this.pin = crypto.createHash('sha1').update(`${JSON.stringify(spec)} @ ${this.baseUrl}`).digest('hex');
    this.ops = OpenApiAdapter.operations(spec).slice(0, 50);
  }
  static operations(spec) {
    const out = [];
    for (const [p, item] of Object.entries(spec.paths || {})) {
      if (!item || typeof item !== 'object') continue;
      for (const method of METHODS) {
        const op = item[method];
        if (!op || typeof op !== 'object') continue;
        const opId = String(op.operationId || `${method} ${p}`);
        const params = [...(item.parameters || []), ...(op.parameters || [])].filter((x) => x && typeof x === 'object');
        const bodySchema = op.requestBody?.content?.['application/json']?.schema || null;
        out.push({ opId, method: method.toUpperCase(), path: p, params, bodySchema, summary: op.summary || op.description || opId });
      }
    }
    return out;
  }
  inputSchema(op) {
    const dropped = [];
    const properties = {}; const required = [];
    for (const prm of op.params) {
      const key = `${prm.in}:${prm.name}`;
      const { out } = sanitizeSchema({ ...(prm.schema || { type: 'string' }), description: prm.description }, dropped);
      properties[key] = out;
      if (prm.required) required.push(key);
    }
    if (op.bodySchema) {
      const bs = sanitizeSchema(op.bodySchema, dropped).out;
      properties.body = bs.type === 'object' ? bs : { type: 'object' };
      if (Array.isArray(op.bodySchema.required) && op.bodySchema.required.length) properties.body.required = op.bodySchema.required;
    }
    return { schema: { type: 'object', additionalProperties: false, properties, required }, dropped: [...new Set(dropped)] };
  }
  manifest() {
    const caps = this.ops.map((op) => {
      const { schema, dropped } = this.inputSchema(op);
      const key = `api.${this.name}.${op.opId}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 80);
      return { key, op,
        description: (`${op.summary} (HTTP ${op.method} ${op.path} on ${this.name} via OpenAPI adapter)` + (dropped.length ? ` [schema weakened: dropped ${dropped.join(',')}]` : '')).slice(0, 500),
        input_schema: schema,
        output_schema: { type: 'object', required: ['status'], additionalProperties: true, properties: { status: { type: 'integer', description: 'HTTP status code; body holds the parsed JSON or raw text (any type, unchecked)' } } },
        runtime: { kinds: ['http_openapi'], gpu: false, vram_mb: 0, memory_mb: 128, region: 'any' },
        permissions: { network: 'outbound', secrets: [], filesystem: 'none' },
        execution_policy: { max_timeout_seconds: 60, max_cost_micro: 0, idempotent: op.method === 'GET' },
        entrypoint: { kind: 'command', argv: ['http', op.method, `${this.baseUrl}${op.path}`] } };
    });
    return { manifest_version: '1', project: `api-${this.name}`, commit_sha: this.pin, license: 'UNKNOWN', capabilities: caps.map(({ op, ...c }) => c) };
  }
  register(gateway, examples = {}) {
    const m = this.manifest();
    this.keyToOp = new Map(this.ops.map((op, i) => [m.capabilities[i].key, op]));
    gateway.register({ manifest: m, repo: `openapi://${this.name}`, commitSha: this.pin, examples });
    return m.capabilities.map((c) => c.key);
  }
  request(op, input) {
    let url = `${this.baseUrl}${op.path}`; const query = []; let body;
    for (const prm of op.params) {
      const v = input[`${prm.in}:${prm.name}`];
      if (v === undefined) continue;
      if (prm.in === 'path') url = url.replace(`{${prm.name}}`, encodeURIComponent(String(v)));
      else if (prm.in === 'query') query.push(`${encodeURIComponent(prm.name)}=${encodeURIComponent(String(v))}`);
    }
    if (op.bodySchema && input.body !== undefined) body = JSON.stringify(input.body);
    if (query.length) url += `?${query.join('&')}`;
    return { url, init: { method: op.method, headers: body ? { 'content-type': 'application/json' } : {}, body } };
  }
  runtime() {
    return { execute: async ({ capability, input }) => {
      const op = this.keyToOp?.get(capability);
      if (!op) return { status: 'failed', events: ['unknown operation for this adapter'] };
      const started = Date.now(); this.calls++;
      const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), this.timeoutMs);
      try {
        const { url, init } = this.request(op, input);
        const res = await this.fetch(url, { ...init, signal: ac.signal });
        const ct = res.headers.get('content-type') || '';
        const raw = await res.text();
        let body = raw; if (ct.includes('json') && raw) { try { body = JSON.parse(raw); } catch {} }
        if (res.status >= 400) return { status: 'failed', duration_ms: Date.now() - started, events: [`HTTP ${res.status}`], output: { status: res.status, body } };
        return { status: 'succeeded', output: { status: res.status, body }, meta: { pinned_commit_sha: this.pin }, run_id: this.calls, run_url: url, duration_ms: Date.now() - started, events: [] };
      } catch (e) {
        return { status: 'failed', duration_ms: Date.now() - started, events: [e.name === 'AbortError' ? `timeout after ${this.timeoutMs}ms` : String(e.message || e)] };
      } finally { clearTimeout(timer); }
    } };
  }
}
