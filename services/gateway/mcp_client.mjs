// Minimal MCP stdio client (JSON-RPC 2.0, newline-delimited). Real protocol over real pipes; no SDK dependency.
// Bounded: per-request timeout, oversized lines dropped, all pending requests fail when the server exits.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
export class McpStdioClient {
  constructor({ command, args = [], timeoutMs = 10000, maxLine = 256 * 1024 }) {
    this.command = command; this.args = args; this.timeoutMs = timeoutMs; this.maxLine = maxLine;
    this.seq = 0; this.pending = new Map(); this.calls = 0; this.closed = false;
    this.child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.on('error', (e) => { this.closed = true; this._failAll(e); });
    this.child.on('exit', () => { this.closed = true; this._failAll(new Error('mcp server exited')); });
    readline.createInterface({ input: this.child.stdout }).on('line', (l) => {
      if (l.length > this.maxLine) return;
      let m; try { m = JSON.parse(l); } catch { return; }
      if (m.id === undefined || !this.pending.has(m.id)) return;
      const p = this.pending.get(m.id); this.pending.delete(m.id); clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`mcp error ${m.error.code}: ${m.error.message}`)); else p.resolve(m.result);
    });
  }
  _failAll(e) { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(e); } this.pending.clear(); }
  request(method, params) {
    if (this.closed) return Promise.reject(new Error('mcp client closed'));
    const id = ++this.seq; this.calls++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`mcp timeout: ${method}`)); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async initialize() {
    const r = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'nexus-gateway', version: '0.4.0' } });
    this.serverInfo = r?.serverInfo || null; this.protocolVersion = r?.protocolVersion || null;
    return r;
  }
  async listTools() { return this.request('tools/list', {}); }
  async callTool(name, args) { return this.request('tools/call', { name, arguments: args }); }
  close() { this.closed = true; try { this.child.kill(); } catch {} }
}
