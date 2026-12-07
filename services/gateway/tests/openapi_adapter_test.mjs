// REAL OpenAPI adapter tests: our fixture HTTP service (real sockets, real HTTP) + real spec parsing.
// No mocks: the adapter issues actual fetch requests against the live fixture server. Offline (localhost only).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { OpenApiAdapter } from '../openapi_adapter.mjs';
import { startFixture } from './openapi_fixture_server.mjs';
let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const spec = JSON.parse(fs.readFileSync(new URL('./openapi_fixture_spec.json', import.meta.url), 'utf8'));
const fx = await startFixture();
const ad = new OpenApiAdapter({ name: 'ref', spec, baseUrl: `http://127.0.0.1:${fx.port}`, timeoutMs: 800 });
t('spec parsed: 5 operations, pinned sha1(spec+baseUrl)', ad.ops.length === 5 && /^[0-9a-f]{40}$/.test(ad.pin));
const m = ad.manifest();
const cap = (k) => m.capabilities.find((c) => c.key === `api.ref.${k.toLowerCase()}`);
t('manifest: 5 capabilities api.ref.*', m.capabilities.length === 5 && m.capabilities.every((c) => c.key.startsWith('api.ref.')));
t('path param becomes required path:id input, query limit keeps min/max but drops multipleOf (recorded)',
  cap('getPet').input_schema.required.includes('path:id') && cap('listPets').input_schema.properties['query:limit'].maximum === 100
  && !('multipleOf' in cap('listPets').input_schema.properties['query:limit']) && cap('listPets').description.includes('dropped multipleOf'));
t('request body nested under body, pattern dropped and honestly recorded',
  cap('createPet').input_schema.properties.body.required.includes('name') && !('pattern' in cap('createPet').input_schema.properties.body.properties.tag) && cap('createPet').description.includes('dropped pattern'));
const gw = new Gateway({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'apiad-')), runtime: ad.runtime() });
const keys = ad.register(gw, {
  'api.ref.getpet': [{ input: { 'path:id': 1 } }],
  'api.ref.listpets': [{ input: { 'query:limit': 2 } }],
  'api.ref.createpet': [{ input: { body: { name: 'rex' } } }],
  'api.ref.boom': [{ input: {} }],
});
t('registered as claimed', keys.length === 5 && keys.every((k) => gw.describe(k).level === 'claimed'));
t('invoke refused while claimed', (await gw.invoke('api.ref.getpet', { 'path:id': 1 })).error?.code === 'not_verified');
const reqBefore = fx.state.requests;
const v1 = await gw.verify('api.ref.getpet'); const v2 = await gw.verify('api.ref.listpets'); const v3 = await gw.verify('api.ref.createpet');
t('contract tests issued REAL HTTP requests, and the level stays the core\'s', v1.ok && v2.ok && v3.ok && fx.state.requests === reqBefore + 3 && v1.level === 'claimed' && gw.describe('api.ref.getpet').level === 'claimed', JSON.stringify([v1, v2, v3]).slice(0, 300));
gw.applyCoreLevels(['api.ref.getpet', 'api.ref.listpets', 'api.ref.createpet'].map((key) => ({ key, evidence_level: 'tested' }))); // the core reporting tested is what makes them callable
t('the core reporting tested makes them callable', gw.describe('api.ref.getpet').level === 'tested' && gw.describe('api.ref.createpet').level === 'tested');
const r = await gw.invoke('api.ref.getpet', { 'path:id': 7 });
t('real invoke: path substitution, 200 + real body, level still the core\'s, real run_url',
  r.ok && r.output.status === 200 && r.output.body.id === 7 && r.output.body.name === 'pet-7' && gw.describe('api.ref.getpet').level === 'tested' && (r.execution.run_url || '').endsWith('/pets/7'), JSON.stringify(r).slice(0, 300));
const r2 = await gw.invoke('api.ref.listpets', { 'query:limit': 3 });
t('query param reaches the server for real (limit=3 -> 3 items)', r2.ok && r2.output.body.items.length === 3 && r2.output.body.limit === 3, JSON.stringify(r2).slice(0, 200));
const r3 = await gw.invoke('api.ref.createpet', { body: { name: 'rex', tag: 'dog' } });
t('JSON body posted for real (201 created)', r3.ok && r3.output.status === 201 && r3.output.body.created === true && r3.output.body.tag === 'dog', JSON.stringify(r3).slice(0, 200));
const req2 = fx.state.requests;
const bad = await gw.invoke('api.ref.getpet', { 'path:id': 'seven' });
t('wrong-type input refused BEFORE any HTTP request', bad.error?.code === 'invalid_input' && fx.state.requests === req2, JSON.stringify(bad).slice(0, 200));
await gw.verify('api.ref.boom').catch(() => {});
const rb = await gw.invoke('api.ref.boom', {});
t('HTTP 500 -> clean failure, never a fake pass', !rb.ok, JSON.stringify(rb).slice(0, 200));
const slowRun = await ad.runtime().execute({ capability: 'api.ref.slow', input: {} });
t('slow route -> real timeout failure (800ms cap, server sleeps 2s)', slowRun.status === 'failed' && slowRun.events.some((e) => /timeout/i.test(e)), JSON.stringify(slowRun).slice(0, 200));
await fx.close();
const rc = await gw.invoke('api.ref.getpet', { 'path:id': 1 });
t('server down -> invoke fails cleanly (connection refused, no hang)', !rc.ok, JSON.stringify(rc).slice(0, 200));
let refused = false; try { new OpenApiAdapter({ name: 'bad', spec: { openapi: '3.0.3' }, baseUrl: 'http://x' }); } catch { refused = true; }
t('spec without paths -> constructor refuses, nothing registered', refused);
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
