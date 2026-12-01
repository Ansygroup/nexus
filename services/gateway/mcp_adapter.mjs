// MCP adapter: consume an external MCP server's tools as NEXUS capabilities (real stdio JSON-RPC, no mocks).
// tools/list -> capability manifest (input schemas sanitized into the enforced subset); verify/invoke run real
// tools/call through the same connection. The server is pinned by a digest of command+args+serverInfo, not a git sha.
import crypto from 'node:crypto';
import { McpStdioClient } from './mcp_client.mjs';
// The JSON Schema subset the gateway enforces (lib/validate.mjs). Anything else is dropped, never ignored silently:
// a dropped keyword is recorded on the capability description so the contract is honestly weaker than the server's.
const SUBSET = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum', 'items', 'maxItems', 'description', 'title']);
export function sanitizeSchema(s, dropped = []) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { out: { type: 'object' }, dropped };
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (!SUBSET.has(k)) { dropped.push(k); continue; }
    out[k] = (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, sanitizeSchema(pv, dropped).out])) : k === 'items' ? sanitizeSchema(v, dropped).out : v;
  }
  return { out: Object.keys(out).length ? out : { type: 'object' }, dropped };
}
export class McpAdapter {
  constructor({ name, command, args = [], timeoutMs = 10000 }) {
    if (!/^[a-z0-9-]{2,40}$/.test(name || '')) throw new Error('adapter name must be [a-z0-9-]{2,40}');
    this.name = name; this.client = new McpStdioClient({ command, args, timeoutMs }); this.tools = [];
  }
  async connect() {
    const init = await this.client.initialize();
    const l = await this.client.listTools();
    this.tools = (l.tools || []).slice(0, 50);
    this.serverInfo = init?.serverInfo || null;
    this.pin = crypto.createHash('sha1').update(`${this.client.command} ${this.client.args.join(' ')} @ ${this.serverInfo?.name || '?'}@${this.serverInfo?.version || '?'}`).digest('hex');
    return this.tools;
  }
  manifest() {
    const caps = this.tools.map((t) => {
      const dropped = [];
      const input_schema = sanitizeSchema(t.inputSchema, dropped).out;
      const key = `mcp.${this.name}.${String(t.name)}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 80);
      return { key, tool: t.name,
        description: (`${t.description || t.name} (MCP tool "${t.name}" on ${this.name} via stdio adapter)` + (dropped.length ? ` [schema weakened: dropped ${[...new Set(dropped)].join(',')}]` : '')).slice(0, 500),
        input_schema, output_schema: { type: 'object' },
        runtime: { kinds: ['mcp_stdio'], gpu: false, vram_mb: 0, memory_mb: 256, region: 'any' },
        permissions: { network: 'none', secrets: [], filesystem: 'none' },
        execution_policy: { max_timeout_seconds: 60, max_cost_micro: 0, idempotent: false },
        entrypoint: { kind: 'command', argv: [this.client.command, ...this.client.args] } };
    });
    return { manifest_version: '1', project: `mcp-${this.name}`, commit_sha: this.pin, license: 'UNKNOWN', capabilities: caps.map(({ tool, ...c }) => c) };
  }
  register(gateway, examples = {}) {
    const m = this.manifest();
    this.keyToTool = new Map(this.tools.map((t, i) => [m.capabilities[i].key, t.name]));
    gateway.register({ manifest: m, repo: `mcp://${this.name}`, commitSha: this.pin, examples });
    return m.capabilities.map((c) => c.key);
  }
  runtime() {
    return { execute: async ({ capability, input }) => {
      const tool = this.keyToTool?.get(capability);
      if (!tool) return { status: 'failed', events: ['unknown tool for this adapter'] };
      const started = Date.now();
      try {
        const r = await this.client.callTool(tool, input);
        if (r?.isError) return { status: 'failed', duration_ms: Date.now() - started, events: ['tool returned isError'] };
        const output = McpAdapter.toOutput(r);
        return { status: 'succeeded', output, meta: { pinned_commit_sha: this.pin }, run_id: this.client.calls, run_url: `mcp+stdio://${this.name}/${tool}#${this.client.calls}`, duration_ms: Date.now() - started, events: [] };
      } catch (e) { return { status: 'failed', duration_ms: Date.now() - started, events: [String(e.message || e)] }; }
    } };
  }
  static toOutput(r) {
    if (r?.structuredContent && typeof r.structuredContent === 'object' && !Array.isArray(r.structuredContent)) return r.structuredContent;
    const t = r?.content?.find((c) => c.type === 'text')?.text;
    if (t != null) { try { const j = JSON.parse(t); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch {} return { text: t }; }
    return {};
  }
  close() { this.client.close(); }
}
