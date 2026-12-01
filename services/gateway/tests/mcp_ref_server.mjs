#!/usr/bin/env node
// Reference MCP server (our own code) for adapter tests: stdio, newline-delimited JSON-RPC 2.0, no SDK.
// Tools: echo {text} -> {echo, length}; add {a,b} -> {sum}; fail -> always isError. Real protocol over real pipes.
import readline from 'node:readline';
const TOOLS = [
  { name: 'echo', description: 'Echoes a text back with its length', inputSchema: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string', minLength: 1, maxLength: 1000, pattern: '^[\\s\\S]+$' } } } },
  { name: 'add', description: 'Adds two integers', inputSchema: { type: 'object', required: ['a', 'b'], additionalProperties: false, properties: { a: { type: 'integer' }, b: { type: 'integer' } } } },
  { name: 'fail', description: 'Always fails (isError)', inputSchema: { type: 'object', properties: {} } },
];
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', async (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  try {
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'nexus-ref-mcp', version: '1.0.0' } } });
    else if (m.method === 'tools/list') send({ id: m.id, result: { tools: TOOLS } });
    else if (m.method === 'tools/call') {
      const { name, arguments: a = {} } = m.params || {};
      if (name === 'echo') { if (typeof a.text !== 'string' || !a.text) throw new Error('text required'); send({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ echo: a.text, length: a.text.length }) }] } }); }
      else if (name === 'add') { if (!Number.isInteger(a.a) || !Number.isInteger(a.b)) throw new Error('a,b integers required'); send({ id: m.id, result: { structuredContent: { sum: a.a + a.b } } }); }
      else if (name === 'fail') send({ id: m.id, result: { content: [{ type: 'text', text: 'deliberate failure' }], isError: true } });
      else send({ id: m.id, error: { code: -32602, message: 'unknown tool' } });
    }
    else if (m.method === 'ping') send({ id: m.id, result: {} });
    else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'method not found' } });
  } catch (e) { if (m.id !== undefined) send({ id: m.id, error: { code: -32000, message: String(e.message || e) } }); }
});
