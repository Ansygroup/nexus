// The node validator must give the same verdict as the Python jsonschema reference for every manifest case and fixture (verdicts in manifest_cases.json).
import fs from 'node:fs'; import { validateAgainst } from '../lib/jsonschema.mjs';
const C = new URL('../../core/contracts/', import.meta.url); const schema = JSON.parse(fs.readFileSync(new URL('capability-manifest.schema.json', C), 'utf8'));
let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
for (const c of JSON.parse(fs.readFileSync(new URL('manifest_cases.json', C), 'utf8')).cases) { const e = validateAgainst(schema, c.manifest); t(`case ${c.name} valid=${c.valid}`, (e.length === 0) === c.valid, e.slice(0, 2).join(' | ')); }
const fx = new URL('../fixtures/capability/', C); const want = { 'word_tools.json': true, 'wants_secrets.json': true, 'wants_open_network.json': true, 'copyleft_tools.json': true, 'invalid_manifest.json': false };
for (const [file, ok] of Object.entries(want)) { const e = validateAgainst(schema, JSON.parse(fs.readFileSync(new URL(file, fx), 'utf8'))); t(`fixture ${file} valid=${ok}`, (e.length === 0) === ok, e.slice(0, 2).join(' | ')); }
t('every shipped capability manifest in /capabilities is valid', fs.readdirSync(new URL('../../../capabilities/', import.meta.url)).filter((d) => fs.existsSync(new URL(`../../../capabilities/${d}/nexus.manifest.json`, import.meta.url))).every((d) => validateAgainst(schema, JSON.parse(fs.readFileSync(new URL(`../../../capabilities/${d}/nexus.manifest.json`, import.meta.url), 'utf8'))).length === 0));
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`); process.exit(f ? 1 : 0);
