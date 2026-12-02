// ADR-024 tests (offline, static only): OpenAPI operations -> real input schemas in drafts.
// Part A: analyze.mjs extracts operations from a JSON spec (fixture mode, nothing executed).
// Part B: draftManifest turns them into api.<operation> capabilities with sanitized real schemas.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-oa-'));
process.env.FIXTURE_DIR = DIR; // must be set before the module loads (it reads FIXTURE_DIR at import time)
const { analyze } = await import('../analyze.mjs');
const { parseYamlSubset } = await import('../yaml_subset.mjs');
const { draftManifest } = await import('../manifest.mjs');
const key = (url) => url.replace(/[^A-Za-z0-9._-]+/g, '_');
const put = (url, text) => fs.writeFileSync(path.join(DIR, key(url)), text);
const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/; // capability-manifest.schema.json key pattern

// Part A: o/oas has a JSON OpenAPI spec (2 operations, one with a non-subset keyword) and a YAML spec.
const SPEC = {
  openapi: '3.0.0', info: { title: 'users', version: '1' },
  paths: {
    '/users/{id}': {
      get: {
        operationId: 'getUser', summary: 'Fetch a user',
        parameters: [
          { in: 'path', name: 'id', required: true, description: 'user id', schema: { type: 'integer', minimum: 1, maximum: 9999 } },
          { in: 'query', name: 'verbose', required: false, schema: { type: 'boolean' } },
        ],
        responses: {
          '200': { content: { 'application/json': { schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' }, name: { type: 'string', pattern: '^[a-z]+$' } } } } } },
          '404': { content: { 'application/json': { schema: { type: 'object' } } } },
        },
      },
      post: {
        operationId: 'updateUser',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }],
        requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 50, pattern: '^[a-z]+$' } } } } } },
      },
    },
  },
};
const [o, rr] = ['o', 'oas'];
const sha = 'a'.repeat(40), treeSha = 'b'.repeat(40);
put(`https://api.github.com/repos/${o}/${rr}`, JSON.stringify({ private: false, default_branch: 'main', full_name: 'o/oas', html_url: 'https://github.com/o/oas', id: 1, stargazers_count: 0, archived: false, pushed_at: '2026-01-01', license: { spdx_id: 'Apache-2.0' } }));
put(`https://api.github.com/repos/${o}/${rr}/commits/main`, JSON.stringify({ sha, commit: { tree: { sha: treeSha } } }));
const YAML_SPEC = `openapi: 3.0.0
info:
  title: health
  version: '1'
paths:
  /health:
    get:
      operationId: getHealth
      parameters:
        - in: query
          name: deep
          required: false
          schema:
            type: boolean
      responses:
        '200':
          content:
            application/json:
              schema:
                type: object
                properties:
                  ok:
                    type: boolean
`;
const YAML_UNSUPPORTED = `openapi: 3.0.0
info:
  description: |
    a folded block scalar is outside the subset
`;
put(`https://api.github.com/repos/${o}/${rr}/git/trees/${treeSha}?recursive=1`, JSON.stringify({ tree: ['openapi.json', 'api/openapi.yaml', 'swagger.yaml', 'src/main.py'].map((p, i) => ({ path: p, type: 'blob', sha: String(i + 1), size: 100 })) }));
put(`https://raw.githubusercontent.com/${o}/${rr}/${sha}/openapi.json`, JSON.stringify(SPEC));
put(`https://raw.githubusercontent.com/${o}/${rr}/${sha}/api/openapi.yaml`, YAML_SPEC);
put(`https://raw.githubusercontent.com/${o}/${rr}/${sha}/swagger.yaml`, YAML_UNSUPPORTED);
put(`https://raw.githubusercontent.com/${o}/${rr}/${sha}/src/main.py`, 'from fastapi import FastAPI\napp = FastAPI()\n');
const r = await analyze('o/oas');
t('A: openapi_api capability detected', r.capabilities.some((c) => c.kind === 'openapi_api'), JSON.stringify(r.capabilities.map((c) => c.kind)));
t('A: 3 operations extracted (2 from JSON + 1 from YAML subset)', r.openapi_operations.count === 3, JSON.stringify(r.openapi_operations.count));
const getUser = r.openapi_operations.operations.find((x) => x.op_id === 'getUser');
t('A: getUser params extracted (path id required, query verbose)', getUser && getUser.params.length === 2 && getUser.params[0].in === 'path' && getUser.params[0].name === 'id' && getUser.params[0].required === true && getUser.params[0].schema.type === 'integer', JSON.stringify(getUser?.params));
const upd = r.openapi_operations.operations.find((x) => x.op_id === 'updateUser');
t('A: updateUser body schema extracted raw (pattern still present pre-sanitize)', upd && upd.body_schema?.properties?.name?.pattern === '^[a-z]+$', JSON.stringify(upd?.body_schema));
t('A: operation evidence carries path + blob sha', getUser && getUser.source.path === 'openapi.json' && getUser.source.blob_sha === '1', JSON.stringify(getUser?.source));
t('A: declared 2xx response schema extracted raw (pattern present pre-sanitize)', getUser && getUser.response_code === '200' && getUser.response_schema?.properties?.name?.pattern === '^[a-z]+$', JSON.stringify(getUser?.response_schema));
const getHealth = r.openapi_operations.operations.find((x) => x.op_id === 'getHealth');
t('A: YAML operation extracted (query param + declared 200 schema, quoted keys)', getHealth && getHealth.method === 'GET' && getHealth.path === '/health' && getHealth.params.length === 1 && getHealth.params[0].name === 'deep' && getHealth.params[0].schema.type === 'boolean' && getHealth.response_code === '200' && getHealth.response_schema?.properties?.ok?.type === 'boolean', JSON.stringify(getHealth));
t('A: spec files beyond the 2-file cap are named, not silently skipped', r.openapi_operations.notes.some((x) => /beyond the 2-file cap not parsed: swagger\.yaml/.test(x)), JSON.stringify(r.openapi_operations.notes));
const yBad = parseYamlSubset(YAML_UNSUPPORTED);
t('A: parser rejects an unsupported construct honestly (block scalar)', yBad.ok === false && /unsupported YAML construct/.test(yBad.reason), JSON.stringify(yBad));
const yTab = parseYamlSubset('a:\n\tb: 1\n');
t('A: parser rejects tab indentation', yTab.ok === false && /tab/.test(yTab.reason));
const yMulti = parseYamlSubset('a: 1\n---\nb: 2\n');
t('A: parser rejects multi-document YAML', yMulti.ok === false && /multi-document/.test(yMulti.reason));
t('A: report_version bumped to 0.5-ref', r.report_version === '0.5-ref', r.report_version);
t('A: nothing executed', r.safety.code_executed === false && r.safety.stored_code_bytes === 0);

// Part B: draftManifest emits per-operation capabilities with sanitized real schemas.
const report = {
  project: { full_name: 'o/oas', commit_sha: sha }, report_version: '0.5-ref', license: { spdx_id: 'Apache-2.0' },
  wrapper_suggestion: { kind: 'http_adapter' },
  capabilities: [{ kind: 'openapi_api' }],
  openapi_operations: r.openapi_operations,
};
const d = draftManifest(report);
t('B: one capability per operation (api.getuser, api.updateuser, api.gethealth)', d.manifest && d.manifest.capabilities.length === 3 && ['api.getuser', 'api.updateuser', 'api.gethealth'].every((k) => d.manifest.capabilities.some((c) => c.key === k)), JSON.stringify(d.manifest?.capabilities?.map((c) => c.key)));
t('B: every key matches the manifest schema key pattern', d.manifest.capabilities.every((c) => KEY_RE.test(c.key) && c.key.length <= 64), JSON.stringify(d.manifest.capabilities.map((c) => c.key)));
const g = d.manifest.capabilities.find((c) => c.key === 'api.getuser');
t('B: getuser input schema is real (path:id integer with minimum/maximum, required)', g.input_schema.properties['path:id'].type === 'integer' && g.input_schema.properties['path:id'].minimum === 1 && g.input_schema.properties['path:id'].maximum === 9999 && g.input_schema.required.includes('path:id') && g.input_schema.additionalProperties === false, JSON.stringify(g.input_schema));
t('B: getuser param description preserved', g.input_schema.properties['path:id'].description === 'user id');
t('B: GET is idempotent, POST is not', g.execution_policy.idempotent === true && d.manifest.capabilities.find((c) => c.key === 'api.updateuser').execution_policy.idempotent === false);
const u = d.manifest.capabilities.find((c) => c.key === 'api.updateuser');
t('B: updateuser body sanitized (pattern dropped, minLength kept)', u.input_schema.properties.body.properties.name.pattern === undefined && u.input_schema.properties.body.properties.name.minLength === 1, JSON.stringify(u.input_schema.properties.body));
t('B: dropped keyword named on the description', /schema weakened: dropped pattern/.test(u.description), u.description);
t('B: getuser output schema is the declared 2xx schema, sanitized (pattern dropped)', g.output_schema.type === 'object' && g.output_schema.properties?.id?.type === 'integer' && g.output_schema.properties?.name?.pattern === undefined && g.output_schema.required?.includes('id'), JSON.stringify(g.output_schema));
t('B: operation without a declared 2xx schema keeps a generic output schema', u.output_schema.type === 'object' && Object.keys(u.output_schema).length === 1, JSON.stringify(u.output_schema));
t('B: response-side dropped keyword named on the description', /dropped .*pattern/.test(g.description), g.description);
t('B: io http/http upgrades manifest to v1.1', d.manifest.manifest_version === '1.1' && d.manifest.capabilities.every((c) => c.io?.input_mode === 'http' && c.io?.output_mode === 'http'));
const gh = d.manifest.capabilities.find((c) => c.key === 'api.gethealth');
t('B: YAML-derived capability got real schemas too', gh.input_schema.properties['query:deep']?.type === 'boolean' && gh.output_schema.properties?.ok?.type === 'boolean', JSON.stringify(gh.input_schema));
t('B: sidecar notes the real-schema extraction and the output-schema count', d.sidecar.notes.some((x) => /real input schemas/.test(x) && /2 also carry the declared 2xx response schema/.test(x)), JSON.stringify(d.sidecar.notes));
// every emitted schema object uses only the enforced 13-keyword subset
const SUBSET = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum', 'items', 'maxItems', 'description', 'title']);
const walk = (s) => typeof s === 'object' && s !== null && Object.keys(s).every((k) => SUBSET.has(k) && (k === 'properties' ? Object.values(s[k]).every(walk) : k === 'items' ? walk(s[k]) : true));
t('B: all emitted schemas stay inside the enforced subset', d.manifest.capabilities.every((c) => walk(c.input_schema) && walk(c.output_schema)));
// fallback: a YAML-only report keeps the single generic api.call capability
const dy = draftManifest({ ...report, openapi_operations: { count: 0, operations: [], notes: ['swagger.yaml: YAML outside the supported subset (unsupported YAML construct: |); schemas stay generic'] } });
t('B: no operations -> generic api.call fallback with the YAML note in the sidecar', dy.manifest.capabilities.length === 1 && dy.manifest.capabilities[0].key === 'api.call' && dy.sidecar.notes.some((x) => /YAML outside the supported subset/.test(x)), JSON.stringify(dy.sidecar.notes));
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
