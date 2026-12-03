#!/usr/bin/env node
// NEXUS v0.3c: turn an analyzer report into a DRAFT capability manifest (v1 shape) plus a sidecar.
// Static only: reads a report JSON, writes JSON. Never runs project code. Every capability is a draft:
// input/output schemas are generic (unknown), the entrypoint is recorded and never executed in round 1,
// and nothing here sets an evidence level (the registry starts every capability at `claimed`).
// Usage: node manifest.mjs report.json > draft.json
import fs from 'node:fs';
// ADR-024: drafts built from OpenAPI operations reuse the gateway's own schema sanitizer (same enforced
// 13-keyword subset, dropped keywords recorded). One implementation, one subset, no silent weakening.
import { sanitizeSchema } from '../gateway/mcp_adapter.mjs';

const KIND_MAP = {
  cli: { key: 'cli.run', desc: 'Runs the command line tool' },
  http_service: { key: 'http.call', desc: 'Calls the HTTP service' },
  mcp_server_or_client: { key: 'mcp.call', desc: 'Calls a tool of the MCP server' },
  openapi_api: { key: 'api.call', desc: 'Calls an operation described by the OpenAPI document' },
  library: { key: 'library.call', desc: 'Calls a library function' },
};

// io modes that follow with certainty from the detected entrypoint KIND alone (protocol facts, not guesses).
// cli: input argv is certain but the output format is not (a CLI may print text, not JSON) -> io stays omitted.
// library: no process boundary -> io stays omitted.
const IO_BY_KIND = {
  http_service: { input_mode: 'http', output_mode: 'http' },
  openapi_api: { input_mode: 'http', output_mode: 'http' },
  mcp_server_or_client: { input_mode: 'stdin_json', output_mode: 'stdout_json' },
};

export function draftManifest(r) {
  const sug = r.wrapper_suggestion || { kind: 'none' };
  const sidecar = { source_report: { full_name: r.project.full_name, commit_sha: r.project.commit_sha, report_version: r.report_version }, wrapper_suggestion: sug, setup: { steps: (r.ci_commands || []).map((c) => ({ command: c.command, from: c.source.path, run_policy: 'isolated_sandbox_only' })) }, io: { input_mode: 'unknown', output_mode: 'unknown', output_path: null }, notes: [] };
  // ADR-023 addendum: a "nothing callable here" verdict is an OUTCOME, not an analyzer crash. It is marked
  // explicitly (no_manifest) so the dispatch workflow can close the run green and the core can report a
  // verdict instead of ANALYSIS_RUN_FAILED. A real crash still produces no draft file at all and stays red.
  if (sug.kind === 'not_wrappable' || sug.kind === 'none' || sug.kind === 'skill_only') return { manifest: null, no_manifest: true, sidecar, reason: sug.kind === 'not_wrappable' ? 'not_wrappable: ' + sug.reasons.join('; ') : sug.kind === 'skill_only' ? 'skill_only: claimed card, no callable capability' : 'no wrappable entry point detected' };
  const slug = r.project.full_name.split('/')[1].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'project';
  const caps = [];
  // ADR-024: when the analyzer extracted operations from a JSON OpenAPI spec, each operation becomes its own
  // capability with a REAL input schema (sanitized into the enforced subset; dropped keywords named on the
  // description). Output schemas stay generic: responses are not analysed in v0. Entrypoint argv stays a
  // placeholder; trust is unchanged (every capability still starts at claimed).
  const oaOps = (r.openapi_operations?.operations || []).slice(0, 20);
  for (const c of r.capabilities) {
    const m = KIND_MAP[c.kind]; if (!m) continue;
    if (c.kind === 'openapi_api' && oaOps.length) {
      for (const op of oaOps) {
        let slug = String(op.op_id || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
        if (!/^[a-z]/.test(slug)) slug = 'op_' + slug;
        slug = slug.slice(0, 56) || 'op';
        let key = `api.${slug}`; let i = 2;
        while (caps.some((x) => x.key === key)) key = `api.${slug.slice(0, 52)}_${i++}`;
        const dropped = [];
        const properties = {}; const required = [];
        for (const prm of op.params || []) {
          const pk = `${prm.in}:${prm.name}`;
          if (Object.hasOwn(properties, pk)) continue;
          properties[pk] = sanitizeSchema({ ...(prm.schema || { type: 'string' }), ...(prm.description ? { description: prm.description } : {}) }, dropped).out;
          if (prm.required) required.push(pk);
        }
        if (op.body_schema) properties.body = sanitizeSchema(op.body_schema, dropped).out;
        const outDropped = [];
        // v0.5.1: the declared 2xx response schema becomes the output schema (sanitized); without one the
        // output schema stays honestly generic - a response contract we did not derive would be a mock.
        const outputSchema = op.response_schema ? sanitizeSchema(op.response_schema, outDropped).out : { type: 'object' };
        const allDropped = [...new Set([...dropped, ...outDropped])];
        caps.push({
          key, description: `${op.method} ${op.path} (draft, auto-detected from OpenAPI, unverified)${allDropped.length ? ` [schema weakened: dropped ${allDropped.join(',')}]` : ''}`.slice(0, 500),
          input_schema: { type: 'object', additionalProperties: false, properties, required },
          output_schema: outputSchema,
          runtime: { kinds: ['container'], gpu: !!r.runtime?.gpu_likely, vram_mb: r.runtime?.gpu_likely ? 8192 : 0, memory_mb: 512, region: 'any' },
          permissions: { network: 'none', secrets: [], filesystem: 'scratch' },
          execution_policy: { max_timeout_seconds: 60, max_cost_micro: 0, idempotent: op.method === 'GET' },
          entrypoint: { kind: 'command', argv: [slug] },
          io: { input_mode: 'http', output_mode: 'http' },
        });
      }
      const withOut = oaOps.filter((op) => op.response_schema).length;
      sidecar.notes.push(`${oaOps.length} OpenAPI operation(s) became api.<operation> capabilities with real input schemas (sanitized into the enforced subset); ${withOut} also carry the declared 2xx response schema as the output schema, the rest stay generic; entrypoint argv is a placeholder`);
      continue;
    }
    if (c.kind === 'openapi_api' && r.openapi_operations?.notes?.length) for (const note of r.openapi_operations.notes) sidecar.notes.push(`openapi: ${note}`);
    if (caps.some((x) => x.key === m.key)) continue;
    caps.push({
      key: m.key, description: `${m.desc} (draft, auto-detected, unverified)`.slice(0, 500),
      input_schema: { type: 'object' },
      output_schema: { type: 'object' },
      runtime: { kinds: ['container'], gpu: !!r.runtime?.gpu_likely, vram_mb: r.runtime?.gpu_likely ? 8192 : 0, memory_mb: 512, region: 'any' },
      permissions: { network: 'none', secrets: [], filesystem: 'scratch' },
      execution_policy: { max_timeout_seconds: 60, max_cost_micro: 0, idempotent: false },
      entrypoint: { kind: 'command', argv: [slug] },
    });
    const io = IO_BY_KIND[c.kind];
    if (io) { caps[caps.length - 1].io = io; sidecar.notes.push(`${m.key}: io ${io.input_mode}/${io.output_mode} (certain from entrypoint kind ${c.kind})`); }
    else if (c.kind === 'cli') sidecar.notes.push(`${m.key}: io omitted (input argv certain, output format unknown)`);
    sidecar.notes.push(`${m.key}: entrypoint argv is a placeholder (project binary name guessed from repo name); schemas are generic until extracted`);
  }
  const lic = r.license?.spdx_id;
  if (!lic) sidecar.notes.push('license unknown: manifest uses UNKNOWN and the project stays private');
  if (!caps.length) return { manifest: null, sidecar, reason: 'no capability kind maps to a manifest capability' };
  // v1.1: carry the project's own CI commands as DATA (never executed on add or analysis), and io modes that are
  // certain from the entrypoint kind. io stays omitted wherever a mode would be a guess.
  const steps = (r.ci_commands || []).filter((c) => c.command && c.command.length <= 300 && c.source?.path && c.source.path.length <= 200).slice(0, 20).map((c) => ({ command: c.command, from: c.source.path }));
  const v11 = steps.length > 0 || caps.some((c) => c.io);
  if (steps.length > 0) for (const c of caps) c.setup = { steps };
  return { manifest: { manifest_version: v11 ? '1.1' : '1', project: slug, commit_sha: r.project.commit_sha, license: lic || 'UNKNOWN', capabilities: caps }, sidecar, reason: null };
}

if (process.argv[1] && process.argv[1].endsWith('manifest.mjs')) {
  const f = process.argv[2]; if (!f) { console.error('usage: manifest.mjs report.json'); process.exit(2); }
  console.log(JSON.stringify(draftManifest(JSON.parse(fs.readFileSync(f, 'utf8'))), null, 2));
}
