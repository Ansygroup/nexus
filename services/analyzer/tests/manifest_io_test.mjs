// Analyzer io detection unit tests (offline, static only: draftManifest reads a report object, runs nothing).
import { draftManifest } from '../manifest.mjs';
let n = 0, f = 0; const t = (name, ok) => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };
const SHA = 'a'.repeat(40);
const report = (kinds, ci = []) => ({
  project: { full_name: 'o/proj', commit_sha: SHA }, report_version: '1', license: { spdx_id: 'MIT' },
  wrapper_suggestion: { kind: 'cli_harness' },
  capabilities: kinds.map((kind) => ({ kind })),
  ci_commands: ci.map((command) => ({ command, source: { path: '.github/workflows/ci.yml' } })),
});
// http_service -> http/http, and io alone upgrades the draft to v1.1 (io is v1.1-only per the schema)
let d = draftManifest(report(['http_service']));
t('http_service gets io http/http', d.manifest.capabilities[0].io?.input_mode === 'http' && d.manifest.capabilities[0].io?.output_mode === 'http');
t('io alone upgrades manifest to v1.1 (no setup steps needed)', d.manifest.manifest_version === '1.1' && !d.manifest.capabilities[0].setup);
// openapi_api -> http/http
d = draftManifest(report(['openapi_api']));
t('openapi_api gets io http/http', d.manifest.capabilities[0].io?.input_mode === 'http' && d.manifest.capabilities[0].io?.output_mode === 'http');
// mcp_server_or_client -> stdin_json/stdout_json (MCP stdio JSON-RPC)
d = draftManifest(report(['mcp_server_or_client']));
t('mcp_server_or_client gets io stdin_json/stdout_json', d.manifest.capabilities[0].io?.input_mode === 'stdin_json' && d.manifest.capabilities[0].io?.output_mode === 'stdout_json');
// cli: input argv certain but output format unknown -> io omitted, stays v1 without steps
d = draftManifest(report(['cli']));
t('cli gets no io (output format would be a guess)', !d.manifest.capabilities[0].io);
t('cli-only draft without CI commands stays v1', d.manifest.manifest_version === '1');
t('cli io omission is noted in the sidecar', d.sidecar.notes.some((x) => /io omitted/.test(x)));
// library: no process boundary -> io omitted
d = draftManifest(report(['library']));
t('library gets no io', !d.manifest.capabilities[0].io);
// detected io values are schema-enum members only (never the old sidecar 'unknown' placeholder)
d = draftManifest(report(['http_service', 'mcp_server_or_client', 'openapi_api'], ['npm test']));
const IN = ['argv', 'stdin_json', 'file_json', 'http'], OUT = ['stdout_json', 'file_json', 'http'];
t('every emitted io mode is a schema enum member', d.manifest.capabilities.every((c) => !c.io || (IN.includes(c.io.input_mode) && OUT.includes(c.io.output_mode))));
t('setup steps still attach alongside io (v1.1)', d.manifest.capabilities.every((c) => c.setup?.steps?.length === 1));
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
